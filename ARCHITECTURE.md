# 4irl-notifs — Architecture

Self-hosted notification hub for the 4IRL app family, built on [ntfy](https://ntfy.sh). Consuming
apps (urls4irl, chores4irl, …) provision users and send **personalized** notifications, both through delivery-api with their own key; end users
receive only their own messages. This doc is the single source of truth for how it works and how it's
wired in Cloudflare — enough to operate and debug it. For how a *client app* integrates, see
[`docs/app-integration-guide.md`](docs/app-integration-guide.md).

## Components

| Component            | Tech                                            | Host                     | Role                                                                              |
| -------------------- | ----------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------- |
| **ntfy**             | ntfy `v2.26.0`, Docker (VPS)                    | `notifs.4irl.app`        | Pub/sub server. Topics, users, ACLs, tokens. `auth-default-access: deny-all`.     |
| **provisioning-api** | Go, Docker (VPS)                                | none (compose network only, no public hostname; the public route, its Access app and the origin port were removed when the runbook ran 2026-11-05) | Creates ntfy users/tokens/ACLs by shelling to the `ntfy` CLI. HTTP API (`/v1/*`), callable only by delivery-api with the internal credential. |
| **delivery-api**     | Go + Postgres, Docker (VPS)                     | `notifs-delivery.4irl.app` (Tunnel → `127.0.0.1:8300`) | Generic delivery service: `/healthz`, `/readyz`, the operator `/v1/admin` registry API, `/v1/messages` (submit, status read and `DELETE` cancel), the app-scoped `/v1/apps/{app_id}/…` CRUD (including the app-key-only `GET /v1/apps/{app_id}/reminders/catalog` and `PUT /v1/apps/{app_id}/reminders/catalog`, dark 503 when unwired and wired unconditionally, and `/personal-destinations`, with the operator `/v1/admin/personal-destinations` moderation routes), the app provisioning door `/v1/apps/{app_id}/{provision,deprovision,set-password,reset-password,ntfy-publisher}` (the only way an app reaches provisioning-api), the operator provisioning relay under `/v1/admin` (`provision`, `deprovision`, `reset-password`, `users`, `test-notify`, `apps/{app_id}/…`), `GET /healthz/provisioning`, the app identity exchange `/v1/app-identity/exchange`, the operator `/v1/admin/app-identity/*` approvals and the operator `/v1/admin/scheduled-messages` list and cancel, and the operator `GET /v1/admin/held-failures` list and `GET /v1/admin/held-messages` counts, the operator `POST /v1/admin/apps/{app_id}/rename`, the operator reminders routes under `/v1/admin/reminders/apps/{app_id}` (`GET` summary with settings, loop health, state counts and fallbacks; cursor-paged `GET .../groups`, `.../items`, `.../preferences` and `.../fires`; and `PATCH .../settings` for pause and the per-tick send cap override; dark 503 `reminders unavailable` when unwired, 404 `unknown_app` for an app the hub does not know; a pause or cap change applies from the next loop tick, not mid-tick, so a tick already in flight may still send up to its cap), plus the watchdog Worker's bearer-protected `POST /v1/watchdog/report` and `GET /v1/watchdog/targets` (the opted-in outside-probe list). Runs an in-process delivery worker (SSRF-guarded webhook and Discord sinks, an ntfy sink, and `to.recipient` delivery), a scheduled-message releaser (`RunReleaser`, 1 s), a held-message releaser (the same `RunReleaser` with kind `held`, 5 s, always on whatever `DELIVERY_HOLD_UNROUTED` is), a retention sweeper (which also purges expired reminder items and old reminder fire-ledger rows, 35-day floor, always on), the heartbeat checker (30 s tick; it leaves watchdog-owned checks alone: an owned pass run before the startup hold-off resets any stale down (one takeover recovery alert when its DOWN was already delivered, none for an unsent DOWN) and keeps them alive, the due scan skips them, and the tick, the prober and `GET /v1/watchdog/targets` share one predicate) and the heartbeat prober (website probe loop, 10 s scan, bounded concurrency), plus, only when `DELIVERY_REMINDERS_ENABLED=1` (default off in the code and the dev compose file, on in `docker-compose.prod.yml`), the reminders loop (60 s scan, `internal/reminders/engine`; `DELIVERY_REMINDERS_TICK_SECONDS` shortens it on the test stack only). Cloudflare Access is the network gate in front of it (path-scoped Access apps below); on top of that every app-facing endpoint needs the calling app's own delivery key, so the service knows which app is calling (see "App identity"). |
| **person-service**   | Cloudflare Worker + D1                          | `notifs-people.4irl.app` | Reverse index `person_hash → email`. No auth of its own (Access is its boundary). |
| **admin UI**         | React/Vite → Cloudflare Pages + Pages Functions | `notifs-admin.4irl.app`  | Human console. SPA + same-origin `/people`, `/apps` and `/delivery/*` proxy Functions. |
| **watchdog**         | Cloudflare Worker (cron `*/5`) + one Workers KV key | none (cron-only, `workers_dev = false`) | External monitor on Cloudflare's network, independent of the VPS. Probes delivery-api `/readyz` (including `heartbeat_checker.stale`; a stale or malformed `heartbeat_prober` also pages, an absent one is tolerated so an older delivery-api stays quiet), provisioning-api (target id `provisioning-api`, probed through delivery-api `GET /healthz/provisioning`; reachability only, it does not detect internal-credential drift) and ntfy `/v1/health` through the Tunnel with the `notifs-watchdog` service token, and the urls4irl website (target id `urls4irl-site`, `https://urls.4irl.app/health/deep` through the urls4irl tunnel with the `X-Health-Token` header from the `HEALTH_TOKEN_URLS4IRL` secret, no Access token and not via the hub; a `deepHealthTarget` under the 4IRL deep-health contract, up only when the JSON body has `status` `Success`, `components.postgres`, `components.session_redis` and `components.metrics_redis` are present, and every reported component is `up`), keeps last-known state in KV, and posts changes, held-message alerts and a daily summary (16:00 UTC) to a dedicated Discord webhook. Held alerts read the status-neutral `held` block of `/readyz`: a first alert fires when the oldest held message is 15+ minutes old, 25+ messages are held, or 1+ heartbeat alert is unassigned; a reminder follows once per UTC date at 16:00 while anything is held; a `HELD CLEARED` note posts after two consecutive fresh all-zero runs. The alert state is an optional `held` object in the version-1 KV document (omitted while no alert is open). Pending-health alerts read the sibling `pending_health` block of `/readyz` (health destinations with no webhook URL yet that hold parked deliveries; an absent, unavailable or malformed block is ignored and leaves open alerts untouched): one `PENDING HEALTH` line per destination once its oldest waiting delivery is more than 3600 s old (a name and app id are sanitised and truncated to 40 characters; a disabled destination is marked `(disabled)`, an operator-owned one reads `operator`; at most 5 new alerts per run plus an `…and N more` line, and only the destinations named are recorded so the rest follow on later runs), then silent while the destination stays listed (even if its age dips under the threshold). A fresh, untruncated block that no longer lists it posts one neutral `PENDING HEALTH CLEARED` line (messages filled, expired or removed); a stale block or one with `destinations_more > 0` never clears an alert, though a stale one may still open it. State is an optional `pending_health` object keyed by destination id (`{alert_since, name}`, omitted while none is open), and decisions only run on a loaded KV state. Each run also fetches the operator-chosen external probe list from delivery-api `GET /v1/watchdog/targets` (bearer `WATCHDOG_REPORT_TOKEN` plus the Access service token, 5 s timeout), keeps the last good copy in a second KV key `external_targets` (a failed fetch is retried once after the probe retry delay before falling back to the copy; the copy is written when the list changes, and otherwise refreshed at most every 30 minutes so its `confirmed_at` stamp stays current, at most 48 puts a day on a healthy day and no put on the other runs), and probes up to 12 of those checks (target id `probe-<check id>`) beside the hardcoded ones: an unauthenticated GET with `redirect: manual` (unauthenticated unless the targets response flags the check with `send_access_token` and the dedicated probe Access token secrets are set: the Worker then sends that token to that URL only. The saved list keeps the flag too, and trusts it only while `confirmed_at` is at most 90 minutes old; an Access check whose saved flag is older (or has no stamp) is never fetched, so it is never probed unauthenticated and never reported DOWN. An unchanged list rewrites `confirmed_at` only once the stored stamp is at least 30 minutes old (`CACHE_CONFIRM_REFRESH_MS` in `watchdog/src/external.ts`, which keeps KV puts to about 48 a day), so the stamp can trail the last successful fetch by up to 30 minutes: a cached flag stays trusted for 60-90 minutes after the list goes down, and the "last confirmed N ago" age in `TARGET LIST UNAVAILABLE` and `NOT CHECKED` can overstate the real age by up to 30 minutes), up when the status is in `expected_statuses` (a listed 3xx counts) and the body (first 64 KiB) holds `body_match` when set, with the check's own timeout (at most 8 s) and the same retry. The hardcoded probes never wait on the list; external probes run through a pool of 4. When the fetch fails the cached list is used, and with no cache the run probes the hardcoded targets only (`source=none`: every prior outside-check state is carried forward unchanged and reported as not checked, with no DOWN or RECOVERED line). A target leaving the list (unticked, paused, deleted) is dropped silently. Every Discord line about an external target (DOWN, RECOVERED and the daily summary's up and down lines) names it by the check's display label when one is set, else `<app_id> / <name>`, in bold with Discord markdown escaped; two targets that resolve to the same name (a labelled one and an unlabelled one included) each get ` (<app> / <name>)` appended, and the `probe-<n>` id appears only in logs and the report (names come from this run's specs, never stored in KV). The summary adds a stale-list status line when the run used the cache or no list. A list outage (any run without a fresh list) is tracked in an optional `list_outage` object in the state document: the first failed run posts nothing, the second consecutive one posts `TARGET LIST UNAVAILABLE` (with the cause and the age of the saved list), and the first fresh run after an alerted outage posts `TARGET LIST BACK`. Access checks whose saved flag is too old to trust are listed once, under the outage line, as `NOT CHECKED` (their last state is carried forward, with no DOWN or RECOVERED line, and they appear in the summary as not checked); the outage section comes first in the post and is capped at 800 characters (at most 8 bullets, then `+N more`). Not-checked targets are left out of the report push, so the admin card shows them as absent. A failed probe is retried once after 30 s and only the retry's verdict can alert, so a transient failure (a stray 520, or the few seconds a production deploy takes to recreate the containers) stays quiet; each attempt (`watchdog: probe id=… attempt=… ok=… http=… duration_ms=…`) and each run (`watchdog: run state=… up=… down=… transitions=… discord=… kv_write=… duration_ms=… held=none/absent/ok/stale held_alert=open/closed pending_health=none/absent/ok/stale pending_alerts=<n open, always 0 on a run whose KV state was not loaded> report=pushed/failed/skipped external=<n probed> external_source=fresh/cache/none list_outage=none/pending/alerted/skipped not_checked=<n untrusted this run>`, plus one `watchdog: external_targets source=… count=… dropped=… http=… duration_ms=…` line) is logged and kept by Workers Logs. At the end of every run that produced probe results (after every Discord post and KV write, and also when the Discord post or the KV read failed) the Worker makes one best-effort `POST` of the run summary to delivery-api `/v1/watchdog/report` (bearer `WATCHDOG_REPORT_TOKEN`, the Access service token, 5 s timeout); a failure or timeout is logged as `report=failed` and never changes alerts or KV, and `report=skipped` means no token is set. A KV read that throws with nothing to post skips the state write, so the summary date and each target's `since` are not reset. |
| **setup page**       | React/Vite → Cloudflare Pages (static)          | `notifs-setup.4irl.app`  | Public ntfy setup walkthrough linked from every app. No API calls, no Access. See "Setup page". |

Two live environments: **local** (docker-compose: ntfy + person-service + provisioning-api + delivery-api + Postgres) and
**production** (the VPS + Cloudflare). ntfy + provisioning-api + delivery-api (with its Postgres) run on
the VPS; person-service + admin UI are Cloudflare-native.

### delivery-api endpoints

- `GET /healthz`, `GET /readyz` — liveness and readiness (database reachable, migrations current).
  `/readyz` also carries `heartbeat_checker: {last_tick_at, stale}` (`stale` when the checker has not
  ticked for 90 s) and `heartbeat_prober: {last_tick_at, stale}` (the same shape and 90 s threshold for the
  website probe loop). Staleness never changes the status or the HTTP code, because the prod compose
  healthcheck probes `/readyz` and a stalled checker must not mark the container unhealthy; the watchdog
  and the admin status card interpret the field instead.
  When `DELIVERY_REMINDERS_ENABLED` is on (default off in the code and the dev compose file, on in production) `/readyz` also carries
  `reminders: {last_tick_at, stale}` for the reminders loop (`stale` after 180 s without a completed tick); the
  key is absent when the flag is off. Right after boot, before the first tick completes, it shows
  `last_tick_at: null` and `stale: true`. It is report-only and the watchdog does not act on it.
  `/readyz` also carries a `held` block on `200 ok` and `503 schema_mismatch` bodies (never on `503
  unavailable`): `{available, stale, as_of, total, messages: {count, oldest_held_at, oldest_age_seconds},
  unassigned_alerts: {count}, apps: [{app_id, count}], apps_more}`. `messages.count` is held app messages
  (`held_at IS NOT NULL`); `unassigned_alerts.count` is pending heartbeat alerts on checks with no
  deliverable destination; `total` is their sum. `apps` lists apps with held messages by count desc then
  app id, capped at 20 with `apps_more` for the rest. The counts are cached in memory for 30 s;
  `oldest_age_seconds` is computed at serve time. A failed refresh after a success serves the last good
  counts with `stale: true`; with no prior success the block is exactly `{"available": false}` and must be
  treated like an absent block, never as zero. Like the checker fields it is status-neutral: it never
  changes the status or the HTTP code. Accepted exposure: `/readyz` is readable by every per-app service
  token (the whole-hostname Access app admits them; only `/v1/admin` is restricted to the proxy token), so
  any app token can read other apps' ids and held counts; the operator accepted this.
  `/readyz` also carries a sibling `pending_health` block (same status rules as `held`: on `200 ok` and
  `503 schema_mismatch`, never on `503 unavailable`, never changes the status or code; omitted when no
  reporter is configured): `{available, stale, as_of, destinations: [{id, name, owner_app_id, enabled,
  waiting_count, oldest_waiting_at, oldest_age_seconds}], destinations_more}`. It lists health-kind
  destinations with no URL (`sealed_secrets IS NULL`, enabled or not) that have at least one `parked`
  delivery, ordered by `oldest_waiting_at` (`min(parked_at)`) ascending then id, capped at 20 with
  `destinations_more` for the rest. `owner_app_id` is `null` for an operator-owned row. It has its own
  in-memory cache (30 s TTL from the last attempt, single flight, 2 s refresh timeout, last good value
  served `stale: true`, exactly `{"available": false}` until the first success), separate from the held
  cache so a failure in one never touches the other. `oldest_age_seconds` is computed at serve time. The
  held and pending-health refreshes run concurrently within one `/readyz` request, so worst-case latency is
  the slower of the two, not their sum. Exposure: destination names and owner app ids are now visible to
  every token Access admits to `/readyz`, accepted as with app ids.
  A destination is deliverable when it is enabled and its type is in the supported-types set (the one
  rule held counting uses; heartbeat flush uses it too).
- `GET /v1/watchdog/targets` — the unpaused probe checks opted in to outside probing (`{"targets":[{"id":"probe-<check_id>","label":"<app_id>/<name>","display_label":"<check label>"|null,"url","expected_statuses","body_match","timeout_seconds"}]}`, ordered by check id, at most 12, `targets` never null, no credentials or has-credentials flag). It uses the same bearer as the report route (`401` with `WWW-Authenticate: Bearer` when missing or wrong; `503` while the token is unset or heartbeats are unavailable; `500 internal error` on a store error), and the whole-host Access app already covers it. Each target also carries `send_access_token` (false when the check holds its own Access token, so the Worker never sends credentials to a host that is not allowlisted). A check with `send_access_token` true is watchdog-owned: the checker tick never takes an unpaused one down, and its owned pass resets any stale down (one takeover recovery alert when its DOWN was already delivered, none for an unsent DOWN) and keeps it alive (same predicate as the prober skip and this endpoint).
- `GET`, `POST /v1/admin/access-hosts` and `DELETE /v1/admin/access-hosts/{host}` — the operator allowlist of Cloudflare Access hosts (migration 0023, table `access_hosts`; hostnames are normalised to lowercase without a trailing dot, https-only, exact match, no wildcards). Each entry reports how many outside-probed checks sit on it. A check URL on an allowlisted host skips the Access-refusal test on create and patch, the admin heartbeat view gains the admin-only `access_host_allowlisted` field, and the VPS prober suppresses allowlisted external checks (the Worker probes them from outside instead). The checker tick leaves these watchdog-owned checks alone as well: an owned pass (`SettleWatchdogOwned`, run every tick before the startup hold-off) resets any stale down (state `new`, `DownSince` retained) and keeps their anchor alive; a DOWN already delivered gets one recovery alert (`heartbeat.recovered`, body "The outside watchdog now probes this check; down since ..."), an unsent DOWN is cleared with no alert, and the due scan skips them after locking; the tick, the prober and the targets endpoint share one predicate (`AccessHostSet.SendsAccessToken`). The admin UI's primary path is the "App is behind Cloudflare Access" checkbox in the Add check and Edit forms (it registers the URL's host, treating 409 as already registered, then saves the check with outside probing on); the Heartbeats tab, Access hosts section is the manual and cleanup view (register a host by hand, see its check counts, remove it).
- `POST /v1/watchdog/report` — the external watchdog Worker's run summary (`{"run_at","targets":[{"id","ok","detail","http_status","duration_ms"}]}`, 1-16 targets, `ok` required, body at most 16 KiB).
  It needs `Authorization: Bearer <DELIVERY_WATCHDOG_REPORT_TOKEN>` (`401` when missing or wrong; `503` while the
  token is unset or under 32 bytes, so it fails closed). `200 {"stored":true|false}`: `false` when a strictly newer
  run is already stored (a retry of the same run is stored again and re-pings). Each newly stored report (not a `stored:false` one) also pings the `notifs_ops/watchdog_report`
  heartbeat check in-process (3 s timeout; a failed or missing check is only logged and never changes the response), so
  the existing heartbeat checker alerts when reports stop. `GET /v1/admin/watchdog` (operator, through the admin proxy)
  returns the latest report with `stale` (true when none, or when `reported_at` is more than 15 minutes old) and
  `stale_after_seconds`; it is never a 404. `503` on both when the store is not wired.
- `POST /v1/heartbeats/{app_id}/{name}` and `POST /v1/heartbeats/{app_id}/{name}/fail` — the app-facing
  pings (outside `/v1/admin`, so an app's Access token reaches them). They need an app key
  (`Authorization: Bearer dak_...`) whose app is the `{app_id}` in the path (another app's id is `403
  app_id does not match app key`). `200 {"app_id","name","state"}`; `404` for an unknown check. `/v1/admin/heartbeats` (`POST`, `GET`) and `/v1/admin/heartbeats/{id}` (`GET`, `PATCH`,
  `DELETE`) plus `POST /v1/admin/heartbeats/{id}/pause` and `/resume` — the operator check CRUD (Heartbeats
  tab). A check holds 0-20 destinations (a destination a check uses cannot be
  deleted); a `down` or `recovered` alert is one message per destination through the normal pipeline. With no
  destination, or none deliverable, the alert stays pending (flush clears it only after at least one deliverable
  destination accepted it; an enabled pending destination with no URL yet counts as deliverable, so its alert
  parks and clears, while a disabled one never counts; alerts are keyed per destination id) and is counted in the readyz `unassigned_alerts` block. That count covers only checks
  with no deliverable destination: an alert held solely because every deliverable destination permanently
  rejects the Submit (unknown, disabled at the registry, unsupported type at Submit) is not counted and shows up
  only in the throttled waiting log. `PATCH` with `"destinations":[]` clears them; omitted or `null` leaves them
  unchanged. The admin UI and onboard manifests accept a check with no destination (a manifest that omits destinations or lists [] clears any set in the UI on the next apply).
  A check also has an optional operator-only display label (at most 80 characters): admin create and patch accept it and admin responses carry it, while the app-scoped routes refuse any `label` key (400 `label can only be set by the operator`) and never return it.
  The ping routes bind `app_id` to the caller's key (the same model as `/v1/messages`), so one app can
  no longer ping or fail another app's check.
  **Probe checks.** `POST /v1/admin/heartbeats` also creates a website probe check: instead of
  `period_seconds`/`grace_seconds` (either key present at all, even `0` or `null`, is a 400) the body
  carries a `probe` object `{"url","expected_statuses","body_match"?,"timeout_seconds","interval_seconds","access_token"?,"external"?}`
  where `access_token` is `{"client_id","client_secret"}`. `external` (boolean, default false; on a patch
  omitted keeps it, `null` or a non-boolean is a 400) opts the check in to also being probed from outside
  the VPS by the watchdog Worker: it cannot be combined with an `access_token` (400 `probe.external cannot
  be combined with access_token`), at most 12 checks may be opted in, and a URL that needs Cloudflare Access
  sign-in is refused (a server without the outside-probe check configured answers 400
  `probe.external is unavailable: the outside-probe check is not configured`). `PATCH` takes any subset of those probe keys;
  `access_token` is a tri-state: omitted keeps the stored pair, `null` clears it, a `{client_id,client_secret}`
  pair replaces it. It is write-only: a view returns only `has_access_token`. `probe: null` on a patch is
  a 400 (`check kind is immutable`) and an unknown key at any depth is a 400. A check view gains
  `down_reason` (non-null only while `down`) and, on probe checks only, a `probe` block
  `{"url","expected_statuses","body_match","timeout_seconds","interval_seconds","consecutive_failures","failure_threshold","has_access_token","external","last_result":{"at","status","reason"}}`
  (`failure_threshold` is 3 today; read it from the view). A push ping or `/fail` on a probe check is
  `409 check is a probe check`, and an app cannot create one through `/v1/apps/{app_id}/heartbeats` (400).
  **Known-app check.** `POST /v1/admin/heartbeats` (push and probe, the operator path only) refuses an `app_id`
  that is neither in the person-service registry nor an approved delivery-api binding (the union of the two):
  `400 unknown app`, or `503 app lookup unavailable` when the lookup is missing or failing (fail closed; with
  person-service unconfigured, bound apps still succeed). The app-scoped `/v1/apps/{app_id}/heartbeats` create is
  not checked (its key implies a binding), so an app-target manifest apply (the `notifs_ops` workflow) is
  unaffected. The admin UI Heartbeats "Add check" form fills its App ID dropdown from the same union.
  Contract and client examples are in `docs/app-integration-guide.md` ("Heartbeats").
- `/v1/admin/destinations` (`POST`, `GET`) and `/v1/admin/destinations/{name}` (`GET`, `PATCH`, `DELETE`) —
  the destination registry. Destination secrets are sealed with AES-256-GCM before they are stored and
  are masked on every read. `PATCH` merges both `config` and `secrets` per key (keys not in the patch are
  kept; the merged result is validated, and nothing is written on error); neither can have a key removed
  through `PATCH`, so clearing an optional secret such as the ntfy `access_token` requires deleting and
  recreating the destination. A destination that a route, a heartbeat check or a reminder group
  (`reminder_group_destinations`, a RESTRICT foreign key) still references cannot be deleted: the delete
  is refused with `ErrDestinationInUse`, the same "in use" response over HTTP for the operator and app delete.
- `POST /v1/admin/destinations/{name}/shared-apps` (body `{"app_id"}`) and
  `DELETE /v1/admin/destinations/{name}/shared-apps/{app_id}` — operator-only, never an app route. They add or
  remove an app on the share list of an app-owned destination (table `destination_shared_apps`, max 20),
  so that app's own routes and checks may link it; the app still cannot read, change or delete it, and its
  app view never lists `shared_apps` (the admin view does). Add is idempotent and checks, in order: destination
  missing (`404`), operator-owned (`400 operator_destination_not_shareable`), the owner itself (`400
  shared_app_is_owner`), already shared (`200`, nothing else checked), the cap (`400 too many shared apps`),
  then the app is known (`400 unknown app`, `503 app lookup unavailable`). Remove is idempotent but returns
  `409 shared_app_in_use` while a check or route of that app links the destination. `shared_apps` in any other
  write body (admin PATCH, every `/v1/apps/{app_id}/destinations` body) is `400 invalid JSON body`. Lock order
  everywhere: the app-level advisory lock, then the destination row `FOR UPDATE` (unshare, teardown) or
  `FOR SHARE` (link create and patch). Limit: teardown only unbinds the app, so an app that is also in the
  person-service registry still passes the app lookup after its teardown; the guarantee that no share is
  added for a torn-down app holds for apps absent from that registry. The lookup runs inside the add
  transaction with a 3 s timeout (a timeout is `503 app lookup unavailable`).
- `POST /v1/admin/destinations/{name}/rotate-secret` (body `{"overlap_hours": 1..168}`) — webhook
  destinations only. Moves the current `signing_secret` to `signing_secret_previous`, sets
  `config.previous_secret_expires_at` to now + overlap, generates a new secret and returns it once as
  `signing_secret` beside the masked destination. `invalid overlap_hours` → 400, ntfy/discord → 422,
  unknown name → 404. A second rotation during an open overlap invalidates the first rotation's secret
  immediately.
- `GET /v1/admin/destinations/{name}/url-suggestions` and `POST /v1/admin/destinations/{name}/copy-url`
  (body `{"source":"<destination name>"}`) — operator-only, on no `/v1/apps/...` route. For a waiting
  (`pending`), app-owned discord or webhook target, the first lists the same app's filled destinations of
  the same type as `{"suggestions":[{"name","kind","masked_url","enabled","fingerprint"}]}` (never null, masked URL plus the same 8-hex
  fingerprint as the list; with no fingerprint key the list is empty);
  any other target gets an empty list and a missing one 404. The second copies the source's stored URL
  (and, for a webhook, its current signing secret, never the rotation overlap) into the target on the
  server and re-seals it under the target's name, so the URL is never returned or sent by the browser. It
  answers `200 {"destination": ...}` like `PATCH`. A target that already has a URL → 409
  `destination_already_filled`; an unusable or missing source → 409 `copy_source_unavailable` (a missing target is 404 and wins over a bad
  source; a successful copy releases the target's parked deliveries like any fill; 409, because the Pages
  proxy turns any upstream 401/403 into a 502). The copy is independent of the source: each row rotates on
  its own, so a copied row is one more consumer to update when the webhook is rotated. The copy reflects
  the source as it was read; the source is read before the target row lock, so a signing-secret rotation
  on the source in that window is not picked up.
- `/v1/apps/{app_id}/destinations` (`POST`, `GET`), `/v1/apps/{app_id}/destinations/{name}` (`GET`, `PATCH`,
  `DELETE`) and `POST /v1/apps/{app_id}/destinations/{name}/rotate-secret` — app-scoped destination CRUD with
  the same bodies, secret masking and sealing as the admin routes. It needs an app key (`Authorization:
  Bearer dak_...`) whose app is the `{app_id}` in the path (another app's id is `403`). Everything an app
  creates is `owner_kind='app'`, `owner_app_id=<app_id>`, set by the service from the key and never read from
  the body; a list returns only the app's own rows. A destination the app does not own (the operator's or
  another app's) is `404 destination does not exist`, byte-identical to an absent one on GET, PATCH, DELETE
  and rotate (so `DELETE` here is not idempotent: absent is 404). A destination another app owns that the
  operator shared with this app is still `404` here (foreign): a share makes it linkable only, never
  readable or manageable, and it is not in the list. A `name` must start with `<app_id>_` and an
  ntfy `config.topic` with `<app_id>-`, else `400`. The prefix rule does not tell `app` from `app_a`: app
  `app` may create `app_a_hook`. That is only a name collision (the row is owned by `app`, never usable by
  `app_a`, and `app_a` gets `409` creating that name until the operator deletes the squatting destination
  through the admin API), not a cross-app delivery path. A `409 destination already exists` on create also
  tells the caller that the name is occupied (by anyone), while a `GET` of a name it does not own stays `404`.
  **Registration-time SSRF check.** An app-supplied URL (`webhook` `secrets.url`, `discord`
  `secrets.webhook_url`) is validated and then resolved on create, on a PATCH that changes the URL, and on
  every `rotate-secret` (which re-checks the stored URL): the host is resolved (3 s timeout) and every
  address must pass `transport.IsPublicAddr`, else `400 secrets.url must resolve to public addresses` (or an
  unresolvable host: `... host could not be resolved`). The lookup runs before any transaction or row lock.
  It adds to, and never replaces, the dial-time guard in the delivery transport, which still refuses a
  non-public address on every attempt (a DNS name can change after registration). Operator writes under
  `/v1/admin` are never resolved at save time. If no checker is configured, an app-scoped write that carries
  a URL answers `503 destination url check unavailable` (fail closed).
- `/v1/admin/routes` (`POST`, `GET`) and `/v1/admin/routes/{id}` (`GET`, `PATCH`, `DELETE`) — the routes
  that map to destinations.
- `/v1/apps/{app_id}/routes` (`POST`, `GET`) and `/v1/apps/{app_id}/routes/{id}` (`GET`, `PATCH`, `DELETE`) —
  app-scoped route CRUD with the admin bodies, behind the same app key gate as the app destinations (the key's
  app must be the `{app_id}` in the path, else `403`). Every route an app creates is `owner_kind='app'`,
  `owner_app_id=<app_id>` and `app_pattern=<app_id>`, set by the service from the key and never read from the
  body (an `owner_*` or `app_id` body field is `400 invalid JSON body`). A body `app_pattern` may be omitted
  (it defaults to the app id) or equal the app id on `POST`; on `PATCH` it may only repeat the app id; a
  wildcard, a glob or another app's id is `400 app_pattern must be the app's own id`, so an app route can
  never match another app's messages. A route may link only destinations the app can use (operator-owned, its
  own, or shared with it by the operator): another app's unshared destination is `400 unknown destination`, the same answer as an absent one. A
  list returns only the app's own routes; a route the app does not own (the operator's, a wildcard route,
  another app's) is `404 route does not exist`, byte-identical to an absent one on `GET`, `PATCH` and
  `DELETE` (so `DELETE` here is not idempotent: absent is 404). The owner is checked on the row the store
  locked (`PATCH`) or inside the one `DELETE` statement, never in a separate read. A `409 route already
  exists` on `POST` or `PATCH` tells the caller that the pair (its app id, channel pattern) is taken by any
  route, including an operator route for that app id (the uniqueness key is global, not per owner); a `GET`
  of an id it does not own stays `404`. An ownership refusal on a read is logged at warn (app id and route
  id), the response stays identical to an absent one. The `route` objects an app receives carry
  `"owner_kind":"app"` and `"owner_app_id":"<app_id>"`. Other errors: `400 invalid route id`,
  `400 request violates a data constraint` (a database CHECK the validators did not catch, mapped
  defensively) and `413 request body too large`.
- `/v1/apps/{app_id}/heartbeats` (`POST`, `GET`), `/v1/apps/{app_id}/heartbeats/{id}` (`GET`, `PATCH`, `DELETE`)
  and `POST /v1/apps/{app_id}/heartbeats/{id}/pause` and `/resume` — app-scoped heartbeat check CRUD with the
  admin bodies, behind the same app key gate. Every check an app creates is `owner_kind='app'`,
  `owner_app_id=<app_id>` and registered under `app_id=<app_id>` (so its ping path is
  `/v1/heartbeats/<app_id>/<name>`). A body `app_id` may be omitted, empty, `null` or the app's own id, on
  `POST` and `PATCH` alike, else `400 app_id must be the app's own id`; an `owner_kind` or `owner_app_id`
  body field is `400 invalid JSON body`; `name` stays immutable (`400 app_id and name are immutable` when
  sent on `PATCH`). The `check` objects an app receives carry `"owner_kind":"app"` and
  `"owner_app_id":"<app_id>"`. Other errors: `400 invalid check id`, `400 request violates a data
  constraint` (a database CHECK the validators did not catch, mapped defensively) and `413 request body too
  large`. A check may alert only destinations the app can use (operator-owned,
  its own, or shared with it by the operator), else `400 unknown destination`. Zero destinations is also accepted (omitted, `null` or `[]` on
  create; `PATCH` `[]` clears, omitted or `null` leaves them unchanged), as on the admin routes. A list returns only the app's own checks; a check the app does
  not own (the operator's under the same `app_id`, or another app's) is `404 check not found`, byte-identical
  to an absent one on every method, `PATCH` with an empty body included. The owner travels in the row lock of
  `PATCH`, `pause` and `resume` and in the `DELETE` statement. The checker and its alert flush are unchanged:
  an alert skips a destination the check's app may not use, as before.
- `GET /v1/apps/{app_id}/reminders/catalog` and `PUT /v1/apps/{app_id}/reminders/catalog` — the app's reminder
  catalog (slot size, caps, reminder types with stages, defaults and message templates), one validated canonical
  document per app in `reminder_catalogs`. App key only (no admin route). `GET` is `200 {"catalog": …}`, with
  `null` when the app has none; `PUT` takes the bare catalog object (512 KiB cap, `413` over it), replaces the
  whole document and answers the stored canonical form (`400` with `code` `invalid_catalog` on any rule
  failure). Dark `503 {"error":"reminders unavailable"}` when the field is unwired; `main.go` wires it
  unconditionally whenever the Postgres store exists, so there is no env flag. The reminder state routes read the catalog for validation and caps, and the reminders loop reads it for templates, defaults, `sends_per_tick`, `digest_window` and `lookahead_days`.
- Reminder state routes, all app key only behind the same dark 503 (`appRemindersScoped`): `POST /v1/apps/{app_id}/reminders/state`
  (one all-or-nothing batch of group, item and preference upserts and deletes, 256 KiB cap, `200 {"applied": …}`),
  `GET /v1/apps/{app_id}/reminders/groups/{group_key}`, `GET /v1/apps/{app_id}/reminders/items/{item_key}` (adds
  `stage_epoch` and the hub-computed `expires_at`), `GET /v1/apps/{app_id}/reminders/preferences/{person_hash}`,
  `POST /v1/apps/{app_id}/reminders/snapshots` (open a resync, `201`) and
  `POST /v1/apps/{app_id}/reminders/snapshots/{snapshot_id}/commit`. A batch runs in one transaction that first locks
  the app's catalog row, validates the whole body against the catalog, writes, then checks the catalog's caps
  (`429 over_cap`; items, items hard ceiling of `2 x caps.items`, groups, persons). Errors: `400
  invalid_reminder_state`, `404 not_found` / `snapshot_not_found`, `409 no_catalog` / `snapshot_committed` /
  `snapshot_inconsistent`, `410 snapshot_expired`, `413`, `429 over_cap` / `too_many_snapshots`. An app rename is
  refused while the app has any stored reminder state. The app-facing contract is in `docs/app-integration-guide.md`.
- Operator reminders routes (behind `requireAdminReminders`; dark `503 reminders unavailable` when unwired, `404 unknown_app` for an app the hub does not know):
  `GET /v1/admin/reminders/apps/{app_id}` (summary: settings, loop health, state counts, fallbacks),
  `PATCH /v1/admin/reminders/apps/{app_id}/settings` (pause and the per-tick send cap override, applied from the next loop tick),
  and the cursor-paged lists `GET /v1/admin/reminders/apps/{app_id}/groups`, `.../items`, `.../preferences` and `.../fires`.
  See the guide's "Operator controls" section.
- `/v1/admin/apps/{app_id}/ntfy-publisher` (`POST`, `GET`, `DELETE`) — the per-app ntfy publisher token
  that `to.recipient` delivery publishes with. `POST` mints one through provisioning-api
  (`DELIVERY_PROVISIONING_URL`, sending the internal credential `DELIVERY_PROVISIONING_CREDENTIAL`;
  either unset answers 503) and stores it sealed, `GET` returns the record (never
  the token), and `DELETE` removes delivery-api's stored copy (idempotent, 204) so recipient submits fail
  closed until a re-mint. It does not revoke the token in ntfy. `POST` takes an optional body
  `{"rotate": bool}` (strict JSON; absent means `false`) that revokes the earlier publisher tokens, and answers
  `404 app has no approved binding` when the app has none (checked before and inside the mint lock).
- Operator provisioning relay (delivery-api forwards to provisioning-api with the internal credential, so the
  admin UI no longer calls provisioning-api directly; 503 when `DELIVERY_PROVISIONING_URL` is unset):
  `POST /v1/admin/provision`, `/deprovision`, `/reset-password` and `/test-notify` (the last requires a bound
  `app_id`), `GET /v1/admin/users` and `DELETE /v1/admin/users/{user_id}`.
  `POST /v1/admin/apps/{app_id}/deprovision` is the irreversible app teardown cascade: it removes the app's
  provisioning-api state first (failing closed with 502 if that fails), then its ntfy publisher, binding and
  owned checks, routes and destinations. It is idempotent. The body must be `{"app_id": "<the path app_id>"}` as a confirmation; a missing or
  different one is `400`. The answer's `deleted` block carries `orphaned_routes` and `orphaned_checks`: operator-owned
  routes and checks that lost their last destination link and now deliver nowhere. It also carries
  `held_messages`: the app's held messages (`held_at IS NOT NULL`), deleted in the same transaction as the
  other owned objects (`0` when none). Cancelled-held and release-failed rows are deliberately left and age
  out through the retention sweep; they are inert. It also carries `personal_opt_ins` and
  `personal_destinations` (the app's personal opt-ins removed and personal destinations deleted; see
  "Personal destinations"). A hold after teardown is not accepted, because the app's
  keys are removed before the cascade, so `POST /v1/messages` fails `401`. `409` means a publisher
  mint is in progress, `400 invalid app_id`, `503` when teardown is not configured. The `deleted` block also
  carries `removed_shares`: the share grants naming the app on other apps' destinations (removed with it,
  together with the links its own checks and routes held to those shared destinations), and
  `orphaned_routes` / `orphaned_checks` count every operator or other-app object left with no destination by
  either the destination deletes or those link removals, each object once. Teardown locks every destination the
  app owns or is shared with, in id order, after the app-level advisory lock that `AddSharedApp` also takes.
  It also deletes the app's rows from every `reminder_*` table (groups, members, group destinations, items,
  stages, audience, snapshots, preferences, fire ledger, digest cursors, settings and catalog), children
  first and before the app-owned destinations (`reminder_group_destinations` has a RESTRICT FK to them), and
  reports the total as `reminder_rows`.
- `POST /v1/admin/apps/{app_id}/rename` (`internal/apprename`, `httpapi/admin_app_rename.go`) moves every hub
  record of one app id to a new id in one transaction and moves the person-service directory row, so an app can
  change its id without its users losing delivery. Body `{"app_id","new_app_id","dry_run"}` (`dry_run` required;
  a dry run reports counts and changes nothing). It updates `app_bindings` (the `app_keys` FK is
  `ON UPDATE CASCADE` since migration `0026`, so existing keys authenticate as the new id at once),
  registration requests, `personal_destinations.registered_by_app_id`, personal opt-ins, `heartbeat_checks`,
  `destination_shared_apps` and `messages`; it does not move `app_publishers` or anything on the ntfy side.
  Locks are taken in the teardown order (`LockSharedApp` for both ids, then bindings, shared destinations and
  personal destinations by id). Refusals: `404 app_not_found`; `409 target_in_use` (the new id has a row in any
  moved table, owns a destination or route, or is named in a route's `app_pattern`); `409 owned_objects` (the
  old id owns destinations or routes, a route's `app_pattern` names it, or it has any `reminder_*` row; reminder
  rows are not moved, a deferred follow-up); `409 reserved_app_id` (`platform_`, `everyone`, or another registrar's prefix);
  `409 registrar_prefix_mismatch`; `409 pending_deliveries` (pending, scheduled or parked deliveries and held
  messages, a point-in-time check); `409 directory_row_missing`. `outcome` is `dry_run`, `renamed` or
  `already_renamed`; `already_renamed` cannot tell a finished earlier run from a mistyped old id pointed at a
  live app when only the new directory row exists, so operators dry run first and check the counts. A failed
  `DeleteApp` of the old directory row after commit is `503 directory_cleanup_failed` and a repeat finishes it.
  It answers 503 when delivery-api's `PERSON_SERVICE_URL` is unset. A `PERSON_SERVICE_URL` carrying userinfo,
  a query or a fragment is refused when the client is built: person-service is disabled (the rename, approval
  and heartbeat create for an unbound app answer 503) and one WARN is logged without the value. The operator
  procedure and the failure decision table are in `docs/app-integration-guide.md` "Renaming an app id".

- `POST /v1/messages` (submit, optional `?wait=N`), `GET /v1/messages/{id}?app_id=` and
  `GET /v1/messages?app_id=&idempotency_key=` — the app envelope API. Every route here (and the two
  `DELETE` forms below) needs an app key: the key's app is the caller, and an asserted `app_id` (body or
  `?app_id=`) that is present and differs is `403 app_id does not match app key`, so one app can no longer
  submit as, read, cancel or replace another app's messages. `POST /v1/admin/messages` takes the same body
  and `wait` with the operator proxy token and any `app_id` (admin send-test uses it: it sends as the
  destination's owner app id for an app-owned destination, since the hub lets only the owner use it, so
  the test message appears under that app in the delivery logs, and as `admin_test` otherwise; a share does
  not change this, the test still sends as the owner). A future `deliver_at` holds the
  message (status `scheduled`) until a release poller (1s interval, batches of 100) moves it into the
  queue; the app cancels or replaces it until then with `DELETE /v1/messages/{id}?app_id=` and
  `DELETE /v1/messages?app_id=&idempotency_key=` (idempotent 200; replace is a re-post of the same
  idempotency key with different content). An app may hold at most `DELIVERY_MAX_SCHEDULED_PER_APP`
  scheduled messages (default 1000, range 1-100000; an invalid value fails startup), else `429`
  `too many scheduled messages`. All apps together may hold at most `DELIVERY_MAX_SCHEDULED_TOTAL`
  (default 100000, range 1-10000000; an invalid value fails startup), else `429`
  `scheduled message capacity reached`; this bounds table growth across `app_id`s. Both caps are
  checked in the insert transaction under advisory locks taken in a fixed order (global, then app), the
  per-app cap first when both are full, and a replace never grows either count so it is never refused.
  The operator **Pending sends** list and cancel are `GET /v1/admin/scheduled-messages` (optional
  `limit`, default 50, max 200; returns `scheduled_messages` and `total`) and
  `DELETE /v1/admin/scheduled-messages/{id}` (the app cancel without the app scoping).
  The operator list of held messages that could never be released is `GET /v1/admin/held-failures`
  (optional `limit`, default 50, max 200, else `400` `invalid limit`; newest first). It returns
  `{"failures":[{"message_id","app_id","channel","reason":"release_invalid","failed_at"}],"total":N}`
  where `total` is the uncapped count and the body carries no payload, display, idempotency key or
  recipient hash. The operator held counts are `GET /v1/admin/held-messages`, returning
  `{"apps":[{"app_id","count","oldest_at"}],"unassigned_checks":[{"check_id","app_id","name","pending_alert"}],"unassigned_total":N}`:
  every app with held messages (no app cap, `oldest_at` UTC) and up to 50 heartbeat checks whose pending
  alert has no enabled destination of a supported type, ordered by app, name, id, with `unassigned_total`
  the uncapped count of the same predicate. Unlike `/readyz`'s held block it is uncached and uncapped for
  apps (it reads the stores directly, not `HeldCache`). It answers `503` `held messages unavailable` when
  a data source is not wired and a plain `500` on a store error. Both routes sit under `/v1/admin`, so
  operator-only is enforced by the Cloudflare Access split and not by delivery-api code.
  The in-process worker delivers each queued message to its webhook, Discord or ntfy destination (or,
  for `to.recipient`, to the person's ntfy topic) with retries. The operator delivery log lives under
  `/v1/admin/deliveries` (`GET`, optional `state` and `limit`), `GET /v1/admin/deliveries/{id}/attempts`
  and `POST /v1/admin/deliveries/{id}/replay`; the list and replay return the admin delivery view
  (the app-facing fields plus `message_id`, `app_id`, `channel`, `destination_type`, `created_at`,
  `updated_at`); the list body also carries `parked_ttl_days` (how long a parked delivery waits for its
  destination, from `dispatch.DefaultHeldTTLDays`), which the admin UI shows in the Parked hint instead
  of hardcoding it. The full envelope contract is in `docs/app-integration-guide.md`.
- Retention sweeper: an in-process sweeper deletes messages older than `DELIVERY_RETENTION_DAYS`
  (default 30, integer 1-3650; an invalid value fails startup). A message with a `pending`,
  `scheduled` or parked delivery is never deleted. A message's age counts from the latest of `created_at`,
  `deliver_at`, `released_at` and `release_failed_at`, so a long-scheduled or long-held message keeps its
  full retention after release; a cancelled message ages from `cancelled_at` instead. A still-held message
  is never deleted by this sweep; it expires after `DELIVERY_HELD_TTL_DAYS`.
  The sweeper also runs two reminders phases, always, whatever `DELIVERY_REMINDERS_ENABLED` is (that flag gates
  only the loop): an item purge that deletes items past their `expires_at` (stages and audience cascade through
  foreign keys), and a fire-ledger purge that deletes `reminder_fires` rows older than the message retention,
  floored at 35 days, while always keeping the latest rows per candidate key.
- Message-level held state (migration 0012): the `messages` row carries `held_at` (accepted with no
  matching route, no delivery rows), `held_cancelled_at` (witness that a held message was cancelled;
  `cancelled_at` is set to the same instant), `released_at`, `release_failed_at` and
  `release_failed_reason` (only `release_invalid`; the two release-failed columns are set together).
  Messages are not immutable: they also mutate on cancel, scheduled replace and these columns. The
  message status is still derived, never stored: cancelled, then `unrouted` (held), then
  `release_failed`, then the delivery-derived status (zero deliveries with no state stays `pending`).
  0012 replaces `messages_cancelled_at_check` so a held message (no `deliver_at`) can be cancelled.
  Holding is gated by `DELIVERY_HOLD_UNROUTED` (default on, so an unrouted app message is held; `0` or `false` turns holding off and restores the `422`).
  Caps: `DELIVERY_MAX_HELD_PER_APP` (default 1000) and `DELIVERY_MAX_HELD_TOTAL` (default 100000); a hold
  over either cap is `429`. The sweeper expires an unreleased held message after `DELIVERY_HELD_TTL_DAYS`
  (default 7). Held cancel (`DELETE /v1/messages`) sets `cancelled_at` and `held_cancelled_at` to the same
  instant and clears `held_at`; the cancelled row then ages out through the normal retention sweep.
  **Release of held messages.** A held releaser loop (`RunReleaser` with kind `held`, every 5 s, started
  unconditionally so turning `DELIVERY_HOLD_UNROUTED` off never strands already-held messages) calls
  `message.Service.ReleaseHeld`. Each batch pages distinct held (app, channel) pairs with a keyset cursor
  (100 pairs per page, wrapping after a short page), resolves each pair once per batch, then releases the
  held messages of the resolvable pairs ordered `held_at, id`, up to the batch limit. Ordering is therefore
  per page of pairs, not global, and the worst-case release latency is ceil(held pairs / 100) x 5 s. Each
  release runs in its own transaction that locks the row with `FOR UPDATE SKIP LOCKED` and re-checks it is
  still held and not cancelled: cancel wins, the retention sweeper (also `SKIP LOCKED`) stays disjoint, and
  a message is released, cancelled or deleted, never two. A release inserts the delivery rows (`pending` when
  `deliver_at` is absent or past, `scheduled` for a future `deliver_at`, which the scheduled releaser then
  handles), sets `released_at` and clears `held_at`. Error classes: a `*ValidationError` (for example display
  text missing for a human-facing destination) is terminal, `release_failed_reason = release_invalid`
  (status `release_failed`), no deliveries; anything else (no route yet, disabled-only or unusable
  destinations, unsupported type, no publisher, unseal/registry/DB errors) leaves the message held and a
  transient error never records `release_invalid`. Release is exempt from the scheduled caps (the held caps
  bounded the volume at submit), so the scheduled count can briefly exceed its cap by up to the held caps.
  The pair and candidate queries scan held rows, bounded by `DELIVERY_MAX_HELD_TOTAL`; starvation by a
  backlog that fails the same way every tick is accepted. A destination disabled between the pair resolve
  and the insert is not re-checked; the worker dead-letters it. The loop's own `released held messages`
  line has `released=` equal to released plus terminal-failed (the count `ReleaseHeld` returns) and wakes
  the worker on that sum; the service's `held messages released` line carries the precise `released` /
  `failed` split (logged only when at least one message was released; a batch that only terminal-fails
  logs just `held message release failed`). "No route yet" pairs log at Debug only, so a quiet log with
  held messages means no route, not a stuck releaser.
  Rollback note: rolling the delivery-api image back past any migration (0023 is the current highest,
  0012 is the held-message one) needs a paired schema rollback, or acceptance of `/readyz` `503 schema_mismatch` until rolled forward, because the version check fails
  in both directions. Migration 0017 makes an image-only rollback unsafe: pending destination rows
  (`sealed_secrets IS NULL`) and the `disabled_by` pair CHECK (`enabled = (disabled_by IS NULL)`) are not
  understood by older code, so migrate and the new binary deploy together. Likewise, rolling delivery-api
  back past the watchdog-report change without also rolling back migration 0018 raises `/readyz`
  `schema_mismatch`, and the watchdog probes `/readyz`, so an image rollback needs the paired schema
  rollback (the migration is forward-only).

  **App-registered destination wire contract (0017).** A `DestinationView` (admin and app routes) carries
  `state` (`pending` | `active` | `disabled`), `pending`, `kind` (`business` | `health`), `filled_by`,
  `disabled_by` (`app` | `operator` | `system`, null while enabled), `last_changed_by`, `last_changed_at` and
  `manifest_declared` (true for a row an app manifest declared; always false for an operator-created row)
  and `manifest_form` (`null` | `"env"` | `"runtime"`, migration 0022: the form the declaring manifest
  entry takes, where `env` means the manifest supplies the URL and `runtime` means the operator or app fills
  it in the hub; NULL is an operator row or an app row whose deploy has not reported yet, and the admin UI
  then keeps its conservative note). `manifest_form` is set by app keys only: an admin create or PATCH that
  carries it is 400 `manifest_form is set by app keys only`, and an invalid value on an app route is 400
  `invalid manifest_form` with nothing stored. An app PATCH may change it between env and runtime (not
  monotonic), and applying a form also sets `manifest_declared`. A PATCH carrying only `manifest_declared`
  and/or `manifest_form` is bookkeeping and does not bump `last_changed_by` or `last_changed_at`. The
  app PATCH refusal order is 404 not owned, 400 invalid `kind`, 400 invalid `manifest_form`, then 403 from
  the permission checks (`kind_immutable`, `operator_disabled`, ...), so a bad form never reveals a foreign
  row and a refused PATCH leaves the form unchanged.
  Admin routes add the operator-only `waiting_count` (parked deliveries, 0 when none) and `oldest_waiting_at`
  (null when none), and `fingerprint` (8 lowercase hex characters of an HMAC of the stored URL under
  `DELIVERY_URL_FINGERPRINT_KEY`; null for a pending, ntfy or unreadable row, or with no key) and
  `shared_with` (`[{"name","source":"destination"|"personal","enabled"}]`: the other destinations, personal
  ones by label, whose URL is identical; `[]` when none; null when the row has no fingerprint, when the
  sharing lookup failed or no sharing source is configured, and on every single-row response, since only the list computes it); app routes
  never return any of them.
  Error bodies may carry a machine-readable `code` beside `error`. `kind` rules: existing app-owned rows are
  backfilled to `business` and every other existing row to `health`; an app key cannot change `kind`
  (403 `kind_immutable`), cannot create, set, replace or rotate a health row's URL (403 `health_secret_operator_only`; an app manifest's `{env:}` feeds are therefore business-only) or delete a
  filled health row (403 `health_delete_operator_only`), and cannot re-enable or edit a row the operator
  disabled (403 `operator_disabled`); a send to a destination with no URL yet is 409 `destination_pending`.
  A webhook or discord create with no URL secret now returns 201 as a pending row (the URL is filled
  later); the worker parks deliveries to a pending destination without spending an
  attempt, releases them when the URL is filled, and dead-letters them `destination_never_registered` after 7
  days; the fixed backoff remains only for the empty-URL-secret fail-closed case. Heartbeat alerts to an
  enabled pending destination are the one exception to the 409: they park as a delivery and go out when the
  URL is filled.
  The onboard client uses `manifest_declared` for the prune rule: on the app-scoped path it marks every row
  its manifest declares (including the runtime form `"registered": "runtime"`, a pending row it never
  fills), and apply with prune deletes an app-owned row only when `manifest_declared` is true (a missing
  field reads as false, fail closed). A declared kind that differs from the stored kind blocks the plan
  (`kind-mismatch`; a stored-business, declared-health row needs an operator reclassify first, from the
  Edit dialog's Kind control). The client also reports `manifest_form` (`runtime` for the runtime form, else `env`)
  on create and converges it on existing rows. Deploy the hub that returns `manifest_form` before bumping a
  consumer's `notifs-app` pin: an older hub answers 400 `invalid JSON body` to the new client (the request
  decoder rejects unknown fields), and apply exits 1 with a hint that the hub predates `manifest_form`.

**Exposure and authentication.** delivery-api stays bound to `127.0.0.1:8300` and has two layers.
Cloudflare Access is the network gate: it only says "some allowed service token", never which app. It is
published through the shared Tunnel as `notifs-delivery.4irl.app` (public hostname → `http://localhost:8300`)
behind one **Service Auth Access application** for the whole hostname, whose policy allows the admin proxy
token only until the operator adds app tokens. The second layer is delivery-api's own per-app identity (see
"App identity" below): every app-facing endpoint needs `Authorization: Bearer dak_...`, and `/v1/admin/*`
stays operator-only through the Access `/v1/admin` split. The exchange endpoint `/v1/app-identity/exchange`
and the health checks need only the Access gate. provisioning-api is unreachable except through
delivery-api: it has no public hostname and no host port in prod, and it rejects any call without the internal
credential, so neither an app nor the admin UI can talk to it directly.

