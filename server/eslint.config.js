import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";
import erd from "./eslint-rules.js";

const TESTS = ["**/*.test.ts", "**/__tests__/**"];
const laws = Object.fromEntries(Object.keys(erd.rules).map((name) => [`erd/${name}`, "error"]));

// eslint-suppressions.json lists what is not right yet. Repair a new finding instead of adding it there.
export default defineConfig([
  globalIgnores(["dist"]),
  {
    files: ["**/*.{js,mjs}"],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["**/*.ts"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: { globals: globals.node, parserOptions: { projectService: true } },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          allowForKnownSafeCalls: [
            { from: "package", package: "node:test", name: ["test", "it", "describe"] },
            // Waited for by the app, which reports what goes wrong when it starts.
            { from: "package", package: "fastify", name: "register" },
          ],
        },
      ],
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/only-throw-error": "error",
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: TESTS,
    plugins: { erd },
    rules: {
      ...laws,
      // A value of an unknown type comes from a request, an answer or a file. Check it before you use it.
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-base-to-string": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/prefer-promise-reject-errors": "error",
      "@typescript-eslint/require-array-sort-compare": "error",
    },
  },
  {
    files: ["src/index.ts"],
    rules: { "erd/no-setting-elsewhere": "off" },
  },
  {
    // It takes steps of any shape and checks each number before it uses it.
    files: ["src/project-change.ts"],
    rules: {
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
    },
  },
  {
    files: ["src/routes/oauth.ts"],
    rules: {
      // It asks only GitHub, at a fixed address without a password in it, and with a time limit.
      "erd/no-unbounded-body": "off",
      "erd/no-upstream-error-in-log": "off",
      // It compares two hashes, which are equally long unless the cookie was changed.
      "erd/no-length-check-of-secret": "off",
    },
  },
  {
    files: ["scripts/**/*.mjs"],
    plugins: { erd },
    rules: { "erd/no-once-for-signals": "error" },
  },
]);
