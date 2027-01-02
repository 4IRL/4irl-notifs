.PHONY: help lint test backup-lint backup-test backup-test-live host-backup host-backup-status local-up local-down local-logs dev-oidc-keys dev-web dev-web-bg dev-web-stop notif-smoke-test docs-replay \
	go-test go-test-race go-integration-test go-lint go-fmt golangci-pin-check \
	delivery-test delivery-integration-test delivery-integration-test-stack-run delivery-integration-test-stack-list delivery-integration-test-db delivery-integration-test-db-list delivery-integration-test-hold delivery-integration-test-hold-run delivery-integration-test-hold-off delivery-integration-test-hold-off-run delivery-integration-test-reminders delivery-integration-test-reminders-run delivery-integration-test-reminders-off delivery-integration-test-reminders-off-run delivery-lint delivery-vet-integration delivery-fmt workflows-lint \
	web-test web-e2e web-build web-lint web-format dev-pages \
	setup-web-dev setup-web-test setup-web-e2e setup-web-build setup-web-lint setup-web-format setup-web-pages-dev \
	worker-test worker-build worker-deploy watchdog-test watchdog-build watchdog-deploy watchdog-tail scripts-test scripts-lint scripts-format worktree-ports worktree-new worktree-rm \
	onboard onboard-lint onboard-integration-test credential-audit harness-up harness-down harness-test

.DEFAULT_GOAL := help

# Per-worktree identity and ports. Precedence: defaults < .worktree.env < environment < `make VAR=...`.
# Single keys are read from .worktree.env (plain KEY=VALUE) instead of `-include`, so an
# environment value is never overridden by the file. Must stay above the `:=` lines below.
wtenv = $(shell sed -n 's/^$(1)=//p' .worktree.env 2>/dev/null | tail -n 1)

ifndef COMPOSE_PROJECT_NAME
COMPOSE_PROJECT_NAME := $(or $(call wtenv,COMPOSE_PROJECT_NAME),4irl-notifs)
endif
ifndef NTFY_PORT
NTFY_PORT := $(or $(call wtenv,NTFY_PORT),8090)
endif
ifndef API_PORT
API_PORT := $(or $(call wtenv,API_PORT),8091)
endif
ifndef WEB_PORT
WEB_PORT := $(or $(call wtenv,WEB_PORT),5173)
endif
ifndef E2E_PORT
E2E_PORT := $(or $(call wtenv,E2E_PORT),4173)
endif
ifndef DELIVERY_PORT
DELIVERY_PORT := $(or $(call wtenv,DELIVERY_PORT),8300)
endif
ifndef SETUP_WEB_PORT
SETUP_WEB_PORT := $(or $(call wtenv,SETUP_WEB_PORT),5473)
endif
ifndef SETUP_E2E_PORT
SETUP_E2E_PORT := $(or $(call wtenv,SETUP_E2E_PORT),4473)
endif
# Derived, not a scripts/ports.mjs key: tracks DELIVERY_PORT per worktree (local-only test port of delivery-postgres).
DELIVERY_DB_PORT_HOST := $(shell echo $$(($(DELIVERY_PORT) + 10000)))
export COMPOSE_PROJECT_NAME NTFY_PORT API_PORT WEB_PORT E2E_PORT DELIVERY_PORT SETUP_WEB_PORT SETUP_E2E_PORT DELIVERY_DB_PORT_HOST

DEV_DIR := $(CURDIR)/.dev
COMPOSE := docker compose -p $(COMPOSE_PROJECT_NAME) --project-directory . -f docker-compose.yml
API_URL := http://127.0.0.1:$(API_PORT)
DELIVERY_URL := http://127.0.0.1:$(DELIVERY_PORT)
NTFY_URL := http://127.0.0.1:$(NTFY_PORT)

help: ## Show this help message
	@grep -E '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-22s\033[0m %s\n", $$1, $$2}'

lint: go-lint delivery-lint web-lint setup-web-lint scripts-lint workflows-lint onboard-lint backup-lint ## Run all linters (Go + frontends + scripts + workflows + app onboarding manifests + backup shell)

test: go-test delivery-test web-test setup-web-test worker-test watchdog-test scripts-test backup-test ## Run all unit tests (Go, web + setup-web Vitest, worker Vitest, watchdog Vitest, scripts, backup bash)

# Backup shell scripts (ops/backup, ops/notifs-ops): shellcheck is the exact release in ops/backup/pins.env, fetched
# (sha256-checked, idempotent) into the gitignored .local/bin by ops/backup/fetch-pinned.sh; the system shellcheck is never used.
BACKUP_SH_DIRS := $(wildcard ops/backup ops/notifs-ops)

backup-lint: ## Pinned shellcheck over ops/backup/**/*.sh and ops/notifs-ops/*.sh (passes when a tree has no .sh files)
	@bash ops/backup/fetch-pinned.sh shellcheck --dest .local/bin
	@find $(BACKUP_SH_DIRS) -type f -name '*.sh' -print0 | xargs -0 -r .local/bin/shellcheck -x -P SCRIPTDIR

backup-test: ## Run the offline ops/backup bash tests (every ops/backup/test/test_*.sh except the live ones)
	@bash ops/backup/test/run.sh

backup-test-live: ## Docker round trip: real backup.sh + restore.sh against throwaway Postgres, sqlite and a local restic repo (REQUIRE_DOCKER=1 fails instead of skipping; NBLIVE_SKIP=1 opts out)
	@PATH="$(CURDIR)/.local/bin:$$PATH" bash ops/backup/test/test_backup_live_skip.sh
	@PATH="$(CURDIR)/.local/bin:$$PATH" bash ops/backup/test/test_backup_live.sh

# Host install/verify of the nightly backup. HOST has no default and is only honoured from the command line (a stray HOST
# in the environment never selects a host); the guard runs at parse time, so even `make -n` refuses without it.
BACKUP_HOST_ARGS := install status verify run-now init-repo
ifneq (,$(filter host-backup host-backup-status,$(MAKECMDGOALS)))
ifeq (,$(and $(filter command line,$(origin HOST)),$(strip $(HOST))))
$(error HOST is required: make host-backup HOST=<ssh-alias> ARGS="install|status|verify|run-now|init-repo")
endif
endif
ifneq (,$(filter host-backup,$(MAKECMDGOALS)))
ifneq ($(words $(ARGS)),1)
$(error ARGS must be exactly one of: $(BACKUP_HOST_ARGS))
endif
ifeq (,$(filter $(BACKUP_HOST_ARGS),$(ARGS)))
$(error ARGS must be one of: $(BACKUP_HOST_ARGS))
endif
endif

host-backup: ## Run the backup installer on the VPS with sudo: make host-backup HOST=<ssh-alias> ARGS="install|status|verify|run-now|init-repo"
	@d="$$(ssh $(HOST) mktemp -d)" && trap 'ssh $(HOST) rm -rf "$$d"' EXIT && scp -r ops/backup $(HOST):"$$d"/ && ssh -t $(HOST) sudo bash "$$d"/backup/install-backup.sh $(ARGS) --source "$$d"/backup

host-backup-status: ## Last backup result and timer, no sudo: make host-backup-status HOST=<ssh-alias>
	@ssh $(HOST) 'cat /var/lib/notifs-backup/status/last-run.tsv; systemctl list-timers notifs-backup.timer'

scripts-test: ## Run scripts/ unit tests
	node --test "scripts/*.test.mjs"

scripts-lint: ## Prettier-check scripts/ (uses the Prettier pinned in web/)
	cd web && npx prettier --config .prettierrc --check "../scripts/*.mjs"

scripts-format: ## Auto-format scripts/ with the web/ Prettier config
	cd web && npx prettier --config .prettierrc --write "../scripts/*.mjs"

worktree-ports: ## Print this checkout's resolved ports
	@node scripts/ports.mjs print

