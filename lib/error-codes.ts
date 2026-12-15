/**
 * Every stable `error` code of the /v1 API. Each has a `## <code>` section in
 * content/skills/emuly-playbook/references/tasks/errors.md, and errors link to it in `docs`.
 * A test fails when the list and the page differ. Never reuse a code for a new meaning.
 */
export const ERROR_CODES = [
  "access_denied", "adb_busy", "adb_failed", "adb_timeout", "adb_unavailable", "authorization_pending", "bad_event",
  "bad_signature", "busy", "cache_missing", "cancelled", "checksum_mismatch", "connection_unavailable", "denied", "dest_exists",
  "digest_mismatch", "direct_upload_unavailable", "download_failed", "empty_apk", "encoded_download", "expired_token",
  "ffmpeg_failed", "ffmpeg_missing", "forbidden", "github_refused", "grid_page_out_of_range", "image_too_large", "incomplete",
  "install_failed", "installing", "invalid_apk", "invalid_chunk", "invalid_code", "invalid_dest", "invalid_grant",
  "invalid_input", "invalid_package", "invalid_path", "invalid_request", "invalid_response", "invalid_stage", "invalid_ticket",
  "invalid_type", "invalid_url", "isolation_unavailable", "key_conflict", "launch_failed", "limit_reached", "link_failed", "method_not_allowed",
  "no_launcher", "no_recording", "not_available", "not_found", "not_installed", "not_recording", "offset_conflict",
  "operation_active", "output_too_large", "phone_check_failed", "phone_conflict", "phone_not_ready", "private_url",
  "push_failed", "pushing", "rate_limited", "recording_busy", "recording_failed", "redirect_limit", "relay_quota_exceeded", "request_failed",
  "runner_update_required", "signature_mismatch", "slow_down", "split_apk", "staging_full", "storage_full", "talkback_failed", "talkback_off", "timeout",
  "too_large", "too_many_notes", "tools_unavailable", "transfer_timeout", "ui_failed", "ui_unavailable", "unauthorized",
  "unavailable", "uncertain_outcome", "unsupported_abi", "unsupported_sdk", "upload_failed", "upload_too_large",
  "verification_failed", "version_downgrade", "web_page",
] as const;

export const ERRORS_DOC = "references/tasks/errors.md";
const KNOWN = new Set<string>(ERROR_CODES);
export const isErrorCode = (code: string) => KNOWN.has(code);

/** The docs link for one code, on this server (self-host links stay on the self-host server). */
export const errorDocsUrl = (baseUrl: string, code: string) =>
  `${baseUrl.replace(/\/$/, "")}/.well-known/skills/emuly-playbook/${ERRORS_DOC}#${code}`;

/**
 * Old runner names for codes the API already has. The runner keeps sending them, so phones with an
 * old runner still work: the server renames them where runner replies enter (phone-response.ts).
 */
export const CODE_ALIASES: Readonly<Record<string, (typeof ERROR_CODES)[number]>> = {
  rate_limit: "rate_limited", not_ready: "phone_not_ready", runner_error: "request_failed",
};
/** The API name for a code the runner sent. */
export const canonicalCode = (code: string) => Object.hasOwn(CODE_ALIASES, code) ? CODE_ALIASES[code]! : code;
