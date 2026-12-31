import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { extname, join, resolve, sep } from "node:path";
import { CLIENT_DIR, CLIENT_DIST_DIR, CLIENT_SRC_DIR } from "./paths.mjs";
import { startTestServer } from "./server-harness.mjs";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

let warnedStaleClientDist = false;

function maxClientSrcMtime(dir) {
  let maxMtime = 0;
  let newestFile = null;
  if (!existsSync(dir)) return { maxMtime, newestFile };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      const sub = maxClientSrcMtime(full);
      if (sub.maxMtime > maxMtime) {
        maxMtime = sub.maxMtime;
        newestFile = sub.newestFile;
      }
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.includes(".test.")
    ) {
      const mtime = statSync(full).mtimeMs;
      if (mtime > maxMtime) {
        maxMtime = mtime;
        newestFile = full;
      }
    }
  }
  return { maxMtime, newestFile };
}

function checkClientDistFreshness(indexHtmlPath) {
  const distMtime = statSync(indexHtmlPath).mtimeMs;
  const { maxMtime, newestFile } = maxClientSrcMtime(CLIENT_SRC_DIR);
  if (maxMtime > distMtime) {
    const deltaSec = Math.round((maxMtime - distMtime) / 1000);
    const msg =
      `[e2e/browser-harness] Warning: client/dist/index.html is stale (${deltaSec}s older than ${newestFile}). ` +
      `Rebuild client/dist (cd client && npm run build) so browser E2E tests exercise the latest client sources.`;
    if (process.env.ERD_E2E_REQUIRE_FRESH_CLIENT_DIST === "1") {
      throw new Error(`${msg} (enforced by ERD_E2E_REQUIRE_FRESH_CLIENT_DIST=1)`);
    }
    if (!warnedStaleClientDist) {
      warnedStaleClientDist = true;
      console.error(msg);
    }
  }
}

