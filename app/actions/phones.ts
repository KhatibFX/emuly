"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { clientIp } from "../../lib/auth/agent";
import { requireUser } from "../../lib/auth/auth";
import { phoneControl, templateRepository } from "../../lib/phone/phone-control";
import { PHONE_MACHINE } from "../../lib/github/github";
import { IDLE_MAX, IDLE_MIN, parseIdle } from "../../lib/shared/idle";
import { GitHubError } from "../../lib/github/github";
import { PhoneInputError, redact } from "../../lib/phone/phone-mutations";
import { DEFAULT_DEVICE_PRESET, devicePreset } from "../../lib/shared/device-presets";
import { PHONE_ID } from "../../lib/shared/phone-name";
import { RateLimitError } from "../../lib/data/rate-limit";
import { asyncDb } from "../../lib/data/async-db";
import { saveAllowance, userSettings } from "../../lib/data/usage";
import { clearAllowanceOverride } from "../../lib/data/settings";
import { AGENT_DELETE_PHONE_MESSAGE, AGENT_SETTINGS_MESSAGE } from "../../lib/auth/scope";
import { countAction } from "../../lib/diagnostics/api-usage-route";
import { PhoneStateError } from "../../lib/phone/phone-errors";
import { findPhone } from "../../lib/phone/phones";
import { failedToStart } from "../../lib/phone/failed-start";
import { recordAgentPhoneDeletion } from "../../lib/data/phone-deletions";

const ACTIONS = new Set(["stopAll", "create", "start", "stop", "keep", "retryBoot", "delete"]);

/** The status and error code that a /v1 route would give for this failure. */
function actionOutcome(error: unknown): { status: number; error?: string } {
  if (error instanceof GitHubError) return { status: error.status >= 500 ? 502 : 409, error: "github_refused" };
  if (error instanceof PhoneStateError) return { status: 409, error: error.code };
  if (error instanceof RateLimitError) return { status: 429, error: "rate_limited" };
  if (error instanceof PhoneInputError) return { status: 400, error: "invalid_request" };
  return { status: 500, error: "internal" };
}

// `refused`: GitHub rejected a new codespace, often because of its own codespace limit.
type MutationResult = { message: string; phoneId?: string; refused?: boolean };

