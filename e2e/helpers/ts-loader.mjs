import { registerHooks } from "node:module";
import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let installed = false;

/**
 * Installs synchronous module resolution hooks for Node 22+ native TS stripping.
 * Supports:
 *  1. Server NodeNext-style relative ".js" -> ".ts" resolution
 *  2. Client bundler-style extensionless relative imports -> ".ts" or "/index.ts"
 */
export function installTsHooks() {
  if (installed) return;
  installed = true;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith("file:")
      ) {
        const parentDir = dirname(fileURLToPath(context.parentURL));
        const base = resolve(parentDir, specifier);

        // 1. Server NodeNext style: "./db.js" -> "./db.ts" when .js does not exist
        if (specifier.endsWith(".js") && !existsSync(base)) {
          const tsPath = base.slice(0, -3) + ".ts";
          if (existsSync(tsPath) && statSync(tsPath).isFile()) {
            return { url: pathToFileURL(tsPath).href, shortCircuit: true };
          }
        }

        // 2. Client bundler style: "./types" -> "./types.ts" or "./types/index.ts"
        let isDir = false;
        const exists = existsSync(base);
        if (exists) {
          try {
            isDir = statSync(base).isDirectory();
          } catch {
            isDir = false;
          }
        }
        if (!exists || isDir) {
          for (const candidate of [base + ".ts", resolve(base, "index.ts")]) {
            if (existsSync(candidate) && statSync(candidate).isFile()) {
              return { url: pathToFileURL(candidate).href, shortCircuit: true };
            }
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

installTsHooks();
