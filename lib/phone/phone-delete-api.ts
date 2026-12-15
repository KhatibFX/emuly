import "server-only";
import { json } from "../http.ts";
import { crossOrigin } from "../auth/origin.ts";
import type { DatabaseQueries } from "../data/async-database.ts";
import { createPhoneDeleteRequest, getPhoneDeleteRequest } from "../data/phone-deletions.ts";
import { failedToStart } from "./failed-start.ts";

type Identity = { id: number; login?: string; authKind?: "session" | "agent"; agentKeyId?: number };
type PhoneView = { id: string; name: string; state?: string; codespace_name?: string | null };
type Removal = { ok: true } | { ok: false; status: number; error: string; message: string; retryAfter?: string; extra?: Record<string, unknown> };


/** DELETE /v1/phones/<id>. A session always deletes. An agent key needs the user's switch, except for a phone that failed to start. */
const MAX_WAIT_S = 25;
const WAIT_STEP_MS = 1000;

/**
 * Pure: an agent key without delete rights asks the user instead. The fix is the approval flow
 * (POST delete-requests); manage_url is only for a user who wants to allow agent deletes.
 */
export function agentDeleteRefused(id: string, manageUrl: string) {
  const path = `/v1/phones/${encodeURIComponent(id)}/delete-requests`;
  return { error: "forbidden",
    message: `Agent keys cannot delete this phone directly. Only a phone that failed to start deletes without approval. POST ${path} and show the user approve_url. The user can also allow agent deletes at manage_url.`,
    fix: { method: "POST", path }, manage_url: manageUrl };
}

export function createPhoneDeleteApi({ user, phone, agentCanDelete, remove, record, baseUrl }: {
  user: () => Promise<Identity | null>;
  phone: (userId: number, id: string) => Promise<PhoneView | undefined>;
  agentCanDelete: (userId: number) => Promise<boolean>;
  remove: (userId: number, id: string) => Promise<Removal>;
  record: (userId: number, phoneName: string, agentKeyId?: number) => Promise<unknown>;
  baseUrl: () => string;
}) {
  const settingsUrl = () => `${baseUrl().replace(/\/$/, "")}/app/settings/agents`;
  return async function handle(request: Request, id: string) {
    const identity = await user();
    if (!identity) return json({ error: "unauthorized" }, 401);
    if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
    const allowed = identity.authKind !== "agent" || await agentCanDelete(identity.id);
    const stored = await phone(identity.id, id);
    // Without the switch, an agent may delete only a phone that failed to start; it never had a codespace.
    if (!allowed && !(stored && failedToStart(stored))) return json(agentDeleteRefused(id, settingsUrl()), 403);
    if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
    const result = await remove(identity.id, id);
    if (!result.ok) {
      const owner = result.error === "github_refused" && identity.login ? { github_login: identity.login } : {};
      return json({ error: result.error, ...result.extra, message: result.message, ...owner }, result.status,
        result.retryAfter ? { "Retry-After": result.retryAfter } : undefined);
    }
    if (identity.authKind === "agent") {
      try { await record(identity.id, stored.name, identity.agentKeyId); } catch {}
      return json({ deleted: true, settings_url: settingsUrl() });
    }
    return json({ deleted: true });
  };
}

/** POST and GET for the approval flow. Both auth kinds may ask and poll. */
export function createPhoneDeleteRequestsApi({ user, phone, database, baseUrl }: {
  user: () => Promise<Identity | null>;
  phone: (userId: number, id: string) => Promise<PhoneView | undefined>;
  database: DatabaseQueries;
  baseUrl: () => string;
}) {
  const approveUrl = (id: string, token: string) =>
    `${baseUrl().replace(/\/$/, "")}/app/phones/${encodeURIComponent(id)}/delete?request=${encodeURIComponent(token)}`;
  return {
    async create(request: Request, id: string) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      if (crossOrigin(request, identity.authKind)) return json({ error: "forbidden", message: "This request is not allowed from this origin." }, 403);
      try {
        const stored = await phone(identity.id, id);
        if (!stored) return json({ error: "not_found", message: "Phone not found." }, 404);
        const created = await createPhoneDeleteRequest(database, { userId: identity.id, phoneId: id,
          agentKeyId: identity.authKind === "agent" ? identity.agentKeyId : null });
        return json({ request_id: created.id, approve_url: approveUrl(id, created.token),
          expires_in: created.expiresIn, interval: created.interval });
      } catch {
        return json({ error: "request_failed", message: "The deletion request could not be created. Try again." }, 502);
      }
    },
    async read(request_: Request, id: string, requestId: string) {
      const identity = await user();
      if (!identity) return json({ error: "unauthorized" }, 401);
      try {
        // ?wait=<s> holds the reply while the request is pending, so the agent hears a decision at once.
        const wait = Math.min(Math.max(Number(new URL(request_.url).searchParams.get("wait")) || 0, 0), MAX_WAIT_S);
        const until = Date.now() + wait * 1000;
        let request = await getPhoneDeleteRequest(database, identity.id, id, requestId);
        while (request && (request.status === "pending" || request.status === "approved") && Date.now() < until) {
          await new Promise(resolve => setTimeout(resolve, WAIT_STEP_MS));
          request = await getPhoneDeleteRequest(database, identity.id, id, requestId);
        }
        if (!request) return json({ error: "not_found", message: "Deletion request not found." }, 404);
        return json({ request_id: request.id, status: request.status });
      } catch {
        return json({ error: "request_failed", message: "The deletion request could not be loaded." }, 502);
      }
    },
  };
}
