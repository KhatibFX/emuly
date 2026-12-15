"use server";
import { cookies, headers } from "next/headers";
import { allowAgentDeviceStart, clientIp } from "../../lib/auth/agent";
import { cookieName, cookieOptions } from "../../lib/auth/auth-cookies";
import { AGENT_COOKIE_MAX_AGE, DEVICE_COOKIE_MAX_AGE, deviceCookieValue, parseDeviceCookie } from "../../lib/auth/browser-agent.ts";
import { asyncDb } from "../../lib/data/async-db";
import { AgentDeviceLimitError, BROWSER_DEVICE_KEY_NAME, createDeviceCode, pollDeviceCode } from "../../lib/data/agents";
import { env } from "../../lib/env";

export type BrowserDeviceStart = { ok: boolean; message: string };
export type BrowserDevicePoll = { status: "pending" | "approved" | "denied" | "expired" | "none" };

const LIMITED = "Too many sign-in attempts. Wait a minute and try again.";

/**
 * Starts a device sign-in for this browser (/device/start). The same code, expiry and /link approval
 * as POST /v1/agent/device. The device code stays in an httpOnly cookie, so the page never shows it
 * and another browser cannot finish this sign-in.
 */
export async function startBrowserDevice(_previous: BrowserDeviceStart, _form: FormData): Promise<BrowserDeviceStart> {
  const ip = clientIp(new Request(env.baseUrl, { headers: await headers() }));
  if (!await allowAgentDeviceStart(ip)) return { ok: false, message: LIMITED };
  try {
    const { deviceCode, userCode } = await createDeviceCode(asyncDb());
    (await cookies()).set(cookieName("device"), deviceCookieValue(userCode, deviceCode), cookieOptions(DEVICE_COOKIE_MAX_AGE));
    return { ok: true, message: "" };
  } catch (error) {
    return { ok: false, message: error instanceof AgentDeviceLimitError ? LIMITED : "The sign-in could not be started. Try again." };
  }
}

/** The page polls this every few seconds. On approval this browser gets an agent key cookie, once. */
export async function pollBrowserDevice(): Promise<BrowserDevicePoll> {
  const store = await cookies();
  const pending = parseDeviceCookie(store.get(cookieName("device"))?.value);
  if (!pending) return { status: "none" };
  const result = await pollDeviceCode(asyncDb(), pending.deviceCode, Date.now(), BROWSER_DEVICE_KEY_NAME);
  if (result.status === "pending" || result.status === "slow_down") return { status: "pending" };
  if (result.status === "approved") {
    store.set(cookieName("device"), "", cookieOptions(0));
    store.set(cookieName("agent"), result.key, cookieOptions(AGENT_COOKIE_MAX_AGE));
    return { status: "approved" };
  }
  // Keep the device cookie: a cookie change re-renders the page, which would drop this answer at once.
  // The code is spent, so the cookie opens nothing. It expires on its own, or a new code replaces it.
  return { status: result.status === "denied" ? "denied" : "expired" };
}
