package engine

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// digestPayload is the envelope payload (D10).
type digestPayload struct {
	Reminder digestPayloadBody `json:"reminder"`
}

type digestPayloadBody struct {
	Kind  string `json:"kind"`
	Type  string `json:"type"`
	Group string `json:"group"`
	Count int    `json:"count"`
}

// existingRowBlocks says whether the period's existing ledger row means this
// tick does nothing for the candidate (D11 step 2): a terminal row, a fresh
// claim, or a send_failed row still inside its retry spacing.
func (engine *Engine) existingRowBlocks(run *appRun, cand candidate) bool {
	row, found := run.fires[cand.periodKey]
	if !found {
		return false
	}
	switch row.Status {
	case reminders.StatusFailed:
		return !RetryReady(row, run.now, engine.config.Interval)
	case reminders.StatusClaimed:
		return !row.ClaimedAt.Before(run.now.Add(-ReclaimTimeout))
	default:
		return true
	}
}

// evalDigest runs D11 steps 2, 4, 5, 7, 8 and 10 for one candidate. It returns
// an error only for a store failure (the app stops) or loop shutdown.
func (engine *Engine) evalDigest(ctx context.Context, run *appRun, cand candidate, counts *TickCounts) error {
	if cand.slot.State == SlotStale {
		// D11 steps 1-2: a slot past the catch-up window never sends. Terminal
		// rows and fresh claims stay; a failed or aged claimed row, or no row,
		// is closed stale.
		if row, found := run.fires[cand.periodKey]; found && !rowOpen(row, run.now) {
			return nil
		}
		return engine.closeStale(ctx, run, engine.fireClaim(run, cand), cand.typ.ID, counts)
	}
	if engine.existingRowBlocks(run, cand) {
		return nil
	}
	if run.settings.Paused {
		return engine.skipRow(ctx, run, cand, reminders.ReasonPaused, counts)
	}
	offType := false
	if cand.isGroup {
		// A group post has no person gate and no Defaults.Enabled check: the
		// destination's enabled_types is the switch (F1).
		if handled, err := engine.groupPrecheck(ctx, run, cand, counts); handled || err != nil {
			return err
		}
	} else {
		if reason := OptedIn(cand.pref, cand.group.Key); reason != "" {
			return engine.skipRow(ctx, run, cand, reason, counts)
		}
		offType = !TypeEnabled(cand.pref, cand.typ)
		if offType && !hasSwitchedOnItem(run.state, cand.typ, cand.group.Key, cand.pref, run.now) {
			return engine.skipRow(ctx, run, cand, reminders.ReasonDisabled, counts)
		}
		if cand.noZone {
			cand.utcKeyed = true
			return engine.failRow(ctx, run, cand, reminders.ReasonMissingTimezone, counts)
		}
	}

	var windowStart *time.Time
	sinceLast := cand.typ.DigestWindow == reminders.CatalogWindowSinceLast
	if sinceLast {
		cursor, err := engine.config.Store.EnsureDigestCursor(ctx, reminders.CursorKey{
			AppID: run.appID, Target: cand.target(), GroupKey: cand.group.Key, TypeID: cand.typ.ID,
		}, run.now)
		if err != nil {
			return &stepError{step: "claim", err: err}
		}
		start := cursor.LastDigestAt
		if earliest := run.now.Add(-SinceLastMaxWindow); start.Before(earliest) {
			start = earliest
		}
		if offType {
			// An off type has no digest history to resume from until one has been
			// sent: look back over the longest window so an already-due item lists.
			latest, latestErr := engine.config.Store.LatestFires(ctx, reminders.FireKey{
				AppID: run.appID, Target: cand.target(), TypeID: cand.typ.ID, GroupKey: cand.group.Key,
			})
			if latestErr != nil {
				return &stepError{step: "claim", err: latestErr}
			}
			if latest.LatestSent == nil {
				start = run.now.Add(-SinceLastMaxWindow)
			}
		}
		windowStart = &start
	}
	items := DigestItems(run.state, cand.typ, cand.group.Key, cand.personHash, cand.pref, windowStart, run.now)
	if offType {
		items = onlySwitchedOn(items, cand.pref)
	}
	if len(items) == 0 {
		reason := reminders.ReasonEmpty
		if offType {
			reason = reminders.ReasonDisabled
		}
		return engine.skipRow(ctx, run, cand, reason, counts)
	}

	title, body, kept, composeErr := ComposeDigest(cand.typ, cand.group.Label, items)
	if composeErr != nil {
		engine.config.Logger.Warn("reminders digest template unusable",
			"step", "compose", "app", run.appID, "type", cand.typ.ID, "error", composeErr.Error())
		return engine.failRow(ctx, run, cand, reminders.ReasonMissingTemplate, counts)
	}

	cursorAt := run.now
	if sinceLast && kept < len(items) {
		boundary, tied := CursorAfterTruncation(items, kept, run.now)
		cursorAt = boundary
		if tied {
			engine.config.Logger.Warn("reminders digest cursor tie dropped items",
				"step", "digest_cursor_tie", "app", run.appID, "type", cand.typ.ID, "group", cand.group.Key)
		}
	}

	if !cand.isGroup {
		if handled, err := engine.routingRefusal(ctx, run, cand, counts); handled || err != nil {
			return err
		}
	}
	if run.sends >= run.capLimit {
		return engine.failRow(ctx, run, cand, reminders.ReasonOverCap, counts)
	}

	payload, err := json.Marshal(digestPayload{Reminder: digestPayloadBody{
		Kind: "digest", Type: cand.typ.ID, Group: cand.group.Key, Count: len(items),
	}})
	if err != nil {
		return &stepError{step: "submit", err: err}
	}
	return engine.sendCandidate(ctx, run, cand, engine.baseEnvelope(run, cand, payload, title, body), &cursorAt, counts)
}

