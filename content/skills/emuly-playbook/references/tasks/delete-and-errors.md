# Delete a phone

> Read this file only if the task deletes a phone or hits an unknown error. If not, stop reading now, and do not read the
> other files in this folder.

A phone that failed to start (its create failed, so it has no codespace) deletes at once, with no
approval and no question to the user. Any other phone: deleting is off by default. Try `DELETE /v1/phones/<id>` once. If the user turned on
**Let agents delete phones without asking**, it deletes and returns `settings_url`. Say
exactly:

> I deleted <name>. To require approval again, turn off 'Let agents delete phones without asking' at <settings_url>.

If it returns **403**, do not retry the DELETE. Create an approval request with
`POST /v1/phones/<id>/delete-requests`, show `approve_url` on one line, then poll
`GET /v1/phones/<id>/delete-requests/<request_id>?wait=25` again and again, with no sleep.
Each call returns as soon as the user clicks **Delete phone** or **Keep it**, or after 25 s.
Run the loop in the foreground, and tell the user the result at once. The approval
page is session-only; the agent can poll but never approve. When the switch is off,
mention once that it exists at **Settings › Agents**.

The request and its link last 10 minutes. `pending` means poll again, `approved` means
the browser is deleting, `done` means the phone and its codespace are gone, `denied` means
the user kept it, and `expired` means ask again.

## Errors, settings and webhooks

- If a request fails with a network error, follow "When something fails" in `SKILL.md`.
  Do not retry more than twice without saying so.
- Any **403** body may include `fix`. Call it first: an agent key that cannot delete a phone
  gets `fix: POST /v1/phones/<id>/delete-requests`. A **403** body may also include `manage_url`.
  Give the user that absolute link and say what to do on that page. Do not try to work around a 403, and never ask for a session cookie.
- Read settings with `GET /v1/settings` (no secrets) and one webhook with
  `GET /v1/webhooks/<id>` (never includes its signing secret). Both are read-only.
- Webhooks are optional. To get push notifications instead of polling, register one with
  `POST /v1/webhooks` and body `{"url":"https://example.com/emuly","events":"*"}`. List them
  with `GET /v1/webhooks`. An agent key cannot edit, test or delete webhooks.
  `phone.idle_warning` comes 5 min before an idle stop and carries `idle_stop_at`.
