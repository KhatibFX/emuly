import { createHash, createPublicKey, verify } from "node:crypto";

/**
 * Web Bot Auth (HTTP Message Signatures, RFC 9421, as used by draft-meunier-web-bot-auth): some AI
 * agents sign each request with a key that their operator publishes. The login page uses this only to
 * show a "Sign in with a code" link to verified agents. It grants nothing: /device/start is a public
 * page, and every sign-in still needs the user's approval at /link. Any doubt fails closed.
 */

/** Operators whose key directory we fetch. Only these, so a request cannot make the server fetch any URL. */
export const KNOWN_SIGNATURE_AGENTS = ["https://chatgpt.com"] as const;
const DIRECTORY_PATH = "/.well-known/http-message-signatures-directory";
const MAX_SKEW_S = 60;
const MAX_LIFETIME_S = 24 * 60 * 60;
const OK_TTL_MS = 60 * 60 * 1000;
const FAIL_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 1500;
const MAX_DIRECTORY_BYTES = 64 * 1024;

type Jwk = { kty?: unknown; crv?: unknown; x?: unknown };
export type Directory = (agent: string) => Promise<Jwk[]>;
export type SignedRequest = {
  method: string;
  authority: string;
  path: string;
  headers: Pick<Headers, "get">;
};

/** RFC 7638 thumbprint of an Ed25519 key, the keyid that Web Bot Auth uses. */
export function jwkThumbprint(jwk: { crv: string; kty: string; x: string }) {
  return createHash("sha256").update(`{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}"}`).digest("base64url");
}

/** Signature-Agent is an sf-string ("https://chatgpt.com") or, in newer drafts, a dictionary (a1="https://…"). */
function signatureAgents(value: string): Map<string | null, string> {
  const agents = new Map<string | null, string>();
  const bare = value.trim().match(/^"([^"\\]*)"$/);
  if (bare) { agents.set(null, bare[1]!); return agents; }
  for (const part of value.split(",")) {
    const member = part.trim().match(/^([a-z*][a-z0-9_.*-]*)="([^"\\]*)"$/);
    if (!member) return new Map();
    agents.set(member[1]!, member[2]!);
  }
  return agents;
}

type Parsed = { label: string; components: string[]; params: string; created: number; expires: number; keyid: string; signature: Buffer };

