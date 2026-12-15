import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { jwkThumbprint, verifiedSignatureAgent, type SignedRequest } from "./web-bot-auth.ts";

const NOW = Date.UTC(2026, 11, 15, 10, 0, 0);
const created = Math.floor(NOW / 1000) - 5;
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
const keyid = jwkThumbprint(jwk);
const directory = async (agent: string) => agent === "https://chatgpt.com" ? [jwk] : [];

/** Signs like ChatGPT agent: Signature-Agent "https://chatgpt.com", covering @authority and signature-agent. */
function signed({ agent = '"https://chatgpt.com"', tag = "web-bot-auth", expires = created + 60,
  components = '"@authority" "signature-agent"', signAuthority = "emuly.xyz", key = privateKey } = {}): SignedRequest {
  const authority = "emuly.xyz";
  const params = `(${components});created=${created};expires=${expires};keyid="${keyid}";alg="ed25519";nonce="n1";tag="${tag}"`;
  const lines = components.split(" ").map(c => c === '"@authority"' ? `"@authority": ${signAuthority}` : `"signature-agent": ${agent}`);
  const base = [...lines, `"@signature-params": ${params}`].join("\n");
  const signature = sign(null, Buffer.from(base), key).toString("base64");
  const headers = new Headers({ "signature-agent": agent, "signature-input": `sig1=${params}`, signature: `sig1=:${signature}:` });
  return { method: "GET", authority, path: "/login", headers };
}

test("a current Web Bot Auth signature from a known agent verifies", async () => {
  assert.equal(await verifiedSignatureAgent(signed(), directory, NOW), "https://chatgpt.com");
});

test("anything doubtful fails closed: other site, unknown agent, wrong key, wrong tag, expired, unsigned", async () => {
  const other = generateKeyPairSync("ed25519").privateKey;
  const cases: [string, SignedRequest][] = [
    ["signed for another site", signed({ signAuthority: "evil.example" })],
    ["an agent we do not know", signed({ agent: '"https://agent.example"' })],
    ["another key with the same keyid", signed({ key: other })],
    ["not a web-bot-auth signature", signed({ tag: "other" })],
    ["expired", signed({ expires: created - 1 })],
    ["lives too long", signed({ expires: created + 2 * 24 * 60 * 60 })],
    ["does not cover the authority", signed({ components: '"signature-agent"' })],
    ["no headers", { method: "GET", authority: "emuly.xyz", path: "/login", headers: new Headers() }],
  ];
  for (const [name, request] of cases) assert.equal(await verifiedSignatureAgent(request, directory, NOW), null, name);
  assert.equal(await verifiedSignatureAgent(signed(), async () => { throw new Error("down"); }, NOW), null, "directory down");
});