// catalogChannel is the channel an app's reminders are sent on: the catalog's
// own, or the default when it names none.
func catalogChannel(catalog reminders.Catalog) string {
	if catalog.Channel == "" {
		return Channel
	}
	return catalog.Channel
}

// baseEnvelope is the D10 envelope shared by every reminder kind: the app's
// channel, the period key as idempotency key, and an ntfy delivery to the person.
func (engine *Engine) baseEnvelope(run *appRun, cand candidate, payload json.RawMessage, title, body string) message.Envelope {
	envelope := message.Envelope{
		AppID:          run.appID,
		Channel:        catalogChannel(run.catalog),
		IdempotencyKey: cand.periodKey,
		Payload:        payload,
		Display:        reminderDisplay(cand, title, body),
	}
	if cand.isGroup {
		// A group post is a named send to the group's destination: no recipient
		// fields, no pending allowance, no hold, no schedule.
		envelope.ToDestination = cand.destination.Name
		return envelope
	}
	envelope.ToRecipient = cand.personHash
	return routedEnvelope(envelope, cand)
}

// reminderDisplay is the display block shared by person and group envelopes.
func reminderDisplay(cand candidate, title, body string) *message.Display {
	display := &message.Display{Title: title, Body: body, Priority: "default"}
	// A ping links to its item (E11) when the item has a url; every other case,
	// and an item with none, links to the group's url (empty when it has none).
	display.URL = cand.group.URL
	if cand.item != nil && cand.item.URL != "" {
		display.URL = cand.item.URL
	}
	return display
}