function loadPlaywrightChromium() {
  const pkgPath = join(CLIENT_DIR, "package.json");
  const req = createRequire(pkgPath);
  for (const modName of ["playwright-core", "@playwright/test", "playwright"]) {
    try {
      const mod = req(modName);
      if (mod?.chromium) return mod.chromium;
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    `Playwright (playwright-core / @playwright/test) not found in ${join(CLIENT_DIR, "node_modules")} — run M1 dependency install (npm ci in client/) before executing browser E2E tests`,
  );
}

function findChromeExecutable() {
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function closeHttpServer(srv) {
  if (!srv || !srv.listening) return Promise.resolve();
  return new Promise((resolveClose) => {
    srv.closeAllConnections?.();
    srv.close(() => resolveClose());
  });
}

/**
 * Starts a real full-stack browser test harness:
 *  1. Verifies client/dist/index.html & Playwright exist (and checks client/dist freshness).
 *  2. Binds static/proxy HTTP server on 127.0.0.1:0 FIRST (holding OS-assigned uiPort continuously).
 *  3. Spawns a real Fastify server configured with APP_BASE_URL = http://127.0.0.1:<uiPort>.
 *  4. Serves client/dist/ statically on 127.0.0.1:<uiPort> with transparent /api/* proxying
 *     (and optional per-request apiHook for testing slow saves, 500 logout errors, etc.).
 *  5. Launches Headless Chrome via Playwright with Linux-sandbox-safe flags.
 */
export async function startBrowserApp(options = {}) {
  const indexHtmlPath = join(CLIENT_DIST_DIR, "index.html");
  if (!existsSync(indexHtmlPath)) {
    throw new Error(
      `client/dist/index.html not found at ${indexHtmlPath} — build client (M1/M4) before executing Headless Chrome browser E2E tests`,
    );
  }
  checkClientDistFreshness(indexHtmlPath);

  const chromium = loadPlaywrightChromium();
  const apiRequests = [];
  let apiHook = options.apiHook ?? null;
  let uiOrigin = "";
  let backendTarget = null;
  const distRoot = resolve(CLIENT_DIST_DIR);

  const staticAndProxyServer = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", uiOrigin || "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (pathname.startsWith("/api/") || pathname === "/healthz") {
        if (!backendTarget) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "backend server not ready" }));
          return;
        }
        const bodyChunks = [];
        req.on("data", (c) => bodyChunks.push(c));
        await new Promise((resolveEnd) => req.on("end", resolveEnd));
        const reqBody = Buffer.concat(bodyChunks);

        const entry = {
          method: req.method,
          pathname,
          url: req.url,
          headers: { ...req.headers },
          status: null,
        };
        apiRequests.push(entry);

        if (typeof apiHook === "function") {
          const hookResult = await apiHook({ req, res, pathname, reqBody, entry });
          if (hookResult === true) {
            if (entry.status === null) entry.status = res.statusCode;
            return;
          }
        }

        const fwdHeaders = { ...req.headers, host: backendTarget.host };
        const proxyReq = http.request(
          {
            hostname: backendTarget.hostname,
            port: backendTarget.port,
            method: req.method,
            path: req.url,
            headers: fwdHeaders,
          },
          (proxyRes) => {
            entry.status = proxyRes.statusCode;
            if (!res.headersSent) {
              res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
            }
            proxyRes.pipe(res);
          },
        );
        proxyReq.on("error", (err) => {
          entry.status = 502;
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: `browser proxy error: ${err.message}` }));
          }
        });
        if (reqBody.length > 0) proxyReq.write(reqBody);
        proxyReq.end();
        return;
      }

      // Static asset serving from client/dist with strict path traversal guard
      let relPath = decodeURIComponent(pathname).replace(/^\/+/, "");
      if (!relPath) relPath = "index.html";
      let filePath = resolve(distRoot, relPath);
      if (filePath !== distRoot && !filePath.startsWith(distRoot + sep)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
      }

      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        // SPA fallback only for extensionless routes; missing static files return 404
        if (!extname(relPath)) {
          filePath = indexHtmlPath;
        } else {
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("Not Found");
          return;
        }
      }

      const ext = extname(filePath).toLowerCase();
      const mime = MIME_TYPES[ext] ?? "application/octet-stream";
      res.writeHead(200, { "Content-Type": mime });
      res.end(readFileSync(filePath));
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof URIError) {
          res.writeHead(400, { "Content-Type": "text/plain" });
          res.end("Bad Request");
        } else {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("Internal Server Error");
        }
      }
    }
  });

  // Bind port 0 FIRST so uiPort is continuously held with zero TOCTOU race
  await new Promise((resolveListen, rejectListen) => {
    staticAndProxyServer.once("error", rejectListen);
    staticAndProxyServer.listen(0, "127.0.0.1", () => {
      staticAndProxyServer.off("error", rejectListen);
      resolveListen();
    });
  });

  const addr = staticAndProxyServer.address();
  const uiPort = typeof addr === "object" && addr ? addr.port : 0;
  uiOrigin = `http://127.0.0.1:${uiPort}`;

  let server = null;
  let browser = null;
  try {
    server = await startTestServer({
      host: "127.0.0.1",
      env: {
        APP_BASE_URL: uiOrigin,
        ...(options.serverEnv ?? {}),
      },
    });
    backendTarget = new URL(server.url);

    const executablePath = findChromeExecutable();
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"],
    });
    const context = await browser.newContext({
      viewport: options.viewport ?? { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (err) => pageErrors.push(err));

    const close = async () => {
      try {
        await browser?.close();
      } catch {
        // ignore
      }
      await closeHttpServer(staticAndProxyServer);
      if (server) {
        await server.stop();
      }
    };

    const gotoApp = async (path = "/") => {
      await page.goto(`${uiOrigin}${path}`, { waitUntil: "networkidle" });
      if (options.dismissWelcome !== false) {
        const welcomeBtn = page.getByRole("button", { name: "Get Started" });
        if (await welcomeBtn.isVisible().catch(() => false)) {
          await welcomeBtn.click();
        }
      }
    };

    const unlockEditor = async (password = server.editPassword) => {
      await page.getByRole("button", { name: /Read only/i }).click();
      const input = page.locator('input[type="password"]');
      await input.fill(password);
      await page.getByRole("button", { name: "Unlock", exact: true }).click();
      await page.locator('[aria-label*="switch to read-only mode"]').waitFor({ state: "visible", timeout: 5_000 });
    };

    return {
      url: uiOrigin,
      server,
      browser,
      context,
      page,
      pageErrors,
      apiRequests,
      setApiHook(fn) {
        apiHook = fn;
      },
      clearApiHooks() {
        apiHook = null;
      },
      resetApiRequests() {
        apiRequests.length = 0;
      },
      gotoApp,
      unlockEditor,
      close,
    };
  } catch (err) {
    try {
      await browser?.close();
    } catch {
      // ignore
    }
    await closeHttpServer(staticAndProxyServer);
    if (server) {
      await server.stop().catch(() => {});
    }
    throw err;
  }
}
