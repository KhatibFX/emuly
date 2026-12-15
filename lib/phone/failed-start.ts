/**
 * A phone that failed to start: its create failed, so it is in `error` with the `pending:` placeholder
 * and never got a codespace to hold data. The user's rule (December 15, 2026): agent keys may delete
 * these without approval. Every other phone still needs the user's switch or an approved request.
 */
export function failedToStart(phone: { state?: string; codespace_name?: string | null }) {
  return phone.state === "error" && typeof phone.codespace_name === "string" && phone.codespace_name.startsWith("pending:");
}
