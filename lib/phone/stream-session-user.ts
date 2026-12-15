import type { Viewer } from "../auth/viewer-store.ts";

/**
 * The video is for the signed-in browser, so one session read gives both the user and the session.
 * readSession and findAgentKey already refuse a blocked user, and an expired session or key.
 */
export function streamSessionUser(getSession: () => Promise<Viewer | null | undefined>) {
  return async () => {
    const session = await getSession();
    return session ? { id: session.userId, sessionId: session.id } : null;
  };
}
