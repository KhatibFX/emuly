import { AppError, fail, httpsUrl, safeDownload } from "./safe-download.mjs";

// APK installs use the shared safe downloader (safe-download.mjs). This file keeps the APK words.
export { AppError, fail };

export function apkUrl(input) {
  return httpsUrl(input);
}

const HTML_TYPE = /^\s*(?:text\/html|application\/xhtml\+xml)\b/i;
const HTML_START = /^(?:\uFEFF)?\s*<(?:!doctype\s+html|html|head|body)\b/i;

/**
 * True when a download is a web page, for example a store page. An APK is a ZIP file and starts with
 * "PK". The bytes win over the content type, because some servers send an APK as text/html.
 * @param {string} contentType @param {Buffer} start the first bytes of the body
 */
export function isWebPage(contentType, start) {
  if (start.subarray(0, 2).toString("latin1") === "PK") return false;
  return HTML_TYPE.test(contentType) || HTML_START.test(start.subarray(0, 512).toString("utf8"));
}

/**
 * Store sites refuse a request that asks for an APK with one of these and an HTML page (APKMirror and
 * APKPure: 403, GitHub and F-Droid: 406). A 404 page is not here: that link is wrong, so "Check the link" fits.
 */
const PAGE_REFUSALS = new Set([401, 403, 406]);

const failWebPage = () => fail(400, "web_page", "This link returned a web page. Download the APK, then upload it.");

/**
 * @param {string} input
 * @param {{ signal: AbortSignal, maxBytes: number, write: (bytes: Buffer, total: number | null) => Promise<void>,
 *   download?: typeof safeDownload }} options
 */
export async function downloadApk(input, { signal, maxBytes, write, download = safeDownload }) {
  let type = "", started = false;
  /** @type {Buffer | undefined} one byte cannot show "PK", so it waits for the next chunk */
  let held;
  const begin = async (bytes, total) => {
    if (isWebPage(type, bytes)) failWebPage();
    started = true;
    await write(bytes, total);
  };
  const result = await download(input, { signal, maxBytes,
    onResponse: ({ status, contentType, encoded }) => {
      type = contentType;
      // A compressed body has no readable first bytes, so only the content type can tell.
      if ((encoded && status === 200 || PAGE_REFUSALS.has(status)) && HTML_TYPE.test(contentType)) failWebPage();
    },
    write: async (bytes, total) => {
      if (started) return write(bytes, total);
      const start = held ? Buffer.concat([held, bytes]) : bytes;
      if (start.length < 2) { held = start; return; }
      await begin(start, total);
    },
    accept: "application/vnd.android.package-archive, application/octet-stream",
    messages: { tooLarge: "APK files must be 1 GiB or smaller.", encoded: "Use a direct, uncompressed APK download.",
      status: () => "The download server did not return an APK. Check the link." } });
  if (!started && held?.length) await begin(held, null);
  if (!result.bytes) fail(400, "empty_apk", "The downloaded file is empty.");
}
