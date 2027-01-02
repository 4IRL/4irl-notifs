# 4irl-notifs

Self-hosted notification hub for the 4IRL app family, built on [ntfy](https://ntfy.sh).

## Components

- **ntfy** — self-hosted notification server (topics, users, ACLs)
- **provisioning-api** — barebones Go service for parametric user/topic provisioning across apps;
  internal only, reached through delivery-api (apps with their `dak_` key, the operator via `/v1/admin`)
- **delivery-api** — generic delivery service (Go) backed by its own Postgres (`delivery-postgres`,
  schema applied by the one-shot `delivery-migrate`); issues per-app delivery keys (`dak_`, GitHub OIDC
  exchange), serves the app provisioning door under `/v1/apps/{app_id}/…` and personal destinations, and serves `/healthz`, `/readyz`, the app message
  API (`/v1/messages`, including `DELETE /v1/messages` cancel of scheduled messages), the operator
  `/v1/admin` registry API (destinations and routes, AES-256-GCM sealed secrets, masked reads), the
  operator delivery log and replay (`/v1/admin/deliveries`) and the operator scheduled-message list
  and cancel (`/v1/admin/scheduled-messages`) and the operator held-message failure list
  (`GET /v1/admin/held-failures`) and held counts (`GET /v1/admin/held-messages`); takes heartbeat pings (`/v1/heartbeats`) with an operator
  CRUD (`/v1/admin/heartbeats`); delivers webhook, Discord and ntfy messages through an
  in-process delivery worker, releases scheduled messages with an in-process releaser, releases held
  messages with an always-on in-process held releaser, raises heartbeat
  alerts with an in-process heartbeat checker and prunes old messages with a retention sweeper; see
  [`ARCHITECTURE.md`](ARCHITECTURE.md#delivery-api-endpoints)
- **watchdog** — Cloudflare cron Worker that probes delivery-api, provisioning-api (through delivery-api's
  `/healthz/provisioning`), ntfy, the urls4irl website (`/health/deep`, covering its Postgres and both Redis servers) and up to 12 opted-in probe checks from outside the VPS and posts state changes to Discord
- **web** — admin UI (Cloudflare Pages, behind Cloudflare Access)
- **person-service** — Cloudflare Worker + D1: `person_hash → email` reverse index, app registry and
  subscriber-password state (Access-gated; a local-only container in the local stack)
- **setup-web** — public static ntfy setup page (Cloudflare Pages project `notifs-setup`, no Access, no
  API calls)

## Why build on it

- **One delivery path, not one per app:** retries with backoff, signing, SSRF-guarded outbound calls,
  idempotent resubmits, dead-lettering and a delivery log with replay, built once for every app.
- **Fewer secrets in every repo:** routine alerts no longer need each app to hold a Discord webhook, and
  rotating one happens in a single place.
- **Scheduling and monitoring included:** `deliver_at` for cancelable deferred sends, and heartbeats that
  turn a silently stopped cron into one alert and one recovery.
- **Watched from outside:** an independent Cloudflare Worker probes the platform every 5 minutes, so an
  outage of it does not go quietly.
- **Cheaper with every app:** a new sink or a stricter safety rule is built once and every integrated
  app inherits it; joining costs a service token, a manifest and one deploy step in the app's repo, one
  operator approval, and a `curl`.

The full case, and the step-by-step path for onboarding a new app, is in
[`docs/app-integration-guide.md`](docs/app-integration-guide.md).

## Local stack

```bash
make local-up
```

`make local-up` first generates the throwaway dev OIDC signing keys (`make dev-oidc-keys`), then
starts the stack; stop it with `make local-down`. The raw form,
`docker compose --project-directory . -f docker-compose.yml up -d`, needs `make dev-oidc-keys` run
first on a fresh checkout (docker-compose.yml bind-mounts `.local/dev-oidc/jwks.json`). ntfy listens on `http://127.0.0.1:8090` by default
(override with `NTFY_PORT`; config: `ntfy/server.yml`; auth database on the `ntfy-auth` named
volume, shared with the provisioning-api container). The same stack also runs `delivery-postgres`,
`delivery-migrate` and `delivery-api` (`http://127.0.0.1:8300` by default, override with
`DELIVERY_PORT`; Postgres data on the `delivery-pgdata` volume; the local Postgres is also published on
`127.0.0.1:18300`, override with `DELIVERY_DB_PORT_HOST`, for the integration tests, and prod publishes no
Postgres port). It also runs a local-only
`person-service` (the real Worker under `wrangler dev --local`, no Access, no published port; its
D1 state is lost when the container is recreated); production uses the Cloudflare-hosted Worker.

delivery-api runtime configuration (environment):

| Variable | Default | Purpose |
| --- | --- | --- |
| `DELIVERY_DB_HOST` | required | Postgres host |
| `DELIVERY_DB_PORT` | `5432` | Postgres port |
| `DELIVERY_DB_USER` | required | Postgres user |
| `DELIVERY_DB_NAME` | required | Postgres database name |
| `DELIVERY_DB_PASSWORD` or `DELIVERY_DB_PASSWORD_FILE` | one required | Postgres password, inline or read from a file |
| `DELIVERY_MASTER_KEY` or `DELIVERY_MASTER_KEY_FILE` | one required (`serve`, `rotate-keys` and `verify-keys`; `migrate` ignores it) | Master key sealing destination secrets at rest: exactly 64 lowercase hex characters, inline or read from a file |
| `DELIVERY_MASTER_KEY_PREVIOUS` or `DELIVERY_MASTER_KEY_PREVIOUS_FILE` | optional | The old master key during a rotation window: same format, must differ from the master key; `rotate-keys` requires it |
| `DELIVERY_URL_FINGERPRINT_KEY` or `DELIVERY_URL_FINGERPRINT_KEY_FILE` | one required (`serve` only; `migrate`, `rotate-keys` and `verify-keys` ignore it) | Key for the HMAC fingerprint of destination URLs shown in the admin list: exactly 64 lowercase hex characters (`openssl rand -hex 32`), must differ from the master key and the previous master key. Prod: the `URL_FINGERPRINT_KEY` GitHub secret |
| `LISTEN_ADDRESS` | `:8080` | HTTP listen address |
| `DELIVERY_NTFY_URL` | unset | Internal ntfy origin, e.g. `http://ntfy:80`; unset disables the ntfy sink and `to.recipient` delivery |
| `DELIVERY_VAPID_PRIVATE_KEY` or `DELIVERY_VAPID_PRIVATE_KEY_FILE` | unset | Web Push VAPID private key (base64url P-256 scalar); web push is on only when this and `DELIVERY_VAPID_SUBJECT` both load, unset leaves it off. Optional pair: both or neither. Prod: the `DELIVERY_VAPID_PRIVATE_KEY` GitHub secret, written to `secrets-persistent/`. Effectively non-rotatable; back it up in Infisical (see ARCHITECTURE.md "Web Push key custody") |
| `DELIVERY_VAPID_SUBJECT` or `DELIVERY_VAPID_SUBJECT_FILE` | unset | Web Push VAPID contact, a `mailto:` or `https:` URI; required together with the key, unset leaves web push off. Prod: the `DELIVERY_VAPID_SUBJECT` GitHub secret |
| `DELIVERY_PROVISIONING_URL` | unset | Internal provisioning-api origin, e.g. `http://provisioning-api:8080` (the host must be exactly `provisioning-api`, any other host is a startup error so the internal credential never leaves the compose network); unset makes the whole app provisioning door, the `/v1/admin` operator relay, publisher minting, the app teardown cascade (`POST /v1/admin/apps/{app_id}/deprovision`) and `GET /healthz/provisioning` answer 503 |
| `DELIVERY_PROVISIONING_CREDENTIAL` (or `_FILE`) | unset | Internal credential delivery-api sends to provisioning-api as `X-Notifs-Internal-Credential` (64 lowercase hex, shared with provisioning-api's `PROVISIONING_INTERNAL_CREDENTIAL`); unset or unreadable likewise makes the whole app provisioning door, the operator relay, publisher minting, the app teardown cascade and `GET /healthz/provisioning` answer 503 and logs one WARN |
| `PERSON_SERVICE_URL` | unset | person-service origin used to register an app in the people directory when the operator approves its identity (blocking); unset makes approval and the app rename (`POST /v1/admin/apps/{app_id}/rename`) answer 503 and logs one WARN; a value with userinfo, a query or a fragment is refused the same way (person-service disabled, WARN logged without the value) |
| `PERSON_SERVICE_ACCESS_CLIENT_ID` / `PERSON_SERVICE_ACCESS_CLIENT_SECRET` (or `_FILE`) | unset | Cloudflare Access service token sent to person-service; needed when the URL is https (an empty one logs a WARN and the call is rejected upstream); the local stack sends none |
| `DELIVERY_RETENTION_DAYS` | `30` | Days a message is kept before the retention sweeper deletes it (integer 1-3650; a message with a `pending` or `scheduled` delivery is never deleted; age counts from the latest of `created_at`, `deliver_at`, `released_at` and `release_failed_at`, and a cancelled message ages from `cancelled_at`; a still-held message is never deleted by this sweep; an invalid value fails startup) |
| `DELIVERY_WATCHDOG_REPORT_TOKEN` (or `_FILE`) | unset | Bearer token the external watchdog Worker sends to `POST /v1/watchdog/report` (at least 32 bytes; a shorter value is logged as an error and treated as unset); while unset the route answers 503. Prod: the `WATCHDOG_REPORT_TOKEN` GitHub secret, set on the Worker with `wrangler secret put WATCHDOG_REPORT_TOKEN` |
| `DELIVERY_MAX_SCHEDULED_PER_APP` | `1000` | Most scheduled (`deliver_at`) messages one app may hold; a new scheduled submit over it is a `429` (integer 1-100000; an invalid value fails startup) |
| `DELIVERY_MAX_SCHEDULED_TOTAL` | `100000` | Most scheduled messages all apps may hold together; a new scheduled submit over it is a `429` `scheduled message capacity reached`, distinct from the per-app `too many scheduled messages` (integer 1-10000000; an invalid value fails startup; the per-app cap is checked first) |
| `DELIVERY_HOLD_UNROUTED` | `1` | Hold an app message that matches no route (`202`, status `unrouted`) instead of refusing it with `422`. On by default (unset or empty means on); `0`/`false` turns holding off (restores the `422`), `1`/`true` on; anything else fails startup |
| `DELIVERY_REMINDERS_ENABLED` | `0` | Starts the reminders loop (a 60 s scan that sends each person's daily digests, item pings and weekly lookaheads over ntfy at their chosen local time) and adds a `reminders: {last_tick_at, stale}` entry to `/readyz`. Local compose default `0`, production default `1` (`docker-compose.prod.yml`); unset, empty, `0` or `false` is off, `1`/`true` on, anything else fails startup (the value is never echoed). See "Reminders loop: first enable" below |
| `DELIVERY_REMINDERS_TICK_SECONDS` | unset | **Test stack only** (`docker-compose.yml`, never the prod compose): the loop tick in seconds (integer 1-60; empty means 60; an invalid value fails startup). The live reminders tests set `2` |
| `DELIVERY_MAX_HELD_PER_APP` | `1000` | Most held messages one app may have; a new held message over it is a `429` (integer 1-100000; an invalid value fails startup) |
| `DELIVERY_MAX_HELD_TOTAL` | `100000` | Most held messages all apps may have together; a new held message over it is a `429` (integer 1-10000000; an invalid value fails startup) |
| `DELIVERY_HELD_TTL_DAYS` | `7` | Days an unreleased held message is kept before it expires, counted from `held_at` (integer 1-365; an invalid value fails startup) |
| `DELIVERY_OIDC_AUDIENCE` | `notifs-delivery` | The `aud` a GitHub Actions OIDC token must carry for the app identity exchange (printable non-space ASCII, 1-200 characters). The `notifs-app` action's `audience` input must equal it. Production sets only this variable |
| `DELIVERY_PENDING_IDENTITY_REQUEST_DAYS` | `7` | Days a pending app identity request may go without a refresh (a repeat exchange with the same claims) before the periodic cleanup deletes it, freeing a slot under the 20-request pending cap (integer 1-365; an invalid value, including `0`, fails startup) |
| `DELIVERY_OIDC_DEV_MODE` | unset | **Local and CI only, never production.** `1` allows `DELIVERY_OIDC_JWKS_FILE`; empty, `0` or `1` are the valid values (anything else fails startup) |
| `DELIVERY_OIDC_JWKS_FILE` | unset | **Local and CI only, never production.** A static JWKS file the verifier trusts instead of GitHub's keys (`make dev-oidc-keys` writes one under `.local/dev-oidc/`); setting it without `DELIVERY_OIDC_DEV_MODE=1` fails startup |
| `DELIVERY_TEST_SINKS` | unset | **Local and CI only, never production.** `1` relaxes the Discord host allowlist and the public-address SSRF guards for a private https fake sink (the harness stack, and `docker-compose.testsinks.yml` for the reminders live target and its CI job only); unset is off, any other set value (including empty) fails startup, and the service logs a WARN when on. Requires the two variables below |
| `DELIVERY_TEST_SINK_DISCORD_HOST` | unset | **Local and CI only, never production.** Extra Discord host the allowlist accepts under `DELIVERY_TEST_SINKS=1`, lowercase `host:port` with an explicit port (harness and `docker-compose.testsinks.yml`: `test-sink:8443`); required with the flag, refused without it |
| `DELIVERY_TEST_SINK_CA_FILE` | unset | **Local and CI only, never production.** PEM file with the throwaway CA the test sink's certificate chains to (harness and `docker-compose.testsinks.yml`: `/run/harness-ca/ca.pem`); required with the flag, refused without it |

provisioning-api in-app checks (environment; see `ARCHITECTURE.md` "In-app checks"):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PROVISIONING_INTERNAL_CREDENTIAL` or `PROVISIONING_INTERNAL_CREDENTIAL_FILE` | unset | Internal credential every route except `GET /healthz` expects in `X-Notifs-Internal-Credential` (64 lowercase hex, shared only with delivery-api's `DELIVERY_PROVISIONING_CREDENTIAL`); never logged |
| `PROVISIONING_INTERNAL_CREDENTIAL_MODE` | `enforce` | `enforce` (a missing or wrong credential answers 401) or `log-only` (WARN `internal credential would reject`, request proceeds); any other value fails startup; `enforce` with no credential loaded fails startup. Local and prod compose both set `enforce` |
| `PROVISIONING_APP_GRANT_MODE` | `enforce` | `enforce` (reset-password, set-password and deprovision answer 404 when the person holds no grant in the calling `app_id`) or `log-only` (WARN `app grant check` with `decision=would_reject`, request proceeds); any other value fails startup. Local and prod compose both set `enforce` |

The live per-app cap (`429`) integration case needs a small cap (2 to 5) on the stack, and skips otherwise.
Start the stack and run the suite with the same value:
`make local-up DELIVERY_MAX_SCHEDULED_PER_APP=2`, then
`make delivery-integration-test DELIVERY_MAX_SCHEDULED_PER_APP=2`.
The CI integration job starts its stack with a cap of 2, so the case runs there.

The live hold tests (an unrouted app message accepted as `202` `unrouted`, the held caps, cancel, replay,
and the `onboard verify` unrouted outcome) run on the default stack, where holding is on, so the plain
`make delivery-integration-test` and `make onboard-integration-test` runs include them; only the two cap
tests skip there (they need small caps).
`make delivery-integration-test-hold` (local stack must be up) recreates delivery-api with
a small `DELIVERY_MAX_HELD_PER_APP` (`HOLD_TEST_MAX_HELD`, default 3) and `DELIVERY_MAX_HELD_TOTAL` (`HOLD_TEST_MAX_HELD_TOTAL`, default 20), runs the Go `TestHold*` tests (cap tests included) and the
onboard integration test, then recreates delivery-api on the default and waits for it to be healthy; the restore
runs even when the tests fail. `make delivery-integration-test-hold-run` only runs the tests against a stack
that is already holding with small caps (set `NOTIFS_DELIVERY_MAX_HELD` and `NOTIFS_DELIVERY_MAX_HELD_TOTAL` to the stack's per-app and total caps); CI uses it after
recreating its own stack. Both fail if either runner ran zero hold tests, and the hold target also fails
unless both cap tests passed.

A third pass pins the flag-off refusals (`TestUnroutedSubmitIsRefusedWhenHoldOff` and
`TestAnotherAppsDestinationIsRefusedWhenHoldOff`, `422 no destination matched`). `make delivery-integration-test-hold-off`
(local stack must be up) recreates delivery-api with `DELIVERY_HOLD_UNROUTED=0`, runs them, and always restores the
stack's default flag; `make delivery-integration-test-hold-off-run` runs them against an already flag-off stack
(CI uses it). Both fail if either test skipped.

### Reminders loop: first enable

`DELIVERY_REMINDERS_ENABLED=1` starts the reminders loop beside the other background jobs and adds a
`reminders: {last_tick_at, stale}` entry to `/readyz`; with the flag off (the local compose default; production runs it on) there
is no loop and no `reminders` key. Right after boot, before the first tick completes, the entry shows
`last_tick_at: null` and `stale: true`. It is report-only: the watchdog does not act on this field, and it never
changes the `/readyz` status. The app-facing contract is the "Reminders (time-based notifications the hub sends for you)" chapter of
[`docs/app-integration-guide.md`](docs/app-integration-guide.md); what a user sees on first enable:

- No digest is sent until the next local slot if today's slot passed more than 3 h ago. Digests and lookaheads carry no click URL; a ping links to its item's URL.
- A person who opts in, or an app that is un-paused or gains its first item, after the evaluation at the slot gets
  no digest for that local date; the next slot applies (a `since_last` digest then lists the missed items, a
  `state` digest lists the current ones).
- A person in several groups receives one digest per group per local date, each delivered separately; templates
  should include `{group}`.
- For `since_last` types a person's first digest is always empty (the window starts at cursor creation), so
  nothing is sent that day. Windows use the item's stage instant, not ingest time, so an item pushed with a stage
  instant at or before the cursor is never listed (a `state` digest lists it).
- A digest with more items than fit lists the oldest and `+N more`, and the next digest lists the rest. The cut is
  tie-safe: when items tied on the cut's stage instant straddle it, the tied listed items appear again at the top
  of the next digest (a repeated line); only when every listed item shares one stage instant are the tied dropped
  items lost (the engine logs `step=digest_cursor_tie`).
- List labels are cut to 100 runes with an `…`.

Several checkouts can run side by side as git worktrees (`make worktree-new`), each with its own
compose project and ports; see [`docs/worktrees.md`](docs/worktrees.md). In a worktree, start the
stack only via `make local-up` / `make local-down`, never raw `docker compose`.

## Topic namespace & auth model

- **`auth-default-access: deny-all`** — every topic grant is explicit; anonymous publish and
  subscribe are rejected.
- **Per-person topics are `{app_id}-{person_hash}-all`** (the standard channel, e.g.
  `urls4irl-76gzqgp4byjl6dje-all`), plus a shared `{app_id}-broadcast` topic per app. Topics need no
  pre-creation — they materialize on first publish/subscribe.
- **One global ntfy user per person** (not one per app). The app's publisher (delivery-api's sealed token) writes `{app_id}-*`;
  each subscriber reads only its own `{app_id}-{person_hash}-*`. See
  [`ARCHITECTURE.md`](ARCHITECTURE.md) for the full model.
- Users authenticate with a per-user access token (Android and programmatic clients, `ntfy token`) or the
  generated password (`u_<person_hash>` plus the password, the only option in the ntfy iOS app); both are
  created and revoked by the provisioning-api (called only by delivery-api) via the documented ntfy CLI against the shared auth database.

## Production

Deployed to the shared VPS as an independent docker-compose stack (`docker-compose.prod.yml`)
by `.github/workflows/prod-build-and-deploy.yml` on merge to `main`; the admin UI deploys via
Cloudflare Pages. Public ingress, Cloudflare Access gating, and all required secrets are
provisioned by hand — see [`ARCHITECTURE.md`](ARCHITECTURE.md) ("Deploy pipeline",
"Hosts & DNS", "Authentication") for the complete human-in-the-loop checklist.

Operations: nightly offsite backups, restores and the rebuild order are in
[`ops/backup/RUNBOOK.md`](ops/backup/RUNBOOK.md).

See `plans/` for design docs and implementation plans (not tracked in git).
