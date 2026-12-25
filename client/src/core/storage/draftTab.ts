/**
 * Tells the drafts of closed tabs from those of tabs that are still open, and
 * remembers which draft this tab was writing before it was reloaded.
 *
 * Web Locks are missing on plain http. Every draft then counts as abandoned.
 */

const LOCK_PREFIX = "erd-studio:draft:";
const SESSION_KEY = "erd-studio:draft-key";
/** How long to wait for the page before a reload to let go of its draft. */
const RELEASE_TIMEOUT_MS = 1_000;

function getLocks(): LockManager | null {
  return typeof navigator === "undefined" ? null : navigator.locks ?? null;
}

/** Marks a draft as belonging to an open tab, until the returned function is called or the tab is gone. */
export function holdDraft(key: string): () => void {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  getLocks()?.request(LOCK_PREFIX + key, () => released).catch(() => undefined);
  return release;
}

/** The keys of drafts that open tabs are writing to. */
export async function getHeldDrafts(): Promise<Set<string>> {
  try {
    const { held = [] } = await getLocks()?.query() ?? {};
    return new Set(held.flatMap(({ name }) => name?.startsWith(LOCK_PREFIX) ? name.slice(LOCK_PREFIX.length) : []));
  } catch {
    return new Set();
  }
}

/** Resolves once no page holds the draft. A duplicated tab shares its key with the original, so the wait ends. */
export async function waitForDraftRelease(key: string): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RELEASE_TIMEOUT_MS);
  try {
    await getLocks()?.request(LOCK_PREFIX + key, { signal: controller.signal }, () => undefined);
  } catch {
    // Still open somewhere, or locks are not allowed here.
  } finally {
    clearTimeout(timer);
  }
}

/** The draft this tab wrote last. It survives a reload, and is not shared with other tabs. */
export function loadTabDraftKey(): string | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

export function saveTabDraftKey(key: string): void {
  try {
    window.sessionStorage.setItem(SESSION_KEY, key);
  } catch {
    // After a reload the draft is offered like any other.
  }
}
