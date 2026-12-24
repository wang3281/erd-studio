import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLIENT_DIR, CLIENT_PUBLIC_DIR, DEPLOY_DIR, REPO_ROOT } from "../helpers/paths.mjs";

const nginxPath = join(DEPLOY_DIR, "nginx", "erd.conf");
const systemdPath = join(DEPLOY_DIR, "systemd", "erd-api.service");
const securityEnPath = join(REPO_ROOT, "SECURITY.md");
const securityKoPath = join(REPO_ROOT, "SECURITY.ko.md");
const indexHtmlPath = join(CLIENT_DIR, "index.html");

function stripNginxComments(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, ""))
    .join("\n");
}

test("T1-F05-01: deploy/nginx/erd.conf hardens port-80 redirect and TLS settings", () => {
  const conf = stripNginxComments(readFileSync(nginxPath, "utf8"));

  assert.match(
    conf,
    /return\s+301\s+https:\/\/ERD_DOMAIN\$request_uri\s*;/,
    "Port-80 redirect must pin target host to https://ERD_DOMAIN$request_uri; (not $host)",
  );
  assert.match(conf, /\bserver_tokens\s+off\s*;/, "nginx config must set server_tokens off;");
  assert.match(conf, /\bssl_protocols\s+TLSv1\.2\s+TLSv1\.3\s*;/, "nginx config must enforce TLSv1.2 TLSv1.3");
  assert.match(conf, /\bssl_session_tickets\s+off\s*;/, "nginx config must set ssl_session_tickets off;");
  assert.match(conf, /\bssl_ciphers\s+[^;]+;/, "nginx config must configure modern ssl_ciphers");
});

test("T1-F05-02: deploy/nginx/erd.conf hardens /api/ reverse-proxy headers", () => {
  const conf = stripNginxComments(readFileSync(nginxPath, "utf8"));
  const apiLocMatch = conf.match(/location\s+\/api\/\s*\{([\s\S]*?)\}/);
  assert.ok(apiLocMatch, "location /api/ block must exist in deploy/nginx/erd.conf");
  const apiBlock = apiLocMatch[1];

  assert.match(apiBlock, /proxy_pass\s+http:\/\/127\.0\.0\.1:3001\s*;/);
  assert.match(
    apiBlock,
    /proxy_set_header\s+X-Forwarded-Host\s+""\s*;/,
    'location /api/ must clear spoofable X-Forwarded-Host via proxy_set_header X-Forwarded-Host "";',
  );
  assert.match(
    apiBlock,
    /proxy_set_header\s+X-Forwarded-For\s+\$remote_addr\s*;/,
    "location /api/ must overwrite X-Forwarded-For with $remote_addr",
  );
  assert.match(
    apiBlock,
    /proxy_set_header\s+X-Forwarded-Proto\s+\$scheme\s*;/,
    "location /api/ must set X-Forwarded-Proto $scheme",
  );
});

test("T1-F05-03: deploy/systemd/erd-api.service enforces strict filesystem, umask, and kernel sandboxing", () => {
  const unit = readFileSync(systemdPath, "utf8");

  const requiredDirectives = [
    /^User=erd$/m,
    /^Group=erd$/m,
    /^UMask=0077$/m,
    /^ProtectSystem=strict$/m,
    /^NoNewPrivileges=true$/m,
    /^ProtectHome=true$/m,
    /^PrivateTmp=true$/m,
    /^ReadWritePaths=\/var\/lib\/erd\b/m,
  ];
  for (const re of requiredDirectives) {
    assert.match(unit, re, `Missing required systemd hardening directive matching ${re}`);
  }

  // Require >= 3 additional kernel/device/capability/syscall sandboxing directives
  const extraSandbox = [
    /^PrivateDevices=true$/m,
    /^ProtectKernelTunables=true$/m,
    /^ProtectKernelModules=true$/m,
    /^ProtectControlGroups=true$/m,
    /^ProtectKernelLogs=true$/m,
    /^ProtectClock=true$/m,
    /^LockPersonality=true$/m,
    /^RestrictRealtime=true$/m,
    /^RestrictSUIDSGID=true$/m,
    /^RestrictNamespaces=true$/m,
    /^CapabilityBoundingSet=$/m,
    /^AmbientCapabilities=$/m,
    /^SystemCallArchitectures=native$/m,
  ];
  const matched = extraSandbox.filter((re) => re.test(unit));
  assert.ok(
    matched.length >= 3,
    `Expected >= 3 additional systemd sandboxing directives, found ${matched.length}`,
  );
});

