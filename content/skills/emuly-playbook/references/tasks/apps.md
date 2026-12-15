# Files, installs and downloads

> Read this file only if the task installs an APK or moves a file. If not, stop reading now, and do not read the
> other files in this folder.

**Install an APK with the CLI.** Run `node emuly.mjs install <phone> app.apk [-r] [-t] [-g] [-d]`.
Get the file with `curl -fsSL "$EMULY_BASE_URL/v1/cli" --create-dirs -o ~/.config/emuly/emuly.mjs`. It needs Node 22 and the
same key and base URL as the API. It checks the size and picks `/adb`, `/adb/upload` or the Apps
endpoint. It prints one line of JSON with `ok`, `route` and the adb output. Use the routes below
only when the CLI cannot run.

**Build and install again and again?** Run `node emuly.mjs dev <phone>` once
(`references/tasks/native-adb.md`). Your local `adb` then sees the phone, so `adb install -r app.apk`,
Gradle `installDebug` and Android Studio work with no upload through Emuly. On Android 11+, add
`--incremental`: the app opens before the last bytes arrive. adb falls back to a normal install when
the APK has no v4 signature.

A failed Apps or file-fetch request answers `{"error": "<code>", "message": "<text>"}`, the same
shape as every other `/v1` route. Show `message` to the user. Act on `error`.

Send files as `multipart/form-data`. The `args` field is the same JSON array, `timeout_s`
is optional, and `file0`, `file1`, … are the uploads. In args, `@file0` stands for the
first file. The runner picks a temporary path, uses it for one command, and deletes it.

- **Install:** `["install","-r","@file0"]` or `["install-multiple","-r","@file0","@file1"]`.
  The only install flags are `-r`, `-t`, `-g`, `-d` and `--abi`.
- **Push:** `["push","@file0","/sdcard/Download/x.txt"]`. The device path must be under
  `/sdcard/` or `/data/local/tmp/`, with no `..`.
- **Pull and bugreport:** `["pull","/sdcard/x.png"]` and `["bugreport"]` stream bytes with a
  `Content-Disposition` filename. Save them to a laptop path.

Limits: 4 MB of files on this route, 100 MB per pull or bugreport. A `@fileN` that was not
uploaded, or an uploaded file that args never references, is rejected before adb runs.

## Large files (over 4 MB, up to 16 MB)

The `/adb` route cannot take more than 4 MB: the host refuses a larger body with an HTML page.
Check the file size first. For a larger `install`, `install-multiple` or `push`, use two steps.
The PUT goes through GitHub's port proxy, which refuses one body over 16 MiB. So for more than
16 MiB in total, step 1 answers `413 upload_too_large` with the route to use:
an APK goes to the Apps endpoint with `?direct=1` (below), and a large push uses `file-fetches`.

1. `POST /v1/phones/<id>/adb/upload` with JSON
   `{"args":["push","@file0","/sdcard/Download/x.zip"],"files":[{"name":"x.zip","size":N,"sha256":"<hex>"}]}`.
   `size` is in bytes. `sha256` is the lowercase SHA-256 of the file. `timeout_s` is optional.
2. The answer has `url`, `method` and `headers`. Within 60 s, send `PUT <url>` with those
   headers and the bytes of file0, file1, … one after another as the body. Use
   `curl -X PUT -H "Authorization: …" -H "Content-Type: application/octet-stream" --data-binary @x.zip <url>`.

The answer is the usual `{exit_code, stdout, stderr}`. The ticket works once and only for those
args and files: for a retry, repeat step 1. `401 invalid_ticket` means the ticket expired or was
used. If step 1 returns `503 direct_upload_unavailable`, or the PUT cannot reach `app.github.dev`,
use the Apps endpoint below for an APK. That endpoint sends 4 MiB chunks.

## Download a public URL to the phone

The phone has no `curl` or `wget`. To put a public file on the phone, let the codespace
download it. The bytes do not pass through your machine or the 4 MB limit.

