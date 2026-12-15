# Error codes

> Read this file only when an error's `docs` link points here. Read only the section for that code.

Every `/v1` error is JSON with a stable `error` code and a one-line `message`. It may also have:

- `fix`: the next call to make, with real ids. `{"same_request": true}` means send the same request again.
- `then`: the call after `fix`. `if_fix_fails`: the step when `fix` did not work.
- `retry_after` (seconds, also in the `Retry-After` header) and `max_retries`. Do not retry more often.
- `needs_user: true` and `user_url`: only the user can do this step. Give them the link and say what to do.
- `ran` (adb only): `false` = did not run, safe to retry. `true` = it ran. `"unknown"` = it may have run.

Never retry more than `max_retries` times. Then tell the user what failed.

## access_denied
The user said no on the device sign-in page. Do not ask again unless the user asks you to.

## adb_busy
Another adb command held the phone too long. Wait a few seconds and send the same request, at most `max_retries` times.

## adb_failed
The adb command failed on the phone, or its reply was lost. Read `ran`. With `ran: "unknown"`, check the
screen first (`fix`). Send the command again only if the change is not there, with an `Idempotency-Key`.

## adb_timeout
The adb command took longer than `timeout_s`. It may still have run (`ran: "unknown"`): follow `fix`. For a
slow command, send a larger `timeout_s`.

## adb_unavailable
adb on the phone is not ready, often just after boot. Wait `retry_after`, then retry.

## authorization_pending
Device sign-in: the user has not approved yet. Poll again after `interval` seconds.

## bad_event
A webhook event name is not known. Use `"*"` or names from `GET /v1/webhooks`.

## bad_signature
A signed request did not match. Do not retry with the same body.

## busy
Another request for this phone is still running. Wait `retry_after` seconds and send the same request,
at most `max_retries` times.

## cache_missing
The phone no longer has the APK that the install offered to reuse. Send the chunks, then call
`complete` again.

## cancelled
Someone cancelled the install or file fetch. Start it again only if you or the user still want it.

## checksum_mismatch
The downloaded file's SHA-256 is not the `sha256` you sent. Nothing was pushed. Check the link and the hash.
Do not retry with the same values.

## connection_unavailable
Emuly could not reach the phone. Read the phone with `GET /v1/phones/<id>` before you retry.

## denied
The user kept the phone on the delete approval page. Do not delete it.

## dest_exists
The file at `dest` exists. Choose another `dest`, or send `"overwrite": true` only if the old file can go.

## digest_mismatch
An upload chunk failed its integrity check. Send the same chunk again.

## direct_upload_unavailable
The direct upload route is off for this phone. Use `POST /v1/phones/<id>/app-installs`, or the CLI.

## download_failed
The download server gave an error or the download broke. Check that the link is a direct HTTPS file link, then try again once.

## empty_apk
The downloaded file is empty. Check the link.

## encoded_download
The server sent a compressed download. Use a direct, uncompressed file link.

## expired_token
The device code or setup code is too old. Start the sign-in again with `POST /v1/agent/device`.

## ffmpeg_failed
ffmpeg could not make the image. Use smaller values (`fps`, `count`, `scale`), then retry once.

## ffmpeg_missing
ffmpeg is not in this codespace. Follow `fix`: stop the phone, then start it. The setup installs ffmpeg.

## forbidden
The request is not allowed: a cross-site call, or an agent key without this right. If the body has
`fix`, call it: for a phone delete, `fix` is `POST /v1/phones/<id>/delete-requests`, and the user
approves at `approve_url`. If the body has `manage_url`, the user can change the right there.
Do not work around a 403.

## github_refused
GitHub said no. `reason` says why:

| `reason` | What to do |
|---|---|
| `billing` | The Codespaces hours or spending limit ran out. Give the user `user_url`. Do not retry. |
| `signed_out` | The GitHub sign-in is gone. The user signs in again (`fix`). |
| `sso_required` | The organization needs SAML sign-in. Give the user `user_url`. |
| `org_blocked` | The organization blocks Emuly. The user requests org access at `user_url`, or uses another repository. |
| `no_access` | The account cannot use the template repository. Tell the user. |
| `machine_unavailable` | GitHub has no such machine in this region now. Tell the user. |
| `rate_limited` | GitHub is busy. Wait `retry_after`, then send the same request. |
| `github_down` | GitHub had an error. Wait `retry_after`, then send the same request. |
| `other` | Show `message` to the user. |

## grid_page_out_of_range
The frame grid has fewer pages. `message` gives the valid page range. Use a page in that range.

## image_too_large
The image is larger than 8 MB. Use smaller values (`fps`, `count`, `scale`).

## incomplete
The upload is not complete, or the file has the wrong size. Read the installation, send the missing chunks, or start the install again.

## install_failed
Android did not install the APK. Check the file. Each new install needs a new `key`: the old one gives back the old job. Read `message`, and tell the user if you cannot fix it.

