import { GitHubError } from "./github/github.ts";
import { RateLimitError } from "./data/rate-limit.ts";
import { githubRefused, githubRefusedHeaders } from "./phone/github-refused.ts";

/** Every API response is private to one account. */
export const NO_STORE = "private, no-store";

/** A JSON response that no cache keeps. */
export function json(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { "Cache-Control": NO_STORE, ...headers } });
}

/** The one error shape of every API route: `error` is a stable code, `message` is for people. */
export function apiError(code: string, message: string, status: number, headers?: Record<string, string>): Response {
  return json({ error: code, message }, status, headers);
}

/**
 * The response for an error that many routes share. A GitHub refusal is 409 with the account that
 * GitHub refused. A rate limit is 429 with Retry-After. Any other error gets `fallback` and 502.
 */
export function errorResponse(error: unknown, login: string | null | undefined, fallback: string): Response {
  if (error instanceof GitHubError) { const body = githubRefused(error, login); return json(body, 409, githubRefusedHeaders(body)); }
  if (error instanceof RateLimitError) return apiError("rate_limited", error.message, 429, { "Retry-After": String(error.retryAfter) });
  // A token refresh that GitHub or the database did not finish: the sessions stay, so retry.
  if (error instanceof Error && error.name === "TokenUnavailableError") return apiError("unavailable", error.message, 503, { "Retry-After": "5" });
  return apiError("request_failed", fallback, 502);
}

/** `field` is the key the caller sent (never its value). `allowed` is a fixed list from our code. `example` is a body that works. */
export type InputDetail = { field?: string; header?: string; allowed?: unknown; example?: Record<string, unknown> };

/**
 * The one input error of every API route. Handlers throw it; `inputReply` turns it into
 * `{error: code, message, field?, header?, allowed?, example?}`, so `field` reaches the agent on every route.
 */
export class InputError extends Error {
  readonly status: number;
  readonly extra: InputDetail;
  readonly code: string;
  constructor(status: number, message: string, extra: InputDetail = {}, code = "invalid_input") {
    super(message); this.status = status; this.extra = extra; this.code = code;
  }
}

/** Throws an InputError. */
export function bad(status: number, message: string, extra?: InputDetail, code?: string): never {
  throw new InputError(status, message, extra, code);
}

export function inputReply(error: InputError, headers?: Record<string, string>): Response {
  return json({ error: error.code, message: error.message, ...error.extra }, error.status, headers);
}

/** What a body may hold: each settable key, plus why a known key is refused (for example a detected value). */
export type BodyFields = { keys: readonly string[]; refused?: Readonly<Record<string, string>> };

/** Pure: the first key the route does not take, as an InputError, or null. */
export function unknownField(body: Record<string, unknown>, fields: BodyFields): InputError | null {
  const key = Object.keys(body).find(name => !fields.keys.includes(name));
  if (key === undefined) return null;
  const why = fields.refused?.[key] ?? `This route does not take ${key}.`;
  return new InputError(400, `${why} Send only: ${fields.keys.join(", ") || "an empty object"}.`, { field: key, allowed: fields.keys });
}

/** Pure: a required non-empty string field, or an InputError that names it. */
export function requireString(body: Record<string, unknown>, name: string, max = 512): string {
  const value = body[name];
  if (typeof value !== "string" || !value || value.length > max) bad(400, `${name} must be a non-empty string.`, { field: name });
  return value;
}

/**
 * Runs a validator that throws its own error class (`kind`, such as the runner's AdbError) and
 * turns that error into an InputError that names `field`. Any other error passes through.
 */
export function withField<T>(field: string, read: () => T, kind: abstract new (...args: never[]) => Error): T {
  try { return read(); }
  catch (error) { if (error instanceof kind) bad(400, error.message, { field }); throw error; }
}

/** A plain JSON object: not null, not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads a JSON object body. A wrong content type is 415. Bad JSON or a body that is not a plain
 * object is 400. With `fields`, an unknown key is 400 with that `field`. The caller returns `response` when it is set.
 */
export async function readJsonObject(request: Request, fields?: BodyFields):
  Promise<{ value: Record<string, unknown>; response?: undefined } | { value?: undefined; response: Response }> {
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return { response: apiError("invalid_input", "Send the body as application/json.", 415) };
  }
  let value: unknown;
  try { value = await request.json(); }
  catch { return { response: apiError("invalid_input", "The body is not valid JSON.", 400) }; }
  if (!isRecord(value)) return { response: apiError("invalid_input", "Expected a JSON object.", 400) };
  const unknown = fields ? unknownField(value, fields) : null;
  return unknown ? { response: inputReply(unknown) } : { value };
}