// sendCandidate is the send tail shared by every kind: the Submit attempt bound
// (D12), the claim, Submit, and the D15 error classes. cursorAt is the digest
// cursor to advance on success; nil for kinds with no cursor.
func (engine *Engine) sendCandidate(ctx context.Context, run *appRun, cand candidate, envelope message.Envelope, cursorAt *time.Time, counts *TickCounts) error {
	if run.attempts >= MaxSubmitAttemptsPerAppTick || run.consecutive >= MaxConsecutiveSubmitFailures {
		if !run.bounded {
			run.bounded = true
			counts.BoundedApps++
			engine.config.Logger.Warn("reminders submit bound reached",
				"step", "submit_bound", "app", run.appID, "attempts", run.attempts,
				"consecutive_failures", run.consecutive)
		}
		return nil
	}

	claimed, ok, err := engine.claim(ctx, run, cand)
	if err != nil || !ok {
		return err
	}

	// A group post has no person routing: it is a named send, never a fallback.
	var routing string
	var personalIDs []int64
	if !cand.isGroup {
		routing, personalIDs = EffectiveRouting(cand.pref, cand.typ)
	}
	sent := engine.submitRouted(ctx, run, cand, envelope, routing, personalIDs)
	if ctx.Err() != nil {
		// Shutdown: complete nothing; the claim ages out and is reclaimed.
		return ctx.Err()
	}
	submitErr, fellBack := sent.submitErr, sent.fellBack

	var validation *message.ValidationError
	switch {
	case sent.lookupErr != nil || sent.lostRace:
		// A failed lookup or a twice-lost race: nothing was sent and the row is retried after a backoff.
		if sent.lookupErr != nil {
			run.consecutive++
		} else {
			engine.config.Logger.Warn("reminders personal destinations changed twice during a send",
				"step", "personal_lost_race", "app", run.appID, "type", cand.typ.ID, "person", cand.personHash)
		}
		if err := engine.complete(ctx, claimed.Fire, reminders.FireCompletion{
			Status: reminders.StatusFailed, Outcome: reminders.OutcomeFailed, Reason: reminders.ReasonSendFailed,
		}); err != nil {
			return err
		}
		counts.Failed++
	case submitErr == nil:
		run.consecutive = 0
		// The message went out, so it counts against the cap even if the ledger write is lost.
		run.sends++
		outcome := reminders.OutcomeSent
		if fellBack {
			outcome = reminders.OutcomeSentFallback
		}
		if err := engine.complete(ctx, claimed.Fire, reminders.FireCompletion{
			Status: reminders.StatusSent, Outcome: outcome, CursorAt: cursorAt,
		}); err != nil {
			return err
		}
		counts.Sent++
		if fellBack {
			counts.Fallbacks++
		}
	case routing == reminders.CatalogRoutingPersonal && errors.Is(submitErr, message.ErrPersonalDestinationUnavailable):
		// F5: nothing is sent; the row is re-claimable and does not count as a failure.
		engine.logDestinationUnavailable(run, cand, causePersonalUnavailable)
		if err := engine.complete(ctx, claimed.Fire, reminders.FireCompletion{
			Status: reminders.StatusFailed, Outcome: reminders.OutcomeFailed, Reason: reminders.ReasonDestinationUnavailable,
		}); err != nil {
			return err
		}
		counts.Failed++
	case cand.isGroup && registryRefusalCause(submitErr) != "":
		// F8 race: the destination changed after the pre-check. Nothing was sent;
		// the row is re-claimable and is not a submit failure (no attempts, no breaker).
		engine.logDestinationUnavailable(run, cand, registryRefusalCause(submitErr))
		if err := engine.complete(ctx, claimed.Fire, reminders.FireCompletion{
			Status: reminders.StatusFailed, Outcome: reminders.OutcomeFailed, Reason: reminders.ReasonDestinationUnavailable,
		}); err != nil {
			return err
		}
		counts.Failed++
	case errors.As(submitErr, &validation) || errors.Is(submitErr, message.ErrUnsupportedDestinationType):
		run.consecutive = 0
		return engine.finishSkip(ctx, claimed.Fire, reminders.ReasonInvalidMessage, counts)
	case errors.Is(submitErr, message.ErrNoDestinationMatched):
		run.consecutive = 0
		return engine.finishSkip(ctx, claimed.Fire, reminders.ReasonRecipientRefused, counts)
	default:
		run.consecutive++
		engine.config.Logger.Error("reminders submit failed",
			"step", "submit", "app", run.appID, "kind", cand.kind, "type", cand.typ.ID,
			"item", cand.itemKey, "stage", cand.stage,
			"attempts", claimed.Fire.Attempts+1, "error", submitErr.Error())
		if err := engine.complete(ctx, claimed.Fire, reminders.FireCompletion{
			Status: reminders.StatusFailed, Outcome: reminders.OutcomeFailed, Reason: reminders.ReasonSendFailed,
		}); err != nil {
			return err
		}
		counts.Failed++
	}
	return nil
}

// submit is one Submit under its own SubmitTimeout.
func (engine *Engine) submit(ctx context.Context, envelope message.Envelope) error {
	submitCtx, cancel := context.WithTimeout(ctx, SubmitTimeout)
	defer cancel()
	_, _, err := engine.config.Messages.Submit(submitCtx, envelope)
	return err
}

func (engine *Engine) logFallback(run *appRun, cand candidate, firstError string) {
	engine.config.Logger.Warn("reminders fell back to ntfy",
		"step", "fallback", "app", run.appID, "type", cand.typ.ID,
		"person", cand.personHash, "group", cand.group.Key, "error", firstError)
}

