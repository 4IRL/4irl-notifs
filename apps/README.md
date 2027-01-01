# App manifests

A manifest is a JSON file that declares one app's (or the platform's) delivery-api notification
setup: the destinations it owns, the routes that send to them, and the heartbeat checks it pings.
`scripts/onboard.mjs` reads it and can `plan` (show what would change), `apply` (create or patch
the real destinations/routes/checks to match), `verify` (send a real test message per channel and
a real ping per heartbeat) or `lint` (check every manifest here, offline, no network call — this
is what `make onboard-lint` runs on every pull request).

## Where manifests live

Each app's own manifest lives in **that app's own repository**, not here. The app's deploy applies
it with the app's delivery key against its app-scoped API
(`node scripts/onboard.mjs apply --manifest <path> --target app`, run by the `notifs-app` action),
so an app manages only its own destinations, routes and heartbeat checks. The manifest can have any
file name and sit anywhere in the app repo; `node scripts/onboard.mjs lint --manifest <path>
--target app` checks its schema offline.

This directory keeps the **`_platform.json`** manifest, which stays operator-applied
(`make onboard app=_platform`). The `<app_id>.json` form below is still accepted here by
`make onboard` and `make onboard-lint` for an operator-applied app, but it is no longer the route
for a new app.

A heartbeat's `destinations` is optional: omitted or `[]` means no destination (its alert waits
until one is assigned). Manifests are declarative, so applying one whose heartbeat lists none clears
any destinations the operator set for that check in the admin UI. Routes still need 1 to 20.

## The two file kinds

- `<app_id>.json` — an **app manifest**. One file per app; the file's basename must equal its own
  `app_id`.
- `_platform.json` — the **platform manifest** (optional, at most one). It is the only file whose
  routes may use the `*` channel pattern, and its owned destinations are prefixed `platform_`
  instead of `<app_id>_`.

No other file belongs in this directory. A stray non-`.json` file or another `_`-prefixed file is
a lint error; this `README.md` is the only exception.

## No secret values here, ever

A manifest's `secrets` entries are always a reference to an environment variable —
`{ "secrets": { "webhook_url": { "env": "MYAPP_OPS_WEBHOOK" } } }` — never a pasted literal value.
`lint` rejects a literal string secret, and the actual secret values are only ever read from the
operator's own shell/password-manager environment when running `plan`/`apply`/`verify`.
An `{env:}` feed is business-only in an app manifest: declare `"kind": "business"` on it (health destinations use the runtime form).

## Runtime-registered destinations

A destination whose webhook URL is registered later (by the app at runtime, or by the operator) is
declared without any secret:

```json
{ "name": "myapp_contact", "type": "discord", "kind": "business", "registered": "runtime" }
```

`apply` creates it as a pending row and never sends or patches a URL. `kind` is required
(`business` or `health`). With `--prune`, an app only deletes rows its manifest declared, never rows it
created directly at runtime.

## Reminders (app target only)

An app repo's manifest (run with `--manifest <path> --target app`) may carry a top-level `reminders` object:
the app's reminder catalog (`version`, `slot_minutes`, caps and `types`). The rules are the server's own,
mirrored by the offline lint; the source of truth is
[`delivery-api/internal/reminders/catalog.go`](../delivery-api/internal/reminders/catalog.go).

- App target only: `apps/*.json` (operator semantics), platform manifests and `environments.<env>.reminders`
  reject it, so there are no per-environment overrides.
- `plan` diffs it against the stored catalog, `apply` uploads it (a refusal stops the run before any other
  write and shows the server's `<field>: <problem>` text) and `verify` compares it.
- `reminders.channel` (optional, `^[a-z0-9][a-z0-9_]{0,31}$`, default `reminders`) picks the ntfy channel the
  app's reminders arrive on: topic `{app_id}-{person_hash}-{channel}`. The lint refuses a channel that makes
  that topic longer than 64 characters for the manifest's `app_id`; an explicit `"reminders"` is the same as
  leaving it out. Changing or removing it plans an update naming `channel`; messages already queued keep their
  old channel, so subscribe people to the new topic before switching.
- Omitting `reminders` never deletes a stored catalog (with or without `--prune`); no catalog request is made.
- A hub without the catalog endpoint answers `404`: the run stops in the read-only listing, naming the
  missing endpoint. A `503 reminders unavailable` means the hub has its catalog routes switched off.

See "Onboarding with a manifest (recommended)" in
[`docs/app-integration-guide.md`](../docs/app-integration-guide.md) for the full schema, the
`ONBOARD_*` environment variables, and the plan/apply/verify/prune workflow.
