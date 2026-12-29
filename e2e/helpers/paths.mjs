import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const HELPERS_DIR = HERE;
export const E2E_DIR = resolve(HERE, "..");
export const REPO_ROOT = resolve(E2E_DIR, "..");
export const CLIENT_DIR = join(REPO_ROOT, "client");
export const CLIENT_SRC_DIR = join(CLIENT_DIR, "src");
export const CLIENT_DIST_DIR = join(CLIENT_DIR, "dist");
export const CLIENT_PUBLIC_DIR = join(CLIENT_DIR, "public");
export const SERVER_DIR = join(REPO_ROOT, "server");
export const SERVER_SRC_DIR = join(SERVER_DIR, "src");
export const SERVER_DIST_DIR = join(SERVER_DIR, "dist");
export const SERVER_SCRIPTS_DIR = join(SERVER_DIR, "scripts");
export const MCP_DIST_DIR = join(REPO_ROOT, "mcp", "dist");
export const DEPLOY_DIR = join(REPO_ROOT, "deploy");
export const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");

export function clientSrc(...parts) {
  return join(CLIENT_SRC_DIR, ...parts);
}

export function serverSrc(...parts) {
  return join(SERVER_SRC_DIR, ...parts);
}