// claim takes the candidate's period. ok is false when another claim holds it
// or the period is closed (the candidate is skipped).
//
// Claims are stamped with run.now (the tick start), not the time of the claim.
// A tick that outlasts ReclaimTimeout can therefore leave a late claim already
// reclaimable by another instance in a multi-instance run; the message
// idempotency key keeps that from sending twice.
func (engine *Engine) claim(ctx context.Context, run *appRun, cand candidate) (reminders.ClaimResult, bool, error) {
	result, err := engine.config.Store.ClaimFire(ctx, engine.fireClaim(run, cand), run.now)
	if err != nil {
		return reminders.ClaimResult{}, false, &stepError{step: "claim", err: err}
	}
	return result, result.Won(), nil
}

// fireClaim is the ledger claim for a candidate; ItemKey is empty for a digest.
func (engine *Engine) fireClaim(run *appRun, cand candidate) reminders.FireClaim {
	return reminders.FireClaim{
		Key: reminders.FireKey{
			AppID: run.appID, Target: cand.target(), TypeID: cand.typ.ID, GroupKey: cand.group.Key,
			ItemKey: cand.itemKey,
		},
		PeriodKey:     cand.periodKey,
		PeriodTuple:   cand.tuple,
		SlotAt:        cand.slot.At,
		Zone:          cand.zone,
		UTCKeyed:      cand.utcKeyed,
		ReclaimBefore: run.now.Add(-ReclaimTimeout),
	}
}

// rowOpen says whether an existing row may still be closed: a failed row or a
// claimed row older than ReclaimTimeout. Terminal rows and fresh claims are not.
func rowOpen(row reminders.Fire, now time.Time) bool {
	switch row.Status {
	case reminders.StatusFailed:
		return true
	case reminders.StatusClaimed:
		return row.ClaimedAt.Before(now.Add(-ReclaimTimeout))
	default:
		return false
	}
}

// failRow claims the period and completes it failed with a re-claimable reason.
func (engine *Engine) failRow(ctx context.Context, run *appRun, cand candidate, reason reminders.Reason, counts *TickCounts) error {
	claimed, ok, err := engine.claim(ctx, run, cand)
	if err != nil || !ok {
		return err
	}
	if err := engine.complete(ctx, claimed.Fire, reminders.FireCompletion{
		Status: reminders.StatusFailed, Outcome: reminders.OutcomeFailed, Reason: reason,
	}); err != nil {
		return err
	}
	counts.Failed++
	return nil
}

// closeStale claims the period with claim (a new row, or a reclaim of a failed
// or aged claimed row) and completes it skipped/stale without sending. A held or
// closed period is left alone.
func (engine *Engine) closeStale(ctx context.Context, run *appRun, claim reminders.FireClaim, typeID string, counts *TickCounts) error {
	result, err := engine.config.Store.ClaimFire(ctx, claim, run.now)
	if err != nil {
		return &stepError{step: "claim", err: err}
	}
	if !result.Won() {
		return nil
	}
	if err := engine.finishSkip(ctx, result.Fire, reminders.ReasonStale, counts); err != nil {
		return err
	}
	engine.config.Logger.Info("reminders period stale",
		"step", "stale", "app", run.appID, "type", typeID, "slot_at", claim.SlotAt.UTC().Format(time.RFC3339))
	return nil
}

func (engine *Engine) complete(ctx context.Context, fire reminders.Fire, completion reminders.FireCompletion) error {
	completion.ID = fire.ID
	completion.ClaimedAt = fire.ClaimedAt
	if _, err := engine.config.Store.CompleteFire(ctx, completion, engine.config.Now().UTC()); err != nil {
		return &stepError{step: "complete", err: err}
	}
	return nil
}

func (engine *Engine) finishSkip(ctx context.Context, fire reminders.Fire, reason reminders.Reason, counts *TickCounts) error {
	if err := engine.complete(ctx, fire, reminders.FireCompletion{
		Status: reminders.StatusSkipped, Outcome: reminders.OutcomeSkipped, Reason: reason,
	}); err != nil {
		return err
	}
	counts.Skipped++
	return nil
}

// skipRow claims the period and completes it skipped with reason at once.
func (engine *Engine) skipRow(ctx context.Context, run *appRun, cand candidate, reason reminders.Reason, counts *TickCounts) error {
	claimed, ok, err := engine.claim(ctx, run, cand)
	if err != nil || !ok {
		return err
	}
	return engine.finishSkip(ctx, claimed.Fire, reason, counts)
}