# `env -u` drops the exported primary ports so the resolver picks fresh ones (target-specific `unexport` fails to parse on make 4.3).
worktree-new: ## Create a worktree: make worktree-new name=<slug> [b=<branch>] [base=<ref>]
	@env -u NTFY_PORT -u API_PORT -u WEB_PORT -u E2E_PORT -u DELIVERY_PORT -u SETUP_WEB_PORT -u SETUP_E2E_PORT WT_NAME='$(subst ','\'',$(name))' WT_BRANCH='$(subst ','\'',$(b))' WT_BASE='$(subst ','\'',$(base))' node scripts/worktree.mjs new

worktree-rm: ## Remove this worktree (run inside it)
	@node scripts/worktree.mjs rm

## Local stack (ntfy + person-service + provisioning-api + delivery-api + Postgres)

# dev-oidc-keys first: docker-compose.yml bind-mounts .local/dev-oidc/jwks.json into delivery-api, and
# a missing mount source would be created as an empty directory instead of failing.
local-up: dev-oidc-keys ## Bring up the local ntfy + person-service + provisioning-api + delivery-api (+ Postgres, migrate) stack
	$(COMPOSE) up -d --build

dev-oidc-keys: ## Generate the throwaway dev/CI OIDC signing key pair under .local/dev-oidc/ (gitignored; idempotent)
	node scripts/dev-oidc-keys.mjs

local-down: ## Tear down the local stack
	$(COMPOSE) down

local-logs: ## Follow logs for the local stack
	$(COMPOSE) logs -f

## Local acceptance harness (HARNESS-ONLY: never deployed; see docker-compose.harness.yml)

harness-up: ## Bring up a named test hub + fake sink, print the contract JSON: make harness-up PROJECT=<name> [HUB_PORT= HARNESS_NTFY_PORT= SINK_PORT= RECORDER_PORT= OUT=<path>]
	@test -n "$(PROJECT)" || { echo "PROJECT is required (make harness-up PROJECT=<name>)" >&2; exit 2; }
	@# Values reach the shell through the environment (make exports command-line variables), never interpolated into the command text.
	@printf '%s' "$$PROJECT" | grep -Eq '^[a-z0-9][a-z0-9_-]{0,40}$$' || { echo "invalid PROJECT (want ^[a-z0-9][a-z0-9_-]{0,40}$$)" >&2; exit 2; }; \
	exec node scripts/harness.mjs up --project "$$PROJECT" --hub-port "$${HUB_PORT:-0}" --ntfy-port "$${HARNESS_NTFY_PORT:-0}" --sink-port "$${SINK_PORT:-0}" --recorder-port "$${RECORDER_PORT:-0}" $${OUT:+--out "$$OUT"}

harness-test: SHELL := /bin/bash
harness-test: ## End-to-end: stand up a throwaway harness, run the Go e2e + live node tests against it, tear it down (needs docker; run via run-suite.sh; not part of make test/lint)
	@set -o pipefail; \
	PROJECT="hs-$$$$-$$RANDOM"; \
	OUT="$(CURDIR)/.local/harness/$$PROJECT/out.json"; \
	LOG="$(CURDIR)/.local/harness-test-$$PROJECT.log"; \
	trap '$(MAKE) --no-print-directory harness-down PROJECT="$$PROJECT"; rm -f "$$LOG"' EXIT; \
	$(MAKE) --no-print-directory harness-up PROJECT="$$PROJECT" OUT="$$OUT" || exit $$?; \
	export NOTIFS_HARNESS_OUT="$$OUT"; \
	RC=0; \
	(cd delivery-api && go test -count=1 -p 1 -tags integration,harness -run '^TestHarness' -v ./integration/) 2>&1 | tee "$$LOG"; \
	RC=$${PIPESTATUS[0]}; \
	if [ "$$RC" -eq 0 ]; then for T in TestHarnessDiscordDelivered TestHarnessWebhookDelivered TestHarnessRegistryDiscordDelivered; do grep -q -e "--- PASS: $$T " "$$LOG" || { echo "harness-test: $$T did not pass (missing from the Go log)" >&2; RC=1; }; done; fi; \
	if [ "$$RC" -eq 0 ]; then node scripts/check-no-silent-skips.mjs --log "$$LOG" --allowlist scripts/harness-skip-allowlist.txt || RC=$$?; fi; \
	if [ "$$RC" -eq 0 ]; then node --test scripts/harness/live.test.mjs || RC=$$?; fi; \
	exit "$$RC"

harness-down: ## Remove a test hub's containers, volumes, images, network and scratch dir: make harness-down PROJECT=<name>
	@test -n "$(PROJECT)" || { echo "PROJECT is required (make harness-down PROJECT=<name>)" >&2; exit 2; }
	@printf '%s' "$$PROJECT" | grep -Eq '^[a-z0-9][a-z0-9_-]{0,40}$$' || { echo "invalid PROJECT (want ^[a-z0-9][a-z0-9_-]{0,40}$$)" >&2; exit 2; }; \
	exec node scripts/harness.mjs down --project "$$PROJECT"

## Admin UI dev server

dev-web: ## Run the admin UI dev server in the foreground (proxies /delivery to the local delivery-api; see web/vite.config.ts)
	cd web && npm run dev -- --host 127.0.0.1 --port $(WEB_PORT) --strictPort

dev-web-bg: ## Start the admin UI dev server detached, logging to .dev/vite-dev.log
	@mkdir -p $(DEV_DIR)
	@cd web && nohup npm run dev -- --host 127.0.0.1 --port $(WEB_PORT) --strictPort > $(DEV_DIR)/vite-dev.log 2>&1 & echo $$! > $(DEV_DIR)/vite-dev.pid
	@for i in $$(seq 1 30); do \
		curl -sf http://127.0.0.1:$(WEB_PORT)/ >/dev/null 2>&1 && break; \
		sleep 1; \
	done
	@curl -sf http://127.0.0.1:$(WEB_PORT)/ >/dev/null && echo "dev server up at http://127.0.0.1:$(WEB_PORT)/ (pid $$(cat $(DEV_DIR)/vite-dev.pid))" || { echo "dev server failed to start — see $(DEV_DIR)/vite-dev.log"; exit 1; }

dev-web-stop: ## Stop the detached admin UI dev server started by dev-web-bg
	@if [ -f $(DEV_DIR)/vite-dev.pid ]; then \
		PID=$$(cat $(DEV_DIR)/vite-dev.pid); \
		kill_tree() { for CHILD in $$(pgrep -P $$1); do kill_tree $$CHILD; done; kill $$1 2>/dev/null || true; }; \
		kill_tree $$PID; \
		rm -f $(DEV_DIR)/vite-dev.pid; \
		echo "dev server stopped"; \
	else echo "no dev server pid file found"; fi

notif-smoke-test: ## Provision a test subscriber, deliver a to.recipient message and confirm subscriber delivery, all through delivery-api, then clean up
	@NOTIFS_DELIVERY_URL=$(DELIVERY_URL) NOTIFS_NTFY_URL=$(NTFY_URL) node scripts/notif-smoke-test.mjs

docs-replay: ## Replay the guide's reminders examples against the local stack (make local-up first; the default flag-off stack is enough)
	@NOTIFS_DELIVERY_URL=$(DELIVERY_URL) node scripts/docs-replay.mjs

## Go (provisioning-api)

# golangci-lint is pinned exactly and run through `go run`, like actionlint below, so a local `make
# go-lint` / `make delivery-lint` runs the same version as CI instead of whatever is on PATH (a newer local
# version once passed code that CI's v2.12.2 `unparam` rejected). Keep it equal to the `version:` of both
# golangci-lint steps in .github/workflows/lint.yml; golangci-pin-check fails the lint targets on drift.
GOLANGCI_LINT_VERSION := v2.12.2
GOLANGCI_LINT := go run github.com/golangci/golangci-lint/v2/cmd/golangci-lint@$(GOLANGCI_LINT_VERSION)