export async function mutatePhone(_previous: MutationResult, form: FormData): Promise<MutationResult> {
  const user = await requireUser();
  const operation = form.get("operation");
  // A browser signed in with a code follows the same rule as DELETE /v1/phones/<id>: the user's switch,
  // or a phone that failed to start. Every other delete goes through the approval flow.
  if (user.authKind === "agent" && operation === "delete" && !(await agentMayDelete(user.id, form.get("phoneId")))) {
    return { message: AGENT_DELETE_PHONE_MESSAGE };
  }
  let id: string | undefined;
  let message: string;
  let deleted = false;
  let refused = false;
  const started = performance.now();
  let outcome: { status: number; error?: string } = { status: 200 };
  try {
    if (operation === "stopAll") {
      const result = await phoneControl().stopAll(user.id);
      message = result.errors.length
        ? `Stop accepted for ${result.stopped} phones. ${result.errors[0]}`
        : `Stopped ${result.stopped} phones. Your codespaces keep them.`;
    } else if (operation === "create") {
      const idle = form.get("idleTimeoutMin");
      const minutes = parseIdle(idle);
      if (minutes === null) throw new PhoneInputError(`Enter an idle timeout from ${IDLE_MIN} to ${IDLE_MAX} minutes.`);
      const playStore = form.get("playStore") === "1";
      id = await phoneControl().create(user.id, {
        ...templateRepository(playStore), machine: PHONE_MACHINE.name, idleTimeoutMin: minutes, playStore,
        devicePreset: devicePreset(form.get("devicePreset"))?.id ?? DEFAULT_DEVICE_PRESET,
        clientIp: clientIp(new Request("http://action", { headers: await headers() })),
        // The New phone button: a person waits, so an empty home screen gets one Android restart.
        homeRepair: true,
      });
      message = "Phone created. GitHub is preparing the codespace.";
    } else if (operation === "start" || operation === "stop" || operation === "keep" || operation === "retryBoot") {
      const value = form.get("phoneId");
      if (typeof value !== "string" || !PHONE_ID.test(value)) throw new PhoneInputError("Invalid phone ID");
      id = value;
      await (operation === "stop" ? phoneControl().requestStop(user.id, id)
        : operation === "start" ? phoneControl().start(user.id, id, true) : phoneControl()[operation](user.id, id));
      message = operation === "retryBoot" ? "Android boot requested." : operation === "keep" ? "Keep it started. The phone stops again when GitHub is available. Check Activity for progress."
        : operation === "stop" ? "Stop requested. Android saves its state, then GitHub stops the codespace. The status changes to stopped when it finishes." : "Wake requested. Check Activity for progress.";
    } else if (operation === "delete") {
      const value = form.get("phoneId");
      if (typeof value !== "string" || !PHONE_ID.test(value)) throw new PhoneInputError("Invalid phone ID");
      if (form.get("confirmation") !== value) throw new PhoneInputError("Type the phone name to confirm.");
      const stored = user.authKind === "agent" ? await findPhone(user.id, value) : undefined;
      await phoneControl().remove(user.id, value);
      deleted = true;
      if (stored) {
        try { await recordAgentPhoneDeletion(asyncDb(), { userId: user.id, phoneName: stored.name, agentKeyId: user.agentKeyId }); } catch {}
      }
      message = "Phone deleted.";
    } else throw new PhoneInputError("Invalid phone action");
  } catch (error) {
    outcome = actionOutcome(error);
    if (!(error instanceof GitHubError || error instanceof PhoneInputError || error instanceof RateLimitError)) console.error("phone action failed", operation, error);
    refused = operation === "create" && error instanceof GitHubError;
    message = error instanceof GitHubError || error instanceof PhoneInputError || error instanceof RateLimitError
      ? redact(error.message) : "The request could not be confirmed. Refresh to check the phone before trying again.";
  }
  if (typeof operation === "string" && ACTIONS.has(operation)) {
    try { countAction(`phone.${operation}`, await headers(), outcome.status, performance.now() - started, outcome.error); } catch { /* counting never changes the reply */ }
  }
  revalidatePath("/app");
  if (deleted) redirect("/app");
  if (id) revalidatePath(`/app/phones/${encodeURIComponent(id)}`);
  return { message, phoneId: id, refused };
}

async function agentMayDelete(userId: number, phoneId: FormDataEntryValue | null) {
  if ((await userSettings(asyncDb(), userId)).agent_delete_phones) return true;
  if (typeof phoneId !== "string" || !PHONE_ID.test(phoneId)) return false;
  const stored = await findPhone(userId, phoneId);
  return Boolean(stored && failedToStart(stored));
}

export async function phoneCreationOptions() {
  const user = await requireUser();
  try {
    const machines = await phoneControl().machines(user.id, templateRepository().repository);
    return { machines, settings: await userSettings(asyncDb(), user.id), message: "" };
  } catch (error) {
    return { machines: [], settings: await userSettings(asyncDb(), user.id), message: error instanceof GitHubError || error instanceof PhoneInputError
      ? redact(error.message) : "Machine choices could not be loaded. Try opening New phone again." };
  }
}

export async function updateAllowance(_previous: MutationResult, form: FormData): Promise<MutationResult> {
  const user = await requireUser();
  if (user.authKind === "agent") return { message: AGENT_SETTINGS_MESSAGE };
  const choice = form.get("allowance");
  if (choice === "auto") {
    await clearAllowanceOverride(asyncDb(), user.id);
    revalidatePath("/app");
    revalidatePath("/app/settings/hours");
    return { message: "Automatic plan allowance restored." };
  }
  const value = choice === "custom" ? form.get("customAllowance") : choice;
  if (typeof value !== "string" || !value.trim() || !["120", "180", "custom"].includes(String(choice))) {
    return { message: "Choose Free, Pro, or a custom allowance." };
  }
  try { await saveAllowance(asyncDb(), user.id, Number(value)); }
  catch { return { message: "Enter a non-negative allowance in core-hours." }; }
  revalidatePath("/app");
  return { message: "Estimated allowance updated." };
}
