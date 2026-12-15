import "server-only";
import { NO_STORE, apiError, json as okJson } from "../http.ts";
import { crossOrigin } from "../auth/origin.ts";
import { phoneNotReady } from "./phone-not-ready.ts";
import type { RunnerPath } from "./phone-link.ts";
import { screenElements } from "./ui-labels.ts";

type ScreenPhone = { state: string; android_state: string };
/** Session identity and ownership are checked on every frame and input request. */
export function createPhoneScreenApi({ user, phone, runner }: {
  user: () => Promise<{ id: number; authKind?: "session" | "agent" } | null>;
  phone: (userId: number, id: string) => ScreenPhone | undefined | Promise<ScreenPhone | undefined>;
  runner: (userId: number, id: string, path: RunnerPath, body?: Record<string, unknown>, query?: Record<string, string>) => Promise<Response>;
}) {
  const CODES: Record<number, string> = { 400: "invalid_input", 401: "unauthorized", 403: "forbidden", 404: "not_found", 405: "method_not_allowed",
    409: "phone_not_ready", 413: "upload_too_large", 415: "invalid_input", 502: "request_failed" };
  const json = (message: string, status: number) => apiError(CODES[status] ?? "request_failed", message, status);
  return async function screen(request: Request, id: string) {
    const identity = await user();
    if (!identity) return json("Sign in again.", 401);
    const stored = await phone(identity.id, id);
    if (!stored) return json("Phone not found.", 404);
    if (stored.state !== "running" || stored.android_state !== "ready") {
      const notReady = phoneNotReady(id, stored);
      return okJson(notReady.body, 409, notReady.headers);
    }
    if (request.method === "POST") {
      if (crossOrigin(request, identity.authKind)) return json("Forbidden.", 403);
      if (!request.headers.get("content-type")?.startsWith("application/json")) return json("Expected JSON.", 415);
      try {
        // Inputs are tiny. Bound the body even when Content-Length is absent.
        const reader = request.body?.getReader();
        if (!reader) return json("Invalid input.", 400);
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 1024) { await reader.cancel(); return json("Input too large.", 413); }
            chunks.push(value);
          }
        } finally { reader.releaseLock(); }
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!input || typeof input !== "object") return json("Invalid input.", 400);
        if (input.type === "tap" && [input.x, input.y].every(n => Number.isInteger(n) && n >= 0 && n <= 10000)) {
          await runner(identity.id, id, "/tap", { x: input.x, y: input.y });
        } else if (input.type === "key" && ["home", "back"].includes(input.key)) {
          await runner(identity.id, id, "/key", { key: input.key });
        } else return json("Invalid input.", 400);
        return okJson({ ok: true });
      } catch (error) { return json(error instanceof SyntaxError ? "Invalid JSON." : "Phone input failed. Try again.", error instanceof SyntaxError ? 400 : 502); }
    }
    if (request.method !== "GET") return json("Method not allowed.", 405);
    try {
      // ?size=thumb is for the small preview card on the phones list. The card shows about 200 px, so a
      // quarter-scale PNG looks the same and moves about 1/16 of the bytes through Vercel (Fast Origin
      // Transfer). Only this fixed value is passed on; the runner scales with ffmpeg. A runner without
      // scale support ignores the query and sends the full PNG, which still works.
      const thumb = new URL(request.url).searchParams.get("size") === "thumb";
      const response = await runner(identity.id, id, "/screenshot", undefined, thumb ? { scale: "0.25" } : undefined);
      const bytes = await response.arrayBuffer();
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/png") ||
        Buffer.from(bytes).subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("Invalid screenshot");
      return new Response(bytes, { headers: { "Content-Type": "image/png", "Cache-Control": NO_STORE,
        "X-Content-Type-Options": "nosniff" } });
    } catch { return json("Screen unavailable. Retrying…", 502); }
  };
}

/**
 * GET ui for the phone page: the elements on the screen as labels and positions (ui-labels.ts).
 * ?seen= names the screen that the page has. The runner answers when the screen is different, or after a
 * wait (phone/runner/ui-live.mjs). ?after=input: a short wait, because the page blocks its buttons.
 * The page asks every few seconds, so this writes no activity row.
 */
export function createPhoneElementsApi({ user, phone, runner }: {
  user: () => Promise<{ id: number } | null>;
  phone: (userId: number, id: string) => ScreenPhone | undefined | Promise<ScreenPhone | undefined>;
  runner: (userId: number, id: string, path: RunnerPath, body: undefined, query: Record<string, string>) => Promise<Response>;
}) {
  return async function elements(request: Request, id: string) {
    const identity = await user();
    if (!identity) return apiError("unauthorized", "Sign in again.", 401);
    // A same-origin GET has no Origin header, so only the browser's own mark proves the page sent it.
    if (request.headers.get("sec-fetch-site") !== "same-origin") return apiError("forbidden", "Forbidden.", 403);
    const stored = await phone(identity.id, id);
    if (!stored) return apiError("not_found", "Phone not found.", 404);
    if (stored.state !== "running" || stored.android_state !== "ready") {
      const notReady = phoneNotReady(id, stored);
      return okJson(notReady.body, 409, notReady.headers);
    }
    try {
      const query = new URL(request.url).searchParams, seen = query.get("seen");
      const response = await runner(identity.id, id, "/ui", undefined, { live: "1",
        ...(seen && /^[a-f0-9]{16}$/.test(seen) ? { seen, wait: query.get("after") === "input" ? "2000" : "8000" } : {}) });
      const tree = await response.json().catch(() => null) as { width?: unknown; height?: unknown; nodes?: unknown; version?: unknown; unchanged?: unknown; slow?: unknown } | null;
      if (response.ok && tree?.unchanged === true) return okJson({ unchanged: true });
      if (response.ok && Array.isArray(tree?.nodes)) {
        // A runner older than 85 sends no screen size, so the elements have no place on the page.
        if (typeof tree.width !== "number" || typeof tree.height !== "number") {
          return apiError("runner_update_required", "The phone runner is too old to list screen elements.", 503);
        }
        return okJson({ ...(typeof tree.version === "string" ? { version: tree.version } : {}), ...(tree.slow === true ? { slow: true } : {}),
          width: tree.width, height: tree.height, elements: screenElements(tree.nodes, tree.width, tree.height) });
      }
      if (response.status === 404) return apiError("runner_update_required", "The phone runner is too old to list screen elements.", 503);
      return apiError("ui_unavailable", "The screen elements could not be read.", 503);
    } catch { return apiError("request_failed", "The screen elements could not be read.", 502); }
  };
}