golangci-pin-check: ## Check the Makefile's golangci-lint version matches .github/workflows/lint.yml
	@total=$$(grep -c '^ *version: v' .github/workflows/lint.yml); \
	matching=$$(grep -c '^ *version: $(GOLANGCI_LINT_VERSION)$$' .github/workflows/lint.yml); \
	if [ "$$total" -eq 0 ] || [ "$$total" -ne "$$matching" ]; then \
		echo "golangci-lint version drift: Makefile pins $(GOLANGCI_LINT_VERSION), .github/workflows/lint.yml has $$matching of $$total matching"; exit 1; \
	fi

go-test: ## Run Go unit tests
	cd provisioning-api && go test ./...

go-test-race: ## Run Go unit tests under the race detector
	cd provisioning-api && go test -race ./...

go-integration-test: ## Run Go integration tests (local stack must be up)
	@$(INTERNAL_CREDENTIAL_LOOKUP); C="$$($(COMPOSE) ps -q provisioning-api)"; cd provisioning-api && NOTIFS_INTERNAL_CREDENTIAL="$$CRED" NOTIFS_API_CONTAINER="$$C" NOTIFS_API_URL=$(API_URL) NTFY_URL=$(NTFY_URL) go test -tags integration ./...

go-lint: golangci-pin-check ## Check Go formatting and lint
	@UNFORMATTED="$$(cd provisioning-api && gofmt -l .)"; test -z "$$UNFORMATTED" || { echo "Files need gofmt:"; echo "$$UNFORMATTED"; exit 1; }
	cd provisioning-api && $(GOLANGCI_LINT) run

go-fmt: ## Apply Go formatting
	cd provisioning-api && gofmt -w .

## Go (delivery-api)

delivery-test: ## Run delivery-api Go unit tests
	cd delivery-api && go test ./...

# -p 1 runs the integration packages one at a time: they share one database, and
# pgstore_integration_test.go briefly writes a failure row that /readyz would report.
# NOTIFS_DELIVERY_MAX_SCHEDULED forwards the stack's per-app scheduled cap (set the same
# DELIVERY_MAX_SCHEDULED_PER_APP for `make local-up` and this target) so the live 429 test
# can fill a small cap; it skips when the cap is not small.
delivery-integration-test: ## Run delivery-api integration tests (local stack must be up)
	@C="$$($(COMPOSE) ps -q delivery-api)"; D="$$($(COMPOSE) ps -q delivery-postgres)"; cd delivery-api && NOTIFS_DELIVERY_CONTAINER="$$C" NOTIFS_DELIVERY_DB_CONTAINER="$$D" NOTIFS_DELIVERY_MAX_SCHEDULED="$${DELIVERY_MAX_SCHEDULED_PER_APP:-1000}" NOTIFS_DELIVERY_HOLD_UNROUTED="$${DELIVERY_HOLD_UNROUTED:-$(DELIVERY_HOLD_DEFAULT)}" NOTIFS_DELIVERY_MAX_HELD="$${DELIVERY_MAX_HELD_PER_APP:-1000}" NOTIFS_DELIVERY_REMINDERS_ENABLED="$${DELIVERY_REMINDERS_ENABLED:-$(DELIVERY_REMINDERS_DEFAULT)}" NOTIFS_DELIVERY_URL=$(DELIVERY_URL) NOTIFS_NTFY_URL=$(NTFY_URL) NOTIFS_DELIVERY_TEST_DSN="postgres://delivery:delivery-local-dev@127.0.0.1:$(DELIVERY_DB_PORT_HOST)/delivery?sslmode=disable" go test -count=1 -p 1 -parallel $(DELIVERY_STACK_TEST_PARALLEL) -tags integration ./...

# The integration packages that cannot share a bare Postgres; CI runs them against the full stack and every
# other integration package in the database-only job. Each needs the stack or the public schema:
#   ./integration       drives the live delivery-api over HTTP (plus ntfy and the containers);
#   ./internal/migrate  writes a public `schema_migration_failures` row and uses fixed schema names;
#   ./internal/readiness reads the live public schema.
DELIVERY_STACK_INTEGRATION_PKGS := ./integration ./internal/migrate ./internal/readiness
# go test -parallel for the stack packages: how many t.Parallel() tests of ./integration run at once. 1 keeps
# every caller serial; only CI's stack step raises it through its env. Tests that assert global state or caps
# never call t.Parallel() (see the header of delivery-api/integration/integration_test.go).
DELIVERY_STACK_TEST_PARALLEL ?= 1
# The stack run's -v output, teed here so CI's "Check no silent skips (stack)" step can read it.
DELIVERY_STACK_TEST_LOG ?= /tmp/delivery-stack-integration.log

# Runner only (CI's Integration job): the caller exports NOTIFS_DELIVERY_URL, NOTIFS_DELIVERY_MAX_SCHEDULED,
# NOTIFS_DELIVERY_TEST_DSN and, when set, the container env, as for the -hold-run targets.
# -p 1: these packages share the stack's one database, and the pgstore test writes a transient failure row
# that /readyz would report. pipefail keeps go test's exit status through the tee.
# Sharding: DELIVERY_STACK_SHARD=N/M (unset = every test, as before). Shard 1 runs only the ./integration tests
# named in DELIVERY_STACK_SHARD1_TESTS (go test -run); shard 2 runs everything else (go test -skip), including
# ./internal/migrate and ./internal/readiness, so a new test lands in shard 2 without any list edit. Names are
# plain Go test function names (no whitespace or glob characters); the balance data is in the shard-balance
# research for the stack integration sharding plan.
DELIVERY_STACK_SHARD1_TESTS := TestExchangeCapsPendingRequestsAt20 TestOperatorDeprovisionAppRemovesEverythingTheAppOwns TestHoldReleasedWhenARouteAppears TestBroadcastCapIs10PerHour TestBroadcastReachesOnlyTheAppsSubscribers TestOperatorRotateChangesTheStoredTokenAndReturnsNone TestRotatedPublisherStillDeliversToRecipients TestSimultaneousRotatesLeaveAWorkingToken TestMessagesBlockedAddressReplayAndRejections TestRecipientDeliveryThroughNtfy TestOperatorProvisionListResetDeleteUser TestHoldRouteToAnotherAppsDestinationIsHeld TestSharedDestinationCanBeLinkedButNeverManagedBySharedApp TestAnotherOwnersRouteIsNotFoundAndNeverChanged TestAppRoutePatternDestinationAndOwnerRules TestAppMintRateLimit TestAppResetAppCap TestRegistrarRefusals TestExchangeTokenFailuresAre401AndRecordNothing TestOperatorMintsAreNeverRateLimited TestAppPublisherMintRefusals

# Prints the go test flag pair for DELIVERY_STACK_SHARD on two lines (the flag, then the bare regex; no quote
# characters, so the runner can word-split the output into exactly two argv elements). Prints nothing when unset.
delivery-integration-test-stack-list: ## go test flag (-run/-skip) and regex (two lines) the stack run uses for DELIVERY_STACK_SHARD; runs no tests
	@refuse() { echo "delivery-integration-test-stack-list: invalid DELIVERY_STACK_SHARD '$$DELIVERY_STACK_SHARD' (want 1/2 or 2/2, or leave it fully unset)" >&2; exit 1; }; \
	if [ "$${DELIVERY_STACK_SHARD+set}" != set ]; then exit 0; fi; \
	SPEC="$$DELIVERY_STACK_SHARD"; \
	case "$$SPEC" in 1/2|2/2) ;; *) refuse;; esac; \
	LIST="$(DELIVERY_STACK_SHARD1_TESTS)"; \
	case "$$LIST" in *[\*\?\[]*) echo "delivery-integration-test-stack-list: DELIVERY_STACK_SHARD1_TESTS contains a glob character (*, ? or [)" >&2; exit 1;; esac; \
	REGEX=""; \
	for NAME in $$LIST; do \
		case "$$NAME" in Test[A-Za-z0-9_]*) ;; *) echo "delivery-integration-test-stack-list: '$$NAME' in DELIVERY_STACK_SHARD1_TESTS is not a Go test function name" >&2; exit 1;; esac; \
		case "$$NAME" in *[!A-Za-z0-9_]*) echo "delivery-integration-test-stack-list: '$$NAME' in DELIVERY_STACK_SHARD1_TESTS is not a Go test function name" >&2; exit 1;; esac; \
		REGEX="$${REGEX:+$$REGEX|}$$NAME"; \
	done; \
	[ -n "$$REGEX" ] || { echo "delivery-integration-test-stack-list: DELIVERY_STACK_SHARD1_TESTS is empty" >&2; exit 1; }; \
	if [ "$$SPEC" = 1/2 ]; then FLAG=-run; else FLAG=-skip; fi; \
	printf '%s\n^(%s)$$\n' "$$FLAG" "$$REGEX"

