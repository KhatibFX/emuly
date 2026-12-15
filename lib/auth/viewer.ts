import "server-only";
import { cookies, headers } from "next/headers";
import { asyncDb } from "../data/async-db.ts";
import { findAgentKey } from "../data/agents.ts";
import { cookieName } from "./auth-cookies";
import { browserAgentKey } from "./browser-agent.ts";
import { getSession } from "./session";
import { agentViewer, type Viewer } from "./viewer-store.ts";

/** The viewer of the live phone page. The same order as getUser: the session first, then the agent cookie. */
export async function getViewer(): Promise<Viewer | null> {
  const session = await getSession();
  if (session) return session;
  const key = browserAgentKey((await cookies()).get(cookieName("agent"))?.value, await headers());
  const identity = key ? await findAgentKey(asyncDb(), key) : null;
  return identity ? agentViewer(identity) : null;
}