`POST /v1/phones/<id>/file-fetches` with JSON
`{"key":"<new uuid>","url":"https://...","dest":"/sdcard/Download/data.json"}`.
Optional: `"sha256":"<lowercase hex>"` (the push happens only if the file matches) and
`"overwrite":true` (without it, an existing `dest` is an error). The answer is `202` with an `id`.
Poll `GET /v1/phones/<id>/file-fetches/<id>` until `stage` is `done`, `failed` or `cancelled`.
The stages before that are `downloading`, `verifying` and `pushing`. A `done` fetch has `sha256`.
Stop a fetch with `POST /v1/phones/<id>/file-fetches/<id>/cancel` (not during `pushing`).

Rules:
- `url`: HTTPS on port 443, no `user:pass@`, no `#fragment`, at most 5 redirects. Every address
  must be public: localhost, private networks, link-local and cloud metadata addresses fail
  with `private_url`. No cookies or auth headers are sent, so a URL that needs a login fails.
- `dest`: a file path under `/sdcard/` or `/data/local/tmp/`, with only letters, digits,
  `.`, `_`, `-` and `/`. No `..`, and not a folder.
- Limits: 1 GiB, 10 minutes, one fetch at a time per phone, 6 starts a minute.
  A compressed (`Content-Encoding: gzip`) answer fails with `encoded_download`.
- A runner restart forgets fetches: `404 not_found` on a poll means start again with a new key.
- The same `key` with the same input returns the same fetch, so a retry is safe.

Error codes in `error_code`: `invalid_url`, `private_url`, `redirect_limit`, `download_failed`
(the message has the HTTP status), `too_large`, `encoded_download`, `timeout`,
`checksum_mismatch`, `dest_exists`, `storage_full`, `push_failed`, `operation_active`,
`rate_limit`. `503 runner_update_required` means an old runner: see below.

## Install an APK with the Apps endpoint (alternative)

Use this endpoint for an APK at a public HTTPS URL: the codespace downloads it. For a local APK,
use the CLI. Without the CLI, use `/adb/upload` (above) up to 16 MB. Send a local APK here when it
is over 16 MB, when `/adb/upload` returns `503 direct_upload_unavailable`, or when the PUT
cannot reach `app.github.dev`. Every operation needs a fresh UUID in `key`.

**Straight to the phone:** create the upload with `POST /v1/phones/<id>/app-installs?direct=1`.
If the answer has `direct: {url, ticket, exp}`, send each chunk to
`PUT <direct.url>/app-installs/<operation-id>/content` with `Authorization: Emuly-Chunk <direct.ticket>`
and the same chunk headers as below. Send no `Origin` header. The ticket is valid for 10 min.
An upload over 16 MiB, or over the relay bytes left today, gets `direct` even without `?direct=1`.
If a direct chunk fails, ask for a fresh ticket once with `GET /v1/phones/<id>/app-installs/<operation-id>?direct=1`.
If that fails too, send that chunk and the rest to the Emuly URL below. Then call `complete` on Emuly.
**Daily relay limit:** each account may send 500 MB of APK chunks a day through the Emuly URL (the relay).
Direct chunks, URL installs and `emuly dev` do not count. Over the limit, the relay answers
`429 relay_quota_exceeded` with a `fix`; a create that cannot get a direct ticket is cancelled with the same answer.

- **Direct HTTPS URL:** body `{"source":"url","key":"<uuid>","url":"https://..."}`. Then poll
  `GET /v1/phones/<id>/app-installs/<operation-id>`.
- **Older version:** add `"allowDowngrade":true` to either body. It installs an older build and keeps the app data.
- **Local file:** body `{"source":"upload","key":"<uuid>","filename":"app.apk","totalBytes":N,"sha256":"<hex>"}`.
  `sha256` (lowercase SHA-256 of the APK) is optional. If the phone already has that APK, the answer
  has `"cached": true` and a `hint`: skip the chunks and call `complete` at once.
  Send the chunks only if you need a fresh upload of the file.
  Send 4 MiB chunks with `PUT /v1/phones/<id>/app-installs/<operation-id>/content`. Each chunk
  needs `content-type: application/octet-stream`, `x-upload-offset` and `x-chunk-sha256`
  (lowercase SHA-256 of that chunk). Finish with
  `POST /v1/phones/<id>/app-installs/<operation-id>/complete`.

