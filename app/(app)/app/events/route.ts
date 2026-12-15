import { getViewer } from "../../../../lib/auth/viewer";
import { asyncDb } from "../../../../lib/data/async-db";
import { eventStream } from "../../../../lib/shared/event-stream";
import { PHONE_ID } from "../../../../lib/shared/phone-name";
import { changeKey, dashboardEventReader } from "../../../../lib/phone/dashboard-events";
import { findPhone } from "../../../../lib/phone/phones";
import { parseWmSize } from "../../../../lib/phone/agent-action";
import { runnerAdb } from "../../../../lib/phone/phone-runner";
import { adbResult } from "../../../../lib/phone/phone-adb-contract";
import { countEvents, withBytes } from "../../../../lib/diagnostics/api-usage-route";

export const maxDuration = 300;

/** The phone's real display size, so the client can map adb coordinates onto it. */
async function readDisplay(userId: number, id: string): Promise<{ width: number; height: number } | null> {
  try {
    const response = await runnerAdb(userId, id, { args: ["shell", "wm", "size"], timeout_s: 10 });
    const result = adbResult(await response.json() as unknown);
    return result.exit_code === 0 ? parseWmSize(result.stdout) : null;
  } catch (error) {
    // A missing or unhappy runner must not stop the stream. The reader tries again later.
    // Only the class is logged, so a code fault (a TypeError) is visible. The message can hold runner output.
    console.warn(`[events] display read failed: ${error instanceof Error ? error.name : "unknown"}`);
    return null;
  }
}

async function handleGET(request: Request) {
  const session = await getViewer();
  if (!session) return new Response(null, { status: 401 });
  const params = new URL(request.url).searchParams;
  // ?check=1: a tab that closed its idle stream asks every 30 s whether anything changed. One small
  // read of the change counters, then the function ends. `since` is the last key the stream sent.
  if (params.has("check")) {
    const key = await changeKey(asyncDb(), session);
    if (key === undefined) return new Response(null, { status: 401 });
    const since = params.get("since");
    // Count the close separately so the first check can also detect a change. Older tabs omit `since` on their first check.
    if (params.get("idle") === "1" || since === null) countEvents("idle_close");
    if (since !== null) countEvents(since === key ? "check" : "check_changed");
    return Response.json({ key }, { headers: { "Cache-Control": "private, no-store" } });
  }
  // ?phone=<id>: the phone page also gets that phone's agent actions.
  const phoneId = params.get("phone");
  if (phoneId !== null && (!PHONE_ID.test(phoneId) || !await findPhone(session.userId, phoneId))) return new Response(null, { status: 404 });
  // A new EventSource sends the tab's cursor in the URL. An automatic retry sends its newer cursor as a header.
  const after = request.headers.get("Last-Event-ID") ?? params.get("after");
  const cursor = after && /^\d+$/.test(after) ? Number(after) : NaN;
  const afterActionId = Number.isSafeInteger(cursor) ? cursor : undefined;
  const read = dashboardEventReader(asyncDb(), session, phoneId === null ? undefined : { phoneId, readDisplay, afterActionId });
  // 1.5 s near a change, 4 s after 60 s with none (docs/vercel-and-response-hints-plan.md, B2).
  // With a phone: 400 ms while an agent acts, 1.5 s while it runs (docs/actions-into-events-plan.md).
  countEvents("open");
  return eventStream(request, read, { intervalMs: 1500, quietIntervalMs: 4000, quietAfterMs: 60_000, delay: read.nextDelay,
    id: value => typeof value === "object" && "actionCursor" in value ? value.actionCursor : undefined,
    onClose: openMs => countEvents("seconds", openMs / 1000) });
}

// Bytes are counted for Fast Origin Transfer (lib/diagnostics/meter-bytes.ts).
export const GET = withBytes("GET /app/events", handleGET);
