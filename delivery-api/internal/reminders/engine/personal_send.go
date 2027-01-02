package engine

import (
	"context"
	"errors"
	"slices"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/personal"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// errPersonalLookupUnset is the lookup error when Config.Personal is nil: a candidate that names personal
// destinations fails closed rather than sending to ids nobody checked.
var errPersonalLookupUnset = errors.New("reminders engine: personal destination lookup is not configured")

// routedSend is what submitRouted did for one candidate.
type routedSend struct {
	// submitErr is the last Submit result (nil when it went out).
	submitErr error
	// fellBack is true when the send went to ntfy only because no personal destination could be used.
	fellBack bool
	// lookupErr is a failed usable-destination lookup; nothing was submitted after it.
	lookupErr error
	// lostRace is true when a filtered Submit was refused twice; nothing was sent.
	lostRace bool
}

// submitRouted sends one candidate's envelope under its effective routing. For personal and both routing with
// named ids it first asks which are usable and submits exactly those; with none usable it submits the named
// list and lets the message service answer (so a reclaimed fire whose message is already stored is still a
// duplicate). A filtered submit refused with ErrPersonalDestinationUnavailable looks up once more and
// resubmits the new set. A shutdown is visible to the caller through ctx.Err(), checked after this returns.
func (engine *Engine) submitRouted(
	ctx context.Context, run *appRun, cand candidate, envelope message.Envelope, routing string, personalIDs []int64,
) routedSend {
	var result routedSend
	if routing == reminders.CatalogRoutingBoth && len(personalIDs) == 0 {
		// F4: no personal destination to try, so the ntfy-only send is the fallback.
		result.fellBack = true
		engine.logFallback(run, cand, "no personal destination id")
	}
	if len(personalIDs) == 0 || (routing != reminders.CatalogRoutingPersonal && routing != reminders.CatalogRoutingBoth) {
		run.attempts++
		result.submitErr = engine.submit(ctx, envelope)
		return result
	}

	usable, lookupErr := engine.lookupUsable(ctx, run, cand, personalIDs)
	if lookupErr != nil {
		result.lookupErr = lookupErr
		return result
	}
	filtered := len(usable) > 0
	if filtered {
		envelope = engine.withUsable(run, cand, envelope, personalIDs, usable)
	}
	run.attempts++
	result.submitErr = engine.submit(ctx, envelope)
	if ctx.Err() != nil {
		return result
	}

	if filtered && errors.Is(result.submitErr, message.ErrPersonalDestinationUnavailable) {
		// A destination changed between the lookup and the submit: look again once.
		usable, lookupErr = engine.lookupUsable(ctx, run, cand, personalIDs)
		if lookupErr != nil {
			result.lookupErr = lookupErr
			return result
		}
		if len(usable) > 0 {
			envelope = engine.withUsable(run, cand, envelope, personalIDs, usable)
			run.attempts++
			result.submitErr = engine.submit(ctx, envelope)
			if ctx.Err() != nil {
				return result
			}
			if errors.Is(result.submitErr, message.ErrPersonalDestinationUnavailable) {
				result.lostRace = true
				return result
			}
		} else {
			// None usable any more: submit the named list for the existing refusal paths.
			envelope.ToPersonalDestinationIDs = slices.Clone(personalIDs)
			run.attempts++
			result.submitErr = engine.submit(ctx, envelope)
			if ctx.Err() != nil {
				return result
			}
		}
	}

	if routing == reminders.CatalogRoutingBoth && errors.Is(result.submitErr, message.ErrPersonalDestinationUnavailable) {
		result.fellBack = true
		engine.logFallback(run, cand, result.submitErr.Error())
		run.attempts++
		result.submitErr = engine.submit(ctx, ntfyOnly(envelope))
	}
	return result
}

// lookupUsable asks Config.Personal which named ids are usable, under its own SubmitTimeout. A failure is
// logged (unless the loop is shutting down) and returned.
func (engine *Engine) lookupUsable(ctx context.Context, run *appRun, cand candidate, ids []int64) ([]personal.Target, error) {
	var targets []personal.Target
	var lookupErr error
	if engine.config.Personal == nil {
		lookupErr = errPersonalLookupUnset
	} else {
		lookupCtx, cancel := context.WithTimeout(ctx, SubmitTimeout)
		targets, lookupErr = engine.config.Personal.UsableTargets(lookupCtx, run.appID, cand.personHash, ids)
		cancel()
	}
	if lookupErr != nil && ctx.Err() == nil {
		engine.config.Logger.Error("reminders personal destination lookup failed",
			"step", "personal_lookup", "app", run.appID, "type", cand.typ.ID, "error", lookupErr.Error())
	}
	return targets, lookupErr
}

// withUsable narrows the envelope's personal ids to the usable ones and logs one line naming the ids left out.
func (engine *Engine) withUsable(
	run *appRun, cand candidate, envelope message.Envelope, named []int64, usable []personal.Target,
) message.Envelope {
	kept := make([]int64, 0, len(usable))
	for _, target := range usable {
		kept = append(kept, target.ID)
	}
	var dropped []int64
	for _, id := range named {
		if !slices.Contains(kept, id) {
			dropped = append(dropped, id)
		}
	}
	if len(dropped) > 0 {
		engine.config.Logger.Warn("reminders left out unusable personal destinations",
			"step", "personal_dropped", "app", run.appID, "type", cand.typ.ID,
			"person", cand.personHash, "dropped_ids", dropped)
	}
	envelope.ToPersonalDestinationIDs = kept
	return envelope
}
