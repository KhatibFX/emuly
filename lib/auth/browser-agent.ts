/**
 * Browser sign-in for agents that can only browse (/device/start). The browser holds an ordinary
 * agent key in an httpOnly cookie, so it gets exactly the agent surface that /link promises
 * ("List, start, stop, and control your phones"), never a full session.
 *
 * Agent identities may skip the Origin check (lib/auth/origin.ts) because a Bearer header cannot
 * be sent cross-site. A cookie can, so the cookie only counts on requests the browser marks as
 * same-origin or as typed by the user (Sec-Fetch-Site). A request without that header is refused.
 */
const AGENT_KEY_COOKIE = /^emuly_key_[A-Za-z0-9_-]{43}$/;

/** A cheap shape check for the proxy, which reads no database. */
export function agentCookieShape(value: string | undefined): value is string {
  return !!value && AGENT_KEY_COOKIE.test(value);
}

/** The key in the agent cookie, when this request may use it; otherwise null. */
export function browserAgentKey(value: string | undefined, headers: Pick<Headers, "get">): string | null {
  if (!agentCookieShape(value)) return null;
  const site = headers.get("sec-fetch-site");
  return site === "same-origin" || site === "none" ? value : null;
}

/** The agent key in the cookie lives as long as the key itself: 90 days. */
export const AGENT_COOKIE_MAX_AGE = 90 * 24 * 60 * 60;
/** The pending device code lives as long as the code: 10 minutes. */
export const DEVICE_COOKIE_MAX_AGE = 10 * 60;

/** The device cookie holds "<user code>.<device code>". The user code is shown on the page;
    the device code never reaches the page and is only sent back to the server. */
export function deviceCookieValue(userCode: string, deviceCode: string) {
  return `${userCode}.${deviceCode}`;
}

export function parseDeviceCookie(value: string | undefined): { userCode: string; deviceCode: string } | null {
  const match = value?.match(/^([A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4})\.(emuly_dc_[A-Za-z0-9_-]{43})$/);
  return match ? { userCode: match[1]!, deviceCode: match[2]! } : null;
}
