import { getSessionGeneration, getSessionInfo, type SessionInfo } from "../auth/index";
import { parseSharedView } from "../share/viewUrl";

let session: Promise<SessionInfo> | undefined;
let project: { name: string; answer: Promise<Response>; sessionGeneration: number } | undefined;

/**
 * Sends the requests that every visit begins with, while most of the code is
 * still being downloaded. Keep what this module imports small. Each answer goes
 * to the first caller that asks for it, and later ones send their own request.
 */
export function sendStartupRequests(search: string): void {
  session = getSessionInfo();
  const { project: name } = parseSharedView(search);
  if (!name) return;
  const answer = fetch(`/api/projects/${encodeURIComponent(name)}`, { credentials: "same-origin" });
  answer.catch(() => {}); // for whoever takes it, which can be long after it failed
  project = { name, answer, sessionGeneration: getSessionGeneration() };
}

export function takeStartupSession(): Promise<SessionInfo> | undefined {
  const taken = session;
  session = undefined;
  return taken;
}

/** The answer for the project in the address bar. Not after an unlock, which may have made it readable. */
export function takeStartupProject(name: string): Promise<Response> | undefined {
  const taken = project;
  project = undefined;
  return taken?.name === name && taken.sessionGeneration === getSessionGeneration() ? taken.answer : undefined;
}
