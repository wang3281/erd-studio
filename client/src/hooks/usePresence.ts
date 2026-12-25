import { useEffect, useState } from "react";
import { getPresenceClientId, sendPresence, type PresenceMember } from "../core/presence/index";

/** The server forgets a member after 45 seconds, so one lost heartbeat is harmless. */
export const PRESENCE_INTERVAL_MS = 15_000;

/**
 * Teammates viewing the same saved project. `project` is null for local drafts
 * and while the server is unreachable, and then nothing is sent.
 */
export function usePresence(project: string | null, displayName: string, session: unknown): PresenceMember[] {
  const [state, setState] = useState<{ project: string; members: PresenceMember[] } | null>(null);

  useEffect(() => {
    if (!project) return;
    const clientId = getPresenceClientId();
    let stopped = false;

    const beat = async () => {
      if (document.visibilityState === "hidden") return;
      const members = await sendPresence(project, { clientId, name: displayName || undefined });
      if (!stopped) setState({ project, members: members ?? [] });
    };
    const leave = () => void sendPresence(project, { clientId, leave: true });
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void beat();
    };

    void beat();
    const timer = window.setInterval(() => void beat(), PRESENCE_INTERVAL_MS);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", leave);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", leave);
    };
    // `session` restarts the heartbeat after unlocking or locking, which changes the role.
  }, [project, displayName, session]);

  // Leaving a project removes this browser from it right away.
  useEffect(() => {
    if (!project) return;
    return () => void sendPresence(project, { clientId: getPresenceClientId(), leave: true });
  }, [project]);

  return state && state.project === project ? state.members : [];
}