`POST /v1/watchdog/report` and `GET /v1/watchdog/targets` sit outside `/v1/admin`, under the whole-host Access app (which admits the
`notifs-watchdog` service token) and never goes through the admin proxy. Access alone would let any app token on
the host post a fake "all healthy" report or read the opted-in probe URLs, so both routes add their own bearer secret
(`DELIVERY_WATCHDOG_REPORT_TOKEN`, compared in constant time over SHA-256 digests; only the digest is kept in
memory and the value is never logged).

**Before the first app is onboarded, or the `notifs-watchdog` token is authorized** (the watchdog is a
non-proxy token on this host too), split the hostname into two path-scoped Access apps, most specific
path first: `notifs-delivery.4irl.app/v1/admin` (proxy token only, so an app token gets 403 on the
`ntfy-publisher` mint, which makes provisioning-api create an ntfy publisher user and token for any
`app_id`, and on rotate-secret) and the whole hostname (the proxy token plus the per-app tokens, for
`/v1/messages`, `/v1/heartbeats`, `/v1/apps/*`, `/v1/app-identity/exchange`, `/readyz` and `/healthz`). Never add an app token to a policy that covers `/v1/admin`.

An app's Access token alone no longer lets it act as another app: `/v1/messages`, the heartbeat pings and
`/v1/apps/{app_id}/…` resolve the caller from its delivery key, never from a caller-written `app_id`. An
app that was onboarded before this model must obtain a key (its next deploy through the `notifs-app`
action, then one operator approval) before any of those calls work. Never publish the hostname before its
Access app exists. Operator runbook: create the Access app and add the proxy token, add the Tunnel public
hostname, then set the Pages `DELIVERY_API_URL` binding and add `/delivery` to the `notifs-admin` Bypass
app. The per-app identity runbook (approve, revoke, unbind) is in `docs/app-integration-guide.md`
("Operator runbook: app identities").

