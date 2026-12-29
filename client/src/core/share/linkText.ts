/** The names that the server accepts for a project (server/src/routes/projects.ts). */
export const PROJECT_NAME_RE = /^[\w가-힣 .,_\-()[\]]{1,120}$/u;
const TABLE_NAME_RE = /^[\w가-힣.$-]{1,120}$/u;
const MAX_SHOWN_LENGTH = 40;

/**
 * Whoever sent a link wrote the names in it, so they are shown only if they can
 * be names, and only as much of them as it takes to recognise one.
 */
function shorten(name: string): string {
  return name.length > MAX_SHOWN_LENGTH ? `${name.slice(0, MAX_SHOWN_LENGTH)}…` : name;
}

export function projectNameFromLink(text: string): string | null {
  return PROJECT_NAME_RE.test(text) ? shorten(text) : null;
}

export function tableNameFromLink(text: string): string | null {
  return TABLE_NAME_RE.test(text) ? shorten(text) : null;
}