delivery-integration-test-stack-run: SHELL := /bin/bash
delivery-integration-test-stack-run: ## Live-stack delivery-api integration packages only; runner only, env passed by the caller as in the -hold-run targets; DELIVERY_STACK_SHARD=N/M selects one shard
	set -o pipefail; SHARD_FLAGS="$$($(MAKE) -s --no-print-directory -f $(firstword $(MAKEFILE_LIST)) delivery-integration-test-stack-list)" || exit 1; cd delivery-api && go test -v -count=1 -p 1 -parallel $(DELIVERY_STACK_TEST_PARALLEL) -tags integration $$SHARD_FLAGS $(DELIVERY_STACK_INTEGRATION_PKGS) 2>&1 | tee "$(DELIVERY_STACK_TEST_LOG)"

# Every other integration package runs in its own pgtest_<hex> schema, so a bare Postgres is enough. The set
# is `go list` minus the stack packages, so a new package lands here by default (and fails loudly if it needs
# the stack). All comparisons use go-list-resolved import paths, never the relative spelling.
# -p 1 is safe against the local compose Postgres (max_connections=20); CI passes 4 against a bigger one.
DELIVERY_DB_TEST_PARALLEL ?= 1

# Sharding: DELIVERY_DB_SHARD=N/M runs shard N of M (fully unset = every package). Shards 1..M-1 are the named
# lists DELIVERY_DB_SHARD<i>_PKGS; shard M is the remainder of the database-only packages, so a new package runs
# without any list edit. M is at most 9. Any other value fails loudly and selects nothing.
DELIVERY_DB_SHARD1_PKGS := ./internal/heartbeat ./internal/appidentity ./migrations ./internal/resetlimit ./internal/appteardown
DB_SHARD_LOOKUP = $(foreach i,1 2 3 4 5 6 7 8 9,[ "$$1" = $(i) ] && printf '%s\n' "$(DELIVERY_DB_SHARD$(i)_PKGS)";)

delivery-integration-test-db: ## delivery-api integration packages that need only Postgres (pgtest schemas); NOTIFS_DELIVERY_TEST_DSN required; DELIVERY_DB_SHARD=N/M selects one shard
	@if [ -z "$$NOTIFS_DELIVERY_TEST_DSN" ]; then echo "delivery-integration-test-db: NOTIFS_DELIVERY_TEST_DSN is required (a Postgres the tests may create pgtest_* schemas in); it is deliberately not defaulted to the local stack's database" >&2; exit 1; fi; \
	PKGS="$$($(MAKE) -s --no-print-directory -f $(firstword $(MAKEFILE_LIST)) delivery-integration-test-db-list)" || exit 1; \
	[ -n "$$PKGS" ] || { echo "delivery-integration-test-db: no packages selected" >&2; exit 1; }; \
	echo "delivery-integration-test-db: $$(printf '%s\n' "$$PKGS" | wc -l) packages, -p $(DELIVERY_DB_TEST_PARALLEL)"; \
	cd delivery-api || exit 1; \
	go test -v -count=1 -p $(DELIVERY_DB_TEST_PARALLEL) -tags integration $$PKGS

delivery-integration-test-db-list: ## Package paths (one per line) the database target runs for DELIVERY_DB_SHARD; no DSN, runs no tests
	@bad() { echo "delivery-integration-test-db-list: invalid DELIVERY_DB_SHARD '$$DELIVERY_DB_SHARD' (want N/M with 1 <= N <= M <= 9, or leave it fully unset)" >&2; exit 1; }; \
	named() { $(DB_SHARD_LOOKUP) true; }; \
	cd delivery-api || exit 1; \
	ALL="$$(go list -tags integration ./...)" || exit 1; \
	for PKG in $(DELIVERY_STACK_INTEGRATION_PKGS); do \
		RESOLVED="$$(go list -tags integration "$$PKG" 2>/dev/null)" || { echo "delivery-integration-test-db: stack package $$PKG does not resolve (renamed or removed? update DELIVERY_STACK_INTEGRATION_PKGS)" >&2; exit 1; }; \
		printf '%s\n' "$$ALL" | grep -qxF "$$RESOLVED" || { echo "delivery-integration-test-db: stack package $$PKG ($$RESOLVED) is missing from go list -tags integration ./... (update DELIVERY_STACK_INTEGRATION_PKGS)" >&2; exit 1; }; \
		STACK="$$STACK$$RESOLVED\n"; \
	done; \
	DB_PKGS="$$(printf '%s\n' "$$ALL" | grep -vxF "$$(printf "$$STACK")")" || { echo "delivery-integration-test-db: no database-only packages left" >&2; exit 1; }; \
	if [ "$${DELIVERY_DB_SHARD+set}" != set ]; then printf '%s\n' "$$DB_PKGS"; exit 0; fi; \
	SPEC="$$DELIVERY_DB_SHARD"; \
	case "$$SPEC" in */*) ;; *) bad;; esac; \
	case "$$SPEC" in *[!0-9/]*|*/*/*|/*|*/) bad;; esac; \
	SHARD_N="$${SPEC%%/*}"; SHARD_M="$${SPEC#*/}"; \
	case "$$SHARD_N$$SHARD_M" in ????*) bad;; esac; \
	[ "$$SHARD_N" -ge 1 ] && [ "$$SHARD_M" -ge 1 ] && [ "$$SHARD_N" -le "$$SHARD_M" ] && [ "$$SHARD_M" -le 9 ] || bad; \
	SELECTED=""; PREVIOUS=""; IDX=1; \
	while [ "$$IDX" -lt "$$SHARD_M" ]; do \
		LIST="$$(named "$$IDX")"; \
		[ -n "$$(echo $$LIST)" ] || { echo "delivery-integration-test-db-list: DELIVERY_DB_SHARD$${IDX}_PKGS is undefined or empty (needed for DELIVERY_DB_SHARD=$$SPEC)" >&2; exit 1; }; \
		CURRENT=""; \
		for PKG in $$LIST; do \
			RESOLVED="$$(go list -tags integration "$$PKG")" || { echo "delivery-integration-test-db-list: named package $$PKG in DELIVERY_DB_SHARD$${IDX}_PKGS does not resolve (renamed or removed? update it)" >&2; exit 1; }; \
			printf '%s\n' "$$DB_PKGS" | grep -qxF "$$RESOLVED" || { echo "delivery-integration-test-db-list: named package $$PKG ($$RESOLVED) in DELIVERY_DB_SHARD$${IDX}_PKGS is not a database-only integration package (renamed, or a stack package)" >&2; exit 1; }; \
			if [ -n "$$PREVIOUS" ] && printf "$$PREVIOUS" | grep -qxF "$$RESOLVED"; then echo "delivery-integration-test-db-list: named package $$PKG ($$RESOLVED) in DELIVERY_DB_SHARD$${IDX}_PKGS is already in an earlier shard list" >&2; exit 1; fi; \
			CURRENT="$$CURRENT$$RESOLVED\n"; \
		done; \
		PREVIOUS="$$PREVIOUS$$CURRENT"; \
		if [ "$$IDX" -eq "$$SHARD_N" ]; then SELECTED="$$CURRENT"; fi; \
		IDX=$$((IDX + 1)); \
	done; \
	if [ "$$SHARD_N" -lt "$$SHARD_M" ]; then printf "$$SELECTED"; exit 0; fi; \
	if [ -z "$$PREVIOUS" ]; then printf '%s\n' "$$DB_PKGS"; exit 0; fi; \
	REMAINDER="$$(printf '%s\n' "$$DB_PKGS" | grep -vxF "$$(printf "$$PREVIOUS")")" || { echo "delivery-integration-test-db-list: the remainder shard $$SPEC would be empty" >&2; exit 1; }; \
	printf '%s\n' "$$REMAINDER"

