# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Claude Config

<!-- Consumed by the stronghold's central generic skills (see ~/code/CLAUDE.md).
     Stable keys — do not rename. Account-specific GraphQL IDs are intentionally NOT inlined here
     (secrets policy); the genericized workflow resolves them at runtime by name. -->

- **Repo slug:** `4IRL/4irl-notifs`
- **Default branch:** `main` (synced with `origin/main`)
- **Plans store (central):** `~/code/plans/4irl-notifs/{open,completed,research}/<topic>/` — plans now live in the central stronghold store (tracked in git for the first time), not this repo (bucket = the `Plans bucket` key below, `4irl-notifs`). Reviews/research/mocks co-located per plan under its `<topic>/`; finished topics move `open/`→`completed/` as a unit. See `~/code/CLAUDE.md` "Central Plans Store". (Legacy in-repo `plans/` migrated 07-2026.)
- **Plans bucket:** `4irl-notifs`
- **Bot identity:** `gpropersi-claude[bot]` `141576524+gpropersi-claude[bot]@users.noreply.github.com`  <!-- consolidated shared bot; replaced repo-local 4irl-notifs-claude -->
- **Bot push script:** `~/code/.claude/scripts/gh-app-push.sh` (central; uses GIT_ASKPASS so the token never lands in argv/URL, authenticates as the shared `gpropersi-claude` App and derives the repo from `origin`)
- **Bot gh wrapper:** `~/code/.claude/scripts/gh-bot.sh <args>` — the **central, repo-agnostic** wrapper (shared by every sub-repo). Runs any `gh` subcommand as this repo's bot (e.g. `gh-bot.sh pr create ...`, `gh-bot.sh api repos/4IRL/4irl-notifs ...`) with NO `$(...)` on the command line; it generates + injects the token internally, never printed. Invoke by **absolute path** from inside the repo (a relative `.claude/scripts/...` resolves to the sub-repo, not the central copy). Prefer this over inline `GH_TOKEN=$(...) gh ...`. Allowlisted (scoped) for `pr *`, `issue *`, `api graphql`, `api repos/*`, `label list`; `pr merge` is denied (the bot must not auto-merge to `main` — that triggers the deploy pipeline).
- **Token generator:** `~/code/.claude/scripts/generate-gh-token.sh` — the central generator (shared `gpropersi-claude` App; auto-resolves this repo's installation from its owner). The repo-local `.claude/bot/generate-gh-token.sh` delegate takes precedence over it (central `gh-app-push.sh` / `gh-bot.sh` resolve it first). Only the shared private key `~/.claude/u4i-app.pem` lives outside git.
- **Container runtime:** `docker compose -p $(COMPOSE_PROJECT_NAME) --project-directory . -f docker-compose.yml` (local stack: ntfy + local-only `person-service` + provisioning-api + `delivery-postgres` + `delivery-migrate` + `delivery-api`; the project name and host ports come from the Makefile, defaulting to `4irl-notifs` / 8090 / 8091 / `DELIVERY_PORT` 8300 and overridden per worktree by `.worktree.env`; in a worktree start the stack only via `make local-up` / `make local-down`)
- **App URL (Playwright MCP):** `http://127.0.0.1:5173/` by default (Vite dev server; the port is `WEB_PORT` from `.worktree.env` in a worktree, run `make worktree-ports`; prod is Cloudflare Pages behind Cloudflare Access)
- **Test login:** n/a, no login is needed locally (prod admin UI is behind Cloudflare Access Google/GitHub OAuth; per-app callers use a Cloudflare Access Service Token plus their own `dak_` delivery key). **Local UI check recipe** (real UI against the real local backend, used for UI screenshots and manual flow checks): (1) `make local-up`; (2) `VITE_DESTINATIONS_ENABLED=true VITE_HEARTBEATS_ENABLED=true make dev-web-bg` (add `VITE_APPS_ENABLED=true VITE_PEOPLE_ENABLED=true` for those tabs, `VITE_REMINDERS_ENABLED=true` for the Reminders tab (it has pause and send-cap controls); the Vite dev server proxies `/delivery` to the local delivery-api with no Access in front); (3) seed an app, since the App ID select is empty on a fresh stack: `node --input-type=module -e "import { mintAppKey } from './scripts/dev-app-key.mjs'; await mintAppKey({ deliveryUrl: 'http://127.0.0.1:<DELIVERY_PORT>', appId: 'demo_app' });"` (ports from `make worktree-ports`); (4) open `http://127.0.0.1:<WEB_PORT>/#heartbeats` (navigate to a new `?x=1` URL after seeding, a same-hash navigation does not reload); (5) verify backend effects with `curl http://127.0.0.1:<DELIVERY_PORT>/v1/admin/<resource>` (the operator API is open on a loopback stack); (6) finish with `make dev-web-stop` and `make local-down`. Check names allow only `[a-z0-9_]`. For mocked states without a stack, `web/e2e/support/adminMocks.ts` mocks the API through `page.route`.
- **Commands:** (Makefile-first — always prefer `make <target>`; raw command shown for reference)
  | Purpose | Command |
  |---|---|
  | Local stack up / down / logs | `make local-up` / `make local-down` / `make local-logs` (set `DELIVERY_HEARTBEAT_CHECK_INTERVAL_SECONDS=2` on a local stack, 1-30, to shorten `TestHeartbeatCheckPingFailAndDownAlert` from up to 30 s to a few seconds) |
  | Dev/CI OIDC signing keys | `make dev-oidc-keys` (`node scripts/dev-oidc-keys.mjs`; writes gitignored `.local/dev-oidc/`; `make local-up` runs it first) |
  | Go tests | `make go-test` (`go test ./...` in `provisioning-api/`) |
  | Go integration tests | `make go-integration-test` (needs local stack up; sends `NOTIFS_INTERNAL_CREDENTIAL`, auto-read from the running provisioning-api container or exported to override) |
  | Delivery Go tests | `make delivery-test` (`go test ./...` in `delivery-api/`) |
  | Delivery integration tests | `make delivery-integration-test` (needs local stack up; `go test -count=1 -p 1 -tags integration ./...`, all packages). CI splits them: `make delivery-integration-test-stack-run` (runner only, env from the caller; the `DELIVERY_STACK_INTEGRATION_PKGS` that need the live stack or the public schema) and `make delivery-integration-test-db` (every other package against a bare Postgres at `NOTIFS_DELIVERY_TEST_DSN`, required; `DELIVERY_DB_TEST_PARALLEL` defaults to 1, CI uses 4; `DELIVERY_DB_SHARD=N/M` runs one shard, unset runs all, CI runs `1/2` and `2/2` as a matrix behind a gate job, and `make delivery-integration-test-db-list` prints a shard's packages without a DSN; the stack run's `DELIVERY_STACK_TEST_PARALLEL` defaults to 1, CI passes 4, and its output is teed to `DELIVERY_STACK_TEST_LOG` for the silent-skip check; `DELIVERY_STACK_SHARD=N/M` runs one stack shard, only `1/2` and `2/2` exist: shard 1 runs the tests named in `DELIVERY_STACK_SHARD1_TESTS` (`-run`), shard 2 everything else (`-skip`), unset runs all, CI runs `1/2` and `2/2` as two legs behind a gate job named `Integration`, and `make delivery-integration-test-stack-list` prints the flag and regex without a stack) |
  | Delivery hold integration tests | `make delivery-integration-test-hold` (local stack up; recreates delivery-api with `DELIVERY_HOLD_UNROUTED=1`, runs Go `TestHold*` + the onboard unrouted case, restores the default, which holds) / `make delivery-integration-test-hold-run` (runners only, against an already holding stack with small caps; set `NOTIFS_DELIVERY_MAX_HELD` and `NOTIFS_DELIVERY_MAX_HELD_TOTAL`) |
  | Delivery flag-off integration tests | `make delivery-integration-test-hold-off` (local stack up; recreates delivery-api with `DELIVERY_HOLD_UNROUTED=0`, runs the `*WhenHoldOff` 422 tests, restores the default) / `make delivery-integration-test-hold-off-run` (runner only, against an already flag-off stack) |
  | Delivery reminders-loop integration tests | `make delivery-integration-test-reminders` (local stack up; recreates delivery-api with `DELIVERY_REMINDERS_ENABLED=1` and a 2 s tick, runs `TestRemindersLoopWhenEnabled`, which checks a ledger row and a fresh `/readyz` `reminders` entry, and `TestRemindersAdminPauseWhenEnabled`, where a paused app gets a `skipped:paused` ledger row and nothing is sent, and `TestRemindersLinksAndChannelWhenEnabled`, which reads a digest, lookahead and group digest off real ntfy on the app's own channel with the group url as Click, and an app with neither on the default channel with no Click, and `TestRemindersTwoDevicesWhenEnabled`, where one due ping naming two webhook devices is delivered to both through the test-sink receiver of `docker-compose.testsinks.yml`, which the target layers on and removes again; restores `DELIVERY_REMINDERS_DEFAULT`) / `make delivery-integration-test-reminders-off` (flag explicitly 0; runs `TestRemindersLoopIdleWhenDisabled`: an in-process proof tick shows the seed is due, then zero rows and no `reminders` entry; restores the default) / `-run` variants (`...-reminders-run`, `...-reminders-off-run`) run only the tests against an already recreated stack (a skip fails them) |
  | UI/e2e tests | `make web-e2e` (`npx playwright test` in `web/`; `E2E_ARGS=...` passes extra args) |
  | JS/unit tests | `make web-test` (`npm test` in `web/`, Vitest) |
  | Build | `make web-build` (`tsc -b` + Vite → `dist/`) |
  | Lint / format | `make go-lint` / `make go-fmt` (Go); `make web-lint` / `make web-format` (frontend); `make scripts-lint` / `make scripts-format` (`scripts/`); `make delivery-lint` / `make delivery-fmt` (delivery-api Go); `make delivery-vet-integration` (`go vet -tags integration`, the compile check for integration-tagged delivery-api files that `delivery-lint` skips) |
  | Setup page (`setup-web/`) | `make setup-web-dev` (dev server) / `make setup-web-test` (Vitest) / `make setup-web-e2e` (Playwright) / `make setup-web-build` / `make setup-web-lint` / `make setup-web-format` / `make setup-web-pages-dev` (wrangler Pages parity) |
  | Workflow YAML lint | `make workflows-lint` (actionlint, pinned; part of `make lint`; also lints composite actions under `.github/actions/*/action.yml` through generated wrappers in `.local/action-lint/`; needs node (wrapper generation) and Go (actionlint), no npm install) |
  | Admin UI dev server | `make dev-web` (foreground) / `make dev-web-bg` + `make dev-web-stop` (detached) |
  | End-to-end smoke test | `make notif-smoke-test` (`scripts/notif-smoke-test.mjs`: provision → `to.recipient` message → subscriber delivery, all through delivery-api) |
  | Docs example replay | `make docs-replay` (`scripts/docs-replay.mjs`: replays the guide's `docs-replay` request/response example pairs in order against the local stack, needs `make local-up`, the default flag-off stack is enough; fails on a status or shape drift; not part of `make test` or `make lint`) |
  | Help / all lint / all unit tests | `make help` / `make lint` / `make test` |
  | Script tests | `make scripts-test` (`scripts/*.test.mjs`, node:test) |
  | Backup shell lint / tests | `make backup-lint` (pinned shellcheck from `ops/backup/pins.env`, fetched into gitignored `.local/bin` by `ops/backup/fetch-pinned.sh`; covers `ops/backup/**/*.sh` and `ops/notifs-ops/*.sh`) / `make backup-test` (`ops/backup/test/run.sh`: every `test_*.sh` except the live ones; runs in CI's own `Backup tests` job); both are part of `make lint` / `make test` |
  | Backup live round trip | `make backup-test-live` (docker round trip: real `backup.sh` + `restore.sh` against throwaway Postgres, sqlite and a local restic repo, using the pinned restic from `.local/bin`; `REQUIRE_DOCKER=1` fails instead of skipping, `NBLIVE_SKIP=1` opts out; runs in CI's own `Backup live round trip` job) |
  | Backup host install / status | `make host-backup HOST=<ssh-alias> ARGS=install\|status\|verify\|run-now\|init-repo` (runs `ops/backup/install-backup.sh` on the VPS with sudo; `HOST` has no default and is honoured only from the command line) / `make host-backup-status HOST=<ssh-alias>` (last `last-run.tsv` result and the timer, no sudo) |
  | Watchdog Worker tests / build | `make watchdog-test` (`npm test` in `watchdog/`, Vitest + Cloudflare plugin) / `make watchdog-build` (tsc + `wrangler deploy --dry-run`) / `make watchdog-deploy` (`wrangler deploy`, operator-run; CI deploys post-merge) / `make watchdog-tail` (`wrangler tail notifs-watchdog`) |
  | App onboarding (plan/apply/verify) / manifest lint | `make onboard app=<app_id\|_platform> [cmd=plan\|apply\|verify] [env=<name>] [prune=1] [resend_secrets=1]` / `make onboard-lint` (`node scripts/onboard.mjs lint apps`, part of `make lint`) |
  | App onboarding integration test | `make onboard-integration-test` (needs local stack up; sends `NOTIFS_INTERNAL_CREDENTIAL`, auto-read from the running provisioning-api container or exported to override; `node --test scripts/onboard.integration.test.mjs`; also runs in CI's integration job, in shard 1 of the stack job) |
  | Credential audit | `make credential-audit [SINCE=<docker --since value>]` (fails if provisioning-api logged any request the internal-credential check would reject; run after the integration targets and `make notif-smoke-test` on a stack started fresh, or set `SINCE` to the harness start time; also runs in CI, in both stack legs) |
  | Local acceptance harness (HARNESS-ONLY, never deployed) | `make harness-up PROJECT=<name> [HUB_PORT=... HARNESS_NTFY_PORT=... SINK_PORT=... RECORDER_PORT=... OUT=<path>]` (builds and starts a named test hub plus the fake Discord/webhook sink on free 127.0.0.1 ports and prints the contract JSON as its last stdout line) / `make harness-down PROJECT=<name>` (removes its containers, volumes, images, network and scratch dir; idempotent) / `make harness-test` (docker required; run via `run-suite.sh`, never in `make test`/`make lint`: brings up a throwaway harness, runs the Go `TestHarness*` e2e tests with `-tags integration,harness`, the silent-skip check and `scripts/harness/live.test.mjs` (ntfy hermetic, keyless settle reads, side-by-side fresh checkout), and always tears it down; CI runs it as the non-required check `Integration (harness sinks)` from `.github/workflows/test-harness.yml`, called by `CI.yml` as `Harness Test`) |
  | New worktree | `make worktree-new name=<slug> [b=<branch>] [base=<ref>]` |
  | Remove worktree | `make worktree-rm` (run inside the worktree) |
  | Resolved ports | `make worktree-ports` |
- **Push gate:** (suites a push must pass; first matching row wins per changed path, all matched suites run sequentially)
  | Paths (space-separated globs)                                      | Command                |
  | ------------------------------------------------------------------ | ---------------------- |
  | `provisioning-api/**`                                              | `make go-test`         |
  | `delivery-api/internal/reminders/vocabulary.json`                  | `make delivery-test && make web-test` |
  | `delivery-api/**`                                                  | `make delivery-test`   |
  | `web/**`                                                           | `make web-test`        |
  | `person-service/**`                                                | `make worker-test`     |
  | `setup-web/**`                                                     | `make setup-web-test`  |
  | `watchdog/**`                                                      | `make watchdog-test`   |
  | `scripts/**`                                                       | `make scripts-test`    |
  | `apps/**`                                                          | `make onboard-lint`    |
  | `ops/backup/**`                                                    | `make backup-lint && make backup-test` |
  | `ops/notifs-ops/**`                                                | `make onboard-lint && make backup-lint && make scripts-test` |
  | `.github/**`                                                       | `make workflows-lint && make scripts-test` |
  | `docs/** *.md .claude/** .gitignore`                               | na docs and config only |
  | `**`                                                               | `make test`            |
- **GitHub project board:** n/a
- **Issue labels:** resolve at runtime via `gh label list` (do not invent labels)
- **PR reviewer:** `GPropersi`   <!-- always request as reviewer on every PR -->
- **Worktree policy:** `full`
- **Worktree link:** `web/.dev.vars`
- **Worktree setup:** `n/a` <!-- informational; the owned worktree-new target runs npm ci in web/, setup-web/, person-service/ and watchdog/ itself -->
- **Worktree teardown:** `n/a`
- **Worktree ports:** `NTFY_PORT=8090,API_PORT=8091,WEB_PORT=5173,E2E_PORT=4173,DELIVERY_PORT=8300,SETUP_WEB_PORT=5473,SETUP_E2E_PORT=4473` <!-- informational: slot-0 / primary defaults; scripts/ports.mjs owns the per-worktree values (8090+2s, 8091+2s, 5273+s, 4273+s, 8300+s, 5573+s, 4573+s) -->
- **Worktree allowed targets:** `n/a`
- **Worktree guarded targets:** `n/a`

## Project Overview

`4irl-notifs` is a self-hosted notification hub for the 4IRL app family, built on
[ntfy](https://ntfy.sh). See `plans/notification-service/notification-service-design.md` for the
full design (problem, decisions, architecture).

Components:
- **ntfy** — self-hosted pub/sub notification server (topics, users, ACLs), deployed via Docker.
- **provisioning-api** — barebones Go service that shells out to the `ntfy` CLI to expose
  `provision(app_id, email)` (returns a generated subscriber password once) / `reset-password(app_id, email)` /
  `deprovision(app_id, email-or-ntfy-user-id)` (identity is
  email-keyed; the ntfy user derives from the email). Callable only by delivery-api, over the compose
  network, with the internal credential: it has no public hostname, no Access application and no per-app
  tokens. Apps reach it through delivery-api's `/v1/apps/{app_id}/...` with their `dak_` key, and the
  operator (admin UI) through the `/v1/admin` relay. It also
  has two in-app checks, each with an `enforce` / `log-only` mode switch (unset means `enforce`; prod
  and local enforce both since one-door master Step 8, and prod publishes no host port for it; the 8091
  port is a local-stack convenience only): an
  internal credential (`PROVISIONING_INTERNAL_CREDENTIAL`, header
  `X-Notifs-Internal-Credential`, shared only with delivery-api as `DELIVERY_PROVISIONING_CREDENTIAL`;
  `PROVISIONING_INTERNAL_CREDENTIAL_MODE`) and a per-app grant check on reset-password, set-password and
  deprovision (`PROVISIONING_APP_GRANT_MODE`). See `ARCHITECTURE.md` "In-app checks".
- **delivery-api** — generic delivery service (Go + Postgres, with a one-shot `delivery-migrate`
  container); serves the operator registry (destinations and routes) under `/v1/admin`, the
  app message envelope API (`/v1/messages`, including `DELETE /v1/messages` cancel of scheduled
  messages), the operator delivery log and replay endpoints (`/v1/admin/deliveries`) and the operator
  scheduled-message list and cancel (`/v1/admin/scheduled-messages`), the operator held-message failure
  list (`GET /v1/admin/held-failures`) and held counts (`GET /v1/admin/held-messages`), the operator app id rename (`POST /v1/admin/apps/{app_id}/rename`), the app reminders routes (`/v1/apps/{app_id}/reminders/catalog` get and put, `/state` batch upserts, `/groups/{group_key}`, `/items/{item_key}` and `/preferences/{person_hash}` reads, and `/snapshots` plus `/snapshots/{snapshot_id}/commit` for a full resync; app key only, always wired), the operator reminders routes (`/v1/admin/reminders/apps/{app_id}`: summary, paged groups/items/preferences/fires, and `PATCH .../settings` for pause and the send cap override, applied from the next loop tick), heartbeat pings
  (`/v1/heartbeats`) and the operator heartbeat CRUD (`/v1/admin/heartbeats`; create refuses an app outside the union of person-service registry apps and approved bindings, 400 `unknown app` / 503 `app lookup unavailable`, and the UI dropdown uses the same union), the operator Access-host allowlist (`/v1/admin/access-hosts`, migration 0023 `access_hosts`; `send_access_token` on `GET /v1/watchdog/targets`, admin-only `access_host_allowlisted` on the heartbeat view, and the VPS prober suppresses allowlisted external checks and the checker tick leaves those watchdog-owned checks alone too, resetting any stale down (one recovery alert if its DOWN was already delivered, none if the DOWN was unsent)), alongside `/healthz` and
  `/readyz`. Every app-facing endpoint needs the calling app's own delivery key (`dak_...`, from the
  GitHub OIDC exchange at `/v1/app-identity/exchange`, approved by the operator under
  `/v1/admin/app-identity`; a deploy workflow approved once as a **registrar** with a reserved prefix
  exchanges bare `name`s and gets one auto-created app and key per `prefix + name`), and an app manages only its own destinations, routes and checks under
  `/v1/apps/{app_id}` (see `ARCHITECTURE.md` "App identity"). That prefix is also the app provisioning
  door (`provision`, `deprovision`, `set-password`, `reset-password`, and `ntfy-publisher` self-mint of
  the sealed publisher token), relayed to provisioning-api; `GET /healthz/provisioning` reports its
  health. End users' personal Discord, webhook and Web Push (`webpush`, on only when the optional `DELIVERY_VAPID_PRIVATE_KEY` and `DELIVERY_VAPID_SUBJECT` secrets are set) destinations are registered by apps under
  `/v1/apps/{app_id}/personal-destinations` (person in the body, opted in per app) and moderated by the
  operator under `/v1/admin/personal-destinations`; a `to.recipient` message reaches only the ones it names (`to.via` +
  `to.personal_destination_ids`) as `@personal_<id>` deliveries (see `ARCHITECTURE.md` "Personal destinations"). It runs the delivery worker (webhook,
  Discord and ntfy sinks, including `to.recipient` delivery through each app's ntfy publisher
  token), the scheduled-message releaser (`RunReleaser`), the always-on held-message releaser (`RunReleaser` with kind `held`), the reminders loop (`internal/reminders/engine`, 60 s tick, sends the digests, pings and lookaheads the catalog and pushed state call for; only when `DELIVERY_REMINDERS_ENABLED=1`, default `0` locally and `1` in `docker-compose.prod.yml`), the heartbeat checker, the heartbeat prober (website probe loop, 10 s scan,
  bounded concurrency) and the retention
  sweeper in-process.
- **watchdog** — Cloudflare cron Worker that probes delivery-api, provisioning-api (through delivery-api's
  `/healthz/provisioning`), ntfy, the urls4irl website (`/health/deep`, covering its Postgres and both Redis servers) and up to 12 opted-in probe checks from outside the VPS and posts state changes, held-message alerts, pending-health alerts (a health destination with no webhook URL whose oldest parked delivery is over an hour old, from `/readyz`'s `pending_health` block; deduped per destination in an optional `pending_health` KV key, with a neutral cleared line), a TARGET LIST UNAVAILABLE / NOT CHECKED alert when the probe list stays unreachable, and a daily summary to Discord.
- **web** — React/Vite admin UI, deployed to Cloudflare Pages behind Cloudflare Access
  (Google/GitHub OAuth).
- **setup-web** — public static ntfy setup page (React/Vite, `qrcode.react`) deployed to its own
  Cloudflare Pages project `notifs-setup` at `notifs-setup.4irl.app`, with no Access application and no
  API calls. Every 4IRL app links users to it; see `ARCHITECTURE.md` "Setup page" and
  `docs/app-integration-guide.md`.

## Environments

- **local** — docker-compose stack on the developer's own machine (ntfy + person-service + provisioning-api + delivery-api with its Postgres).
  Fully testable without deploying anything.
- **production** — the same VPS `urls4irl` deploys to, as its own independent docker-compose
  stack (not merged into u4i's compose file). No separate remote staging tier.

## Development Commands

Makefile-first — always prefer `make <target>` (see `Claude Config → Commands`). Raw commands
shown for reference only.

| Command | Description |
|---|---|
| `make local-up` / `make local-down` / `make local-logs` | Start / stop / follow-logs for the local stack (ntfy + person-service + provisioning-api + delivery-postgres / delivery-migrate / delivery-api) |
| `make dev-oidc-keys` (`node scripts/dev-oidc-keys.mjs`) | Generate the throwaway OIDC signing key pair in gitignored `.local/dev-oidc/` that the local/CI delivery-api trusts in dev mode (`make local-up` runs it first; idempotent) |
| `make go-test` (`go test ./...`) | Run Go unit tests |
| `make go-integration-test` (`go test -tags integration ./...`) | Run Go integration tests (local stack must be up; sends `NOTIFS_INTERNAL_CREDENTIAL`, auto-read from the running provisioning-api container or exported to override) |
| `make go-lint` (`gofmt -l .` + pinned `golangci-lint run`) | Check Go formatting + lint; golangci-lint is pinned in the Makefile to CI's version (`golangci-pin-check` fails on drift from `.github/workflows/lint.yml`) |
| `make delivery-test` (`go test ./...` in `delivery-api/`) | Run delivery-api Go unit tests |
| `make delivery-integration-test` (`go test -count=1 -p 1 -tags integration ./...`) | Run all delivery-api integration tests (local stack must be up) |
| `make delivery-integration-test-stack-run` | CI split, stack half: only `DELIVERY_STACK_INTEGRATION_PKGS` (`./integration`, `./internal/migrate`, `./internal/readiness`) against a running stack; runner only, env (`NOTIFS_DELIVERY_URL`, `NOTIFS_DELIVERY_MAX_SCHEDULED`, `NOTIFS_DELIVERY_TEST_DSN`) comes from the caller; `DELIVERY_STACK_TEST_PARALLEL` defaults to 1 (CI passes 4) and output is teed to `DELIVERY_STACK_TEST_LOG` for the silent-skip check; `DELIVERY_STACK_SHARD=N/M` selects one shard (unset = all tests; `1/2` runs the `DELIVERY_STACK_SHARD1_TESTS` names with `-run`, `2/2` runs everything else with `-skip`, so `./internal/migrate` and `./internal/readiness` run in shard 2; CI runs two legs behind a gate named `Integration`; a malformed spec or failing list target exits non-zero and runs nothing) |
| `make delivery-integration-test-stack-list` | Print the `go test` flag (`-run` for shard 1, `-skip` for shard 2) and its anchored regex, on two lines, for `DELIVERY_STACK_SHARD`; prints nothing when unset; needs no stack and runs no tests |
| `make delivery-integration-test-db` | CI split, database half: every other integration package (`go list` minus the stack set) with `go test -v`; `NOTIFS_DELIVERY_TEST_DSN` required (fails when unset or when a stack package is renamed); `DELIVERY_DB_TEST_PARALLEL` defaults to 1, CI passes 4; `DELIVERY_DB_SHARD=N/M` selects one shard (unset = all packages; CI runs `1/2` and `2/2`) |
| `make delivery-integration-test-db-list` | Print the package paths (one per line) the database target runs for `DELIVERY_DB_SHARD`; needs no DSN and runs no tests |
| `make delivery-integration-test-hold` | Recreate delivery-api with `DELIVERY_HOLD_UNROUTED=1`, run the live Go `TestHold*` tests plus the onboard unrouted case, then restore the default (local stack must be up) |
| `make delivery-integration-test-hold-run` | Hold runners only, against an already holding stack with small caps (set `NOTIFS_DELIVERY_MAX_HELD` and `NOTIFS_DELIVERY_MAX_HELD_TOTAL`) |
| `make delivery-integration-test-hold-off` | Recreate delivery-api with `DELIVERY_HOLD_UNROUTED=0`, run the live `*WhenHoldOff` tests (422 refusals), then restore the default flag (local stack must be up) |
| `make delivery-integration-test-hold-off-run` | Flag-off runner only, against an already flag-off stack (a skip fails it) |
| `make delivery-integration-test-reminders` / `-reminders-run` | Recreate delivery-api with the reminders loop on (2 s tick), run the live flag-on tests (`TestRemindersLoopWhenEnabled`, `TestRemindersAdminPauseWhenEnabled`, `TestRemindersLinksAndChannelWhenEnabled`, `TestRemindersTwoDevicesWhenEnabled`), with the `docker-compose.testsinks.yml` test-sink overlay layered on for the run and removed by the restore; `-run` runs only the tests against an already flag-on stack (a skip of any of them fails it) |
| `make delivery-integration-test-reminders-off` / `-reminders-off-run` | Same with the loop explicitly off: proof tick shows the seed is due, then zero ledger rows and no `/readyz` `reminders` entry |
| `make delivery-lint` / `make delivery-fmt` (`gofmt -l .` + pinned `golangci-lint run` / `gofmt -w .`) | Check / apply delivery-api Go formatting + lint (same pinned golangci-lint as `go-lint`) |
| `make delivery-vet-integration` (`go vet -tags integration ./...` in `delivery-api/`) | Vet delivery-api including integration-tagged files (`delivery-lint` does not compile them) |
| `make workflows-lint` (`actionlint`, pinned `v1.7.12`) | Lint the GitHub Actions workflow YAML and the composite actions under `.github/actions/*/action.yml` (through generated wrappers in `.local/action-lint/`; needs node (wrapper generation) and Go (actionlint), no npm install) |
| `make web-test` (`npm test`) | Run frontend unit tests (Vitest) |
| `make web-e2e` (`npx playwright test`) | Run frontend e2e tests (Playwright); `E2E_ARGS=...` passes extra args |
| `make web-build` (`npm run build`) | Production build (`tsc -b` + Vite → `dist/`) |
| `make web-lint` / `make web-format` (`npx eslint` / `npx prettier`) | Lint / format the frontend |
| `make dev-web` / `make dev-web-bg` + `make dev-web-stop` | Admin UI dev server (foreground / detached) |
| `make setup-web-dev` / `make setup-web-pages-dev` | Setup page dev server on `SETUP_WEB_PORT` / build + `wrangler pages dev` for local Pages parity (headers, routing) |
| `make setup-web-test` (`npm test` in `setup-web/`) | Run setup page unit tests (Vitest) |
| `make setup-web-e2e` (`npx playwright test` in `setup-web/`) | Run setup page e2e tests (Playwright; iPhone/Android/desktop projects) |
| `make setup-web-build` (`npm run build`) | Production build of the setup page (`tsc -b` + Vite → `dist/`) |
| `make setup-web-lint` / `make setup-web-format` (`npx eslint` + `npx prettier`) | Lint and format-check / auto-format the setup page |
| `make notif-smoke-test` | End-to-end smoke test through delivery-api: provision → `to.recipient` message → subscriber delivery (no direct provisioning-api calls) |
| `make docs-replay` (`node scripts/docs-replay.mjs`) | Replay the guide's `docs-replay` example pairs against the local stack (needs `make local-up`; fails on a status or response-shape drift; deprovisions its own `docsrp_` app) |
| `make help` | List all targets |
| `make lint` | Run all linters (both Go modules, both frontends, scripts, workflow YAML) |
| `make test` | Run all unit tests (both Go modules, web + setup-web Vitest, worker Vitest, watchdog Vitest, scripts) |
| `make scripts-test` (`node --test "scripts/*.test.mjs"`) | Run the `scripts/` unit tests |
| `make backup-lint` (`ops/backup/fetch-pinned.sh shellcheck` + pinned shellcheck) | Shellcheck `ops/backup/**/*.sh` and `ops/notifs-ops/*.sh` with the release pinned in `ops/backup/pins.env` (installed into gitignored `.local/bin`; passes when a tree has no `.sh` files) |
| `make backup-test` (`ops/backup/test/run.sh`) | Run the offline `ops/backup` bash tests (every `test_*.sh` except the live ones) |
| `make backup-test-live` | Docker round trip: real `backup.sh` + `restore.sh` against throwaway Postgres, sqlite and a local restic repo (pinned restic from `.local/bin`); `REQUIRE_DOCKER=1` fails instead of skipping, `NBLIVE_SKIP=1` opts out |
| `make host-backup HOST=<ssh-alias> ARGS=install\|status\|verify\|run-now\|init-repo` | Run the backup installer on the VPS with sudo (`HOST` has no default and is honoured only from the command line) |
| `make host-backup-status HOST=<ssh-alias>` | Print the last backup result (`last-run.tsv`) and the timer's next run, no sudo |
| `make watchdog-test` / `make watchdog-build` / `make watchdog-deploy` / `make watchdog-tail` | Run the watchdog Worker tests (Vitest + Cloudflare plugin) / typecheck and dry-run bundle it / deploy it (operator-run; CI deploys post-merge; needs wrangler auth) / stream its live logs |
| `make onboard app=<app_id\|_platform> [cmd=plan\|apply\|verify] [env=<name>] [prune=1] [resend_secrets=1]` | Plan/apply/verify an app's (or `_platform`'s) declarative onboarding manifest under `apps/` |
| `make onboard-lint` (`node scripts/onboard.mjs lint apps`) | Offline schema + cross-manifest lint of every manifest under `apps/` (part of `make lint`, run in CI) |
| `make onboard-integration-test` (`node --test scripts/onboard.integration.test.mjs`) | Live plan/apply/verify/prune of a throwaway app manifest against the local stack (local stack must be up; sends `NOTIFS_INTERNAL_CREDENTIAL`, auto-read from the running provisioning-api container or exported to override; also runs in CI's integration job, in shard 1 of the stack job) |
| `make credential-audit` (`docker compose logs provisioning-api \| node scripts/credential-audit.mjs`) | Fail if provisioning-api logged any request the internal-credential check would reject; run after the integration targets and `make notif-smoke-test` on a fresh stack (or `SINCE=<docker --since value>`); also runs in CI's integration job, in both stack legs |
| `make scripts-lint` / `make scripts-format` (`npx prettier` with `web/.prettierrc`) | Check / format `scripts/*.mjs` |
| `make harness-up PROJECT=<name> [HUB_PORT=... HARNESS_NTFY_PORT=... SINK_PORT=... RECORDER_PORT=... OUT=<path>]` / `make harness-down PROJECT=<name>` | HARNESS-ONLY (never deployed): start / remove a named test hub with the recording fake Discord/webhook sink (`docker-compose.harness.yml`); `up` prints the contract JSON block as its last stdout line, `down` is idempotent. See ARCHITECTURE.md "Local acceptance harness" |
| `make harness-test` | HARNESS-ONLY end-to-end proof (docker required; run via `run-suite.sh`, never part of `make test` or `make lint`): `harness-up` with free ports, Go `TestHarness*` (`-tags integration,harness`), `check-no-silent-skips.mjs`, `node --test scripts/harness/live.test.mjs`, then `harness-down` on every exit |
| `make worktree-new name=<slug> [b=<branch>] [base=<ref>]` | Create an isolated worktree with its own compose project and ports (see [`docs/worktrees.md`](docs/worktrees.md)) |
| `make worktree-rm` | Remove the current worktree (run inside it; branch kept) |
| `make worktree-ports` | Print this checkout's resolved ports |

## Testing

- **TDD is required on BOTH sides** — the Go provisioning API AND the React/Vite admin UI:
  Red (failing test for one requirement) → Green (minimum code to pass) → Refactor. Do not
  bulk-code then bulk-test on either side.
- **Go**: table-driven tests via the standard `testing` package.
- **Frontend — logic/state/components**: Vitest with JSDOM + React Testing Library, written
  test-first (a failing component/hook/state test before the implementation).
- **Frontend — critical flows**: Playwright, written test-first for each critical user flow
  before wiring it up.
- Every plan's final phase must run the full test suite (Go + frontend) before being marked done.

## Dependency Pinning

All versions in any language must be pinned to exact versions — no ranges, no carets, no tildes.

| Manifest | Required form | Forbidden forms |
|---|---|---|
| `go.mod` | `require pkg v1.2.3` (Go modules pin exact versions by default via `go.sum`) | N/A — verify no `// indirect` drift left unpinned after `go mod tidy` |
| `web/package.json` direct deps & devDeps | `"pkg": "1.2.3"` | `^1.2.3`, `~1.2.3`, `>=`, `*`, `latest` |
| `setup-web/package.json` direct deps & devDeps | `"pkg": "1.2.3"` | `^1.2.3`, `~1.2.3`, `>=`, `*`, `latest` |

## `.claude/`, `CLAUDE.md`, and `.gitignore`

Files under `.claude/` (skills, scripts, settings), `CLAUDE.md`, and `.gitignore` may be committed
and pushed on **any branch**, regardless of the branch topic — never exclude them for being
"unrelated."

## Squash-Merge Branch Hygiene

After a PR is squash-merged into `main`, never continue working on the same branch — the old
branch's commits become stale duplicates. Always `git checkout main && git pull`, then create a
new branch for the next topic.

Before any push: run `git cherry origin/main HEAD`. If any commit shows `-` (already in main),
rebase before pushing.

## GitHub Issue Linking

Every plan (and every design doc, if used) has a linked GitHub issue carrying the public-facing
WHY. Plans/master plans write `github_issue:` / `github_issue_url:` into their YAML frontmatter;
pushes append `Closes #<N>` to the PR body so the issue auto-closes on merge.

## Project Structure

- `plans/` — design docs, plans, and reviews (gitignored, not tracked in git).
- `changelog/` — dated changelog entries (gitignored, not tracked in git).

## Code Style

- Go: descriptive variable names (no single-letter identifiers except conventional loop/receiver
  idioms), typed everywhere, standard `gofmt` formatting.
- TypeScript: never hardcode user-facing strings inline where a shared strings module would serve
  multiple call sites; destructured object params for any function taking 2+ parameters.
