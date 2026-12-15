import { NextResponse } from "next/server";
import { env } from "../../../lib/env";
import { waitUntil } from "@vercel/functions";
import { cookies } from "next/headers";
import { destroySession, getSession } from "../../../lib/auth/session";
import { cookieName, cookieOptions } from "../../../lib/auth/auth-cookies";
import { agentCookieShape } from "../../../lib/auth/browser-agent.ts";
import { agentViewer } from "../../../lib/auth/viewer-store.ts";
import { asyncDb } from "../../../lib/data/async-db";
import { findAgentKey, revokeAgentKey } from "../../../lib/data/agents";
import { revokeDirect } from "../../../lib/phone/phone-runner";
import { SELF_HOST } from "../../../lib/selfhost";

export async function POST(request: Request) {
  if (request.headers.get("origin") !== new URL(env.baseUrl).origin) {
    return new Response("Forbidden", { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  const session = await getSession();
  await destroySession();
  // A browser signed in at /device/start: revoke its agent key, so the cookie is useless if it was copied.
  const store = await cookies();
  const agentKey = store.get(cookieName("agent"))?.value;
  if (agentCookieShape(agentKey)) {
    const identity = await findAgentKey(asyncDb(), agentKey).catch(() => null);
    if (identity) {
      await revokeAgentKey(asyncDb(), identity.userId, identity.keyId).catch(() => false);
      // Only this browser's video: the user may be watching the same phone.
      waitUntil(revokeDirect(identity.userId, undefined, agentViewer(identity).id).catch(() => {}));
    }
    store.set(cookieName("agent"), "", cookieOptions(0));
  }
  // Close this user's direct streams. It runs after the answer, so logout stays fast.
  if (session) waitUntil(revokeDirect(session.userId).catch(() => {}));
  // Self-host has one always-authenticated user: /login would bounce straight back to /app.
  const response = NextResponse.redirect(new URL(SELF_HOST ? "/app" : "/login", env.baseUrl), 303);
  response.headers.set("Cache-Control", "no-store");
  return response;
}
