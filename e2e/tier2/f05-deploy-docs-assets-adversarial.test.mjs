import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  CLIENT_DIR,
  CLIENT_DIST_DIR,
  CLIENT_PUBLIC_DIR,
  DEPLOY_DIR,
  REPO_ROOT,
} from "../helpers/paths.mjs";
import { getTopLevelVersion, gte, readJson } from "../helpers/semver.mjs";

const nginxPath = join(DEPLOY_DIR, "nginx", "erd.conf");
const systemdPath = join(DEPLOY_DIR, "systemd", "erd-api.service");
const securityEnPath = join(REPO_ROOT, "SECURITY.md");
const securityKoPath = join(REPO_ROOT, "SECURITY.ko.md");
const indexHtmlPath = join(CLIENT_DIR, "index.html");
const clientLockPath = join(CLIENT_DIR, "package-lock.json");

function stripNginxComments(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, ""))
    .join("\n");
}

test("T2-F05-01: deploy/nginx/erd.conf has no Host-header open redirect, spoofable XFF, weak TLS, or unbalanced braces", () => {
  const conf = stripNginxComments(readFileSync(nginxPath, "utf8"));

  assert.doesNotMatch(conf, /return\s+301\s+https:\/\/\$host/, "Port-80 redirect must not interpolate $host");
  assert.doesNotMatch(conf, /\$proxy_add_x_forwarded_for/, "nginx must not forward spoofable $proxy_add_x_forwarded_for");

  for (const weak of [/\bTLSv1(?:\.0)?(?=\s|;|$)/, /\bTLSv1\.1(?=\s|;|$)/, /\bSSLv3\b/, /\bRC4\b/, /\b3DES\b/, /\bMD5\b/, /\baNULL\b/, /\beNULL\b/, /\bEXPORT\b/]) {
    assert.doesNotMatch(conf, weak, `Weak TLS/cipher token ${weak} forbidden in deploy/nginx/erd.conf`);
  }

  let depth = 0;
  for (const ch of conf) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    assert.ok(depth >= 0, "Unbalanced closing brace in deploy/nginx/erd.conf");
  }
  assert.equal(depth, 0, "Unbalanced braces in deploy/nginx/erd.conf");
});

