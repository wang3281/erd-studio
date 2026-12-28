import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

// The cache of `npm run lint` keeps the result of a file until the file or this config changes. It
// misses plugin updates, because not every plugin states its version. npm rewrites this file for them.
// Type-aware rules look at other files too: lint without the cache before you add one.
const installedPackages = createHash('sha256')
  .update(readFileSync(new URL('node_modules/.package-lock.json', import.meta.url)))
  .digest('hex')

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    settings: { installedPackages },
  },
])
