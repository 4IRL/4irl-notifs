package engine

import (
	"context"
	"slices"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// destination_unavailable causes (the `cause` log field).
const (
	causeNoPersonalID        = "no_personal_id"
	causePersonalUnavailable = "personal_unavailable"
	causeUnknownRouting      = "unknown_routing"
)

// destUnavailKey is one F12 dedup entry: the log line is emitted once per
// (app, period key, cause) per process.
type destUnavailKey struct {
	app, periodKey, cause string
}

// routedEnvelope applies the candidate's effective routing to a person envelope
// (F3): personal and both carry the personal destination id; a both routing with
// no id and every other routing is the plain ntfy envelope.
func routedEnvelope(envelope message.Envelope, cand candidate) message.Envelope {
	routing, personalIDs := EffectiveRouting(cand.pref, cand.typ)
	envelope.ToRecipientVia = message.RecipientViaNtfy
	envelope.ToPersonalDestinationIDs = nil
	if len(personalIDs) == 0 {
		return envelope
	}
	switch routing {
	case reminders.CatalogRoutingPersonal:
		envelope.ToRecipientVia = message.RecipientViaPersonal
		envelope.ToPersonalDestinationIDs = slices.Clone(personalIDs)
	case reminders.CatalogRoutingBoth:
		envelope.ToRecipientVia = message.RecipientViaBoth
		envelope.ToPersonalDestinationIDs = slices.Clone(personalIDs)
	}
	return envelope
}

// ntfyOnly is the fallback envelope: via ntfy with the personal ids cleared
// (ValidateRecipientRouting refuses ids with via ntfy).
func ntfyOnly(envelope message.Envelope) message.Envelope {
	envelope.ToRecipientVia = message.RecipientViaNtfy
	envelope.ToPersonalDestinationIDs = nil
	return envelope
}

// earlyRoutingCause says why a candidate can never be sent and is decided
// before the cap check (F3, F5): personal with no id, or an unrecognised
// routing. "" means the candidate goes on to sendCandidate.
func earlyRoutingCause(cand candidate) string {
	routing, personalIDs := EffectiveRouting(cand.pref, cand.typ)
	switch routing {
	case reminders.CatalogRoutingNtfy, reminders.CatalogRoutingBoth:
		return ""
	case reminders.CatalogRoutingPersonal:
		if len(personalIDs) == 0 {
			return causeNoPersonalID
		}
		return ""
	default:
		return causeUnknownRouting
	}
}

// routingRefusal writes the early destination_unavailable row (no Submit, no
// attempt, no send slot) and returns true when the candidate was decided here.
func (engine *Engine) routingRefusal(ctx context.Context, run *appRun, cand candidate, counts *TickCounts) (bool, error) {
	cause := earlyRoutingCause(cand)
	if cause == "" {
		return false, nil
	}
	engine.logDestinationUnavailable(run, cand, cause)
	return true, engine.failRow(ctx, run, cand, reminders.ReasonDestinationUnavailable, counts)
}

// logDestinationUnavailable logs step=destination_unavailable once per (app,
// period key, cause) per process (F12); the row itself is still rewritten.
func (engine *Engine) logDestinationUnavailable(run *appRun, cand candidate, cause string) {
	key := destUnavailKey{app: run.appID, periodKey: cand.periodKey, cause: cause}
	if _, logged := engine.destUnavailLogged[key]; logged {
		return
	}
	engine.destUnavailLogged[key] = cand.slot.At
	attrs := []any{
		"step", "destination_unavailable", "app", run.appID, "type", cand.typ.ID,
		"group", cand.group.Key, "item", cand.itemKey,
		"target_kind", string(cand.target().Kind), "target", cand.target().Ref,
		"slot_at", cand.slot.At.UTC().Format(time.RFC3339), "cause", cause,
	}
	if cand.target().Kind == reminders.TargetPerson {
		attrs = append(attrs, "person", cand.personHash)
	}
	engine.config.Logger.Warn("reminders destination unavailable", attrs...)
}
