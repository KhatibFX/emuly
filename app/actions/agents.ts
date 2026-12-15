"use server";
import { revalidatePath } from "next/cache";
import { waitUntil } from "@vercel/functions";
import { requireUser } from "../../lib/auth/auth";
import { AGENT_SETTINGS_MESSAGE } from "../../lib/auth/scope";
import { agentViewer } from "../../lib/auth/viewer-store.ts";
import { asyncDb } from "../../lib/data/async-db";
import { BROWSER_DEVICE_KEY_NAME, listAgentKeys, revokeAgentKey as revoke, revokeAllAgentKeys as revokeAll } from "../../lib/data/agents";
import { revokeDirect } from "../../lib/phone/phone-runner";
import { updateSettings } from "../../lib/data/settings";

/** The active keys of browsers signed in at /device/start. Only these can have the live page open. */
async function browserAgentKeys(userId: number) {
  return (await listAgentKeys(asyncDb(), userId)).filter(key => key.name === BROWSER_DEVICE_KEY_NAME && !key.revoked_at).map(key => key.id);
}

/** Closes the live video of revoked browser agents. It runs after the answer, so the click stays fast. */
function closeVideo(userId: number, keyIds: number[]) {
  for (const keyId of keyIds) waitUntil(revokeDirect(userId, undefined, agentViewer({ keyId, userId }).id).catch(() => {}));
}

/** Connected agents are managed only from a browser session, never from an agent key. */
export async function revokeAgentKey(id: unknown) {
  const user = await requireUser();
  if (user.authKind === "agent") return { ok: false, message: AGENT_SETTINGS_MESSAGE };
  if (!Number.isSafeInteger(id) || Number(id) < 1) return { ok: false, message: "Choose an agent to revoke." };
  const browsers = await browserAgentKeys(user.id);
  const changed = await revoke(asyncDb(), user.id, Number(id));
  if (changed) closeVideo(user.id, browsers.filter(key => key === Number(id)));
  revalidatePath("/app/settings/agents");
  return { ok: true, message: changed ? "Agent revoked." : "That agent was already revoked." };
}

export async function revokeAllAgentKeys() {
  const user = await requireUser();
  if (user.authKind === "agent") return { ok: false, message: AGENT_SETTINGS_MESSAGE };
  const browsers = await browserAgentKeys(user.id);
  const changed = await revokeAll(asyncDb(), user.id);
  closeVideo(user.id, browsers);
  revalidatePath("/app/settings/agents");
  return { ok: true, message: changed ? `Revoked ${changed} ${changed === 1 ? "agent" : "agents"}.` : "No active agents to revoke." };
}

/** A switch only the browser session may flip. Agent keys cannot change it. */
export async function saveAgentDeletePhones(value: unknown) {
  const user = await requireUser();
  if (user.authKind === "agent") return { ok: false, message: AGENT_SETTINGS_MESSAGE };
  if (typeof value !== "boolean") return { ok: false, message: "Choose On or Off." };
  try {
    await updateSettings(asyncDb(), user.id, { agent_delete_phones: value });
    revalidatePath("/app/settings/agents");
    return { ok: true, message: value ? "Agents can delete phones without asking." : "Agents need your approval to delete a phone." };
  } catch {
    return { ok: false, message: "Settings could not be saved. Try again." };
  }
}
