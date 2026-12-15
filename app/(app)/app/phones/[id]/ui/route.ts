import { getUser } from "../../../../../../lib/auth/auth";
import { findPhone } from "../../../../../../lib/phone/phones";
import { runnerRequest } from "../../../../../../lib/phone/phone-runner";
import { createPhoneElementsApi } from "../../../../../../lib/phone/phone-screen-api";
import { withBytes } from "../../../../../../lib/diagnostics/api-usage-route";

const elements = createPhoneElementsApi({ user: getUser, phone: findPhone, runner: runnerRequest });
export const GET = withBytes("GET /app/phones/{id}/ui",
  async (request: Request, context: { params: Promise<{ id: string }> }) => elements(request, (await context.params).id));