### Personal destinations

End users can receive an app's `to.recipient` messages at their own Discord or webhook endpoints
(`internal/personal/`, `httpapi/apps_personal.go`, `httpapi/admin_personal.go`). Full app-facing contract:
`docs/app-integration-guide.md` "Personal destinations".

- **`webpush` type:** secrets `{endpoint,p256dh,auth}` (sealed; the masked view keeps only the endpoint host),
  optional `config.device`, single-app (opt-in by another app is 409), on only when the VAPID key and subject
  are loaded (`DELIVERY_VAPID_PRIVATE_KEY`, a base64url P-256 scalar, and `DELIVERY_VAPID_SUBJECT`, a `mailto:` or
  `https:` URI; both unset by default, `_FILE` forms supported) (otherwise create is 422, the lookup shows `enabled=false`, a `to.recipient` send is 422).
  `GET /v1/apps/{app_id}/personal-destinations/webpush-key` (`appPersonalScoped`, `no-store`) returns
  `{"enabled":true,"public_key":"…"}` or `{"enabled":false}` from `httpapi.ServerConfig.WebPushKey` (nil means
  disabled; `main.go` `webPushPublicKeyFrom`). An old hub answers that GET 404 or 405 and a `webpush` create
  `400 type must be discord or webhook`; apps read all of those as disabled.
- **Web Push key custody:** every subscription is created against the hub's VAPID public key, so changing or
  losing `DELIVERY_VAPID_PRIVATE_KEY` leaves every existing `webpush` destination failing. The key is effectively
  non-rotatable (a rotation means every device re-subscribes). A mismatch surfaces as persistent 401/403
  terminal failures that never disable the destination, so the operator sees failed deliveries, not gone
  devices. Changing only `DELIVERY_VAPID_SUBJECT` does not strand subscriptions; it is not a secret, and
  production uses `https://notifs-setup.4irl.app`. Back the private key up offline
  in Infisical; it is not in the nightly R2 backup (see "Backups"). The deploy secrets are described under
  `DELIVERY_VAPID_PRIVATE_KEY` in the deploy secret list.

- **Data model** (migration `0013_personal_destinations.sql`): `personal_destinations` (keyed by `person_hash`
  only, never an email; `registered_by_app_id`, `registrar_removed_at`, `label`, `type` in
  `discord`/`webhook`, widened to `webpush` by migration 0027, `config`, `sealed_secrets`, `enabled` with `disabled_by` in `app`/`operator`/`system`)
  and `personal_destination_opt_ins` (`app_id`, `personal_destination_id`, cascade on destination delete; no FK on
  `app_id`). Separate tables, not a third `destinations.owner_kind`, so the registry's owner CHECKs, routes and
  operator lists are untouched. `message_deliveries.dead_reason` gains `opted_out`. Cap: 1000 per person per registering app (`personal.MaxPerPersonPerApp`; separate from the 50-id per-send bound).