Poll the operation until its `stage` is `succeeded`, `failed`, `cancelled`, `expired` or `interrupted`.

The operation also has `serverUrls` after validation: local server URLs inside the APK, such as
`http://localhost:3000`. If it is not empty, follow `references/tasks/local-servers.md` before the
test. The adb `install` route does not scan the APK.

If an APK endpoint returns `503` with `runner_update_required`, the phone runner is old.
Send `POST /v1/phones/<id>/apps/update` and repeat it until it returns `{"status":"ready"}`, then retry.

Read the inventory with `GET /v1/phones/<id>/apps`. Open an app with
`POST /v1/phones/<id>/apps/open` and body `{"packageId":"com.example.app"}`. It finds the launcher
activity, so do not guess one for `am start -n` or use `monkey`. Add `"restart": true` to force-stop
the app first, or `"clear_data": true` to wipe its data first (like `pm clear`). The reply's
`foreground` names the activity now in front, so no `pidof` or screenshot check is needed.

## Chunked APK upload (no CLI)

Prefer `node emuly.mjs install`, then `/adb/upload` up to 16 MB, then the direct chunks above
(`?direct=1`). Send chunks to Emuly only when those fail: each chunk passes through Emuly's server,
so this route is the slowest.

Create an `upload` operation with `sha256`. If the answer has `"cached": true`, skip the chunks and
call `complete`. If `complete` returns `409 cache_missing`, send the chunks and call `complete` again.
Otherwise send 4 MiB chunks with
`PUT /v1/phones/<id>/app-installs/<operation-id>/content`. Each chunk needs
`content-type: application/octet-stream`, `x-upload-offset` and `x-chunk-sha256`
(lowercase SHA-256 of that chunk). Finish with
`POST /v1/phones/<id>/app-installs/<operation-id>/complete`, then poll the operation
until its `stage` is `succeeded`, `failed`, `cancelled`, `expired` or `interrupted`.

This script works on Linux and macOS:

~~~bash
file="$HOME/app.apk"
opkey=$(cat /proc/sys/kernel/random/uuid 2>/dev/null || uuidgen | tr '[:upper:]' '[:lower:]')
total=$(wc -c < "$file" | tr -d ' ')
apksha=$( (sha256sum "$file" 2>/dev/null || shasum -a 256 "$file") | cut -d' ' -f1)
op=$(curl -sS -X POST "$base/v1/phones/$id/app-installs" -H "$auth" -H "$skill" -H "content-type: application/json" \
  --data "{\"source\":\"upload\",\"key\":\"$opkey\",\"filename\":\"$(basename "$file")\",\"totalBytes\":$total,\"sha256\":\"$apksha\"}")
opid=$(printf '%s' "$op" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
offset=0
# The phone already has this APK: send no chunks.
case "$op" in *'"cached":true'*) offset=$total ;; esac
while [ "$offset" -lt "$total" ]; do
  chunk=$(mktemp)
  dd if="$file" of="$chunk" bs=4194304 skip=$((offset / 4194304)) count=1 2>/dev/null
  sha=$( (sha256sum "$chunk" 2>/dev/null || shasum -a 256 "$chunk") | cut -d' ' -f1)
  curl -sS -X PUT "$base/v1/phones/$id/app-installs/$opid/content" -H "$auth" -H "$skill" \
    -H "content-type: application/octet-stream" -H "x-upload-offset: $offset" -H "x-chunk-sha256: $sha" \
    --data-binary "@$chunk"
  offset=$((offset + $(wc -c < "$chunk" | tr -d ' ')))
  rm -f "$chunk"
done
curl -sS -X POST "$base/v1/phones/$id/app-installs/$opid/complete" -H "$auth" -H "$skill"
curl -sS -H "$auth" -H "$skill" "$base/v1/phones/$id/app-installs/$opid"
~~~