test("T1-F05-04: deploy/systemd/erd-api.service secret comment enumerates all runtime secrets with 0600 guidance", () => {
  const unit = readFileSync(systemdPath, "utf8");
  const envFileIdx = unit.indexOf("EnvironmentFile=/etc/erd/erd-api.env");
  assert.ok(envFileIdx !== -1, "EnvironmentFile=/etc/erd/erd-api.env must exist");

  const commentLines = unit
    .split(/\r?\n/)
    .filter((line) => /^\s*#/.test(line))
    .join("\n");

  for (const secretName of [
    "0600",
    "EDIT_PASSWORD",
    "ADMIN_PASSWORD",
    "LITELLM_API_KEY",
    "GITHUB_OAUTH_CLIENT_SECRET",
  ]) {
    assert.ok(
      commentLines.includes(secretName),
      `systemd unit comments should document ${secretName} secret storage guidance`,
    );
  }
});

test("T1-F05-05: SECURITY.md and SECURITY.ko.md remove stale Vite 7.3.6 reference while keeping core sections", () => {
  const en = readFileSync(securityEnPath, "utf8");
  const ko = readFileSync(securityKoPath, "utf8");

  assert.ok(!en.includes("7.3.6"), "SECURITY.md must not retain stale vulnerable Vite 7.3.6 reference");
  assert.ok(!ko.includes("7.3.6"), "SECURITY.ko.md must not retain stale vulnerable Vite 7.3.6 reference");

  assert.match(en, /Supported Versions/i);
  assert.match(en, /Reporting/i);
  assert.match(en, /Security Defaults/i);
  assert.match(en, /Known Alpha Limitations/i);

  assert.match(ko, /지원 버전/);
  assert.match(ko, /취약점/);
  assert.match(ko, /보안 기본값/);
});

test("T1-F05-06: client/index.html links a real valid SVG favicon asset under client/public/", () => {
  const html = readFileSync(indexHtmlPath, "utf8");
  const linkMatch = html.match(/<link\b[^>]*rel=["']icon["'][^>]*>/i);
  assert.ok(linkMatch, "client/index.html must include a <link rel=\"icon\"> tag");

  const hrefMatch = linkMatch[0].match(/href=["']([^"']+)["']/i);
  assert.ok(hrefMatch, "Favicon <link> tag must have an href attribute");
  const href = hrefMatch[1];

  assert.notEqual(href, "/vite.svg", "client/index.html must replace broken /vite.svg reference");
  assert.ok(href.startsWith("/") && href.endsWith(".svg"), `Expected local .svg favicon href, got "${href}"`);

  const assetPath = join(CLIENT_PUBLIC_DIR, href.replace(/^\/+/, ""));
  assert.ok(existsSync(assetPath), `Referenced favicon asset must exist at ${assetPath}`);

  const svg = readFileSync(assetPath, "utf8").trim();
  assert.ok(svg.length > 0, "Favicon SVG must be non-empty");
  assert.match(svg, /<svg\b/i, "Favicon must contain <svg> root element");
  assert.match(svg, /xmlns=["']http:\/\/www\.w3\.org\/2000\/svg["']/i, "Favicon must declare SVG XML namespace");
  assert.match(svg, /\bviewBox=["'][^"']+["']/i, "Favicon must define viewBox");
  assert.match(svg, /<\/svg>\s*$/i, "Favicon must close </svg>");
});