/** Parses the one signature labelled tag="web-bot-auth". Anything unexpected returns null. */
function parseSignature(input: string, signatureHeader: string): Parsed | null {
  for (const member of input.split(/,\s*(?=[a-z*][a-z0-9_.*-]*=\()/)) {
    const match = member.trim().match(/^([a-z*][a-z0-9_.*-]*)=(\(([^()]*)\)((?:;[a-z][a-z0-9_.*-]*=(?:"[^"\\]*"|-?\d+))*))$/);
    if (!match) return null;
    const label = match[1]!, params = match[2]!, inner = match[3]!, rest = match[4]!;
    const values = new Map<string, string>();
    for (const param of rest.split(";").slice(1)) {
      const at = param.indexOf("=");
      values.set(param.slice(0, at), param.slice(at + 1).replace(/^"|"$/g, ""));
    }
    if (values.get("tag") !== "web-bot-auth") continue;
    const alg = values.get("alg");
    if (alg !== undefined && alg !== "ed25519") return null;
    const created = Number(values.get("created")), expires = Number(values.get("expires"));
    const keyid = values.get("keyid");
    if (!Number.isInteger(created) || !Number.isInteger(expires) || !keyid) return null;
    const components = inner.trim() ? inner.trim().split(/\s+/) : [];
    const sig = signatureHeader.split(/,\s*/).map(part => part.match(/^([a-z*][a-z0-9_.*-]*)=:([A-Za-z0-9+/=]+):$/))
      .find(part => part?.[1] === label);
    if (!sig) return null;
    return { label, components, params, created, expires, keyid, signature: Buffer.from(sig[2]!, "base64") };
  }
  return null;
}

/** The RFC 9421 signature base, for the few components a login page view can have. Others fail. */
function signatureBase(parsed: Parsed, request: SignedRequest, agentHeader: string, agents: Map<string | null, string>) {
  const lines: string[] = [];
  for (const component of parsed.components) {
    const plain = component.match(/^"([a-z@][a-z0-9-]*)"$/);
    const keyed = component.match(/^"signature-agent";key="([a-z*][a-z0-9_.*-]*)"$/);
    if (keyed) {
      const value = agents.get(keyed[1]!);
      if (value === undefined) return null;
      lines.push(`${component}: "${value}"`);
      continue;
    }
    if (!plain) return null;
    const name = plain[1]!;
    if (name === "@authority") lines.push(`"@authority": ${request.authority.toLowerCase()}`);
    else if (name === "@method") lines.push(`"@method": ${request.method.toUpperCase()}`);
    else if (name === "@path") lines.push(`"@path": ${request.path}`);
    else if (name === "signature-agent") lines.push(`"signature-agent": ${agentHeader.trim()}`);
    else return null;
  }
  lines.push(`"@signature-params": ${parsed.params}`);
  return lines.join("\n");
}

/** True only when the request carries a valid, current Web Bot Auth signature from a known agent. */
export async function verifiedSignatureAgent(request: SignedRequest, directory: Directory = fetchDirectory,
  now = Date.now()): Promise<string | null> {
  try {
    const agentHeader = request.headers.get("signature-agent");
    const input = request.headers.get("signature-input");
    const signature = request.headers.get("signature");
    if (!agentHeader || !input || !signature || input.length > 2048 || signature.length > 2048) return null;
    const agents = signatureAgents(agentHeader);
    const parsed = parseSignature(input, signature);
    if (!parsed || agents.size === 0) return null;
    // The signature must cover the authority (this site) and the agent it names.
    if (!parsed.components.includes('"@authority"')) return null;
    const keyed = parsed.components.find(c => c.startsWith('"signature-agent";key='))?.match(/key="([^"]+)"/)?.[1];
    const agent = keyed ? agents.get(keyed) : parsed.components.includes('"signature-agent"') ? agents.get(null) ?? (agents.size === 1 ? [...agents.values()][0] : undefined) : undefined;
    if (!agent || !(KNOWN_SIGNATURE_AGENTS as readonly string[]).includes(agent)) return null;
    const seconds = Math.floor(now / 1000);
    if (parsed.created > seconds + MAX_SKEW_S || parsed.expires <= seconds || parsed.expires - parsed.created > MAX_LIFETIME_S) return null;
    const base = signatureBase(parsed, request, agentHeader, agents);
    if (!base) return null;
    for (const jwk of await directory(agent)) {
      if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || typeof jwk.x !== "string") continue;
      if (jwkThumbprint({ crv: jwk.crv, kty: jwk.kty, x: jwk.x }) !== parsed.keyid) continue;
      const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk.x }, format: "jwk" });
      return verify(null, Buffer.from(base), key, parsed.signature) ? agent : null;
    }
    return null;
  } catch {
    return null;
  }
}

const cache = new Map<string, { keys: Jwk[]; until: number }>();

/** Fetches and caches an operator's key directory. A failure caches an empty list for a few minutes. */
async function fetchDirectory(agent: string): Promise<Jwk[]> {
  const hit = cache.get(agent);
  if (hit && hit.until > Date.now()) return hit.keys;
  let keys: Jwk[] = [];
  try {
    const response = await fetch(`${agent}${DIRECTORY_PATH}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: "error",
      headers: { accept: "application/http-message-signatures-directory+json, application/json" } });
    const text = response.ok ? await response.text() : "";
    if (text.length <= MAX_DIRECTORY_BYTES) {
      const body = JSON.parse(text || "{}") as { keys?: unknown };
      if (Array.isArray(body.keys)) keys = body.keys.filter((key): key is Jwk => typeof key === "object" && key !== null);
    }
  } catch { keys = []; }
  cache.set(agent, { keys, until: Date.now() + (keys.length ? OK_TTL_MS : FAIL_TTL_MS) });
  return keys;
}