## installing
The install has started and cannot be cancelled. Wait for it to finish.

## invalid_apk
The file is not a valid, signed, standalone APK. Choose another file.

## invalid_chunk
The upload chunk is wrong: a bad offset, size or body. Read the installation and send the right chunk.

## invalid_code
The setup code or device code is wrong. Check it, or start the sign-in again.

## invalid_dest
`dest` is not allowed. Use a file path under `/sdcard/` or `/data/local/tmp/`, with no `.`, `..` or `//` parts.

## invalid_grant
The sign-in grant is not valid any more. Start the sign-in again with `POST /v1/agent/device`.

## invalid_input
Your request is wrong. `field` names the bad key (or `header` the bad header, or `path` a path with
bad percent-encoding). `allowed` lists the values or gives `{min, max}`. A body key that the route
does not take is also `invalid_input`, and then `allowed` lists the keys that it takes. `example`
(app installs, file fetches and app open) is a body that works: put your own values in it. Fix the
request. Do not send it again unchanged.

## invalid_package
The package ID is not valid. Use a `packageId` from `GET /v1/phones/<id>/apps`.

## invalid_path
The path in the request (for example an adb file path) is not allowed. Change it.

## invalid_request
The request is missing a part or has a wrong shape. Read `message` and fix the request.

## invalid_response
The phone sent a reply Emuly could not read. Retry once. If it fails again, read the phone's state.

## invalid_stage
The installation does not take file chunks now. Read its `stage`.

## invalid_ticket
The direct upload ticket is missing, expired or for another install. Get a new one with `GET /v1/phones/<id>/app-installs/<install>?direct=1`.

## invalid_type
The body has the wrong content type. Send the APK chunk as `application/octet-stream`.

## invalid_url
The URL is not valid. Use HTTPS on port 443, with no user name, password or `#` part.

## isolation_unavailable
The phone cannot check APKs safely now. Follow `fix`: stop the phone, then start it. The setup repairs it.

## key_conflict
This `key` belongs to another file or fetch. Use a new `key` for a new request.

## launch_failed
Android could not open the app. List apps with `GET /v1/phones/<id>/apps`, then retry once.

## limit_reached
The account has its most phones. List them (`fix`) and reuse one. Ask the user before you delete a phone.

## link_failed
The phone could not set up the link. Read `message`. Retry once, then tell the user.

## method_not_allowed
This path does not take this HTTP method. `allowed` (and the `Allow` header) lists the methods
that it takes. Send the request again with one of them.

## no_launcher
The app has no launcher screen, so it cannot open. Use adb (`am start`) with a named activity.

## no_recording
No recording exists. Start one with `POST /v1/phones/<id>/recording/start`.

## not_available
This feature is not on for this server or phone. For `agent-device`, the phone must exist, be
ready, and run a current setup. Do not retry the same call unchanged.

## not_found
No such phone (or webhook, or request) on this account. List with `GET /v1/phones` and use a real id.
For "Installation not found.", list the installs (`fix`). A phone restart or a runner update clears finished
installs, and each one is cleared after 24 hours. Check the apps before you install again: the app may be there.

## not_installed
The app is not on the phone. List apps (`fix`) and use a real `packageId`, or install the app first.

## not_recording
No recording runs now. Start one first.

## offset_conflict
The chunk offset is not the next byte. Read the installation (`fix`) and send from `bytesReceived`.

## operation_active
Another install or file fetch runs on this phone. Read it (`fix`), then wait for it or cancel it.
For an install, `active` has its `id`, `filename`, `stage`, `bytesReceived` and `totalBytes`. If `fix` has
`repeat_until`, repeat it until `stage` is one of those values, then send your request again. An upload (`uploading`)
waits for its chunks: send the rest, call `complete` if `bytesReceived` equals `totalBytes`, or cancel it. `cancel` is the call that stops it.
Use `cancel` only if you started that install or the user agrees. An older phone runner sends no `active`.

## output_too_large
The adb output is too big to send back (`ran: true`, so it ran). Write it to a file on the phone, then
pull the file, or ask for less output.

## phone_check_failed
The phone did not answer a file check. Retry once. If it fails again, read the phone's state.

## phone_conflict
The phone is in the wrong state for this step, or another step holds it. With a `fix`, read the phone,
then do the step that fits its state. For adb, wait for the first command to finish, then retry.
With `reason: "duplicate"`, GitHub has two codespaces for this phone: give the user `user_url` to delete
the extra one. Do not retry before that.

## phone_not_ready
The phone is not running with Android ready. `fix` depends on the phone's stage: a stopped phone needs a start,
then a wait. A starting or booting phone only needs a wait: do not start it again. A stopping phone, or one
that Emuly is renewing (`keeping`), needs a wait for `stopped`, then a start. After a stop that was not
confirmed, `fix` is a new stop.