- **Routes:** `POST` (create), `POST …/lookup`, `PATCH`, `DELETE` and `PUT`/`DELETE …/opt-in` under
  `/v1/apps/{app_id}/personal-destinations` (key-gated, person always in the JSON body, `503` when the service
  is not wired); operator `GET /v1/admin/personal-destinations?person_hash=` (newest 200 unfiltered; a `person_hash` filter returns every one of that person's destinations, uncapped), `PATCH`/`DELETE …/{id}`.
  Operator disable (`disabled_by = 'operator'`) cannot be undone by an app.
- **Explicit routing and naming (migration `0015_recipient_via.sql`):** there is no implicit fan-out. The
  message carries an optional `to.via` (`ntfy` default, `personal`, `both`) and `to.personal_destination_ids`
  (required for `personal`/`both`, at most `message.MaxPersonalDestinationsPerMessage` = 50), persisted as
  `messages.to_recipient_via` (nullable text) and `messages.to_personal_destination_ids` (nullable `bigint[]`,
  sorted ascending; NULL reads back as `ntfy` with no ids) and compared in `sameContent` (ids as sorted sets) so
  a changed routing replaces a still-scheduled message. Shape errors are `400` (`message.ValidateRecipientRouting`).
  `message.Service.resolveRecipientTargets` switches on `via` (default-deny): `ntfy` builds only `@recipient`;
  `personal` skips the ntfy leg (no sink, topic-length or publisher check); `both` builds both. Named ids are
  resolved by `personal.Service.SelectedTargets` (enabled, opted in for the app, owned by the person); any id
  not returned, or a type with no sink, is `ErrPersonalDestinationUnavailable` (`422 personal destination not
  available for recipient`, one generic answer so no id oracle). The target set is snapshotted at submit or
  scheduled replace (never recomputed at release). A personal delivery has `destination_id` NULL and name
  `@personal_<id>`, built and parsed only by `personal.PersonalDeliveryName` / `ParsePersonalDeliveryName`.
  The worker, releaser and Delivery Log are routing-independent.
- **Send-time rules (worker):** the row is resolved by id and the message's `app_id` + `to_recipient`: absent,
  other person or unparseable name is dead `destination_deleted`; disabled `destination_disabled`; no opt-in
  `opted_out`; no resolver `unsupported_type`; store/unseal errors leave the lease to expire (retry);
  `410 Gone` disables the personal row (`disabled_by = 'system'`), never the operator registry. Sends use the
  same SSRF-guarded discord/webhook sinks.
- **Teardown and deprovision:** app teardown (`appteardown`, `Deleted.PersonalOptIns`/`PersonalDestinations`)
  locks the affected rows in ascending id order, deletes the app's opt-ins, deletes rows it registered that no
  other app uses, marks the rest `registrar_removed_at`, and reaps orphans. App and operator deprovision
  (`ForgetPersonForApp`, `ForgetPerson`) clean up locally first and then relay; a cleanup failure is `503` and the
  relay is not sent, and with no service wired the cleanup is skipped with a warning. An opt-out that leaves a
  registrar-removed row with no opt-ins reaps it in the same transaction.
- **Rename:** `POST /v1/admin/apps/{app_id}/rename` moves `registered_by_app_id` and the opt-ins together, and is
  the only sanctioned path that changes a heartbeat's `(app_id, name)` identity.
- **Key rotation:** `personal_destinations.sealed_secrets` is registered in `keyrotation.Registry()` (AAD keyed by
  the row id).

### Reminders routing

The reminders engine (`internal/reminders/engine/`, behind `DELIVERY_REMINDERS_ENABLED`) builds every digest, ping
and lookahead as one `message.Envelope` and sends it through `message.Service.Submit` (see "Personal destinations"
for the `to.via` contract). Routing is per person and type, read from the preferences mirror.

- **Effective routing** (`engine.EffectiveRouting`): the per-type override `routing` when set, else the catalog
  type's `defaults.routing`, else `ntfy`. `personal` and `both` carry the override's `personal_destination_ids`
  (soft references with no foreign key, so any may be dangling); `both` with an empty list is a plain ntfy
  envelope. An unrecognised value fails closed.
- **Usable-destination lookup:** for `personal` and `both` with a non-empty list, `sendCandidate` (after the claim)
  asks the injected `engine.PersonalDestinations` (`Config.Personal`, `personal.Service.UsableTargets`: the
  person's ids that exist, are enabled, opted in for the app and of a supported type) which ids can be used, each
  lookup under its own `SubmitTimeout`, and submits exactly those. With none usable it submits the named list and
  lets the message service answer, so a reclaimed fire whose message is already stored still resolves as a
  Duplicate. A failed lookup (or a nil `Config.Personal`) sends nothing, records `failed`/`send_failed`, counts
  toward the consecutive-failure breaker and is logged (`step=personal_lookup`); one log line
  (`step=personal_dropped`) names the ids a send left out. `ntfy` routing never looks up.
- **`both` fallback:** the first Submit is `both` with the usable ids (or the named list when none is usable); on
  `ErrPersonalDestinationUnavailable` the engine retries once as `ntfy` (ids cleared, same idempotency key) and
  records outcome `sent_fallback`. A refused first call stores nothing, so exactly one message exists. When a
  filtered Submit is refused (a device changed between the lookup and the submit), the engine looks up once more
  and resubmits the new usable set inside the same attempt (none usable: the named list, so the paths here
  apply); a second refusal records `failed`/`send_failed` and sends no ntfy leg that tick. A reclaimed claim whose
  first call returns `Duplicate` completes `sent`, not `sent_fallback` (Submit looks the key up before resolving
  targets), so the count can undercount after a crash. `both` with an empty id list skips the first call and goes
  straight to ntfy, recorded as `sent_fallback`. `reminders.Store.CountSentFallbacks` counts a person's
  `sent_fallback` rows (person targets, by `claimed_at`) over `reminders.FallbackWindow` (7 days).
- **`destination_unavailable`:** `personal` with an empty list or no usable id sends nothing (no ntfy leg) and
  writes a `failed` row with reason `destination_unavailable` (an empty list is decided before any Submit; no usable
  id after the refused Submit of the named list, which still uses the per-app-tick Submit bound). That reason is re-claimable: the row
  is re-evaluated on every later tick of the catch-up window, its `attempts` column does not grow, it does not
  count toward the failure breaker, and it is not retry spaced. The log line is deduplicated per (app, period
  key, cause); the counts are not.
- **Group posts:** a group destination (app-owned registry row, stored by id in `reminder_group_destinations`) gets
  every catalog type in its `enabled_types` at the destination's own slot in the group zone, as a named send
  (`to.destination`, no recipient fields). Only items with an empty audience are listed (a group has no audience of
  its own). The engine looks destinations up by id once per app per tick through the `engine.Destinations`
  interface (`registry.Service.AppDestinationsByID`); a missing, `webpush` (`registry.PersonalOnly` is true),
  disabled, pending or unknown-state destination writes `failed`/`destination_unavailable` before any Submit, and
  the same registry refusals returned by a racing Submit map to the same row. A nil lookup fails closed. A lookup
  error writes no group rows for that app this tick (person candidates proceed; the groups retry next tick).
  A group with no resolvable zone writes no row. Ledger rows use `target_kind = 'group_destination'`.
- **Group link and app channel:** a reminder group may carry an optional https `url`; digests and lookaheads (person
  and group) use it as their click URL, and a ping uses it when its item has none. An app's catalog may carry an
  optional `channel` (default `reminders`, never stored when it is the default), so its person reminders land on
  ntfy topic `{app_id}-{person_hash}-{channel}`. A channel change applies only to messages submitted afterwards.
  `TestRemindersLinksAndChannelWhenEnabled` proves both against real ntfy.
- **Isolation:** one broken destination only affects its own rows; person candidates and other destinations in the
  same tick proceed. The real-service cases are in `reminders/engine/routing_integration_test.go`.

### App identity

An app proves which app it is with a delivery key it gets from its own GitHub Actions deploy, independent
of its Access token. This is the one-door model: apps reach provisioning only through delivery-api with their
own key, provisioning-api accepts only delivery-api's internal credential, and the door trusts the app to have
verified the email it provisions (the email-ownership contract is in
[`docs/app-integration-guide.md`](docs/app-integration-guide.md#subscriber-login--the-generated-password)).
With that key an app can also provision and remove its own users:
`POST /v1/apps/{app_id}/provision` (`{email}`) and `POST /v1/apps/{app_id}/deprovision` (`{email}` or
`{person_hash}`) relay provisioning-api's answer (upstream 401/403/3xx become a fixed 502).
`POST /v1/apps/{app_id}/ntfy-publisher` (`{"rotate"?: bool}`) lets the app (re)mint its own ntfy publisher
token: delivery-api seals it and answers only the token-free publisher view. The app route is limited to
10 mints per app per rolling hour (`429` with `Retry-After`; the operator's own mint route is exempt), an
overlapping mint for the same app is refused with `409 publisher mint already in progress`, and at most 2
mints run at once (`503` over the cap). Attempts are recorded in `app_publisher_mints`, swept by the
existing replay cleanup ticker.
`POST /v1/apps/{app_id}/set-password` (`{email, password}`, legacy: not for new apps) sets the person's one
shared password across apps through provisioning-api's `/v1/set-password`; the answer is relayed as for
provision (a person not in this app is the upstream `404 user does not exist` with `"code":"person_not_in_app"`). Only presence of email and
password is checked here; the password is never logged.
`POST /v1/apps/{app_id}/reset-password` (`{email}`) resets the person's password through provisioning-api's
`/v1/reset-password` and relays the answer as for provision (the `200` body carries the new password once;
it is never logged). The app comes only from its key. Before the relay a Postgres door limit
(`app_reset_attempts`, swept by the replay cleanup ticker) records the attempt and refuses it when the app
has made 30 attempts in the last hour or 3 for that one person, so one app cannot use up a person's reset
quota for the other apps. Attempts count, not successes: the slot is used whatever upstream answers, and a
refused attempt is not recorded. A blank email or malformed body is a `400` that uses no slot. Over a cap
the route answers `429 {"error":"reset rate limit exceeded"}` with `Retry-After` in whole seconds (the
larger wait when both caps are hit), distinct from upstream's `too many password changes`. If the limit
store cannot answer (or is not configured) the route answers `503 {"error":"reset limit unavailable"}` and
makes no upstream call. The operator's admin reset path is exempt from the door limit.

1. The app's deploy workflow requests a GitHub OIDC token (audience `DELIVERY_OIDC_AUDIENCE`, default
   `notifs-delivery`) and posts `{"app_id","token"}` to `POST /v1/app-identity/exchange` (behind the Access
   whole-host gate). delivery-api verifies the token (below) and reads `repository_id`, `repository_owner_id`,
   `workflow_ref`, `ref`, `environment` and `run_id` from it.
2. No binding for that `app_id`: it files a **pending request** (a repeat with the same claims refreshes the
   one row) and answers `202 {"status":"pending","request_id"}`. At most 20 requests may be pending in
   total; past that a new one is `429 too many pending identity requests`. A pending request nobody
   decides is deleted by the periodic cleanup once it has gone `DELIVERY_PENDING_IDENTITY_REQUEST_DAYS`
   (default 7, integer 1-365; an invalid value fails startup) without a refresh, so stale requests cannot
   hold the cap forever; the app's next deploy simply files a fresh one.
3. The operator approves or rejects it in the admin UI (**App identities**) or through
   `/v1/admin/app-identity/requests/{id}/approve|reject`. Approval creates the **binding**
   `app_id` ← (repository id, owner id, workflow path, ref, environment) and deletes the request
   together with every other pending request for that app id or workflow identity (they can never
   be approved now, and would otherwise hold pending-cap slots). Approval first creates the
   person-service app row (a blocking call made before the binding transaction; a 409 there means it
   is already registered, and any other failure fails the approval with nothing written: 502 if
   person-service fails, 503 if not configured); a rejected request stays in the list for 30 days
   (the periodic cleanup, which also sweeps the OIDC replay ledger and the stale pending requests
   above, then deletes it), and a later exchange with the same claims files a fresh pending request.
4. With a binding, an exchange whose claims all match issues a **new key** (`200 {"status":"issued","app_id","key","key_id"}`,
   the plaintext only here, once), marks the app's other live keys superseded in the same transaction, and
   the superseded key keeps working for 24 h. Claims that differ from the binding in any of the five fields
   are `403 identity does not match the approved binding` and file nothing, so an `app_id` cannot be taken
   over through the queue. A binding is only changed by unbinding and approving again.
5. `POST /v1/app-identity/exchange` also answers `400` (malformed body or `app_id`), `401 invalid identity
   token` (any token failure: signature, issuer, audience, expiry, replayed `jti`; the reason is logged, not
   returned), `413 request body too large` (the body is capped at 32 KiB) and `503 identity unavailable`
   (the GitHub signing keys could not be fetched, or identity is not configured). A store failure is
   `500 internal error`, with `app identity service error` in the log. Every exchange is one log line (app, repository, workflow, ref, environment, run, outcome,
   duration), never the token or the key.

**Registrars** (migration `0014_app_registrars.sql`). A workflow identity normally binds exactly one
`app_id`. A **registrar** is a workflow identity the operator approves once together with a reserved
**prefix** (`^[a-z0-9][a-z0-9_]{0,30}_$`, never starting with `platform_`, stem not `everyone`). Its
exchange sends `{"name","token"}` (exactly one of `app_id` / `name`, else `400 send exactly one of app_id
or name`); delivery-api derives `app_id = prefix + name`, and on first sight creates the person-service row,
the `app_bindings` row (`registrar_id` set, `acknowledged_at` NULL, workflow columns copied from the
registrar) and the key in one answer, with no operator click. Registrar apps are ordinary `app_bindings`
rows, so keys, destinations, routes, heartbeats, the ntfy publisher, Unbind and teardown are unchanged.
Order for a new name: verify the token, then a no-lock pre-read (`Store.ReadRegistrarExchange`: registrar
by claims, the derived id's binding, the app count, overlap, whether the `jti` is already recorded), which
returns replays and deterministic refusals before person-service is touched; then `CreateApp`
(blocking, 409 = success); then the exchange transaction re-checks everything under `pendingCapLockKey`
and records the `jti`. A bare name from an unknown, unbound workflow files a pending request with
`kind = 'registrar'` (null `app_id`; same 20 cap and sweep). Refusals: `403 app id is not owned by this
registrar` (derived id bound normally or by another registrar), `409 registrar app limit reached` (50 per
registrar), `409 app id overlaps an approved app id`, `409 registration changed, retry` (a race the
service cannot resolve; retryable), `400 invalid name`. The `name` form requires a `display_name` (1-64 code points after
trimming, no `Cc`/`Cf` characters; `400 display_name is required` when missing or blank, checked before verification so no token is burned, `400 invalid display_name`, and `400 display_name requires name` when sent with `app_id`): it is the
name `CreateApp` stores on first create (a 409 from person-service
means the row exists and its name is kept until the next exchange). A later exchange for an app the
registrar owns sends `PATCH /apps/{app_id}` unconditionally (idempotent, no
compare), after the key is issued and outside any transaction, so it overwrites an admin UI edit; a
failure or a 404 logs one WARN and still issues the key, and the `registrar_issued` line carries
`display_name_updated=true|false` (never the value; absent on `registrar_created`,
`registrar_pending` and a lost create race). A name on an exchange
that only files a pending registrar request is not stored. The `notifs-app`
action sends it through `NOTIFS_APP_DISPLAY_NAME`, and a delivery-api that predates the field answers
`400 invalid JSON body`, which the script reports as `delivery-api not yet upgraded`. The normal flow refuses an id equal to a registrar
stem or inside a registrar prefix (`409 app id is reserved by a registrar`, checked in `decideClaims` and
again under the lock when filing), and a registrar's own claims sent with an `app_id` are `403 identity
does not match the approved binding`. The operator approves with
`POST …/requests/{id}/approve-registrar {"prefix"}` (`201 {"registrar":…}`; pending app requests inside
the prefix are rejected in the same transaction; refusals are `409 prefix already used`,
`409 prefix overlaps an approved app id or registrar` and `409 request is not a registrar request`), lists with `GET …/registrars`, deletes with
`DELETE …/registrars/{id}` (FK cascade unbinds every app it created), and clears the informational **New**
state with `POST …/bindings/{app_id}/acknowledge` and `POST …/bindings/acknowledge-all {"app_ids"}`.
`GET …/bindings` gains `registrar` and `acknowledged_at`. Registrar apps run the same
underscore-extension overlap check as approved apps. Live coverage:
`delivery-api/integration/app_registrar_integration_test.go`.

**Keys.** `dak_` plus 43 base64url characters from 32 random bytes; only the SHA-256 is stored, plus a
`dak_` + 4-character hint for display. A key is valid while it is not revoked and is either the newest or
less than 24 h past being superseded. There is no time-based expiry. `requireAppKey` answers `401 app key
required` (missing or malformed header, with `WWW-Authenticate: Bearer`), `401 invalid app key` (unknown,
revoked, past grace or unbound), `403 app_id does not match app key` (a present, different `app_id`) and
`503 identity unavailable` (store error; fail closed). It runs on `/v1/messages`, the heartbeat pings and
`/v1/apps/{app_id}/…`, never on `/healthz`, `/readyz`, the exchange or `/v1/admin/*`. The Bearer `dak_`
key requirement on `/v1/messages*` and the heartbeat pings is enforced unconditionally on deploy: there
is no flag or transition window, and no app is live on the old Access-token-only path. `last_used_at` is
written at most once a minute per key. Failures log the reason and the key hint, never the key.

**Operator identity API** (under `/v1/admin`, proxy token only): `GET /v1/admin/app-identity/requests`
(pending first, then rejected from the last 30 days), `POST …/requests/{id}/approve` (`201`; `404` unknown,
`409 request is not pending` for an already rejected one, `409 app already bound`, `409 workflow identity
already bound` when another app holds the same workflow identity, `409 app id overlaps an approved app
id` when the id is an underscore-extension of a bound id or the reverse, such as `urls_beta` next to
`urls`, because destination names only need the prefix `<app_id>_` and the two apps' name spaces would
overlap), `POST …/requests/{id}/reject` (`200`,
idempotent on a rejected request), `GET …/bindings` (each with its keys and a derived state `active`,
`superseded` or `revoked`; a key past its 24 h grace reads `revoked` with reason `superseded`),
`POST …/keys/{id}/revoke` (`200`, idempotent) and `DELETE …/bindings/{app_id}` (`200 {"app_id","deleted"}`,
idempotent).

**Unbind.** Deleting the binding removes its keys through `app_keys.app_id … ON DELETE CASCADE` in the same
statement, so every key stops resolving at once. Because the keys are deleted, not updated, the
`revoked_reason = 'unbound'` value that migration 0008's `CHECK` still allows is never written (a dead
value, kept so the migration stays untouched). Objects the app owns are kept (owner stays that `app_id`,
unmanageable through the app API until it is bound again; the operator can still edit or delete them
through `/v1/admin`).

**Tables** (migration `0008_app_identity.sql`; ownership columns are `0007_ownership.sql`):
`app_bindings` (one row per `app_id`; the workflow-identity unique index is partial, `WHERE registrar_id IS
NULL`, so one workflow cannot be bound to two normal apps while a registrar's apps share its identity;
`0014` adds `registrar_id` and `acknowledged_at`), `app_registrars` (`0014`: prefix plus the registrar's
workflow identity), `app_registration_requests` (`pending` or `rejected`; `kind` `app` or `registrar`; a
partial unique index on the claims of the pending rows), `app_keys` (hash, hint, `superseded_at`, `revoked_at`, `revoked_reason`, `last_used_at`) and
`oidc_replay` (one row per accepted token `jti` until its expiry plus the 60 s leeway, swept every 15
minutes by its own loop). `destinations`, `routes` and `heartbeat_checks` carry `owner_kind`
(`operator` or `app`) and `owner_app_id`; an app-owned row can only be used by messages from that app
(enforced at write time and again in `Resolve`) unless the operator shared a destination with that app
(table `destination_shared_apps`: the grantee's own routes and
checks and its `to.destination` sends may use it, nothing else), and operator-owned destinations are usable by
every app. In-flight deliveries: queued, scheduled or held deliveries re-resolve their destination at
dispatch, so a share withdrawn or an owner torn down afterwards dead-letters them as `destination_deleted`
(a misleading reason that is accepted).

**GitHub OIDC verification.** Issuer fixed to `https://token.actions.githubusercontent.com`, RS256 only,
`aud` must equal `DELIVERY_OIDC_AUDIENCE`, `exp`/`nbf`/`iat` with 60 s leeway, and a `jti` never seen before.
The signing keys come from the issuer's `/.well-known/jwks` (5 s fetch timeout), fetched on the first
exchange and then cached in memory for the life of the process. A token whose `kid` is not in the cache triggers a refetch, at most once per minute
(a failed fetch counts, so an unreachable GitHub is not hammered); a token with an unknown `kid` inside that
minute is `401`, and while the keys cannot be fetched at all an exchange is `503 identity unavailable`.
Rotating GitHub's keys therefore needs no restart.

**Dev-mode OIDC bypass.** The local and CI stacks cannot get real GitHub tokens, so
`DELIVERY_OIDC_JWKS_FILE` points the verifier at a static JWKS file (generated by `make dev-oidc-keys` into
the gitignored `.local/dev-oidc/`), and it is honoured only when `DELIVERY_OIDC_DEV_MODE=1` is also set;
the file without the flag fails startup, and an invalid flag value (anything but empty, `0` or `1`) fails
startup. In that mode GitHub's keys are **not** trusted and anyone holding the dev private key can mint
any identity, so **never set `DELIVERY_OIDC_DEV_MODE` or `DELIVERY_OIDC_JWKS_FILE` in production**. The
prod compose file sets only `DELIVERY_OIDC_AUDIENCE` (default `notifs-delivery`), and a test asserts it
sets neither dev variable. Startup logs a warning (`oidc verifier uses a static dev JWKS file: GitHub's signing keys are NOT trusted`) when a static file is loaded.

## System diagram

```mermaid
graph TD
  subgraph Browser["Admin (browser)"]
    SPA["Admin SPA<br/>notifs-admin.4irl.app"]
  end
  subgraph CF["Cloudflare"]
    ACC["Zero Trust Access<br/>(per-host apps + policies)"]
    FN["Pages Functions<br/>/people , /apps , /delivery/* proxy"]
    WORKER["person-service Worker"]
    D1["D1: person(hash→email)"]
    TUN["Cloudflare Tunnel"]
    WD["watchdog Worker<br/>cron */5 + KV state"]
  end
  subgraph VPS["VPS (docker compose)"]
    API["provisioning-api<br/>(compose network only)"]
    NTFY["ntfy :8090"]
    DLV["delivery-api :8300"]
  end
  APPS["Consuming apps<br/>urls4irl, chores4irl"]
  U4I["urls4irl site<br/>urls.4irl.app/health/deep"]
  CLIENTS["Subscriber clients<br/>(ntfy apps)"]

  SPA -->|same-origin fetch, Access cookie| FN
  FN -->|"proxy token, /delivery prefix stripped"| TUN --> DLV
  FN -->|service token| WORKER --> D1
  DLV -->|internal credential, compose network| API
  API -->|ntfy CLI| NTFY
  API -->|dual-write, service token| WORKER
  APPS -->|"Access token + dak_ key: /v1/apps/*, /v1/messages, /v1/heartbeats"| TUN
  CLIENTS -->|subscribe, ntfy token or password| NTFY
  WD -->|"probes: notifs-watchdog token, delivery-api /healthz/provisioning, ntfy anonymous"| TUN
  WD -->|"probe: /health/deep with X-Health-Token via the urls4irl tunnel, no Access, not via the hub"| U4I
  WD -->|state change + held and pending-health alerts + daily summary| DISCORD["Discord webhook"]
```

## Hosts & DNS (all under the `4irl.app` Cloudflare zone)

| Host                     | Fronted by                | Access-gated?            | Origin                       |
| ------------------------ | ------------------------- | ------------------------ | ---------------------------- |
| `notifs-admin.4irl.app`  | Cloudflare Pages          | Yes (human login)        | Pages project `notifs-admin` |
| `notifs.4irl.app`        | Tunnel → `127.0.0.1:8090` | **No** (ntfy token auth) | ntfy container               |
| `notifs-people.4irl.app` | Worker custom domain      | Yes (service-token only) | person-service Worker        |
| `notifs-delivery.4irl.app`   | Tunnel → `127.0.0.1:8300` | Yes (service-token only; path-scoped, see below) | delivery-api container |
| `notifs-setup.4irl.app`  | Cloudflare Pages          | **No** (public static page) | Pages project `notifs-setup` |

- The hostname `notifs-api.4irl.app` is retired (2026-11-05, one-door Step 8): provisioning-api now runs on the compose network only and is reached through delivery-api.
- The Tunnel is a **shared, remotely-managed** connector (also fronts urls4irl); notifs routes were
  added as public hostnames — no new daemon/credential, dashboard-only.
- ntfy is deliberately **not** behind Access (mobile/CLI clients can't do an OAuth redirect); its
  own token auth is the boundary.
- `notifs-setup.4irl.app` is deliberately **public**: it is a static page that holds no secrets, so it
  must have no Access application, and no wildcard `*.4irl.app` Access app may cover it (see "Setup
  page" below).

---

## Authentication (Cloudflare Zero Trust)

Zero Trust team domain: **`urls4irl.cloudflareaccess.com`** (shared with urls4irl). JWT issuer =
`https://urls4irl.cloudflareaccess.com`; JWKS = `…/cdn-cgi/access/certs`.

### Access applications

| App                       | Domain(s)                                      | AUD tag           | Policy                                                                               |
| ------------------------- | ---------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------ |
| `notifs-admin`            | `notifs-admin.4irl.app`                        | `907dc277…575f`   | `U4I Dev Policy` — **Allow**, GitHub org `4IRL` (human login)                        |
| `notifs-admin` API bypass | `notifs-admin.4irl.app/people`, `/apps`, `/delivery` | —                 | **Bypass** (Everyone) — Access does NOT gate these paths; the Function authenticates |
| `notifs-delivery`         | `notifs-delivery.4irl.app`                     | (dashboard)       | **Service Auth**, path-scoped: a `/v1/admin` app (proxy token only) and the whole-host app (proxy token, per-app tokens and the `notifs-watchdog` token), as in the runbook above |
| `notifs-people`           | `notifs-people.4irl.app`                       | `5a270164…658f5a` | **Service Auth** (VPS dual-write token + proxy token) only                           |

- `U4I Dev Policy` is a **reusable** Allow policy shared with `notifs-admin`. On the backends it was
  *detached* (Step-7 lockdown), leaving them service-token-only. Never *delete* it (would break admin login).
- The AUD tag is per-app; `ACCESS_JWT_AUD` on the Pages project must equal `notifs-admin`'s AUD (`907dc277…`).
- ⚠️ **The API-bypass path list is dashboard-managed and must include every same-origin API path.** When a
  new proxied path is added (e.g. `/apps` for the app registry, `/delivery` for delivery-api), the
  operator must add it to this Bypass application alongside `/people` — otherwise Access edge-challenges non-GET requests to it
  (`POST`/`PATCH`/`DELETE` → 302 login → 405), exactly the failure in the debugging table below. `GET`
  still works, so the symptom is "list renders but every mutation fails."

### Service tokens

| Token                           | Presented by                                          | Authorized on                               |
| ------------------------------- | ----------------------------------------------------- | ------------------------------------------- |
| `notifs-admin-proxy → backends` | Pages Function (`CF-Access-Client-Id/Secret`)         | `notifs-people` + `notifs-delivery` Service Auth apps |
| VPS dual-write token            | provisioning-api (Go)                                 | `notifs-people` Service Auth                |
| internal credential (not an Access token) | delivery-api `provisionclient` (`X-Notifs-Internal-Credential`) | provisioning-api's in-app credential check (enforced since one-door master Step 8) |
| per-consuming-app tokens        | chores4irl backend (live); urls4irl backend (future)  | the whole-host `notifs-delivery` app once split from `/v1/admin` (never the `/v1/admin` app) |
| `notifs-watchdog`               | watchdog Worker (secrets `CF_ACCESS_CLIENT_ID/SECRET`) | the whole-host `notifs-delivery` app **excluding `/v1/admin`** (only after the `/v1/admin` split exists) |
| dedicated probe token (`<probe-token-name>`) | watchdog Worker (secrets `CF_ACCESS_PROBE_CLIENT_ID/SECRET`), sent only to flagged outside-probe targets | the Service Auth policy of each Access app registered under `POST /v1/admin/access-hosts` (never `notifs-delivery`) |

### Admin-UI request flow (the important one)

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as CF Access
  participant F as Pages Function
  participant K as team JWKS
  participant S as Backend (delivery/people)
  B->>A: GET / (page)  ── login (GitHub org 4IRL)
  A-->>B: CF_Authorization cookie (aud=notifs-admin)
  B->>F: fetch /people, /apps or /delivery/* (same-origin, cookie)
  Note over A: /people + /apps + /delivery are Bypass → not challenged
  F->>K: verify JWT (sig, iss, aud=907dc277…)
  alt invalid/missing
    F-->>B: 401 {"error":"unauthorized"}
  else valid
    F->>S: request + CF-Access-Client-Id/Secret (proxy token)
    S-->>F: response (+ Access Set-Cookie)
    Note over F: strip upstream Set-Cookie, forward JWT email as audit header
    F-->>B: response (no Set-Cookie)
  end
```

**Why the design is shaped this way (hard-won, keep):**
- Access **challenges same-origin `fetch` POSTs** (302→login, downgrading POST→GET → 405). Fix: the
  **Bypass** app on `/people`, `/apps` and `/delivery` takes those paths off Access's edge; the **Function validates the
  JWT itself** (`web/functions/_auth.ts`).
- The backends' Access **Set-Cookie** (`CF_Authorization` for the service token) must be **stripped**
  by the proxy, or it overwrites the admin's human cookie on `notifs-admin.4irl.app` → 401 loop.
- Auth is **fail-closed**: unset `ACCESS_JWT_AUD` (without the `DISABLE_ACCESS_AUTH=true` local flag)
  → `500`, never open.

---

## Admin-UI same-origin proxy

- SPA calls **relative** `/delivery/*`, `/people`, and `/apps` (same-origin) — no cross-origin browser requests.
- `web/functions/`: `_proxy.ts` (shared helper), `delivery/[[path]].ts`, `people.ts`, `apps/[[path]].ts`,
  `_auth.ts` (JWT), `_http.ts`. `/delivery/*` → delivery-api (which relays provisioning actions to provisioning-api); `/people` + `/apps` → person-service.
- Function: validate Access JWT → forward to backend with the proxy service token → strip upstream
  `Set-Cookie` → return. People view gated by `VITE_PEOPLE_ENABLED=true`, Apps view by `VITE_APPS_ENABLED=true`.
- **Delivery proxy** (`web/functions/delivery/[[path]].ts`) → delivery-api at `DELIVERY_API_URL`, with the
  `/delivery` prefix stripped (browser `/delivery/v1/admin/destinations` → upstream
  `/v1/admin/destinations`; the query string is kept). delivery-api has no auth of its own on `/v1/admin/*`
  (the Access `/v1/admin` split is its boundary), so the
  Function is stricter than the other proxies, in this order: **allowlist → cross-site guard → `proxyTo`**
  (JWT auth runs inside `proxyTo`):
  - Allowlist (anything else is `404 {"error":"not found"}` with no upstream call): `GET /delivery/readyz`
    and any method on `/delivery/v1/admin/<at least one segment>` (send-test posts to
    `/delivery/v1/admin/messages`; the app-facing `/v1/messages` needs an app key and is never proxied). The match
    is on the normalized path on a segment boundary; `%2f`, `%5c` and `//` are refused.
  - Cross-site guard on every non-GET (HEAD and OPTIONS included): needs `Sec-Fetch-Site: same-origin` or
    an `X-Requested-With` header, else `403 {"error":"cross-site request refused"}`; a request with a body
    must be `Content-Type: application/json`, else `415 {"error":"unsupported media type"}`. The guard runs
    before auth, so an unauthenticated cross-site write is 403, not 401.
  - The admin UI lands on the Overview tab (empty, unknown and legacy `#delivery` hashes all resolve to `#overview`). Overview holds the
    delivery-api status card and a "Needs attention" list (down heartbeat checks, a stalled heartbeat checker, pending identity requests,
    unprovisioned apps, dead deliveries), each row linking to the tab where it is fixed; it shows when any of the destinations, heartbeats, app identities, apps or delivery log flags is on.
  - The Routing, Activity and Heartbeats tabs are gated by `VITE_DESTINATIONS_ENABLED=true` (Routing: Destinations, Routes) and
    `VITE_PENDING_SENDS_ENABLED=true` (Activity: Pending sends) and `VITE_DELIVERY_LOG_ENABLED=true` (Activity: Delivery Log)
    and `VITE_HEARTBEATS_ENABLED=true` (Heartbeats tab; requires `VITE_DESTINATIONS_ENABLED`)
    and `VITE_APP_IDENTITIES_ENABLED=true` (App identities: approve or reject an app's identity request,
    revoke a key, unbind an app; independent of the other flags, shown only with its backend)
    and `VITE_PERSONAL_DESTINATIONS_ENABLED=true` (Personal destinations: list, disable, enable and delete
    people's personal endpoints; independent of the other flags, shown only with its backend).
    The Pending sends section lists scheduled messages (soonest first) and cancels one through
    `DELETE /delivery/v1/admin/scheduled-messages/{id}`, a non-GET that the existing `/delivery` Access
    Bypass and the Pages Function allowlist already cover.
  - Held messages in the UI (counts only; the UI cannot list, inspect or cancel an individual held
    message). `App` reads `GET /delivery/v1/admin/held-messages` once on page load, when a delivery client exists and
    either the Apps section or destinations is on (no tab visit needed), and shares
    the snapshot: the Apps table gets a Held column (a `N held` pill, a plain `0`; a `Held:` sub-line in
    the compact layout), Unprovisioned apps lists an app that has held messages but no registry row (the
    list is only extended once the registry has loaded and no re-fetch is pending), and the delivery-api
    status card shows `Held messages` and `Unassigned heartbeat alerts` rows (the unassigned row is the
    uncapped total, not the length of the capped list). The snapshot is re-read after each registry change and tri-state: first load shows
    `Checking…`; a failed or older backend (any error, including 404 and 503) shows an em dash with a
    visually hidden `unavailable`, never `0` and never an error banner; a re-fetch keeps the previous
    snapshot on screen until the new result arrives, and the status card Refresh re-reads it. The Delivery
    log has a fourth filter, "Release failed", fed by `GET /delivery/v1/admin/held-failures` (server default
    limit 50; an unavailable backend shows "unavailable on this backend" text there instead of a dash; `Showing the newest N of M` when truncated), fetched by the log itself only while that filter is
    selected, so each source degrades on its own.

**Pages project `notifs-admin` — runtime bindings** (set in dashboard, not committed):

| Binding                      | Type      | Value / purpose                                                    |
| ---------------------------- | --------- | ------------------------------------------------------------------ |
| `PERSON_SERVICE_URL`         | plaintext | `https://notifs-people.4irl.app`                                   |
| `DELIVERY_API_URL`           | plaintext | `https://notifs-delivery.4irl.app`                                     |
| `PROXY_ACCESS_CLIENT_ID`     | secret    | proxy service token client id                                      |
| `PROXY_ACCESS_CLIENT_SECRET` | secret    | proxy service token client secret                                  |
| `ACCESS_TEAM_DOMAIN`         | plaintext | `urls4irl.cloudflareaccess.com` (JWKS host + issuer)               |
| `ACCESS_JWT_AUD`             | plaintext | `notifs-admin` AUD (`907dc277…`)                                   |
| `DISABLE_ACCESS_AUTH`        | plaintext | **local dev only** (`true` disables JWT check). Never set in prod. |

The Function code no longer reads a `PROVISIONING_API_URL` binding, and the admin UI calls only `/delivery`, `/people` and `/apps`. Any leftover `PROVISIONING_API_URL` Pages binding or `notifs-admin.4irl.app/v1` destination on the `notifs-admin API (Function-authed)` Access application is dead configuration; the repo cannot show whether the dashboard still has them. Keep that application's `/people`, `/apps` and `/delivery` destinations.

Build-time (in `pages-deploy.yml`): `VITE_PEOPLE_ENABLED=true`, `VITE_APPS_ENABLED=true`,
`VITE_DESTINATIONS_ENABLED=true`, `VITE_DELIVERY_LOG_ENABLED=true`, `VITE_PENDING_SENDS_ENABLED=true`, `VITE_HEARTBEATS_ENABLED=true`, `VITE_APP_IDENTITIES_ENABLED=true`, `VITE_PERSONAL_DESTINATIONS_ENABLED=true`.

---

## Setup page

`https://notifs-setup.4irl.app` is a public, self-contained static page that walks an end user through
installing and configuring the ntfy app (iPhone: ordered steps with copy buttons; Android: one-tap
`ntfy://` subscribe buttons; desktop: a QR handoff plus a phone picker). Every view starts with an
install card of three equal buttons (Google Play, F-Droid, App Store) that never changes with the
detected phone; it uses generic icons and plain store names, not the stores' badges or logos.
Consuming apps link to it as `?app=<app_id>&user=u_<hash>&name=<display name>&return=<app URL>`, plus an optional repeatable
`&channel=<id>:<label>` for each extra personal channel (the page derives the topic
`{app}-{hash}-{channel}` and shows it with its label; the subscriber ACL `{app}-{hash}-*` already covers
it). The QR handoff carries the channels only when the full link fits the QR ceiling (2331 bytes);
otherwise it leaves them out and a note says so. The
optional `return` makes the app name a link back to the app; it is accepted only as an `https:` URL on
`4irl.app`, `propersi.app` or a subdomain of either (`*.4irl.app`, `*.propersi.app`; no credentials or
port, at most 400 characters), is silently dropped otherwise, and is carried into the QR handoff link.
The allowlist is a wildcard suffix match, not exact hosts, so all `propersi.app` subdomains are trusted
for return links. The URL contract is in
[`docs/app-integration-guide.md`](docs/app-integration-guide.md) ("Link your users to the setup page").

- **Layout:** `setup-web/` is a sibling project to `web/` (React + Vite + `qrcode.react`, bundled at
  build time; its own `package.json`, Vitest unit tests, Playwright e2e). It deploys to its own Pages
  project `notifs-setup`, separate from `notifs-admin`, so none of the admin UI's Access-proxy
  Functions or `jose` ship with it. Make targets: `make setup-web-*`.
- **No API calls.** The page parses the query string, derives the topics locally
  (`{app}-{hash}-all`, `{app}-broadcast`) and talks to nothing. It never sees the subscriber password
  (the user types that into the ntfy app).
- **Privacy posture (`setup-web/public/_headers`):** `Referrer-Policy: no-referrer`, a CSP of
  `default-src 'none'` with only same-origin script, style and image (`connect-src 'none'`, no fonts,
  no framing), `X-Robots-Tag: noindex`, `nosniff`, and a restrictive `Permissions-Policy`. The URL
  carries a user's ntfy id, so the page must not leak it by referrer, analytics or third-party
  requests. Its screenshots are first-party, same-origin assets.
- **Screenshots go stale.** `setup-web/public/screenshots/` holds real captures of the ntfy iOS and
  Android apps, taken by hand: on iPhone the default server, add user, the topic list with the **+**
  button and the Add subscription sheet; on Android the add user screen and the Subscribe to topic
  screen (`android-subscribe.png`, captured on an Android 15 emulator with a placeholder topic).
  When ntfy changes its UI they drift from reality; re-capture them (the manifest test in
  `setup-web/src/screenshots.test.ts` checks the files and their dimensions, not that they still
  match the app).
- **Deploy:** `prod-build-and-deploy.yml` fans out `deploy-setup-page` (`setup-pages-deploy.yml`,
  `wrangler pages deploy` to `notifs-setup`, production branch `main`) next to the admin UI deploy.
  The Pages project and the custom domain `notifs-setup.4irl.app` are **dashboard-managed operator
  prerequisites** that must exist before the first deploy, as must the absence of any Access
  application on the hostname (and any wildcard `*.4irl.app` Access app that would cover it).
- **CI:** the check `CI and Tests / Test / Setup page end-to-end` runs the Playwright suite. It is a
  new check name; if branch protection on `main` lists required checks by name, the operator must add it
  there once it has reported. The Playwright browsers and apt packages are cached (keyed per
  Playwright version) and kept warm on `main` by the weekly `playwright-cache-warm.yml` workflow.

---

## Notification model

- **Identity = email** → `person_hash` (`sha256(trim+lowercase(email))` → base32, 16 chars). Same
  email = same person across every app. ntfy user id = `u_<person_hash>`.
- **Two tokens** (each revealed once at mint):

| Token          | Minted by                                                                | ntfy ACL                             | Held by                                    |
| -------------- | ------------------------------------------------------------------------ | ------------------------------------ | ------------------------------------------ |
| **Publisher**  | `POST /v1/apps/{app_id}/ntfy-publisher` (app) or the operator mint route | write-only `{app_id}-*`              | sealed in delivery-api; never given to apps |
| **Subscriber** | `POST /v1/apps/{app_id}/provision {email}` (relayed to provisioning-api) | read-only `{app_id}-{person_hash}-*` | end-user client                            |

Only delivery-api publishes for apps: an app sends through `POST /v1/messages` and delivery-api publishes with the sealed publisher. The one other publisher is the operator `test-notify` relay, which publishes with an ephemeral token that provisioning-api mints and revokes.

- **Subscriber auth — token vs. password.** The subscriber token (above) is what an app hands a
  programmatic/Android client to subscribe. **iOS is different:** the ntfy iOS app's subscribe screen has
  **no token field**, so an iOS subscriber logs into the ntfy app with a **username + password** —
  `u_<person_hash>` + a **generated password** (`xxxx-xxxx-xxxx-xxxx`) that provisioning-api creates and
  returns once from `POST /v1/provision` (a new one comes from `POST /v1/reset-password`; the legacy
  `POST /v1/set-password` for an app-chosen password is not for new apps). The ntfy access token is
  therefore Android/programmatic-only; iOS relies on the password path. (Same ntfy user either way — the
  password and the token are two auth methods onto the one `u_<person_hash>` identity.)
- **Topics:** `{app_id}-{person_hash}-{channel}`, with the standard channel `all` (one per app; others
  only by explicit need). Publisher writes any `{app_id}-*`; subscriber reads its own
  `{app_id}-{person_hash}-*`.
- **Broadcast topic:** `{app_id}-broadcast` — one shared per-app topic for site-wide / maintenance
  announcements. Every subscriber is granted **read** on it at `Provision` (always-on per app — no
  per-user opt-out); the publisher writes it via its existing write-only `{app_id}-*` grant (no new
  publisher credential). The read grant is reset at `Deprovision` (and on `DeprovisionApp` teardown).
  `POST /v1/provision` returns it as `broadcast_topic`. **Sending a broadcast** is `POST /v1/messages`
  with `to.broadcast: true` and the app's `dak_` key (migration `0016`: `messages.to_broadcast boolean`, and
  the target CHECK now allows at most one of destination, recipient or broadcast). It is a synthetic
  `@broadcast` delivery, a near-clone of the `@recipient` path: `publisher.Service.ResolveBroadcast` builds
  the ntfy destination for `{app_id}-broadcast` with the app's sealed publisher token, and `sameContent`
  compares the flag. A broadcast never holds, and `POST /v1/admin/messages` refuses it (`400`). Admin replay
  of a dead broadcast is allowed and is not capped.
  The cap is `internal/broadcastlimit` (10 per app per rolling hour, table `app_broadcasts`, modelled on
  `resetlimit`: own tx, advisory lock, prune, count, insert): over the cap is `429` with `Retry-After`, and a
  store failure or a nil limiter is `503` (fails closed). The `appidentity` cleanup sweeper prunes expired
  rows. A reserved slot is refunded when the submit ends without storing anything (scheduled caps, store
  errors, a duplicate outcome from a lost race), but not on cancel of a scheduled broadcast, and flipping a
  scheduled message between broadcast and non-broadcast refunds nothing (each flip to broadcast takes a slot).
  Schema notes: `messages.to_broadcast` is a non-null boolean; two CHECKs keep a broadcast unrouted
  (`messages_broadcast_unrouted_check`: no `to_recipient_via` or `to_personal_destination_ids`) and never held
  (`messages_broadcast_never_held_check`: `held_at` stays NULL); `app_broadcasts(app_id, broadcast_at)` is the
  limiter's table. See the integration guide's broadcast section.
- **person-service D1** table `person(person_hash PK, email, created_at, password_set_at)` (plus the
  `password_reset` table; see "Subscriber passwords: storage, claims and flows") — reverse index so an
  operator can map an opaque hash back to an email. Populated by the provisioning-api **dual-write**
  (Go) on every `/v1/provision`, and **dual-deleted** on a full user teardown (`DELETE /v1/users/{id}`
  or a deprovision that removes the user's last app).
- **person-service D1** table `app(app_id PK, display_name, description, created_at)` — the first-class
  **app registry**, the operator-facing catalog behind the admin UI's Apps section (list/add/edit/remove).
  The `description` column and API field are retained (no migration) but not surfaced: the admin UI shows
  no Description column or field and never sends one, so stored values stay unchanged.
  It is advisory metadata layered over ntfy's still-derived reality: `POST /v1/provision` does **not**
  require an app to be registered, so the registry and ntfy can diverge (an app with ntfy subscribers but
  no registry row is not shown). The provisioning-api best-effort dual-deletes the row when an app is torn
  down via `POST /v1/deprovision-app`.

```mermaid
graph LR
  subgraph Provision
    APP1["app backend"] -->|"dak_ key: /v1/apps/{app_id}/provision"| DLV1["delivery-api"]
    DLV1 -->|internal credential| P["provisioning-api"]
    P -->|create ntfy user + ACL| NTFY["ntfy"]
    P -->|"dual-write hash→email"| D1["person-service D1"]
    DLV1 -->|"subscriber token + password"| APP1
  end
  subgraph Runtime
    APP2["app backend"] -->|"/v1/messages<br/>(dak_ key)"| DLV2["delivery-api<br/>delivery worker"]
    DLV2 -->|"publish {app}-{hash}-all<br/>(sealed publisher)"| NTFY2["ntfy"]
    NTFY2 -->|"subscribe (subscriber token)"| USER["user client"]
  end
```

### provisioning-api endpoints (internal, delivery-api only)

These are provisioning-api's own routes. Nothing outside the compose network can reach them, and delivery-api
is the only caller (the app door and the operator relay both land here, see "App identity" and
"delivery-api endpoints"). `POST /v1/provision` · `POST /v1/reset-password` · `POST /v1/deprovision` · `POST /v1/set-password` · `GET /v1/users` ·
`DELETE /v1/users/{user_id}` · `POST /v1/provision-app` · `POST /v1/deprovision-app` ·
`POST /v1/test-notify` · `GET /healthz`. Bodies +
responses are JSON; errors `{ "error": … }`. Notes: `DELETE /v1/users/{id}` is idempotent (200 even when
the ntfy user is already gone; it also dual-deletes the person row). `POST /v1/provision-app` takes an
optional `rotate` (default false = additive mint; true = revoke existing publisher tokens then mint one).
`POST /v1/deprovision-app {app_id}` fully removes an app (publisher identity + every subscriber grant +
registry row). `POST /v1/test-notify {app_id, recipients, channel?, message?, title?}` mints an ephemeral
write-only publisher token, publishes the message to each recipient's `{app_id}-{person_hash}-{channel}`
topic, then revokes the token in an always-run cleanup; per-recipient failures are reported inside a 200
response. `channel` defaults to `all`; `title` defaults to `<app_id> test` (provisioning-api has no
display-name data; the admin UI sends `<display name> test`, so the title people see in the admin flow
uses the stored display name) and is ≤256 bytes with no control characters. `ntfypublish` sends the title as
a `Title` header (RFC 2047-encoded when non-ASCII).
`POST /v1/set-password {app_id, email, password}` → `{user_id, app_id, updated}` sets a person's
ntfy password (via `ntfy user change-pass`) so they can log into the ntfy iOS app directly with
`u_<person_hash>` + that password; it is **not for new apps** (use the generated password). The user
must already be provisioned (a person not in the app → `404 {"error":"user does not exist","code":"person_not_in_app"}`; a bare CLI "does not exist" stays `404` without the code, which is ambiguous), the password is
validated at 8–128 chars (`400 {"error":"invalid password"}`), it records `password_set_at` before
changing the password (so a later provision won't replace a chosen one) and returns `500` with nothing
changed when that record can't be written, and like every `/v1/*` route it needs the internal credential. Full contract: `docs/app-integration-guide.md` + `provisioning-api/internal/httpapi`.

**In-app checks (provisioning-api).** Since there is no edge in front of it, provisioning-api has two Go-level checks. Each has a
mode switch with the same shape: `PROVISIONING_INTERNAL_CREDENTIAL_MODE` and `PROVISIONING_APP_GRANT_MODE`
accept `enforce` or `log-only`; empty or unset means `enforce` (fail closed) and any other value is a startup
error (the process logs it and exits non-zero). Production runs both checks as `enforce` (explicit
settings in `docker-compose.prod.yml`, since one-door master Step 8); the local `docker-compose.yml`
runs the same two modes, so the integration suite exercises both for real.

- **Internal credential.** Every route except exactly `GET /healthz` is wrapped by a middleware that checks the
  `X-Notifs-Internal-Credential` header against the persistent `PROVISIONING_INTERNAL_CREDENTIAL` secret
  (constant-time compare; the value is never logged or echoed). A rejection reason is `missing`, `mismatch` or
  `not_configured`. In `log-only` mode it logs WARN `internal credential would reject` (`reason`, `method`,
  `path`) and the request proceeds; in `enforce` mode it answers `401 {"error":"unauthorized"}` and never
  reaches the handler (`enforce` with no credential loaded is a startup error). delivery-api's
  `provisionclient` sends the credential on every call (default timeout 15 s, set from local measurements of
  the new grant lookup: sequential `POST /v1/provision` 126 to 163 ms, `POST /v1/provision-app` 93 to 116 ms,
  5 concurrent `/v1/provision` 542 to 663 ms, since the CLI calls are serialized). The check is `enforce`
  in prod and local since one-door master Step 8 (`log-only` remains only as a rollback switch).
  delivery-api refuses to start when
  `DELIVERY_PROVISIONING_URL` names any host other than `provisioning-api`, so the credential is never sent
  to another origin. A successful `GET /healthz` writes no completion log line (Docker's healthcheck and the
  watchdog probe it constantly); a failing one is still logged.
- **App grant check.** `POST /v1/reset-password`, `/v1/set-password` and `/v1/deprovision` read the one ntfy
  user (`ntfy access <user>`, via `NtfyClient.GetUser`) before any state change and require that the person
  holds a grant in the calling `app_id` (set/reset succeed for any app the person holds a grant in;
  deprovision still revokes only the calling app's grant). Every decision logs an `app grant check` line (INFO
  for `allow` and `already_gone`, ERROR for an enforced `lookup_failed`, WARN otherwise) with `mode`, `route`, `app_id`, `person_hash`, `decision` and `reason` (never an email or password). Decisions:
  `allow`; `would_reject` (`log-only`, no grant: the request continues) or `rejected` (`enforce`, no grant:
  `404 {"error":"user does not exist","code":"person_not_in_app"}`); `already_gone` (deprovision of a user that does not exist, never a
  rejection in either mode: per-user `POST /v1/deprovision` of an absent ntfy user now answers 200
  `{removed:true}` in both modes instead of the former 404, an idempotent no-op outside the log-only safety
  net); `lookup_failed` (any other lookup error: `enforce` answers 500, `log-only`
  continues). **Rollout:** on 2026-10-26 the operator decided that no app calls provisioning-api, so the grant check went straight to `enforce` with no log-only audit window: prod compose runs
  `PROVISIONING_APP_GRANT_MODE=enforce`, like local compose. `log-only` stays available as a diagnostic switch.

`POST /v1/provision` gains an optional `password` (`xxxx-xxxx-xxxx-xxxx`, about 80 bits) only when that call
generated one; every `200` sends `Cache-Control: no-store`. `POST /v1/reset-password {app_id, email}` →
`{user_id, app_id, password}` makes a fresh one (`400` invalid JSON body / app_id / email, `404`
user does not exist (with `"code":"person_not_in_app"` when the person is definitively not in the app), `429` too many password changes, `500`), every response `Cache-Control: no-store`.
The limit is 5 resets per person per rolling hour and is checked first, so `429` wins over `404`. Ahead of
the grant lookup, an in-process throttle of 20 attempts per person and app per rolling hour (rejected
attempts included, no reset slot claimed) answers `429` without any ntfy CLI call; its
`Retry-After` is the seconds until the oldest counted attempt leaves the hour window (up to 3600). Every
reset `429` carries `Retry-After`: the seconds until the oldest slot expires for a true limit, a fixed 60
for a limit-store outage or unconfigured client (status and body identical). The limit store fails
closed: if it is down or unconfigured, reset answers `429` and makes no ntfy call.

The app door adds its own reset limits in delivery-api, ahead of these: 30 resets per app per hour and 3 per
app and person per hour (every attempt that passes body validation counts). Over a limit the door answers
`429 {"error":"reset rate limit exceeded"}` with `Retry-After`; if its limit store is down or unconfigured it
answers `503 {"error":"reset limit unavailable"}` and attempts no reset. The operator
`/v1/admin/reset-password` is exempt from the door limits.

#### Subscriber passwords: storage, claims and flows

- **person-service D1** (migration `0003_subscriber_password.sql`): `person` gains nullable
  `password_set_at` (ISO-8601 UTC; NULL = no known password), and a new `password_reset(reset_id PK,
  person_hash, reset_at epoch ms)` table with an index on `(person_hash, reset_at)` holds the reset
  history. `GET /people` and `GET /person` keep their column lists, so the admin UI never sees
  `password_set_at`. State lives in D1 so a redeploy of the single provisioning-api container loses
  nothing.
- **Claim modes** (`POST /person/{hash}/password-claim`): a claim atomically records
  `password_set_at = now` and reports the stamp it replaced. The body may carry an optional
  `password_set_at` (canonical `toISOString()` UTC form, e.g. `2026-10-22T10:00:00.123Z`; anything else is
  `400 {"error":"invalid password_set_at"}`) which the Worker stores instead of its own clock; absent, it
  stamps with its own clock. `if_unset` creates the row if missing and
  stamps only when the column is NULL; `always` creates the row if missing and overwrites the stamp;
  `update_only` never creates a row and overwrites the stamp of an existing one. A **release**
  (`DELETE /person/{hash}/password-claim`) restores a given value only if the column still equals the
  stamp the claim wrote, so a newer claim is never undone. Reset slots are
  `POST /person/{hash}/password-resets` (insert only if fewer than 5 in the last hour; `429` with
  `retry_after_seconds` otherwise) and `DELETE /person/{hash}/password-resets/{reset_id}` (a failed reset
  doesn't count). `DELETE /person/{hash}` also deletes that hash's reset rows in the same batch.
- **Per-person lock.** Every flow takes an in-process lock keyed by `person_hash` (sound because prod runs
  exactly one provisioning-api replica). Provision holds it from its first claim until it returns;
  ResetPassword and SetPassword from their stamp claim until they return; `DeleteUser` across the ntfy
  delete and the person delete (person ids only); `Deprovision` only for the last-app teardown. The lock is
  not re-entrant and never nested.
- **Provision:** `if_unset` claim; if claimed, generate a subscriber password and apply it (a pre-existing
  ntfy user is rotated with `change-pass`). If not claimed but `AddUser` actually created a new ntfy user
  the stamp is stale, and Provision **self-heals** with claim-before-apply: `always` claim first, then
  `change-pass`; a failed apply releases the claim to NULL so the retry heals again. The `if_unset` claim
  sends a client-generated stamp; a claim error or an unconfigured client leaves the throwaway password and
  returns no `password`, and an ambiguous claim error (transport error, timeout or 5xx: the Worker may have
  committed the stamp) makes a best-effort release of that stamp back to NULL (a no-op if it was never
  written), while a 4xx rejection releases nothing. Any failure after a
  successful claim releases it to NULL and returns 500; an undelivered password is simply superseded.
- **ResetPassword:** claim a reset slot (any error is a `429`), then `update_only` stamp claim, then
  `change-pass`; failures release the stamp (restoring the previous value) and then the slot. When no
  person row existed, an `always` claim records the stamp afterwards; if that fails the call still returns
  the applied password and logs at Error level.
- **DeleteUser fail-loud:** for a person id (`u_` + 16 base32 chars) a configured person store's delete
  failure now returns `500` after the ntfy delete (idempotent, so retry is safe). Other ids (publishers,
  `u_` ids with a non-hash suffix) only delete the ntfy user. `Deprovision`'s last-app teardown stays
  best-effort (log and swallow). A stale stamp left by a failed or raced person delete is healed by
  Provision as above.
- **Legacy people.** A person who predates `0003` has a NULL stamp and a working password. Their next
  `POST /v1/provision` (any app) claims the stamp and **rotates** their password; the returned password is
  the only delivery, so every consumer must always display a returned password.
- **Accepted edge cases.** (1) An orphan person row with a NULL stamp left after a failed first provision is
  harmless and reused by the next successful Provision. (2) If the first-provision claim is applied by the Worker but
  the response is lost, no password is delivered (treated as store unavailable) but Provision releases the
  client-supplied stamp best-effort; only if that release also fails does the person stay stamped, and the
  recovery is `POST /v1/reset-password`.
- **Logging:** Provision logs `subscriber password decision` with `outcome` generated / already_set /
  store_unavailable / healed; Reset logs `password reset` with `outcome` reset / limited /
  limit_store_unavailable / stamp_unavailable / not_found / failed; claim and release failures log at
  Error level with `person_hash`. No log line or error string contains a password.
- **Admin UI.** It is a caller of the `/delivery/v1/admin/provision` relay: it shows the returned password once in the provision
  result, with a Copy password button, and a neutral "no password was returned" message when the response
  has none. It is also a caller of the `/delivery/v1/admin/reset-password` relay: each person row in the Users list has a
  "Reset password" action (shown only when the row's email is known from the People list, so no endpoint
  is extended; the app id is the row's first app) that asks for confirmation ("replaces the current
  password immediately"), calls reset, and reveals the new password once with a Copy password button and
  a Done button. A `404`, a `429` (with the `Retry-After` seconds, 60 when absent) and any other failure
  each show a plain message; the password lives only in component state and is cleared by Done, the next
  reset, or the row leaving the list.
- **Local person-service.** The local `docker-compose.yml` runs a person-service container (`wrangler dev`
  with a local D1; local and CI only, prod keeps the real Worker) so integration tests can prove a
  generated password signs in to ntfy and set-password's stamp-first path works locally.

### Scheduling & reminders: the hub owns time-based reminders

**Decision:** time-based reminders (daily digests, item pings, weekly lookaheads) are scheduled by the hub.
An app declares a **catalog** (`PUT /v1/apps/{app_id}/reminders/catalog`: slot size, caps, reminder types with
stages, defaults and message templates) and pushes **state** (groups, items with stage instants, person
preferences) through `POST /v1/apps/{app_id}/reminders/state`; the hub's reminders loop decides when a slot is
due and sends the message. The app-facing contract (examples, error codes, resync, operator controls) is the
"Reminders (time-based notifications the hub sends for you)" chapter of `docs/app-integration-guide.md`;
routing per person is in "Reminders routing" above, so neither is repeated here.

**The kept invariant, reframed:** 4irl-notifs **never learns an app's domain**. What the hub holds is opaque
keys, labels, stage instants and person hashes under an app-declared catalog. It does not know what a chore, a
UTub or a due date means; the catalog's templates and stage rules say when and how to word a message, and the
app decides what its keys stand for. An app that pushes no state gets nothing sent.

**What stays app-owned:**

- **Immediate / event-driven sends** (a chore completed, a member joined): the app calls `POST /v1/messages`
  right then. No clock involved.
- **`deliver_at` scheduled messages:** the app composes the whole message and the hub only holds and releases
  it (`RunReleaser`; cancel or replace until due). Targets are validated at submit and re-checked at release: a
  destination disabled or deleted before `deliver_at` ends as a dead delivery (`destination_disabled` /
  `destination_deleted`), visible in the Delivery log.
- Any sweep with decision logic the catalog cannot express stays in the app's own cron. There is still no
  general cron, recurring-schedule registry or callback to an app in the hub.

**The loop among the runners:** the reminders loop (`internal/reminders/engine`) runs in-process in
delivery-api beside the delivery worker, the scheduled and held releasers, the heartbeat checker and prober and
the retention sweeper. Each tick (60 s; `DELIVERY_REMINDERS_TICK_SECONDS` shortens it on the test stack only)
it reads each app's catalog and state, finds the due slots, claims each fire in the fire ledger
(`reminder_fires`; a claim another runner already holds is lost and skipped, so a slot fires once; a failed row or a claim older than 5 minutes can be re-taken), builds one
envelope per person and sends it through `message.Service.Submit`. It reads the catalog for templates,
defaults, `sends_per_tick`, `digest_window` and `lookahead_days`. Its health is the `reminders: {last_tick_at,
stale}` entry in `/readyz` (report-only: it never changes the status). `DELIVERY_REMINDERS_ENABLED` switches
the loop (and that `/readyz` entry) on: it is `1` in `docker-compose.prod.yml` and `0` in the local compose
file. The state and catalog routes and the operator `/v1/admin/reminders/apps/{app_id}...` routes are wired
whenever the Postgres store exists (no env flag), so a flag-off hub still stores state and the operator can still pause an app or cap its sends; nothing
is sent until the loop runs.

---

## Client delivery & iOS push

Clients receive **client-direct**: the user's device holds the subscriber token and subscribes to
ntfy (`notifs.4irl.app`) directly — no app backend in the delivery path.

| Client                  | Transport                                  | Latency          |
| ----------------------- | ------------------------------------------ | ---------------- |
| Browser / desktop / web | direct stream (`/json`, `/sse`, WebSocket) | instant          |
| Android (ntfy app)      | persistent foreground-service connection   | instant          |
| iOS (ntfy app)          | **APNs, bridged via ntfy.sh** (see below)  | short wake delay |

**iOS is the special case.** iOS forbids the long-lived background connection Android uses, and the
ntfy iOS app is signed with **ntfy.sh's** APNs credentials — so a self-hosted server cannot wake it
directly. `ntfy/server.yml` sets `upstream-base-url: https://ntfy.sh`: on each publish this server
forwards a minimal **poll request** (topic name + message ID, never the body) to ntfy.sh, which sends
the APNs wake-up; the iOS app then fetches the real body **from this server**. Free ntfy.sh bridge but
rate-limited — set the `NTFY_UPSTREAM_ACCESS_TOKEN` GitHub Actions repo secret (a free ntfy.sh account
token; `prod-deploy.yml` exports it into the deploy shell as ntfy's `upstream-access-token`) to raise
the poll ceiling under bulk load. Privacy trade-off (accepted): topic names — which embed the
`person_hash` — plus timing reach ntfy.sh; message bodies never do.

**iOS device setup — exact match or silent failure.** The ntfy iOS app's **Default server** (or the
per-subscription server) must equal `base-url` **character-for-character**: `https://notifs.4irl.app`,
https scheme, no trailing slash. The APNs wake-up references the server by `base-url`; if the app's
server URL differs at all, it can't correlate the wake to a subscription and silently fetches nothing.
(`base-url` is `http://localhost:8090` in the committed file for local dev; prod overrides it to
`https://notifs.4irl.app` via `NTFY_BASE_URL`.)

**iOS login is username+password, not a token.** Unlike Android/programmatic clients (which subscribe
with the subscriber token), the ntfy iOS app's subscribe screen has no token field — an iOS user signs
in with **`u_<person_hash>` + the generated password** that provisioning-api creates and returns once from
`POST /v1/provision` (or a new one from `POST /v1/reset-password`; see the endpoint inventory and
`docs/app-integration-guide.md`). So the integration step for iOS is: provision the subscriber, show the
returned password once, and offer "Generate a new password"; the subscriber access token remains
Android/programmatic-only.

**Retention:** `cache-duration: 24h` — a client offline, or an iOS device fetching after a delayed
wake, backfills missed messages via `since=` for up to 24h.

## Deploy pipeline

`prod-build-and-deploy.yml` runs on **merge to `main`** and fans out:

```mermaid
graph TD
  M["merge to main"] --> B["build-prod<br/>provisioning-api + delivery-api images → GHCR"]
  B --> D1J["deploy-prod<br/>SSH → VPS docker compose up<br/>(ntfy + provisioning-api + delivery-api + Postgres)"]
  D1J --> D2["deploy-admin-ui<br/>wrangler pages deploy (notifs-admin)"]
  M --> D3["deploy-person-service<br/>wrangler d1 migrations apply → wrangler deploy Worker"]
  D3 --> D1J
  D1J --> D4["deploy-watchdog<br/>wrangler deploy Worker (no D1)<br/>(after deploy-prod: serves /healthz/provisioning first)"]
  M --> D5["deploy-setup-page<br/>wrangler pages deploy (notifs-setup)"]
```

- **Deploy order (enforced in CI).** `deploy-prod` has `needs: [build-prod, deploy-person-service]` in
  `prod-build-and-deploy.yml`, so the Worker and migration `0003` are live before the API. A failed Worker
  deploy therefore skips the VPS deploy (fail closed, intended). If the Worker lags behind the API (for
  example the Worker deploy failed and the API was deployed some other way), provision leaves the password
  out, reset returns `429`, and **set-password returns `500`** until the Worker and migration `0003` are
  live. `deploy-admin-ui` has `needs: [deploy-prod]`, so the admin UI goes live only after the API is up
  (a failed API deploy leaves the old UI in place). An older UI against the new API would drop the
  returned `password`, so when deploying by hand deploy the API first, then the UI. Migration `0003` is additive, so an older Worker or API
  keeps working against it; rolling back the API alone is safe, while rolling back the Worker removes the
  new routes and degrades the API as above.
- **VPS deploy** (`prod-deploy.yml`): SSH via `cloudflared access ssh` (own SSH key + deploy service
  token), SCPs compose + ntfy config, `docker compose up -d`. Dual-write creds delivered as Docker
  Compose secrets (`PERSON_SERVICE_ACCESS_CLIENT_*`), never a plaintext `.env`.
- **`DELIVERY_DB_PASSWORD` (required repo secret)**: the delivery-api Postgres password, 32+ lowercase
  hex characters (`openssl rand -hex 32`); the deploy fails before touching the VPS if it is missing or
  malformed, so set it before the first merge. Unlike the optional `PERSON_SERVICE_ACCESS_CLIENT_*` secrets above (which also live in
  `secrets-persistent/` and are written empty when unset), it is required, and it is written to
  `secrets-persistent/` on every deploy and never deleted (delivery-api reads it on every start).
  Postgres fixes the password into the `delivery-pgdata` volume at initdb, so **rotating** the GitHub
  secret first needs `ALTER ROLE delivery PASSWORD '<new value>'` run inside `delivery-postgres`;
  otherwise migrate/api fail auth on the next deploy and it goes red.
- **`DELIVERY_MASTER_KEY` (required repo secret)**: the delivery-api master key that seals destination
  credentials at rest (AES-256-GCM), exactly 64 lowercase hex characters (`openssl rand -hex 32`); the
  deploy fails before touching the VPS if it is missing or malformed, so set it before the first merge.
  Like the DB password it is written to `secrets-persistent/` on every deploy and never deleted, but only
  delivery-api receives it (as `DELIVERY_MASTER_KEY_FILE`; `delivery-migrate` never needs it). **Back it up
  offline in Infisical** (it is deliberately not in the nightly R2 backup): it seals four tables (destination secrets, app publisher tokens, probe Access credentials,
  personal destination secrets: `personal_destinations.sealed_secrets`, AAD `delivery-api/personal-destination/v1:<id>`, registered in `keyrotation.Registry()`),
  and changing it without the rotation runbook below orphans all of them. Keys are read only at process
  start (no reload), so a key change takes effect only when delivery-api is recreated.
- **`NOTIFS_OPS_ACCESS_CLIENT_ID`, `NOTIFS_OPS_ACCESS_CLIENT_SECRET`, `NOTIFS_OPS_DISCORD_WEBHOOK` (repo or
  `production` environment secrets)**: used only by `notifs-ops-key.yml`, a separate workflow that runs on
  every push to `main` (and by manual dispatch on `main`) and never blocks the stack deploy. The first two are
  the Cloudflare Access service token the `notifs_ops` app uses to reach delivery-api; the webhook is the
  Discord destination (`notifs_ops_discord`) that receives the nightly backup heartbeat alerts. The workflow
  validates all three before any ssh or exchange, mints a delivery key for the `notifs_ops` app through the
  GitHub OIDC exchange, applies `ops/notifs-ops/manifest.json`, and replaces
  `/home/4irl-notifs/secrets-persistent/NOTIFS_OPS_DELIVERY_KEY` on the VPS on every push to `main` (a
  successful exchange supersedes the previous key). The first run only files an identity request (repository,
  workflow `.github/workflows/notifs-ops-key.yml`, `refs/heads/main`, environment `production`) that the
  operator approves in the admin UI; re-run the workflow after approving.
- **`DELIVERY_MASTER_KEY_PREVIOUS` (optional repo secret)**: the old master key during a rotation window,
  64 lowercase hex characters and different from `DELIVERY_MASTER_KEY`. Unset normally. When unset, the
  deploy writes an empty `secrets-persistent/DELIVERY_MASTER_KEY_PREVIOUS` file (compose needs the file to
  exist) and delivery-api treats the empty value as absent. delivery-api reads it as
  `DELIVERY_MASTER_KEY_PREVIOUS_FILE` and can then open rows sealed under either key.
- **`DELIVERY_VAPID_PRIVATE_KEY` and `DELIVERY_VAPID_SUBJECT` (optional repo secret pair)**: turn on the
  `webpush` personal-destination type. Set both or neither: the `Validate VAPID secrets` deploy step aborts
  before touching the VPS when only one is set or either is malformed, so add both before any deploy runs
  (if one alone was set, re-run the deploy once the second is added). Both unset (the default) means the deploy
  writes empty `secrets-persistent/DELIVERY_VAPID_PRIVATE_KEY` and `DELIVERY_VAPID_SUBJECT` files (compose needs
  the files to exist), an empty file counts as unset, and web push stays disabled. Formats: the key is the
  private P-256 scalar as unpadded base64url (43 characters; generate a P-256 key pair and encode the 32-byte
  private scalar); the subject is at most 256 bytes with no whitespace, either `mailto:<address>` or an `https`
  URL with a host and no userinfo. delivery-api reads them as `DELIVERY_VAPID_PRIVATE_KEY_FILE` and
  `DELIVERY_VAPID_SUBJECT_FILE`, only at process start. Back the private key up offline in Infisical.

  Turning web push on (or off) in order: (1) set or remove the two GitHub secrets; (2) run a prod deploy
  (re-run the last deploy run or merge) so the deploy rewrites `secrets-persistent/`; (3) run
  `docker compose -f docker-compose.prod.yml up -d --force-recreate --no-deps delivery-api` in
  `/home/4irl-notifs` (force-recreate alone does not pick up new GitHub secrets, the deploy must have written the
  files first); (4) check the container creation time with `docker inspect` or `docker compose ps` is later
  than the deploy. Evidence it is on: the startup log line `webpush state=enabled`, and `GET
  /v1/apps/{app_id}/personal-destinations/webpush-key` with that app's `dak_` key answers 200 with
  `{"enabled":true,"public_key":...}`. When off the log reads `webpush state=disabled` with
  `reason=unset|incomplete|read_error|invalid_key|invalid_subject`, and delivery-api still starts.

  **Master-key rotation runbook** (`rotate-keys` and `verify-keys` are delivery-api subcommands; run them
  on the VPS):
  1. Back up: the nightly snapshot exists (see "Backups"), but take a fresh manual `pg_dump` of the delivery
     database right before rotating and keep it until step 4 is done.
  2. Set the new key as the `DELIVERY_MASTER_KEY` secret and the old key as `DELIVERY_MASTER_KEY_PREVIOUS`,
     then deploy. A deploy alone does not restart delivery-api (a changed secret file does not trigger a
     recreate), so run `docker compose -f docker-compose.prod.yml up -d --force-recreate --no-deps
     delivery-api`. Confirm the container was recreated after the deploy: its creation/start time from
     `docker inspect` or `docker compose ps` must be later than the deploy (`/readyz` cannot show this).
     Do not go on before this: rotating while a container still runs the old key alone would leave it unable
     to open rotated rows.
  3. Run `docker compose -f docker-compose.prod.yml run --rm --no-deps delivery-api rotate-keys`, then
     `docker compose -f docker-compose.prod.yml run --rm --no-deps delivery-api verify-keys`, which must
     exit 0. On a non-zero exit, read the reported reasons: rows reported as `changed_concurrently` clear
     on a rerun of `rotate-keys`, so rerun it and verify again; rows that fail to decrypt or are malformed
     or an unsupported version do not clear on a rerun and need the recovery guidance below.
  4. Only after `verify-keys` passes, remove the `DELIVERY_MASTER_KEY_PREVIOUS` secret, deploy, and run
     the same `up -d --force-recreate --no-deps delivery-api` command again, with the same recreation check.
     If `verify-keys` keeps failing, keep the previous key and never drop it.

  Rotation is per-row, not one transaction: each row is re-sealed on its own, so an interrupted
  `rotate-keys` leaves a mix of old-key and new-key rows that delivery-api still opens (both keys loaded),
  and it is safe to re-run; rows already under the new key are skipped.

  **Recovery.** A wrong key (the deploy carries the wrong `DELIVERY_MASTER_KEY`) loses nothing: fix the
  secret, redeploy and recreate delivery-api. A lost key (the old key is gone and rows are still sealed
  under it) cannot be recovered: destination secrets are unreadable, so remove the routes that reference
  them, then delete and recreate the affected destinations; app publisher tokens must be re-minted; probe
  Access credentials are restored with Replace credentials on each check. A check whose credentials cannot
  be opened goes down with "Credentials could not be used" (the `config` down reason; see the
  troubleshooting table).
- **`PROVISIONING_INTERNAL_CREDENTIAL` (required repo secret)**: the internal credential shared only by
  provisioning-api and delivery-api, exactly 64 lowercase hex characters (`openssl rand -hex 32`); the
  deploy fails before touching the VPS if it is missing or malformed, so set it before the first merge.
  It is written to `secrets-persistent/` on every deploy and never deleted, and both services read the
  same file (provisioning-api as `PROVISIONING_INTERNAL_CREDENTIAL_FILE`, delivery-api as
  `DELIVERY_PROVISIONING_CREDENTIAL_FILE`). Both services read it at startup only, and `up -d` does not
  recreate a service when just a bind-mounted secret file's contents change, so **rotating** it means
  updating the GitHub secret, redeploying, then running `docker compose -f docker-compose.prod.yml up -d
  --force-recreate provisioning-api delivery-api` on the VPS so both ends restart with the same value.
  Prod runs both `PROVISIONING_APP_GRANT_MODE` and `PROVISIONING_INTERNAL_CREDENTIAL_MODE` as `enforce`
  (see "In-app checks" under the provisioning-api endpoints), and the prod compose publishes no host
  port for provisioning-api, so only delivery-api, holding the secret, can reach it.
- **`DELIVERY_WATCHDOG_REPORT_TOKEN` (delivery-api, optional)**: the bearer secret the watchdog Worker presents
  to `POST /v1/watchdog/report` (also accepted as `DELIVERY_WATCHDOG_REPORT_TOKEN_FILE`). At least 32 bytes; a
  shorter value is logged as an error (length only) and treated as unset, and while it is unset the route
  answers 503. The Worker holds the same value as its `WATCHDOG_REPORT_TOKEN` secret.
- **`WATCHDOG_REPORT_TOKEN` (required repo secret)**: the production value of the token above, exactly 64
  lowercase hex characters (`openssl rand -hex 32`), never the public local-dev value in `docker-compose.yml`.
  The deploy fails before touching the VPS if it is missing, malformed or the dev value, writes it to
  `secrets-persistent/WATCHDOG_REPORT_TOKEN` on every deploy, and `docker-compose.prod.yml` reads it only as
  `DELIVERY_WATCHDOG_REPORT_TOKEN_FILE`. Set the same value on the Worker (runbook below). Like the other
  file secrets it is read at startup only, so rotating it also needs `docker compose -f docker-compose.prod.yml
  up -d --force-recreate delivery-api` on the VPS.
- **`DELIVERY_URL_FINGERPRINT_KEY` (delivery-api, required for `serve`)**: the key of the HMAC-SHA256 fingerprint
  the admin destinations list shows for each destination URL (and the "Shared with" grouping built from it). Also
  accepted as `DELIVERY_URL_FINGERPRINT_KEY_FILE`. Exactly 64 lowercase hex characters, different from
  `DELIVERY_MASTER_KEY` and `DELIVERY_MASTER_KEY_PREVIOUS`; `serve` refuses to start without it. It is display only
  and never stored, so rotating it changes every fingerprint and nothing else, and losing it needs no restore.
- **`URL_FINGERPRINT_KEY` (required repo secret)**: the production value of the key above (`openssl rand -hex 32`),
  never the public local-dev value in `docker-compose.yml`. The deploy fails before touching the VPS if it is
  missing, malformed, the dev value, or equal to either master key (the value is never printed), writes it to
  `secrets-persistent/URL_FINGERPRINT_KEY` on every deploy, and `docker-compose.prod.yml` reads it only as
  `DELIVERY_URL_FINGERPRINT_KEY_FILE`. Read at startup only, so rotating it also needs `docker compose -f
  docker-compose.prod.yml up -d --force-recreate delivery-api`. It exists nowhere else (not in the backup).
- **person-service D1 schema** is applied by CI: `worker-deploy.yml` runs `wrangler d1 migrations apply
  person-service --remote` **before** `wrangler deploy`, so a new Worker code path never hits a table its
  migration hasn't created (idempotent — applied migrations are skipped). Adding a table = add a
  `person-service/migrations/NNNN_*.sql` file; no workflow change needed.
- **watchdog deploy** (`watchdog-deploy.yml`, job `deploy-watchdog`): `wrangler deploy` of `watchdog/`
  with `needs: [deploy-prod]`, so delivery-api already serves `GET /healthz/provisioning` (the watchdog's
  provisioning probe) before the new Worker probes it. A failed VPS deploy therefore also skips the
  watchdog deploy; the previously deployed Worker keeps running. Only `CLOUDFLARE_API_TOKEN` /
  `CLOUDFLARE_ACCOUNT_ID` reach CI; the Worker's runtime secrets are set by the operator, never by CI.
  While `watchdog/wrangler.toml` still holds the placeholder KV namespace id the job skips the deploy
  with a `::notice::` (merges stay green); it deploys once the real id replaces the placeholder (runbook
  below).
- **Pages/Worker deploys**: `wrangler`, auth via repo secrets `CLOUDFLARE_API_TOKEN` (Pages-Edit +
  Workers-Scripts + D1) + `CLOUDFLARE_ACCOUNT_ID`. Worker custom domain is managed **out-of-band** in
  the dashboard (keeps the CI token account-scoped, no zone perms).
- Access apps, policies, service tokens, and Pages bindings are **dashboard-managed** (no Terraform,
  not in CI).

### Backups

A root systemd timer on the VPS runs `ops/backup/backup.sh` every night at 03:35 America/Los_Angeles (window
03:30 to 05:00). It dumps the delivery Postgres database (`pg_dump -Fc`, checked with `pg_restore --list`) and takes a
consistent online copy of ntfy's `auth.db`, then uploads both with restic to a dedicated Cloudflare R2 bucket
(encrypted client-side; retention 7 daily, 4 weekly, 6 monthly snapshots; a metadata `restic check` after each run).

- **In the backup:** the delivery database and ntfy's subscriber accounts.
- **Not in the backup, on purpose:** everything under `secrets-persistent/`, above all `DELIVERY_MASTER_KEY` and
  `DELIVERY_MASTER_KEY_PREVIOUS` and `DELIVERY_VAPID_PRIVATE_KEY` (Infisical-only custody: restored `webpush` rows only
  work with the same VAPID key). The dump holds sealed secrets, so it is safe offsite but useless without the key; the
  key lives in Infisical and the GitHub secret, and a restore needs it. `backup.env` and the `ntfy-cache` volume are
  not backed up either. `backup.env` is itself in `secrets-persistent/`: the prod deploy renders it from the five
  `BACKUP_*` GitHub secrets (site-ops user, 0600), and the root backup job accepts it only when that user owns it.
- **Signals:** one Discord notice per run (ok or failed with the failing phase); a ping to the `notifs_ops/nightly_backup`
  heartbeat (period 24 h, grace 12 h, declared in `ops/notifs-ops/manifest.json`) so a run that silently stops
  alerts; and the external watchdog Worker, which alerts if delivery-api itself is down.
- **Operating it:** `make host-backup` / `make host-backup-status`; setup, restores, the full rebuild order and the drill
  are in [`ops/backup/RUNBOOK.md`](ops/backup/RUNBOOK.md).

### Operator runbook: heartbeat watchdog (one-time, manual)

Every value below is account-specific and lives only in the Cloudflare dashboard, `wrangler` secrets or
the operator's shell; never commit one (the KV namespace id needs the repo owner's approval first).

1. **Split `notifs-delivery` first.** Create the path-scoped Service Auth app
   `notifs-delivery.4irl.app/v1/admin` (admin proxy token only) *before* authorizing any other token on the
   host, so the watchdog token never reaches `/v1/admin`.
2. Create the service token `notifs-watchdog`. Add it to the whole-host `notifs-delivery` app (not the
   `/v1/admin` one); it needs no provisioning access because the provisioning probe goes through
   delivery-api `GET /healthz/provisioning`. ntfy needs no token (`/v1/health` is anonymous).
3. In `watchdog/`: `npx wrangler kv namespace create WATCHDOG_STATE`, put the returned id in
   `watchdog/wrangler.toml` in place of the all-zero placeholder, and commit that change only after the
   repo owner approves. The `deploy-watchdog` job skips the deploy until this is done and deploys the
   Worker on the first merge after the real id lands.
4. Create a Discord webhook in a channel dedicated to the watchdog (it must not depend on delivery-api).
5. In `watchdog/`, set the secrets (each prompts for the value): `npx wrangler secret put DISCORD_WEBHOOK_URL`,
   `npx wrangler secret put CF_ACCESS_CLIENT_ID`, `npx wrangler secret put CF_ACCESS_CLIENT_SECRET`,
   `npx wrangler secret put HEALTH_TOKEN_URLS4IRL` (its value must equal urls4irl's prod `HEALTH_CHECK_TOKEN`;
   any other deep-health app gets its own `HEALTH_TOKEN_<APP>`, see `docs/app-integration-guide.md`).
   For Access-protected outside probes also create a dedicated Access service token (separate from
   `notifs-watchdog`) and set `npx wrangler secret put CF_ACCESS_PROBE_CLIENT_ID` and
   `npx wrangler secret put CF_ACCESS_PROBE_CLIENT_SECRET` (both required; one alone counts as missing).
   **Set both before any `POST /v1/admin/access-hosts`**, then add the token to each registered app's
   Service Auth policy. Register each host (tick "App is behind Cloudflare Access" in the Add check or Edit
   form, or register it by hand under Heartbeats tab, Access hosts) only after both probe secrets are set
   and the app's Service Auth policy admits the token.
   - *Deploy order:* secret first, then registration. A flagged target probed by an older Worker (no
     support for the flag) is probed unauthenticated, which is not an error, just a failing check until
     the new Worker is live.
   - *Rollback:* reverting the Worker after hosts are registered leaves those external checks
     unauthenticated and down until the registered hosts are removed (`DELETE /v1/admin/access-hosts/{host}`).
     An older Worker also ignores the new cache fields and never trusts a cached flag, rewrites the
     cache on every fresh run (about 288 puts/day) and drops the flags and stamp.
   - *Display labels:* delivery-api and the watchdog Worker can be deployed in either order. Until
     delivery-api serves `display_label`, Discord names fall back to `<app_id> / <name>`, and an older
     Worker ignores the extra `display_label` key.
6. Verify: `npx wrangler tail notifs-watchdog` shows one scheduled run within 5 minutes (the Worker
   skips the run and logs an error if `DISCORD_WEBHOOK_URL` is unset). To force a down, stop ntfy on the
   VPS (or stop provisioning-api, which makes delivery-api's `/healthz/provisioning` fail) and expect a Discord "down" post within about 5 minutes
   and a "recovered" post after restoring it. To deploy a drill build by hand use `make watchdog-deploy`
   and watch the runs with `make watchdog-tail` (CI deploys post-merge).
7. Report push (admin Overview tab card and the `notifs_ops/watchdog_report` dead-man check): generate the
   token with `openssl rand -hex 32`, set it as the `WATCHDOG_REPORT_TOKEN` GitHub repository secret
   **before** deploying this change (the deploy workflow validates it and writes
   `secrets-persistent/WATCHDOG_REPORT_TOKEN` on the VPS), and run `npx wrangler secret put
   WATCHDOG_REPORT_TOKEN` in `watchdog/` with the same value. The check starts its clock at creation (the
   `ops/notifs-ops/manifest.json` apply), so a missing Worker secret or token, or Worker deploy lag, of more
   than about 15 minutes after the deploy alerts the ops Discord channel.

The Heartbeats admin section ships with its backend: `VITE_HEARTBEATS_ENABLED=true` is set in
`pages-deploy.yml` in the same change as the backend. The same holds for **App identities**:
`VITE_APP_IDENTITIES_ENABLED=true` is set in `pages-deploy.yml`, so the section is live in production with
the backend that serves `/v1/admin/app-identity/*` (until the VPS deploy finishes it shows a load error). The watchdog goes live separately, once this runbook is done.

### Probe checks (operator note)

Probe checks run from the VPS, so they cannot see a VPS or Cloudflare Tunnel outage; mark a probe check "Also probe from outside" to have the watchdog probe it too (up to 12; Access credentials only for hosts registered under Access hosts).

**Deep-health coupling:** the watchdog's `urls4irl-site` target is a `deepHealthTarget` and depends on the 4IRL deep-health contract (`docs/app-integration-guide.md`, "Outside-the-VPS deep health": `status`, the `components` values `up`/`down`/`not configured`, and the 401/429 answers), which urls4irl's tests pin for `/health/deep`, and on nginx's exact-path `location = /health/deep` letting tunnel traffic through. Changing either flips the watchdog to down. Every component the app reports is judged, and `postgres`, `session_redis` and `metrics_redis` must be present.

An operator adds a probe check in the Heartbeats section (kind "Website probe"). The row shows the last
result, the failure progress (`consecutive_failures` of `failure_threshold`) and the down reason, and
never reads Late. The URL must be `https://` with no userinfo or `#`, and the host must not be
`localhost`, `*.localhost` or an IP literal. A host that resolves to a private address is accepted at
save and surfaces later as a `blocked` result.

#### Gating a health endpoint for probes

Placeholders only below (`<probe-token>`, `<team-domain>`, `<host>`); real token names, team domains and
account IDs stay in the Cloudflare dashboard and are never committed.

- **Approach.** Use one Cloudflare Access service token for all probes (for example `<probe-token>`) with
  one reusable Service Auth policy. Paste the token's client ID and secret into each probe check's Access
  credentials. The probe sends them as `CF-Access-Client-Id` / `CF-Access-Client-Secret`. A native
  per-app key is not supported: every service sits behind Cloudflare, and the probe only sends the Access
  header pair.
- **Pi apps.** They sit behind the wildcard tunnel and the wildcard family Access application. Attach the
  reusable Service Auth policy to that wildcard application once, and every Pi app's health path is
  reachable by the prober. See `~/code/misc/home-pi1.md`, ingress row.
- **VPS apps.** These are tunnel `hetz-hills-001` routes, configured per hostname. Hostnames already
  behind Access (`notifs-delivery`) need the policy attached to their application. For
  public hostnames (`urls.4irl.app`, ntfy `notifs.4irl.app`), add a path-scoped self-hosted Access
  application covering only the health path (for example `<host>/healthz`) with the Service Auth policy;
  the rest of the site stays public. Third-party ntfy cannot check a key, so either gate its health path
  this way or probe it without credentials. Probing VPS-hosted services from the VPS cannot detect a VPS
  outage (see the caveat above). See `~/code/misc/hetzner-vps1.md`, "Tunnel routes".
- **Outside probes are unauthenticated unless flagged.** A check marked "Also probe from outside" is probed by the
  watchdog Worker with no Access headers unless the server flags the target, and never with a health token (sealed credentials never leave the VPS), so
  it cannot be combined with the per-check token or sealed credentials. When the server flags a target
  (`send_access_token`, hosts registered under `POST /v1/admin/access-hosts`) the watchdog Worker sends the
  dedicated probe Access token to that URL only. A URL behind Cloudflare Access is refused at save with
  "probe.external is unavailable: this URL needs Cloudflare Access sign-in ...", and an outside-probed row
  showing the "Outside probes can't sign in" hint means the same. A saved row shows one of four hints:
  the outside-only note (a registered host on https with the default port and no own token: the
  watchdog is the only probe, the row shows "Watched from outside only" and is not auto-refreshed, press
  Refresh); the opt-in hint (a registered host, not yet ticked "Also probe from outside"); the refusal
  hint (an unregistered host, including any URL with a non-default port, since the token is only sent to
  https on the default port); and the registered-host-but-not-https hint. Fix it with a public health path, or an
  Access bypass policy on that path; credentials cannot fix an unregistered Access host (register it under
  Access hosts, or use a public health path / bypass policy), since outside probes send the dedicated token
  only to registered, flagged hosts. The checker tick never takes such a watchdog-owned row down (the VPS prober records
  no result for it). It stays in its last state (`new`, or `up` if it was up when the host was registered),
  which is not the watchdog verdict, so the UI may show a stale green "Up"; the watchdog's Discord DOWN and
  RECOVERED lines are its only verdict. The watchdog probes at most 12 opted-in checks (cap enforced at opt-in),
  so the owned set and the watchdog's set coincide in practice.
- **Workers/Pages.** Use a custom domain or route with a path-scoped Access application, as for VPS
  public hosts. A `workers.dev` URL can also be protected with Access per Worker.
- **Token expiry.** Service tokens are created with a chosen duration (for example 8760h). When a token
  expires or is revoked, every probe using it fails with HTTP 403, and the row shows the 403 hint. Renew
  the token, then use Replace on each probe check.
- **Verify.** An unauthenticated `curl -sI https://<host>/healthz` returns 403 from Cloudflare. The probe
  check shows Up after its next interval.
- **Cloudflare docs:**
  [service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/),
  [Access policies (Service Auth action)](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/),
  [reusable policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/policy-management/),
  [application paths (the more specific path wins)](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/),
  [self-hosted applications](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/),
  [Access on workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/).

## Local acceptance harness

HARNESS-ONLY. Never production: production never sets `DELIVERY_TEST_SINKS`, and
`docker-compose.harness.yml` is never deployed (`TestHarnessComposeIsNeverDeployed`). The small overlay
`docker-compose.testsinks.yml` also sets the three `DELIVERY_TEST_SINK*` lines (with the same `test-sink`
service, no published port), only for `make delivery-integration-test-reminders` and the `Integration
(reminders)` CI job, so the live two-devices reminder test (`TestRemindersTwoDevicesWhenEnabled`) delivers to a
real receiver; it is never part of production or deploy files (`TestTestSinksOverlayIsNeverDeployed`).

The harness lets a local delivery-api deliver Discord and webhook messages to a recording fake
receiver, so another repo's acceptance tests can assert on what the hub sent. Three SSRF guards
normally stop delivery-api from reaching a private receiver: the Discord host allowlist, the
registration-time public-address check and the https-only public-address dial guard. The test-only
flag `DELIVERY_TEST_SINKS=1` (unset = off, exactly `1` = on, any other set value refuses startup)
relaxes them just enough for one private https sink. It needs `DELIVERY_TEST_SINK_DISCORD_HOST`
(`host:port`) and `DELIVERY_TEST_SINK_CA_FILE` (a throwaway CA PEM); setting either without the flag
refuses startup.

- **Overlay:** `docker compose -f docker-compose.yml -f docker-compose.harness.yml` adds the
  `test-sink` service (https `:8443` for Discord and webhook paths, plain-http recorder `:8080`),
  flips the flag on delivery-api only, makes ntfy hermetic, publishes every port on 127.0.0.1 and
  joins delivery-api to an external `<project>-hub` network. It needs docker compose 2.24 or newer.
- **Driver:** `make harness-up PROJECT=<name> [HUB_PORT=...]` runs `scripts/harness.mjs up`: it
  creates the `<project>-hub` network, builds, starts, reads the free ports back, waits for
  `/readyz`, copies the CA out and mints an app key for `apps_dates`. A failure captures diagnostics
  (also to `.local/harness/<project>/failure.log`) and tears down what this run created. A project
  whose network already exists is refused and left untouched. `make harness-down PROJECT=<name>`
  removes containers, volumes, local images, the network and the scratch dir, and is idempotent.
- **Output block:** the last stdout line of `up` (also written, mode 0600, to `OUT` or
  `.local/harness/<project>/out.json`) is the master plan's Cross-phase contract JSON: `project`,
  `hub_url`, `hub_url_internal`, `hub_network`, `ntfy_url`, `sink_discord_base`, `sink_webhook_base`,
  `recorder_url`, `ca_pem_path`, `app_id`, `dak_key`. It holds a live key; treat it as a secret.
- **Contract tests:** `scripts/harness.test.mjs` pins the key order, compose args and phase order
  with a stubbed runner (no docker).

## Debugging quick reference

| Symptom                                               | Likely cause                                                                                                                                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Probe check down with reason `missed`, body "no probe result was recorded (the prober may be stalled)" | A watchdog-owned check (external, registered host, no own token) is never taken down by the tick, so this means a real prober stall: check `heartbeat probe scan failed` in `docker compose logs delivery-api`. Registering an access host resets any stale down on an owned check on the next tick and sends one takeover recovery alert if the DOWN was already delivered (an unsent DOWN is dropped with no recovery). A tick aborted by a deadlock between concurrent ticks is retried 30 s later. A failing `access_hosts` read makes `Tick` return early (logged by the Checker loop at Error as "heartbeat tick failed", wrapped `list access hosts`): alert flushing is paused for every check and the freshness record is skipped until the next successful tick. One in-flight probe result can re-down a just-reset check once; the next tick's settle resets it again, so a second down/recovery pair is possible. |
| `webpush` deliveries failing 401/403                  | The hub's VAPID private key changed or was lost, so existing subscriptions no longer match it. These are terminal failures that never disable the destination. Restore the original key from Infisical (deploy, then force-recreate delivery-api); otherwise every device must re-subscribe. A changed subject alone does not cause this. |
| Admin API `500 {"error":"proxy misconfigured"}`       | A Pages binding unset/misnamed, or `ACCESS_JWT_AUD` unset in prod (fail-closed).                                                                                                                     |
| Admin API `502 {"error":"upstream auth failed"}`      | Proxy service token not on the backend's Service-Auth policy (or wrong policy action).                                                                                                               |
| Admin API `502 {"error":"upstream unreachable"}`      | `DELIVERY_API_URL`/`PERSON_SERVICE_URL` wrong/down, or Tunnel route missing.                                                                                                                     |
| Admin API `401 {"error":"unauthorized"}`              | JWT invalid/missing: `aud`≠`notifs-admin` AUD, wrong `ACCESS_TEAM_DOMAIN`, or expired session.                                                                                                       |
| App door `502 {"error":"provisioning request failed"}` | provisioning-api is down, **or** delivery-api's internal credential no longer matches provisioning-api's (drift). `GET /healthz/provisioning` only proves reachability, so it does not detect drift: check the provisioning-api logs for `internal credential` rejections, or run `make credential-audit` locally. |
| App door `503 {"error":"provisioning unavailable"}`   | `DELIVERY_PROVISIONING_URL` is unset on delivery-api, so provisioning is not configured. |
| App door `429 {"error":"reset rate limit exceeded"}`  | The reset-password door limit was hit (30 per app and 3 per app and person, per hour). Wait for `Retry-After`; the operator `/v1/admin/reset-password` is exempt. |
| App door `503 {"error":"reset limit unavailable"}`    | The reset limit store is down or unconfigured; reset fails closed and attempts nothing. Check the delivery-api logs for `reset limit store failed`. |
| `/apps` POST/PATCH/DELETE → 302 login / 405           | The path (`/delivery`, `/people`, `/apps`) is missing from the Access **Bypass** app → Access is edge-challenging the write. (Apps section lists via GET but every mutation fails until `/apps` is added.) |
| `/delivery` `502 {"error":"upstream auth failed"}`    | Proxy token not on the `notifs-delivery` Service Auth policy, or `DELIVERY_API_URL` points at the wrong host.                                                             |
| `/delivery` non-GET → 302 login / 405                 | `/delivery` is missing from the `notifs-admin` Access **Bypass** app (GETs still work, writes fail).                                                                                                 |
| `/delivery/readyz` shows `schema_mismatch`            | The delivery-api binary and database schema differ: `schema_version` ≠ `expected_schema_version` (a migration not applied, or an old binary). Check `delivery-migrate` logs and the `last_migration_failure` the status card shows. |
| Overview "Heartbeat checker stalled" row or the Heartbeats checker block shows "Stalled" / watchdog says "heartbeat checker stale" | The heartbeat checker has not ticked for 90 s (`/readyz` `heartbeat_checker.stale: true`): delivery-api is wedged or its checker loop died, or the process just started. Check `docker compose logs delivery-api`; a restart fixes a wedged loop. `/readyz` still answers 200, so the container stays healthy. |
| Watchdog reports delivery-api (or another target) down | Read the Discord detail: `access denied (HTTP 403/3xx)` = `notifs-watchdog` token missing from that Access app or expired; `timeout`, `request failed` or `HTTP 5xx` (e.g. 502/530) = VPS, Tunnel or the service is down (the watchdog runs on Cloudflare's network, independent of the VPS, so this is a real outage); `readiness status …` = a `/readyz` problem. An alert means two probes 30 s apart both failed (a deploy that keeps a container down longer than that also alerts, and recovers on the next run). To see what each attempt returned (status, duration, detail) and whether the retry cleared a failure, read the Worker's logs (Cloudflare dashboard > Workers & Pages > `notifs-watchdog` > Logs, or `npx wrangler tail notifs-watchdog`) and search `watchdog: probe`. For `urls4irl-site` (and any other deep-health target): `unhealthy: <component>=down` (or `not configured`) = that component (`postgres`, `session_redis`, `metrics_redis`, or any other the app reports) is down on the VPS, `=missing` = a required component is absent from the body; `unauthorized: check HEALTH_TOKEN_URLS4IRL` = the Worker secret is wrong or urls4irl's prod `HEALTH_CHECK_TOKEN` is unset; `rate limited (HTTP 429)` = repeated bad tokens; `HTTP 503` without components = an unexpected body; `HTTP 502`/`HTTP 504` = the urls4irl app container is down or restarting behind nginx; `invalid JSON response` = nginx HTML fallback (e.g. the `/health/deep` location rule); `timeout`/`request failed` = VPS, tunnel or app down. A short DOWN/RECOVERED pair coinciding with a urls4irl release deploy is expected and is not suppressed. Nothing posts at all = the Worker is not running: `make watchdog-tail` (`npx wrangler tail notifs-watchdog`), then check the cron trigger and the secrets. |
| Rotate secret → 404 right after a deploy              | The Pages UI deploys after `deploy-prod`, so this only happens if that job failed or the UI was deployed by hand; an old `delivery-api` binary has no `rotate-secret` route. Wait for the `deploy-prod` job, then retry (not "destination does not exist"). |
| Watchdog daily summary says "External probe list is stale" | The Worker could not use a fresh outside-probe list this run. Run `make watchdog-tail` and read `external_source=` on the run line (`fresh` is healthy, `cache` means the last good list was used, `none` means no list at all; two such runs in a row also post a real-time `TARGET LIST UNAVAILABLE` alert) and the `watchdog: external_targets source=… http=…` line. `http=401` means the Worker's `WATCHDOG_REPORT_TOKEN` does not match delivery-api's `DELIVERY_WATCHDOG_REPORT_TOKEN`; `http=none` is a network error or an unset token; `http=200` with a stale line means the list document was invalid. With `source=none`, prior outside-check states are carried forward unchanged and reported as not checked (no DOWN or RECOVERED line until the list returns). Verify a healthy list with `external_source=fresh` in `make watchdog-tail`. |
| Watchdog card says "Stale" or "No report" | The admin Overview tab card shows the last report the Worker pushed. Stale means no report was stored for over 15 minutes; "No report" means none ever arrived. Check that the Worker runs (`make watchdog-tail`, look for `report=pushed` on the run line), that its `WATCHDOG_REPORT_TOKEN` secret is set (`report=skipped` = no token) and that the delivery-api token matches (`report=failed`, see the 401 row). A report with only older runs is ignored (`stored:false`), so a clock-skewed Worker looks stale. |
| `notifs_ops/watchdog_report` heartbeat down | Reports stopped arriving for 15 minutes (5 min period plus 10 min grace): the Worker stopped, its cron is failing, or the token does not match (`report=failed` in `make watchdog-tail`). The check starts its clock at creation, so a missing Worker secret or token, or Worker deploy lag, of more than about 15 minutes after the deploy that first applies the manifest alerts the ops channel. A report that is only replayed (`stored:false`) does not ping. |
| Report push 401 (`watchdog token required` or `invalid watchdog token`) or 503 (`watchdog reports unavailable`) | 401: the Worker's `WATCHDOG_REPORT_TOKEN` differs from the GitHub secret the VPS file was written from; re-set both to one value (and force-recreate delivery-api if the GitHub secret changed). 503: delivery-api has no usable token (unset, or under 32 bytes, see its startup log) or no report store; check `secrets-persistent/WATCHDOG_REPORT_TOKEN` exists and the compose `_FILE` env is present. |
| Watchdog says "heartbeat prober stale" | The website probe loop has not scanned for 90 s (`/readyz` `heartbeat_prober.stale: true`): the prober loop died or is wedged, or the process just started. Check `docker compose logs delivery-api` for `heartbeat probe scan failed` / `heartbeat probe scan panicked`, then restart delivery-api. `/readyz` still answers 200. |
| Watchdog says "HELD N app messages waiting" | Messages are held because no route or destination matches them. The per-app list (from `/readyz`, exposure accepted in the hold-and-release master Step 4) shows which apps; add a route or destination and the held messages release. Reminders repeat once per UTC date at 16:00 and say held messages are deleted after 7 days (default). |
| Watchdog says "HELD N heartbeat alerts waiting" | Heartbeat alerts have no destination. Assign the check a destination; the alert releases. |
| Watchdog says "PENDING HEALTH `name` from `app`: N messages waiting for a webhook URL" | A health destination has parked deliveries older than an hour and still no webhook URL, so ops alerts are held until they expire (7 days). Fill the URL in the admin UI; the deliveries then send. Posted once per destination, at most 5 new ones per run (the rest follow on later runs). `(disabled)` means the destination is also disabled; `operator` means it has no owning app. |
| Watchdog "PENDING HEALTH CLEARED" appears | The destination no longer has messages waiting: the URL was filled, the deliveries expired, or the destination was removed. The wording is neutral on purpose, check the delivery log if you did not fill the URL. A stale block or one with `destinations_more > 0` never clears an alert, and an absent or unavailable `pending_health` block leaves open alerts open. |
| Outside check detail "Access token not set (...)" | The target is flagged but `CF_ACCESS_PROBE_CLIENT_ID` / `CF_ACCESS_PROBE_CLIENT_SECRET` are not both set on the watchdog Worker (the run also logs `watchdog: probe access token not set flagged=<n>`). Set both with `wrangler secret put` in `watchdog/`. |
| Outside check detail ends "; Access token rejected" | The dedicated token was sent and Access answered 401, 403 or a redirect. Check the app's Service Auth policy admits the dedicated probe token (not only `notifs-watchdog`) and the token has not expired. A short targets-API outage keeps Access checks authenticated, because the saved list carries the flag for 90 minutes after its last confirmation; a longer one stops those checks (see "NOT CHECKED" below) rather than probing them unauthenticated. |
| Discord says "TARGET LIST UNAVAILABLE" or "NOT CHECKED" | delivery-api's `GET /v1/watchdog/targets` has failed for two runs in a row; the NOT CHECKED sites are Access checks whose saved flag is older than 90 minutes, so they are paused (last state kept, not reported DOWN). Check delivery-api health, then `make watchdog-tail` and read the `watchdog: external_targets source=… http=…` line. A `TARGET LIST BACK` line follows on the first fresh run and the sites are checked again. |
| Watchdog run line `up=`/`down=` do not add up to the checks probed | `up=` and `down=` count stored target state, which includes carried-forward targets that were not probed this run; `not_checked=<n>` is the number of Access checks skipped this run. `list_outage=` is `none` (fresh list, including the run that posts `TARGET LIST BACK`), `pending` (first failed run, nothing posted), `alerted` (outage confirmed and posted) or `skipped` (KV state not loaded, so no list-outage decision was made). |
| Watchdog says "Held counts are stale" | delivery-api could not refresh the held counts, so the numbers are the last good ones. A stale all-zero block never closes an alert; check delivery-api logs. |
| Watchdog "HELD CLEARED" does not appear after the backlog empties | Recovery needs two consecutive fresh (non-stale) all-zero runs, about 10 minutes. A non-200, timed-out or `available:false` `/readyz` leaves the alert untouched. After a delivery-api rollback to a version without the `held` block an open alert stays open until the block returns. |
| Watchdog re-alerts "HELD" (or "PENDING HEALTH") once unexpectedly | A run with an unreadable or invalid KV state that still writes (after a successful DOWN/RECOVERED post) drops the open `held` object, so the next run re-alerts once; an older Worker also drops `held` on write. An open `pending_health` alert is dropped the same way (the Worker only copies `pending_health` into the next state when the KV state was loaded, and an older Worker's write omits it), so the next run re-alerts "PENDING HEALTH" once per destination. Accepted. The first reminder after an alert comes at 16:00 UTC the same day only for an alert fired at least 6 hours earlier (at or before 10:00 UTC); later alerts wait for the next date. |
| Probe check down with "Credentials could not be used" | The Access token was rejected or cannot be unsealed. Use Replace credentials on the check (or enter new credentials if none are stored any more). |
| "Stalled" status card or Heartbeats load error right after the first heartbeats deploy | The Pages UI deployed before the VPS: the old `delivery-api` binary has no `/v1/admin/heartbeats` routes or `heartbeat_checker` field, and migration 0006 may not be applied yet. Wait for the `deploy-prod` job to finish, then refresh. |
| App call `401 {"error":"app key required"}`           | No `Authorization: Bearer dak_...` header, or the value is not a well-formed key (wrong scheme, wrong length). The Cloudflare Access headers alone are not enough on `/v1/messages`, the heartbeat pings and `/v1/apps/*`. |
| App call `401 {"error":"invalid app key"}`            | The key is well-formed but unknown, revoked, unbound, or a superseded key more than 24 h after the app's next deploy issued a newer one (deploys that never ran, or a stale secret on the app host). `GET /v1/admin/app-identity/bindings` shows each key's state (for an unbound app the keys are gone and the app has no row; re-run the deploy to file a new request); the delivery-api log line `app key rejected` has the reason and the key hint (never the key). Fix: redeploy through the `notifs-app` action to mint a key and store it. |
| App call `403 {"error":"app_id does not match app key"}` | The body, `?app_id=` or path names a different app than the key's. This one carries the JSON `error` body from delivery-api; a `403` without it comes from Cloudflare Access (the Access token is wrong or not authorized on that path). |
| App call `503 {"error":"identity unavailable"}`       | The key lookup failed (Postgres) or the app identity service is not configured. It fails closed; check `docker compose logs delivery-api` for `app key lookup failed`. |
| Exchange `202 {"status":"pending"}` / deploy fails "awaits operator approval" | Expected on the first deploy (or after an unbind): no binding yet. Approve the request in the admin UI **App identities** section; the next deploy then gets a key. |
| Exchange `403 identity does not match the approved binding` | The app is bound, but the token's repository, workflow file, ref or environment differs from the approved binding (a renamed workflow, a deploy from another branch, a new `environment:`). Nothing is filed. Fix the workflow, or unbind the app and approve the new request. |
| Exchange `401 invalid identity token`                 | The token failed a check: wrong audience (the action's `audience` input differs from `DELIVERY_OIDC_AUDIENCE`), expired, a replayed `jti` (the same token exchanged twice), a bad signature or issuer, or an unknown signing key inside the one-minute refetch window. The exact reason is in the delivery-api log, not the response. |
| Held message stays `unrouted` | No enabled, app-usable destination is reachable by a route yet (the "no route yet" state logs at Debug only, so a quiet log is normal). Otherwise read `held messages released` (service: precise `released` / `failed` split), `held message release failed` (a message went terminal `release_invalid`) and `held release failed` (the loop's batch hit an error; the next 5 s tick retries). A message stuck on an unsupported type, missing publisher or unseal error shows only the throttled Warns `held pair cannot release` / `held message cannot release`. |
| Operator wants to know which apps have waiting messages, or which held messages failed to release | Admin UI: the Held column in Apps (apps without a registry row appear under Unprovisioned apps), the held rows on the delivery-api status card, and the Delivery log "Release failed" filter. An em dash with no number means that source is unavailable (older backend or a failing read), not zero. Counts only: individual held messages are not listed. |
| `/readyz` `held` block shows non-zero counts | `messages.count` > 0: held messages wait for a route or destination, add one that reaches the app (`apps` names the apps). `unassigned_alerts.count` > 0: assign the heartbeat check a deliverable (enabled, supported-type) destination. `available: false`: the count query is failing, read the Warn log in `docker compose logs delivery-api`; `stale: true` means the last refresh failed and the counts are from `as_of`. The block never changes the `/readyz` status. The sibling `pending_health` block lists health destinations that still have no webhook URL but hold parked deliveries (`oldest_age_seconds` is how long the oldest has waited): fill the URL in the admin UI; `available: false` means its own query is failing (read the `pending health refresh failed` Warn log) and `stale: true` means the last refresh failed. It never affects `held`. |
| Exchange `429 too many pending identity requests`     | 20 requests are already pending (any GitHub repo that can mint a token for the audience can file one). Reject the stale ones in the admin UI (undecided ones also expire after `DELIVERY_PENDING_IDENTITY_REQUEST_DAYS`, 7 by default); the app's next deploy retries. |
| Exchange `503 identity unavailable`                   | GitHub's signing keys could not be fetched (the log has `oidc jwks fetch failed`; retries are limited to one fetch a minute). A Postgres failure during an exchange is instead `500 internal error` (log `app identity service error`). |
| delivery-api exits at start with `DELIVERY_OIDC_JWKS_FILE requires DELIVERY_OIDC_DEV_MODE=1` or `invalid DELIVERY_OIDC_DEV_MODE: must be empty, 0 or 1` | The dev-only JWKS file variable is set without the dev flag, or the dev flag has an invalid value. Production must set neither: remove both. |
| Admin API `500` "no such table: app"                  | person-service Worker deployed without applying D1 migration 0002 — run `wrangler d1 migrations apply person-service --remote` (CI does this automatically before deploy).                           |
| Direct browser visit to a backend → 403               | Expected post-lockdown (service-token-only). Rollback = re-add `U4I Dev Policy`.                                                                                                                     |
| Setup page asks for a login                           | An Access application (or a wildcard `*.4irl.app` Access app) is covering `notifs-setup.4irl.app`; the page is meant to be public. Remove or exclude the hostname from that app.                       |
| ntfy subscribe 403                                    | Wrong ntfy token or password, or topic outside the subscriber's ACL (`{app_id}-{hash}-*`). Apps do not publish to ntfy; delivery-api does, with the sealed publisher.                                                                                        |
| iOS notifications silent/delayed (Android & web fine) | ntfy iOS app **Default server** ≠ `base-url` (`https://notifs.4irl.app`), or `upstream-base-url`/`upstream-access-token` unset or rate-limited on the server.                                        |

**Where to look:** Pages Functions logs (`wrangler pages deployment tail`); Cloudflare Access audit
logs (per-app); VPS `docker compose logs`; provisioning-api emits structured errors server-side (never
leaked to callers).

## Related docs
- `docs/app-integration-guide.md` — how a consuming app integrates (Access token + `dak_` key → provision through delivery-api → send through `/v1/messages`).
- `CLAUDE.md` — repo conventions, commands, environments.
- Plans: `~/code/plans/4irl-notifs/completed/admin-ui-same-origin/` (the same-origin redesign + auth model).
