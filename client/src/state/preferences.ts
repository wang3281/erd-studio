import type { Theme } from "../canvas/constants";
import type { SQLDialect } from "../core/generator/ddl";

const THEME_KEY = "erd-tool:theme";
const DISPLAY_NAME_KEY = "erd-tool:display-name";
const EDIT_TOOLS_KEY = "erd-tool:edit-tools";
const SIDEBAR_KEY = "erd-tool:sidebar";
const SELECT_DIALECT_KEY = "erd-tool:select-dialect";

export const MAX_DISPLAY_NAME_LENGTH = 24;

// Storage can be missing or blocked (privacy modes, sandboxed frames), so every
// preference falls back to its default instead of failing.
function read(key: string): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // The preference lasts for this session only.
  }
}

export function loadThemePreference(): Theme | null {
  const theme = read(THEME_KEY);
  return theme === "light" || theme === "dark" ? theme : null;
}

export function saveThemePreference(theme: Theme): void {
  write(THEME_KEY, theme);
}

function readFlag(key: string): boolean | null {
  const value = read(key);
  return value === "1" ? true : value === "0" ? false : null;
}

/** Whether the row of editing tools is open. Null follows the editing permission. */
export function loadEditToolsPreference(): boolean | null {
  return readFlag(EDIT_TOOLS_KEY);
}

export function saveEditToolsPreference(open: boolean): void {
  write(EDIT_TOOLS_KEY, open ? "1" : "0");
}

export function loadSidebarPreference(): boolean | null {
  return readFlag(SIDEBAR_KEY);
}

export function saveSidebarPreference(open: boolean): void {
  write(SIDEBAR_KEY, open ? "1" : "0");
}

/** The database that copied SELECT queries are written for. */
export function loadSelectDialect(): SQLDialect {
  return read(SELECT_DIALECT_KEY) === "mysql" ? "mysql" : "postgresql";
}

export function saveSelectDialect(dialect: SQLDialect): void {
  write(SELECT_DIALECT_KEY, dialect);
}

/** Name shown to teammates next to this browser's avatar. */
export function loadDisplayName(): string {
  return (read(DISPLAY_NAME_KEY) ?? "").slice(0, MAX_DISPLAY_NAME_LENGTH);
}

export function saveDisplayName(name: string): void {
  write(DISPLAY_NAME_KEY, name.trim().slice(0, MAX_DISPLAY_NAME_LENGTH) || null);
}