test("T2-F05-02: deploy/nginx/erd.conf retains defense-in-depth browser headers and body limit", () => {
  const conf = stripNginxComments(readFileSync(nginxPath, "utf8"));

  assert.match(conf, /Strict-Transport-Security\s+"[^"]*max-age=\d+[^"]*"\s+always\s*;/);
  assert.match(conf, /Content-Security-Policy\s+"[^"]*default-src 'self'[^"]*"\s+always\s*;/);
  assert.match(conf, /Content-Security-Policy\s+"[^"]*script-src 'self'[^"]*"\s+always\s*;/);
  assert.doesNotMatch(conf, /script-src[^;]*'unsafe-eval'/);
  assert.doesNotMatch(conf, /script-src[^;]*'unsafe-inline'/);
  assert.match(conf, /object-src 'none'/);
  assert.match(conf, /frame-ancestors 'none'/);
  assert.match(conf, /X-Content-Type-Options\s+"nosniff"\s+always\s*;/);
  assert.match(conf, /X-Frame-Options\s+"DENY"\s+always\s*;/);
  assert.match(conf, /client_max_body_size\s+8m\s*;/);
  // Only saving a project may send more. It has to fit the 16 MB schema limit of the server.
  // Without a slash at the end: nginx would redirect the project list, /api/projects, to /api/projects/.
  const projects = conf.match(/location\s+\/api\/projects\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(projects, /client_max_body_size\s+18m\s*;/);
  assert.match(projects, /proxy_pass\s+http:\/\/127\.0\.0\.1:3001\s*;/, "A nested location does not inherit proxy_pass");
  assert.equal(conf.match(/client_max_body_size/g).length, 2);
  // The address can name 1,000 hidden tables. nginx refuses more than 8 KB by default.
  assert.match(conf, /large_client_header_buffers\s+4\s+64k\s*;/);
});

test("T2-F05-03: deploy/systemd/erd-api.service avoids ProtectSystem=full, User=root, MemoryDenyWriteExecute=true, and inline secrets", () => {
  const unit = readFileSync(systemdPath, "utf8");
  const activeLines = unit
    .split(/\r?\n/)
    .filter((l) => !/^\s*[#;]/.test(l))
    .join("\n");

  assert.doesNotMatch(activeLines, /^ProtectSystem=full$/m, "Must upgrade ProtectSystem=full to ProtectSystem=strict");
  assert.doesNotMatch(activeLines, /^User=root$/m, "Service must never run as root");
  assert.doesNotMatch(
    activeLines,
    /^MemoryDenyWriteExecute=true$/m,
    "MemoryDenyWriteExecute=true crashes Node.js V8 JIT and MUST NOT be set",
  );
  assert.doesNotMatch(
    activeLines,
    /^Environment=.*(?:EDIT_PASSWORD|ADMIN_PASSWORD|LITELLM_API_KEY|GITHUB_OAUTH_CLIENT_SECRET)=/m,
    "Secrets must not be inlined in Environment=",
  );
  assert.match(activeLines, /^EnvironmentFile=\/etc\/erd\/erd-api\.env$/m);
});

test("T2-F05-04: SECURITY.md and SECURITY.ko.md cite accurate non-vulnerable versions with EN/KO parity", () => {
  const en = readFileSync(securityEnPath, "utf8");
  const ko = readFileSync(securityKoPath, "utf8");
  const lockVite = getTopLevelVersion(readJson(clientLockPath), "vite");

  for (const [label, text] of [["SECURITY.md", en], ["SECURITY.ko.md", ko]]) {
    assert.doesNotMatch(text, /\bVite\s+7\.3\.[0-7]\b/i, `${label} cites vulnerable Vite < 7.3.8`);
    const viteVersions = [...text.matchAll(/\bVite\s+(\d+\.\d+\.\d+)\b/gi)].map((m) => m[1]);
    for (const v of viteVersions) {
      assert.ok(gte(v, "7.3.8"), `${label} cites Vite ${v} (< 7.3.8)`);
      if (lockVite) {
        assert.ok(gte(lockVite, v), `${label} claims Vite ${v} newer than lockfile ${lockVite}`);
      }
    }
  }

  const enVites = [...en.matchAll(/\bVite\s+(\d+\.\d+\.\d+)\b/gi)].map((m) => m[1]);
  const koVites = [...ko.matchAll(/\bVite\s+(\d+\.\d+\.\d+)\b/gi)].map((m) => m[1]);
  assert.deepEqual(enVites, koVites, "Cited Vite versions in SECURITY.md and SECURITY.ko.md must match");
});

test("T2-F05-05: SVG favicon asset contains zero active content or XSS vectors", () => {
  const html = readFileSync(indexHtmlPath, "utf8");
  const linkMatch = html.match(/<link\b[^>]*rel=["']icon["'][^>]*href=["']([^"']+)["'][^>]*>/i)
    ?? html.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']icon["'][^>]*>/i);
  assert.ok(linkMatch, "client/index.html must declare an icon link");
  const href = linkMatch[1];
  const assetPath = join(CLIENT_PUBLIC_DIR, href.replace(/^\/+/, ""));
  assert.ok(existsSync(assetPath), `Favicon SVG missing at ${assetPath}`);

  const svg = readFileSync(assetPath, "utf8");
  assert.doesNotMatch(svg, /<script\b/i, "SVG favicon must not contain <script>");
  assert.doesNotMatch(svg, /javascript:/i, "SVG favicon must not contain javascript: URIs");
  assert.doesNotMatch(svg, /\bon[a-z]+\s*=/i, "SVG favicon must not contain inline event handlers");
  assert.doesNotMatch(svg, /<foreignObject\b/i, "SVG favicon must not contain <foreignObject>");
  assert.doesNotMatch(svg, /<iframe\b/i, "SVG favicon must not contain <iframe>");
  assert.doesNotMatch(svg, /\b(?:xlink:)?href=["']https?:\/\//i, "SVG favicon must not reference external URLs");
});

test("T2-F05-06: client/index.html asset hygiene and optional built client/dist favicon verification", () => {
  const html = readFileSync(indexHtmlPath, "utf8");
  assert.ok(!html.includes("/vite.svg"), "client/index.html must have zero /vite.svg references");
  assert.match(html, /<html\b[^>]*lang=["']en["']/i);
  assert.match(html, /charset=["']UTF-8["']/i);
  assert.match(html, /name=["']viewport["']/i);
  assert.match(html, /src=["']\/src\/main\.tsx["']/i);

  const distIndex = join(CLIENT_DIST_DIR, "index.html");
  if (existsSync(distIndex)) {
    const distHtml = readFileSync(distIndex, "utf8");
    assert.ok(!distHtml.includes("/vite.svg"), "Built client/dist/index.html must not reference /vite.svg");
    const m = distHtml.match(/<link\b[^>]*rel=["']icon["'][^>]*href=["']([^"']+)["']/i)
      ?? distHtml.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']icon["']/i);
    assert.ok(m, "Built client/dist/index.html must link favicon");
    const distAsset = join(CLIENT_DIST_DIR, m[1].replace(/^\/+/, ""));
    assert.ok(existsSync(distAsset), `Built favicon asset missing at ${distAsset}`);
  }
});