# Live hold tests (delivery-api/integration/held_integration_test.go, names start with TestHold) and the
# onboard verify unrouted case need a stack with DELIVERY_HOLD_UNROUTED on (the default) and, for the two
# cap tests, a small DELIVERY_MAX_HELD_PER_APP / DELIVERY_MAX_HELD_TOTAL. A plain
# `make delivery-integration-test` / `make onboard-integration-test` runs on the default (flag-on) stack,
# so it runs the hold tests and skips only the cap tests; the 422 assertions live in the explicit
# flag-off pass (`make delivery-integration-test-hold-off`).
#
# The -run target only RUNS the tests against an already flag-on stack and never touches the stack (CI
# recreates the stack with its own compose command, then calls this). NOTIFS_DELIVERY_MAX_HELD must equal
# the stack's DELIVERY_MAX_HELD_PER_APP and NOTIFS_DELIVERY_MAX_HELD_TOTAL its DELIVERY_MAX_HELD_TOTAL. Both runners always execute; the exit status is the first
# failure. A runner that ran zero hold tests fails the target too: Go needs a `--- PASS: TestHold` line,
# node an `ok` line for the unrouted case without `# SKIP`. NOTIFS_DELIVERY_DB_CONTAINER may be exported
# to point the Go tests at a stack this Makefile's compose project does not own (CI).
delivery-integration-test-hold-run: ## Run the live hold tests (Go + onboard) against an already flag-on stack (never touches the stack)
	@$(INTERNAL_CREDENTIAL_LOOKUP); \
	OUT="$$(mktemp -d)" || exit 1; \
	C="$$($(COMPOSE) ps -q delivery-api)"; D="$${NOTIFS_DELIVERY_DB_CONTAINER:-$$($(COMPOSE) ps -q delivery-postgres)}"; \
	GO_RC=0; NODE_RC=0; \
	(cd delivery-api && NOTIFS_DELIVERY_HOLD_UNROUTED=1 NOTIFS_DELIVERY_MAX_HELD="$${NOTIFS_DELIVERY_MAX_HELD:-}" NOTIFS_DELIVERY_MAX_HELD_TOTAL="$${NOTIFS_DELIVERY_MAX_HELD_TOTAL:-}" NOTIFS_DELIVERY_CONTAINER="$$C" NOTIFS_DELIVERY_DB_CONTAINER="$$D" NOTIFS_DELIVERY_URL=$(DELIVERY_URL) NOTIFS_NTFY_URL=$(NTFY_URL) go test -v -count=1 -p 1 -tags integration -run '^TestHold' ./integration/) > "$$OUT/go.txt" 2>&1 || GO_RC=$$?; \
	cat "$$OUT/go.txt"; \
	NOTIFS_DELIVERY_HOLD_UNROUTED=1 ONBOARD_INTEGRATION_URL=$(DELIVERY_URL) ONBOARD_INTEGRATION_PROVISIONING_URL=$(API_URL) NOTIFS_INTERNAL_CREDENTIAL="$$CRED" node --test --test-reporter=tap scripts/onboard.integration.test.mjs > "$$OUT/node.txt" 2>&1 || NODE_RC=$$?; \
	cat "$$OUT/node.txt"; \
	GO_PASSED=0; grep -Eq '^[[:space:]]*--- PASS: TestHold' "$$OUT/go.txt" && GO_PASSED=1; \
	CAPS_PASSED=0; grep -Eq '^[[:space:]]*--- PASS: TestHoldPerAppCapIs429' "$$OUT/go.txt" && grep -Eq '^[[:space:]]*--- PASS: TestHoldTotalCapIs429' "$$OUT/go.txt" && CAPS_PASSED=1; \
	NODE_PASSED=0; grep -E '^[[:space:]]*ok [0-9]+ - reports an unrouted channel' "$$OUT/node.txt" | grep -qv '# SKIP' && NODE_PASSED=1; \
	rm -rf "$$OUT"; \
	if [ "$$GO_RC" -ne 0 ]; then echo "hold: the Go hold tests failed (exit $$GO_RC)" >&2; exit "$$GO_RC"; fi; \
	if [ "$$NODE_RC" -ne 0 ]; then echo "hold: the onboard integration test failed (exit $$NODE_RC)" >&2; exit "$$NODE_RC"; fi; \
	if [ "$$GO_PASSED" -ne 1 ]; then echo "hold: zero Go hold tests passed (no '--- PASS: TestHold' line): NOTIFS_DELIVERY_HOLD_UNROUTED was not forwarded to go test, or every test skipped" >&2; exit 1; fi; \
	if [ "$$CAPS_PASSED" -ne 1 ]; then echo "hold: TestHoldPerAppCapIs429 and TestHoldTotalCapIs429 must both pass (a skip counts as failure): NOTIFS_DELIVERY_MAX_HELD and NOTIFS_DELIVERY_MAX_HELD_TOTAL must be set to the stack's small caps" >&2; exit 1; fi; \
	if [ "$$NODE_PASSED" -ne 1 ]; then echo "hold: the onboard unrouted test did not pass (skipped or missing): check ONBOARD_INTEGRATION_URL, ONBOARD_INTEGRATION_PROVISIONING_URL, NOTIFS_INTERNAL_CREDENTIAL and NOTIFS_DELIVERY_HOLD_UNROUTED" >&2; exit 1; fi

HOLD_TEST_MAX_HELD ?= 3
HOLD_TEST_MAX_HELD_TOTAL ?= 20
HOLD_WAIT_HEALTHY = wait_healthy() { for _ in $$(seq 1 60); do STATUS="$$(docker inspect -f '{{.State.Health.Status}}' "$$($(COMPOSE) ps -q delivery-api)" 2>/dev/null || echo unknown)"; if [ "$$STATUS" = healthy ]; then return 0; fi; sleep 2; done; echo "delivery-api did not become healthy in time" >&2; return 1; }

