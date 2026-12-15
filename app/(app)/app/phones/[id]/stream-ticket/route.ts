import { issueSharedStreamTicket } from "../../../../../../lib/phone/shared-stream-ticket";
import { getViewer } from "../../../../../../lib/auth/viewer";
import { findPhone } from "../../../../../../lib/phone/phones";
import { runnerStream } from "../../../../../../lib/phone/phone-runner";
import { createPhoneStreamApi } from "../../../../../../lib/phone/phone-stream-api";
import { asyncDb } from "../../../../../../lib/data/async-db";
import { phoneObservations } from "../../../../../../lib/phone/phone-observation";
import { directStream } from "../../../../../../lib/phone/direct-stream";
import { streamSessionUser } from "../../../../../../lib/phone/stream-session-user";

const stream = createPhoneStreamApi({ user: streamSessionUser(getViewer), phone: findPhone, open: runnerStream, issue: ticket => issueSharedStreamTicket(asyncDb(), ticket), direct: input => directStream(input), observation: (userId, id) => phoneObservations(asyncDb()).issue({ userId, id }) });
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return stream(request, (await context.params).id);
}
