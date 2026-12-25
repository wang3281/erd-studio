export interface PresenceMember {
  id: string;
  name: string | null;
  role: "editor" | "viewer";
  self: boolean;
}

const CLIENT_ID_KEY = "erd-tool:presence-id";

/** Random per tab, so it says nothing about the person. Kept across reloads to avoid ghosts. */
export function getPresenceClientId(): string {
  try {
    const stored = window.sessionStorage.getItem(CLIENT_ID_KEY);
    if (stored && /^[A-Za-z0-9_-]{16,64}$/.test(stored)) return stored;
  } catch {
    // Fall through to an id for this page load.
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const id = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  try {
    window.sessionStorage.setItem(CLIENT_ID_KEY, id);
  } catch {
    // Not persisted; the previous entry expires on the server.
  }
  return id;
}

function readMembers(value: unknown): PresenceMember[] {
  const members = (value as { members?: unknown } | null)?.members;
  if (!Array.isArray(members)) return [];
  return members.flatMap((member: Partial<Record<keyof PresenceMember, unknown>> | null) =>
    member && typeof member.id === "string"
      ? [{
          id: member.id,
          name: typeof member.name === "string" ? member.name : null,
          role: member.role === "editor" ? "editor" as const : "viewer" as const,
          self: member.self === true,
        }]
      : []);
}

/** Announce this browser and get everyone viewing the project. Null when presence is unavailable. */
export async function sendPresence(
  project: string,
  body: { clientId: string; name?: string; leave?: boolean },
): Promise<PresenceMember[] | null> {
  try {
    const res = await fetch(`/api/presence/${encodeURIComponent(project)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body),
      // Lets the goodbye finish after the page is gone.
      keepalive: body.leave === true,
    });
    return res.ok ? readMembers(await res.json()) : null;
  } catch {
    return null;
  }
}
