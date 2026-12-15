import type { Session } from "./session-store.ts";
import type { AgentIdentity } from "../data/agents.ts";

/**
 * Who watches a live phone page: a browser session, or a browser signed in with a code
 * (/device/start), which holds an agent key. Streams and tickets keep only the viewer id and check it
 * again later, so a sign-out or a revoked key ends them. Session ids are base64url hashes, with no
 * colon, so an agent viewer id ("agent:<key id>") can never match a session.
 */
export type Viewer = Pick<Session, "id" | "userId">;
const AGENT_VIEWER = /^agent:([1-9]\d*)$/;

export function agentViewer(identity: Pick<AgentIdentity, "keyId" | "userId">): Viewer {
  return { id: `agent:${identity.keyId}`, userId: identity.userId };
}

/**
 * SQL parts that check a viewer id: read `table` AS s, match s.id to `id` and s.user_id to the user,
 * and add `valid`, which takes the current ISO time as its one argument.
 */
export function viewerSource(viewerId: string) {
  const keyId = AGENT_VIEWER.exec(viewerId)?.[1];
  return keyId
    ? { table: "agent_keys", id: Number(keyId), valid: "s.revoked_at IS NULL AND s.expires_at > ?" }
    : { table: "sessions", id: viewerId, valid: "s.expires_at > ?" };
}