# DELIVERY_HOLD_DEFAULT is the hold flag value the local stack runs with outside the hold targets: the
# restore fragment recreates with it, and the plain test target forwards it. It must equal the code default
# and both compose files' integer default (a unit test in delivery-api/internal/message enforces it).
DELIVERY_HOLD_DEFAULT := 1
# DELIVERY_REMINDERS_DEFAULT is the reminders flag value outside the reminders live targets (off; the restore
# step of those targets recreates with it, and the plain test target forwards it). It must equal the
# code default and both compose files' integer default (a unit test in delivery-api/internal/reminders/engine
# enforces it).
DELIVERY_REMINDERS_DEFAULT := 0
# Shared by the hold and hold-off targets (they define wait_healthy and RESTORE_RC first): recreate
# delivery-api with the default flag, wait healthy, assert that exact line in the container env.
HOLD_RESTORE = restore() { echo "hold: restoring delivery-api with DELIVERY_HOLD_UNROUTED=$(DELIVERY_HOLD_DEFAULT)"; \
	DELIVERY_HOLD_UNROUTED=$(DELIVERY_HOLD_DEFAULT) $(COMPOSE) up -d --build delivery-api || RESTORE_RC=$$?; \
	if [ "$$RESTORE_RC" -eq 0 ]; then wait_healthy || RESTORE_RC=$$?; fi; \
	if [ "$$RESTORE_RC" -eq 0 ]; then docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$$($(COMPOSE) ps -q delivery-api)" | grep -qx 'DELIVERY_HOLD_UNROUTED=$(DELIVERY_HOLD_DEFAULT)' || { echo "hold: the restored delivery-api does not have DELIVERY_HOLD_UNROUTED=$(DELIVERY_HOLD_DEFAULT)" >&2; RESTORE_RC=1; }; fi; \
	if [ "$$RESTORE_RC" -ne 0 ]; then echo "hold: RESTORE FAILED: delivery-api may not be back on the default hold setting; run 'make local-up'" >&2; fi; }

# Flag-off pass (the third pass beside plain and hold): the TestUnroutedSubmitIsRefusedWhenHoldOff and
# TestAnotherAppsDestinationIsRefusedWhenHoldOff tests pin the 422 and run only on a stack with the flag
# explicitly 0. The -run target only runs them against an already flag-off stack (CI calls it after its own
# recreate); both tests must PASS (a skip fails the target).
delivery-integration-test-hold-off-run: ## Run the flag-off live tests against an already flag-off stack (never touches the stack)
	@OUT="$$(mktemp -d)" || exit 1; \
	C="$$($(COMPOSE) ps -q delivery-api)"; D="$${NOTIFS_DELIVERY_DB_CONTAINER:-$$($(COMPOSE) ps -q delivery-postgres)}"; \
	GO_RC=0; \
	(cd delivery-api && NOTIFS_DELIVERY_HOLD_UNROUTED=0 NOTIFS_DELIVERY_CONTAINER="$$C" NOTIFS_DELIVERY_DB_CONTAINER="$$D" NOTIFS_DELIVERY_URL=$(DELIVERY_URL) NOTIFS_NTFY_URL=$(NTFY_URL) NOTIFS_DELIVERY_TEST_DSN="postgres://delivery:delivery-local-dev@127.0.0.1:$(DELIVERY_DB_PORT_HOST)/delivery?sslmode=disable" go test -v -count=1 -p 1 -tags integration -run 'WhenHoldOff$$' ./integration/) > "$$OUT/go.txt" 2>&1 || GO_RC=$$?; \
	cat "$$OUT/go.txt"; \
	BOTH_PASSED=0; grep -Eq '^[[:space:]]*--- PASS: TestUnroutedSubmitIsRefusedWhenHoldOff' "$$OUT/go.txt" && grep -Eq '^[[:space:]]*--- PASS: TestAnotherAppsDestinationIsRefusedWhenHoldOff' "$$OUT/go.txt" && BOTH_PASSED=1; \
	rm -rf "$$OUT"; \
	if [ "$$GO_RC" -ne 0 ]; then echo "hold-off: the flag-off tests failed (exit $$GO_RC)" >&2; exit "$$GO_RC"; fi; \
	if [ "$$BOTH_PASSED" -ne 1 ]; then echo "hold-off: TestUnroutedSubmitIsRefusedWhenHoldOff and TestAnotherAppsDestinationIsRefusedWhenHoldOff must both pass (a skip counts as failure): NOTIFS_DELIVERY_HOLD_UNROUTED must be exactly 0" >&2; exit 1; fi

delivery-integration-test-hold-off: ## Recreate delivery-api with the hold flag explicitly off, run the flag-off live tests, restore the default (local stack must be up)
	@$(HOLD_WAIT_HEALTHY); \
	RC=0; RESTORE_RC=0; \
	$(HOLD_RESTORE); \
	trap 'restore; exit 130' INT TERM; \
	wait_healthy || RC=$$?; \
	if [ "$$RC" -eq 0 ]; then echo "hold-off: recreating delivery-api with DELIVERY_HOLD_UNROUTED=0"; DELIVERY_HOLD_UNROUTED=0 $(COMPOSE) up -d --build delivery-api || RC=$$?; fi; \
	if [ "$$RC" -eq 0 ]; then wait_healthy || RC=$$?; fi; \
	D="$${NOTIFS_DELIVERY_DB_CONTAINER:-$$($(COMPOSE) ps -q delivery-postgres)}"; \
	if [ "$$RC" -eq 0 ]; then NOTIFS_DELIVERY_DB_CONTAINER="$$D" $(MAKE) delivery-integration-test-hold-off-run || RC=$$?; fi; \
	trap - INT TERM; restore; \
	if [ "$$RC" -ne 0 ]; then exit "$$RC"; fi; \
	exit "$$RESTORE_RC"

# Local composed target (`up -d --build` re-applies the environment, rebuilds the image from this checkout
# and re-runs delivery-migrate when needed): recreate delivery-api with the hold flag on and a small per-app
# cap (HOLD_TEST_MAX_HELD, default 3), run the runners target, then recreate it on the default hold flag.
# The restore always runs (even when the tests fail), waits for delivery-api to be healthy and checks the
# new container's environment says DELIVERY_HOLD_UNROUTED=$(DELIVERY_HOLD_DEFAULT). The exit status is the
# test failure; a failed restore only fails the target when the tests passed. Other DELIVERY_* settings
# in the environment (for example DELIVERY_MAX_SCHEDULED_PER_APP) carry over to both recreates.
delivery-integration-test-hold: ## Recreate delivery-api flag-on, run the live hold tests, restore the default (local stack must be up)
	@$(HOLD_WAIT_HEALTHY); \
	RC=0; RESTORE_RC=0; \
	$(HOLD_RESTORE); \
	trap 'restore; exit 130' INT TERM; \
	echo "hold: recreating delivery-api with DELIVERY_HOLD_UNROUTED=1 DELIVERY_MAX_HELD_PER_APP=$(HOLD_TEST_MAX_HELD)"; \
	DELIVERY_HOLD_UNROUTED=1 DELIVERY_MAX_HELD_PER_APP=$(HOLD_TEST_MAX_HELD) DELIVERY_MAX_HELD_TOTAL=$(HOLD_TEST_MAX_HELD_TOTAL) $(COMPOSE) up -d --build delivery-api || RC=$$?; \
	if [ "$$RC" -eq 0 ]; then wait_healthy || RC=$$?; fi; \
	if [ "$$RC" -eq 0 ]; then NOTIFS_DELIVERY_MAX_HELD=$(HOLD_TEST_MAX_HELD) NOTIFS_DELIVERY_MAX_HELD_TOTAL=$(HOLD_TEST_MAX_HELD_TOTAL) $(MAKE) delivery-integration-test-hold-run || RC=$$?; fi; \
	trap - INT TERM; restore; \
	if [ "$$RC" -ne 0 ]; then exit "$$RC"; fi; \
	exit "$$RESTORE_RC"

# Live reminders-loop tests (delivery-api/integration/reminders_loop_integration_test.go). The -run targets only
# RUN the one named test against an already flag-on / flag-off stack and never touch the stack (CI recreates the
# stack itself, then calls them); the named test must PASS, so a skip (the flag was not forwarded) fails the
# target. The reminders targets recreate delivery-api with the flag and a 2 s loop tick, run the -run target, then
# recreate it on DELIVERY_REMINDERS_DEFAULT with the default tick, exactly like the hold targets.
REMINDERS_TEST_TICK_SECONDS ?= 2
# The reminders live target layers this overlay (test-sink receiver + DELIVERY_TEST_SINK* on delivery-api), never prod.
COMPOSE_TESTSINKS := $(COMPOSE) -f docker-compose.testsinks.yml
delivery-integration-test-reminders-run: ## Run the flag-on reminders loop test against an already flag-on stack (never touches the stack)
	@OUT="$$(mktemp -d)" || exit 1; \
	D="$${NOTIFS_DELIVERY_DB_CONTAINER:-$$($(COMPOSE) ps -q delivery-postgres)}"; \
	GO_RC=0; \
	(cd delivery-api && NOTIFS_DELIVERY_REMINDERS_ENABLED=1 NOTIFS_DELIVERY_REMINDERS_TICK_SECONDS="$${NOTIFS_DELIVERY_REMINDERS_TICK_SECONDS:-$(REMINDERS_TEST_TICK_SECONDS)}" NOTIFS_DELIVERY_DB_CONTAINER="$$D" NOTIFS_DELIVERY_URL=$(DELIVERY_URL) NOTIFS_NTFY_URL=$(NTFY_URL) go test -v -count=1 -p 1 -tags integration -run '^(TestRemindersLoopWhenEnabled|TestRemindersAdminPauseWhenEnabled|TestRemindersLinksAndChannelWhenEnabled|TestRemindersTwoDevicesWhenEnabled)$$' ./integration/) > "$$OUT/go.txt" 2>&1 || GO_RC=$$?; \
	cat "$$OUT/go.txt"; \
	PASSED=0; grep -Eq '^[[:space:]]*--- PASS: TestRemindersLoopWhenEnabled' "$$OUT/go.txt" && grep -Eq '^[[:space:]]*--- PASS: TestRemindersAdminPauseWhenEnabled' "$$OUT/go.txt" && grep -Eq '^[[:space:]]*--- PASS: TestRemindersLinksAndChannelWhenEnabled' "$$OUT/go.txt" && grep -Eq '^[[:space:]]*--- PASS: TestRemindersTwoDevicesWhenEnabled' "$$OUT/go.txt" && PASSED=1; \
	rm -rf "$$OUT"; \
	if [ "$$GO_RC" -ne 0 ]; then echo "reminders: the flag-on test failed (exit $$GO_RC)" >&2; exit "$$GO_RC"; fi; \
	if [ "$$PASSED" -ne 1 ]; then echo "reminders: TestRemindersLoopWhenEnabled, TestRemindersAdminPauseWhenEnabled, TestRemindersLinksAndChannelWhenEnabled and TestRemindersTwoDevicesWhenEnabled must all pass (a skip counts as failure): NOTIFS_DELIVERY_REMINDERS_ENABLED must be exactly 1 and the stack recreated with the flag" >&2; exit 1; fi

delivery-integration-test-reminders-off-run: ## Run the flag-off reminders loop test (with its proof tick) against an already flag-off stack (never touches the stack)
	@OUT="$$(mktemp -d)" || exit 1; \
	D="$${NOTIFS_DELIVERY_DB_CONTAINER:-$$($(COMPOSE) ps -q delivery-postgres)}"; \
	GO_RC=0; \
	(cd delivery-api && NOTIFS_DELIVERY_REMINDERS_ENABLED=0 NOTIFS_DELIVERY_REMINDERS_TICK_SECONDS="$${NOTIFS_DELIVERY_REMINDERS_TICK_SECONDS:-$(REMINDERS_TEST_TICK_SECONDS)}" NOTIFS_DELIVERY_DB_CONTAINER="$$D" NOTIFS_DELIVERY_URL=$(DELIVERY_URL) NOTIFS_NTFY_URL=$(NTFY_URL) NOTIFS_DELIVERY_TEST_DSN="postgres://delivery:delivery-local-dev@127.0.0.1:$(DELIVERY_DB_PORT_HOST)/delivery?sslmode=disable" go test -v -count=1 -p 1 -tags integration -run '^TestRemindersLoopIdleWhenDisabled$$' ./integration/) > "$$OUT/go.txt" 2>&1 || GO_RC=$$?; \
	cat "$$OUT/go.txt"; \
	PASSED=0; grep -Eq '^[[:space:]]*--- PASS: TestRemindersLoopIdleWhenDisabled' "$$OUT/go.txt" && PASSED=1; \
	rm -rf "$$OUT"; \
	if [ "$$GO_RC" -ne 0 ]; then echo "reminders-off: the flag-off test failed (exit $$GO_RC)" >&2; exit "$$GO_RC"; fi; \
	if [ "$$PASSED" -ne 1 ]; then echo "reminders-off: TestRemindersLoopIdleWhenDisabled must pass (a skip counts as failure)" >&2; exit 1; fi

# Shared by both reminders targets (they define wait_healthy and RESTORE_RC first): recreate delivery-api with the
# default flag and the default tick, wait healthy, assert that exact flag line in the container env.
REMINDERS_RESTORE = restore() { echo "reminders: restoring delivery-api with DELIVERY_REMINDERS_ENABLED=$(DELIVERY_REMINDERS_DEFAULT)"; \
	DELIVERY_REMINDERS_ENABLED=$(DELIVERY_REMINDERS_DEFAULT) DELIVERY_REMINDERS_TICK_SECONDS= $(COMPOSE) up -d --build delivery-api || RESTORE_RC=$$?; \
	if [ "$$RESTORE_RC" -eq 0 ]; then wait_healthy || RESTORE_RC=$$?; fi; \
	if [ "$$RESTORE_RC" -eq 0 ]; then docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$$($(COMPOSE) ps -q delivery-api)" | grep -qx 'DELIVERY_REMINDERS_ENABLED=$(DELIVERY_REMINDERS_DEFAULT)' || { echo "reminders: the restored delivery-api does not have DELIVERY_REMINDERS_ENABLED=$(DELIVERY_REMINDERS_DEFAULT)" >&2; RESTORE_RC=1; }; fi; \
	$(COMPOSE_TESTSINKS) rm -sf test-sink || RESTORE_RC=$$?; \
	if [ "$$RESTORE_RC" -eq 0 ]; then if docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$$($(COMPOSE) ps -q delivery-api)" | grep -q '^DELIVERY_TEST_SINK'; then echo "reminders: the restored delivery-api still has DELIVERY_TEST_SINK settings" >&2; RESTORE_RC=1; fi; fi; \
	if [ -n "$$($(COMPOSE_TESTSINKS) ps -aq test-sink)" ]; then echo "reminders: a test-sink container is still present after the restore" >&2; RESTORE_RC=1; fi; \
	if [ "$$RESTORE_RC" -ne 0 ]; then echo "reminders: RESTORE FAILED: delivery-api may not be back on the default reminders setting; run 'make local-up'" >&2; fi; }

delivery-integration-test-reminders: ## Recreate delivery-api with the reminders loop on (2 s tick) and the test-sink overlay, run the flag-on live tests (incl. two devices), restore the default and drop the overlay (local stack must be up)
	@$(HOLD_WAIT_HEALTHY); \
	RC=0; RESTORE_RC=0; \
	$(REMINDERS_RESTORE); \
	trap 'restore; exit 130' INT TERM; \
	echo "reminders: recreating delivery-api with DELIVERY_REMINDERS_ENABLED=1 DELIVERY_REMINDERS_TICK_SECONDS=$(REMINDERS_TEST_TICK_SECONDS) and the test-sink overlay"; \
	DELIVERY_REMINDERS_ENABLED=1 DELIVERY_REMINDERS_TICK_SECONDS=$(REMINDERS_TEST_TICK_SECONDS) $(COMPOSE_TESTSINKS) up -d --build delivery-api || RC=$$?; \
	if [ "$$RC" -eq 0 ]; then wait_healthy || RC=$$?; fi; \
	if [ "$$RC" -eq 0 ]; then docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$$($(COMPOSE) ps -q delivery-api)" | grep -qx 'DELIVERY_REMINDERS_ENABLED=1' || { echo "reminders: delivery-api is not flag-on" >&2; RC=1; }; fi; \
	if [ "$$RC" -eq 0 ]; then $(MAKE) delivery-integration-test-reminders-run || RC=$$?; fi; \
	trap - INT TERM; restore; \
	if [ "$$RC" -ne 0 ]; then exit "$$RC"; fi; \
	exit "$$RESTORE_RC"

delivery-integration-test-reminders-off: ## Recreate delivery-api with the reminders loop explicitly off, run the flag-off live test, restore the default (local stack must be up)
	@$(HOLD_WAIT_HEALTHY); \
	RC=0; RESTORE_RC=0; \
	$(REMINDERS_RESTORE); \
	trap 'restore; exit 130' INT TERM; \
	echo "reminders-off: recreating delivery-api with DELIVERY_REMINDERS_ENABLED=0 DELIVERY_REMINDERS_TICK_SECONDS=$(REMINDERS_TEST_TICK_SECONDS)"; \
	DELIVERY_REMINDERS_ENABLED=0 DELIVERY_REMINDERS_TICK_SECONDS=$(REMINDERS_TEST_TICK_SECONDS) $(COMPOSE) up -d --build delivery-api || RC=$$?; \
	if [ "$$RC" -eq 0 ]; then wait_healthy || RC=$$?; fi; \
	if [ "$$RC" -eq 0 ]; then docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$$($(COMPOSE) ps -q delivery-api)" | grep -qx 'DELIVERY_REMINDERS_ENABLED=0' || { echo "reminders-off: delivery-api is not flag-off" >&2; RC=1; }; fi; \
	if [ "$$RC" -eq 0 ]; then $(MAKE) delivery-integration-test-reminders-off-run || RC=$$?; fi; \
	trap - INT TERM; restore; \
	if [ "$$RC" -ne 0 ]; then exit "$$RC"; fi; \
	exit "$$RESTORE_RC"

delivery-lint: golangci-pin-check ## Check delivery-api Go formatting and lint
	@UNFORMATTED="$$(cd delivery-api && gofmt -l .)"; test -z "$$UNFORMATTED" || { echo "Files need gofmt:"; echo "$$UNFORMATTED"; exit 1; }
	cd delivery-api && $(GOLANGCI_LINT) run

delivery-vet-integration: ## Vet delivery-api including integration-tagged files
	cd delivery-api && go vet -tags integration ./...
	cd delivery-api && go vet -tags integration,harness ./integration/...

delivery-fmt: ## Apply delivery-api Go formatting
	cd delivery-api && gofmt -w .

## Workflows (GitHub Actions)

# Pinned exactly; `go run` fetches the module on first use, so it stays out of both go.mod files.
# actionlint also runs shellcheck on each `run:` block when shellcheck is on PATH.
# actionlint only understands workflow files (given an action.yml it just reports a missing "jobs"
# section), so composite actions under .github/actions/ are linted through generated one-job wrapper
# workflows in the gitignored .local/action-lint/ (see scripts/composite-action-lint.mjs). The node
# script prints the wrapper paths it wrote (none when there is no composite action) and runs first;
# its non-zero exit (a malformed action, a run step without shell:) fails the target before actionlint.
workflows-lint: ## Lint GitHub Actions workflows and composite actions with actionlint
	@wrappers=$$(node scripts/composite-action-lint.mjs) || exit 1; \
	go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 ./.github/workflows/*.yml $$wrappers

## Web (admin UI)

web-test: ## Run frontend unit tests (Vitest)
	cd web && npm test

web-e2e: ## Run frontend e2e tests (Playwright); E2E_ARGS=... passes extra args
	cd web && npx playwright test $(E2E_ARGS)

web-build: ## Production build (tsc -b + Vite)
	cd web && npm run build

web-lint: ## Lint and format-check the frontend
	cd web && npx eslint . && npx prettier --check .

web-format: ## Auto-format the frontend
	cd web && npx prettier --write .

dev-pages: ## Build + serve the admin UI via wrangler pages dev to exercise the Pages Functions proxies locally (copy web/.dev.vars.example -> web/.dev.vars first)
	cd web && npm run pages-dev

## Setup page (setup-web: public static ntfy setup page, no API calls)

setup-web-dev: ## Run the setup page dev server in the foreground on SETUP_WEB_PORT
	cd setup-web && npm run dev -- --host 127.0.0.1 --port $(SETUP_WEB_PORT) --strictPort

setup-web-test: ## Run setup page unit tests (Vitest)
	cd setup-web && npm test

setup-web-e2e: ## Run setup page e2e tests (Playwright)
	cd setup-web && npx playwright test

setup-web-build: ## Production build of the setup page (tsc -b + Vite)
	cd setup-web && npm run build

setup-web-lint: ## Lint and format-check the setup page
	cd setup-web && npx eslint . && npx prettier --check .

setup-web-format: ## Auto-format the setup page
	cd setup-web && npx prettier --write .

setup-web-pages-dev: ## Build + serve the setup page via wrangler pages dev for local Pages parity (headers, routing)
	cd setup-web && npm run pages-dev

## Worker (person-service)

worker-test: ## Run person-service unit/integration tests (Vitest + workers pool)
	cd person-service && npm test

worker-build: ## Typecheck and dry-run bundle person-service (tsc --noEmit + wrangler deploy --dry-run)
	cd person-service && npm run build

worker-deploy: ## Deploy person-service to Cloudflare (operator-run post-merge; needs wrangler auth)
	cd person-service && npx wrangler deploy

## Worker (watchdog)

watchdog-test: ## Run watchdog Worker tests (Vitest + workers pool); filter with args="-t <name>"
	cd watchdog && npm test -- $(args)

watchdog-build: ## Typecheck and dry-run bundle the watchdog Worker (tsc --noEmit + wrangler deploy --dry-run)
	cd watchdog && npm run build

watchdog-deploy: ## Deploy the watchdog Worker to Cloudflare (operator-run; CI deploys post-merge; needs wrangler auth)
	cd watchdog && npx wrangler deploy

watchdog-tail: ## Stream live watchdog Worker logs (needs wrangler auth)
	cd watchdog && npx wrangler tail notifs-watchdog

## App onboarding (scripts/onboard.mjs)

# app/cmd/env/prune/resend_secrets are quoted with the worktree-new $(subst ...) idiom (escape embedded
# single quotes, wrap in single quotes) so each one reaches node as one literal argument/value, never
# interpolated into a shell string — see docs/app-integration-guide.md "Onboarding with a manifest".
onboard: ## Plan/apply/verify app onboarding: make onboard app=<app_id|_platform> [cmd=plan|apply|verify] [env=<name>] [prune=1] [resend_secrets=1]
	@$(if $(findstring /,$(app)),$(error app must be a bare app_id or _platform, not a path))
	@ONBOARD_URL="$${ONBOARD_URL:-$(DELIVERY_URL)}" node scripts/onboard.mjs '$(subst ','\'',$(or $(cmd),plan))' 'apps/$(subst ','\'',$(app)).json' $(if $(env),--env '$(subst ','\'',$(env))') $(if $(filter 1,$(prune)),--prune) $(if $(filter 1,$(resend_secrets)),--resend-secrets)

onboard-lint: ## Offline lint of every manifest under apps/ and the notifs_ops manifest (no network call; part of `make lint`)
	node scripts/onboard.mjs lint apps
	node scripts/onboard.mjs lint --manifest ops/notifs-ops/manifest.json --target app

# Shared shell lookup of the harness credential (scripts/internal-credential.sh, unit-tested by
# internal-credential.test.mjs): an already-set NOTIFS_INTERNAL_CREDENTIAL wins as is; otherwise the
# script reads PROVISIONING_INTERNAL_CREDENTIAL from the running provisioning-api container. Empty
# either way fails closed. Never echoes the value.
INTERNAL_CREDENTIAL_LOOKUP = CRED="$$(COMPOSE='$(COMPOSE)' sh scripts/internal-credential.sh)" || exit 1

credential-audit: SHELL := /bin/bash
credential-audit: ## Fail if provisioning-api logged any request the internal-credential check would reject (SINCE=<docker --since value> to scope)
	@set -o pipefail; $(COMPOSE) logs --no-color $(if $(SINCE),--since '$(SINCE)') provisioning-api | node scripts/credential-audit.mjs

# Needs the local stack, like delivery-integration-test. Sets ONBOARD_INTEGRATION_URL so
# scripts/onboard.integration.test.mjs runs instead of skipping; `make scripts-test` (no env set)
# stays skipped-green with no stack. ONBOARD_INTEGRATION_PROVISIONING_URL lets the test mint (and
# revoke) a real ntfy publisher token via provisioning-api, so its owned ntfy destination actually
# authenticates against ntfy's auth-default-access: deny-all; that one direct call carries
# NOTIFS_INTERNAL_CREDENTIAL (looked up below), and the test's teardown goes through the door's
# operator deprovision instead of provisioning-api. Runs only that one file, not the whole scripts/
# glob.
onboard-integration-test: ## Run the live app onboarding integration test (local stack must be up)
	@$(INTERNAL_CREDENTIAL_LOOKUP); ONBOARD_INTEGRATION_URL=$(DELIVERY_URL) ONBOARD_INTEGRATION_PROVISIONING_URL=$(API_URL) NOTIFS_INTERNAL_CREDENTIAL="$$CRED" node --test scripts/onboard.integration.test.mjs
