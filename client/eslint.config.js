import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'
import erd from './eslint-rules.js'

// The cache of `npm run lint` keeps the result of a file until the file or its part of this config
// changes. It misses what else a result depends on, so this puts hashes of that into the config:
// - for all files: the rules in eslint-rules.js, the settings of TypeScript, and the installed plugins,
//   because not every plugin states its version. npm rewrites its lock file for them.
// - for each file: the files that it imports, directly or through others, because its types come from there.
const here = import.meta.dirname
const textOf = new Map(['src', 'e2e'].flatMap((folder) =>
  readdirSync(join(here, folder), { recursive: true })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => [join(here, folder, name), readFileSync(join(here, folder, name), 'utf8')])))
const forAllFiles = hash(['eslint-rules.js', 'tsconfig.app.json', 'tsconfig.lint.json', 'tsconfig.node.json', 'tsconfig.e2e.json', 'src/env.d.ts', 'node_modules/.package-lock.json']
  .map((name) => readFileSync(join(here, name), 'utf8')))

function hash(texts) {
  return createHash('sha256').update(JSON.stringify(texts)).digest('hex')
}

function addImports(file, found) {
  if (found.has(file)) return found
  found.add(file)
  for (const [, , path] of textOf.get(file).matchAll(/\b(from|import)\b[\s(]*["'](\.[^"']+)["']/g)) {
    const target = ['', '.ts', '.tsx', '/index.ts'].map((end) => join(dirname(file), path) + end).find((name) => textOf.has(name))
    if (target) addImports(target, found)
  }
  return found
}

const importsOfEachFile = [...textOf.keys()].map((file) => ({
  files: [relative(here, file)],
  settings: { imports: hash([...addImports(file, new Set())].sort().map((name) => textOf.get(name))) },
}))

const TESTS = ['**/__tests__/**', '**/*.test.{ts,tsx}']
const laws = Object.fromEntries(Object.keys(erd.rules).map((name) => [`erd/${name}`, 'error']))

// eslint-suppressions.json lists what is not right yet. Repair a new finding instead of adding it there.
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    settings: { forAllFiles },
  },
  ...importsOfEachFile,
  {
    // The rules of React are slow, so the folders without React are left out. The next block keeps them so.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/{core,canvas}/**'],
    extends: [reactHooks.configs.flat.recommended, reactRefresh.configs.vite],
  },
  {
    files: ['src/{core,canvas}/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { name: 'react', message: 'Keep hooks and components out of this folder. A worker runs parts of it, and the rules of hooks do not look here.' }],
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: { parserOptions: { project: './tsconfig.lint.json', tsconfigRootDir: here } },
  },
  {
    files: ['e2e/**/*.ts', 'playwright.config.ts'],
    languageOptions: { parserOptions: { project: './tsconfig.e2e.json', tsconfigRootDir: here } },
  },
  {
    files: ['{src,e2e}/**/*.{ts,tsx}'],
    rules: {
      // A promise that nobody waits for hides its error, and a browser test goes on too early.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: TESTS,
    plugins: { erd },
    rules: {
      ...laws,
      '@typescript-eslint/prefer-promise-reject-errors': 'error',
      '@typescript-eslint/require-array-sort-compare': 'error',
      // Finds a value that can be missing and would show up as "undefined" in SQL or in a message.
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  {
    // Scripts have no limit yet when these folders see them, and their words come in any case.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/core/{parser,merge,model}/**'],
    rules: { 'erd/no-search-by-name': 'off', 'erd/sql-words-in-any-case': 'off' },
  },
  {
    // Elsewhere a guess is drawn or stored as what it is.
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/core/generator/**'],
    rules: { 'erd/no-guess-as-fact': 'off' },
  },
  {
    // The lists in here are short: the drafts of one browser, 500 columns, or 2,000 tables.
    files: ['src/core/generator/**/*.ts', 'src/core/storage/draft.ts', 'src/diagram/camera.ts'],
    rules: { 'erd/no-list-as-arguments': 'off' },
  },
  {
    // Code that works on its own data only. Elsewhere the types of the browser promise objects that
    // old browsers and plain http pages do not have, and a check for them would count as useless.
    files: ['src/core/{ai,generator,layout,merge,model,parser}/**/*.ts', 'src/{canvas,diagram}/**/*.ts'],
    // The tokenizer keeps its state in variables that inner functions change, which this rule does not see.
    ignores: [...TESTS, 'src/core/parser/tokenizer.ts', 'src/canvas/measure.ts'],
    rules: { '@typescript-eslint/no-unnecessary-condition': ['error', { allowConstantLoopConditions: true }] },
  },
  {
    // ModalFrame keeps the keys of a composition away from the list of tables.
    files: ['src/components/EntityNavigator.tsx'],
    rules: { 'erd/enter-can-end-a-composition': 'off' },
  },
])