## private_url
The URL points to a private or local address. Use a public download link.

## push_failed
adb could not copy the file to the phone. Read `message`. Check storage, then retry once.

## pushing
The file copy to the phone has started and cannot be cancelled. Wait for it to finish.

## rate_limited
Too many requests. Wait `retry_after` seconds. To wait for a phone, use
`GET /v1/phones/<id>?wait_for=ready` instead of starting it again.
For "Two installations are already active", two other phones on the account have an active install. List the
phones (`fix`) and read `GET /v1/phones/<id>/app-installs` on each other running phone. Wait for one to end, or
cancel one only if you started it or the user agrees. Then send the install again.

## recording_busy
A recording runs. Read it (`fix`). Stop it only if you started it. Do not stop the user's recording.

## recording_failed
The recording failed. Read `message`. Discard it, then start a new one.

## redirect_limit
The download has more than 5 redirects. Use the final, direct file link.

## request_failed
Something failed on the way. Retry once after `retry_after`. With `ran: "unknown"` (adb), check the
screen first instead. If it fails again, tell the user and give them the `report` link.

## runner_update_required
The phone runs an old Emuly runner. Follow `fix` (update it, and repeat until `ready`). If that fails,
follow `if_fix_fails` (stop the phone; the next start gets the new runner).

## signature_mismatch
The installed app has another signing certificate. Ask the user before you uninstall it: its data goes too.

## slow_down
Device sign-in: you polled too fast. Add 5 s to `interval` and keep polling.

## split_apk
This is a split APK set. Use a standalone or universal APK.

## staging_full
The upload area is full. Wait for other uploads to finish, or cancel old ones.

## storage_full
The phone has no free storage. If `message` says "free disk space", the codespace disk is too low and uninstalling apps
does not help. An install from a link needs 2 GB free and an upload 1 GB plus the APK size, so upload the APK first. Ask the user before you delete apps or files. Then read `GET /v1/phones/:id`. If it has `storage.state` `"old"`, the phone uses an older, larger codespace image: tell the user, and offer to make a new phone. Ask before you delete the old one.

## talkback_failed
A TalkBack step failed on the phone. Send the same step again. If it fails twice, send `{"action":"off"}`, then `{"action":"on"}`.

## talkback_off
TalkBack is off. Send `{"action":"on"}` to the same route (the reply's `fix`), then repeat the step.

## timeout
The phone did not answer in time, often just after boot. Wait `retry_after`, then send the same request.

## too_large
The file is larger than the limit in `message`. Use a smaller file.

## too_many_notes
This recording has the most notes it can keep. Stop it and start a new one for more notes.

## tools_unavailable
The APK tools are missing on the phone. Follow `fix`: stop the phone, then start it. The setup installs them.

## transfer_timeout
The APK transfer took too long. Start the install again.

## ui_failed
The phone could not read its screen layout. Retry once, or use `GET /v1/phones/<id>/screenshot`.

## ui_unavailable
The phone could not read its screen layout now. Wait a second and retry, or use a screenshot.

## unauthorized
The key or session is missing or not valid. `reason` says which. Sign in again with the device sign-in (`fix`).

## unavailable
A short outage, for example a GitHub token refresh. Wait `retry_after`, then retry.

## uncertain_outcome
The install stopped while it ran. It may or may not be installed. List apps before you install again.

## unsupported_abi
The APK does not support this phone's processor. Use a universal APK.

## unsupported_sdk
The APK needs another Android version. Use an APK for this phone's Android version.

## relay_quota_exceeded
The account sent its daily limit of APK bytes (500 MB) through the Emuly relay. Only the relay path for APKs
stops: adb, screenshots and every other route still work. Do not retry the relay. Follow `fix`: create the
upload with `POST /v1/phones/<id>/app-installs?direct=1` and PUT the chunks to the direct url, or run
`emuly install`. Other ways with no limit: `emuly dev` with local adb install, or `{"source":"url"}`.
`resets_at` gives the reset time (00:00 UTC).

## upload_failed
The direct upload failed on the phone. Retry the chunk once, or use the CLI.

## upload_too_large
The body is too big for this route. For an APK, use the CLI, or `POST /v1/phones/<id>/app-installs?direct=1`
and send 4 MiB chunks (`references/tasks/apps.md`). `/adb/upload` takes at most 16 MB, because GitHub's
port proxy refuses a larger body. Follow `fix` when the answer has one.

## verification_failed
Android did not confirm the installed version. List apps, then install again if it is not there.

## version_downgrade
The APK is older than the installed app. Send `allowDowngrade: true` to keep the data, or use a newer APK.

## web_page
The install link returned a web page, such as a store page, not an APK. Do not send the same link again.
Download the APK file, then upload it: `node emuly.mjs install <phone> app.apk`. Or send the direct HTTPS link of the
APK file. A direct link that is expired or needs a login can give this error too: get a new link.
