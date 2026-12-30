import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["**/*.guard.ts"], setupFiles: ["./lib/browser.ts"], testTimeout: 120_000, hookTimeout: 60_000 },
});
