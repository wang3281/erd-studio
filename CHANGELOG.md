# Changelog

All notable changes will be documented in this file. The project follows Semantic Versioning once stable API guarantees are introduced.

## Unreleased

### Added

- A domain explorer: filter the diagram by business domain, show or hide single tables, and set a table's domain by hand.
- Focus on a table: its parents, children and relations stay bright with flowing lines while everything else is dimmed. Depth 1–3.
- Shortest join path between two tables with `Shift`+click or from the detail panel.
- A detail panel with column information, relations to jump along, and a SELECT template to copy.
- Shareable views. The address bar follows the current focus, filter and camera, and a link with `?project=` opens the saved project. Private projects ask for the password first.
- Presence: avatars of the people who have the same project open, over a new in-memory `POST /api/presence/:name` endpoint. An invite link and a display name.
- Minimap, zoom buttons, pinch to zoom on touch screens, three detail levels that follow the zoom, and crow's foot as an option.
- Search also matches logical names and comments.
- A seven-table e-commerce sample on the empty canvas, which can be linked to with `?sample=ecommerce`.

### Changed

- The app opens in a dark theme built on new color tokens, no longer follows the system setting, and remembers the theme you choose. Exports follow the same colors.
- Table editing moved to the 편집 tab of the detail panel. The toolbar became a second row that viewers do not see by default.
- Relations are drawn from parent to child with `1 : N`, `1 : 1` and `N : M` badges.
- Auto layout and Replace imports arrange tables in one group per domain.
- The canvas can zoom out to 10%.
- Every browser tab keeps its own backup of unsaved work, so two tabs no longer overwrite each other's. The ten newest are kept and offered one after another. Restoring one, or opening a project, keeps the unsaved work that was on the canvas.
- Pretendard and JetBrains Mono (SIL OFL 1.1) are bundled with the client.
- Imports are limited to 1,000 tables, 500 columns per table, 20,000 columns and 5,000 relations, and JSON files to 5 MB. Larger projects and unsaved work that are already there still open.
- The SQL export says how many default values it left out because they could not be checked for safety, such as `timezone('utc', now())`.
- The server does not start while a password is still the `[SET_LOCALLY]` of `.env.example`, or on a Node.js version that it cannot run on.

### Fixed

- Smart Merge keeps every table when several on the canvas have the same name, for example `auth.users` and `shop.users`. It used to drop all but the first, without saying so, on any import.
- Smart Merge no longer mixes up two columns of one table that have the same name, or no name yet, or where a new column takes the old name of a renamed one. Both columns got one id, and the project could not be opened again after saving.
- Relations follow a column that `CHANGE COLUMN` renames, also when it is part of a foreign key.
- PNG export no longer cuts off relation lines that run outside the tables.
- Edits made less than a second before a reload are no longer lost.
- Closing a dialog returns the keyboard focus to where it was.
- Pressing Enter to finish a Korean, Japanese or Chinese word in a dialog no longer submits it as well.
- Adding a table moves the canvas to it, and importing a JSON file fits the diagram into view.
- While a relation is being added, the first column you pick is marked.
- Moving through search results with the arrow keys keeps the current one in view.

## 0.1.0-alpha.2 — 2026-11-01

### Added

- Back up changes that have not been saved to the server in the browser's IndexedDB, and offer to restore or discard them on the next visit. The backup is cleared after a successful server save. (#33)
- Korean translations of the README, contributing guide, code of conduct, security policy, and release guide. (#9)

### Fixed

- The lock toggle's accessible name now includes its visible status (Read only, Editing, Admin), fixing an axe label/content mismatch. (#28)

### Security

- Refreshed the transitive client `zod` to 4.6.7 for the High-severity GHSA-mrhx-c7xc-m3w5, and pinned a temporary `minimatch` 11.0.1 override for GHSA-g3hv-75wg-m249. (#28)
- Updated server `fast-uri` (3.1.9 and 4.2.3) and `ip-address` (10.7.5) for moderate advisories. (#31, #32)
- Cleared other dependency audit blockers and patched `source-map-js`. (#20, #24)

### Changed

- The offline status bar now reads `Local draft — kept in this browser` when browser storage is available. (#33)
- Updated client and server dependency groups, including React 19.3.1, Playwright 1.64.1, ESLint 10.13, Vitest 4.1.12, and `@openai/codex-sdk` 0.163.0.

## 0.1.0-alpha.1 — 2026-08-27

### Security

- Patched the High-severity transitive vulnerabilities in `brace-expansion`, `nanoid`, and `fast-uri`.
- Preserved High/Critical dependency audits, Gitleaks, and CodeQL as required release gates.

### Changed

- Updated the server dependency group, including Fastify and the OpenAI Codex SDK.
- Updated the client dependency group, including React, Playwright, axe-core, ESLint, and Vitest.

## 0.1.0-alpha.0 — 2026-08-01

### Added

- DDL import, visual ERD editing, Smart Merge, and PostgreSQL/MySQL/DBML/Mermaid/PNG/JSON export.
- Cookie-based editor/admin sessions with private project reads by default.
- Large-diagram entity navigator, semantic overview rendering, and property-panel column search.
- Optional Fastify/SQLite collaboration server, GitHub OAuth AI access, and loopback-only Codex provider.

### Security

- Removed reusable password bearer tokens and client-side editor token storage.
- Added same-origin enforcement for state-changing API requests and secure production cookie requirements.
- Store only a SHA-256 OAuth flow verifier in the browser cookie and rate-limit OAuth start/callback requests per app instance.
- Escape repeated DBML identifier/note delimiters and relation-preview separators before rendering generated output.
- Added High/Critical dependency audit gates and security scanning workflows.
