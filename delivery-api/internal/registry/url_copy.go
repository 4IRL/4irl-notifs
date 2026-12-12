package registry

import (
	"context"
	"errors"
	"slices"
	"strings"
)

// copyableURLType reports whether destinationType holds a URL the operator may reuse (discord or webhook).
func copyableURLType(destinationType string) bool {
	return destinationType == TypeDiscord || destinationType == TypeWebhook
}

// URLSuggestions lists the filled destinations of the target's owning app that could fill the waiting
// target: same type, not the target, not waiting. It returns an empty list (never nil, never an error) when
// the target is not waiting, not app-owned, or not a discord or webhook destination. A missing target is
// ErrDestinationNotFound. Only the masked URL is returned.
func (service *Service) URLSuggestions(ctx context.Context, target string) ([]URLSuggestion, error) {
	targetRow, getErr := service.store.GetDestination(ctx, target)
	if getErr != nil {
		return nil, getErr
	}
	suggestions := []URLSuggestion{}
	if !targetRow.Pending() || targetRow.OwnerKind != OwnerApp || targetRow.OwnerAppID == nil ||
		!copyableURLType(targetRow.Type) {
		return suggestions, nil
	}
	ownerAppID := *targetRow.OwnerAppID
	candidates, listErr := service.store.ListDestinationsByOwner(ctx, ownerAppID)
	if listErr != nil {
		return nil, listErr
	}
	urlKey := URLSecretKey(targetRow.Type)
	for _, candidate := range candidates {
		if candidate.Name == target || candidate.Type != targetRow.Type || candidate.Pending() ||
			candidate.OwnerKind != OwnerApp || candidate.OwnerAppID == nil || *candidate.OwnerAppID != ownerAppID {
			continue
		}
		secrets, openErr := service.openSecrets(candidate.Name, candidate.SealedSecrets)
		if openErr != nil {
			service.logger.ErrorContext(ctx, "url suggestion source secrets could not be opened",
				"destination", candidate.Name, "error", openErr)
			continue
		}
		if _, usable := copiedURLSecrets(candidate.Type, secrets); !usable {
			continue
		}
		digest, hasDigest := service.secretsDigest(candidate.Type, secrets)
		if !hasDigest {
			continue
		}
		suggestions = append(suggestions, URLSuggestion{
			Name:        candidate.Name,
			Kind:        candidate.Kind,
			MaskedURL:   MaskSecrets(secrets)[urlKey],
			Enabled:     candidate.Enabled,
			Fingerprint: digest.Display(),
		})
	}
	slices.SortFunc(suggestions, func(left, right URLSuggestion) int { return strings.Compare(left.Name, right.Name) })
	return suggestions, nil
}

// copiedURLSecrets builds the secrets copied from a source: the URL, plus the current signing secret for a
// webhook (never the previous one). It reports false when the source lacks a required value.
func copiedURLSecrets(destinationType string, secrets map[string]string) (map[string]string, bool) {
	switch destinationType {
	case TypeDiscord:
		if secrets["webhook_url"] == "" {
			return nil, false
		}
		return map[string]string{"webhook_url": secrets["webhook_url"]}, true
	case TypeWebhook:
		if secrets["url"] == "" || secrets["signing_secret"] == "" {
			return nil, false
		}
		return map[string]string{"url": secrets["url"], "signing_secret": secrets["signing_secret"]}, true
	default:
		return nil, false
	}
}

// CopyDestinationURL copies the stored URL of source (and, for a webhook, its current signing secret) into
// the waiting target on the server, sealed under the target's own name, so the URL never leaves the hub. It
// fails closed: every unusable source is ErrCopySourceUnavailable and a target that already has a URL is
// ErrDestinationAlreadyFilled; a missing target is ErrDestinationNotFound and wins over a bad source.
func (service *Service) CopyDestinationURL(ctx context.Context, target, source string) (AdminDestinationView, error) {
	if _, targetErr := service.store.GetDestination(ctx, target); targetErr != nil {
		return AdminDestinationView{}, targetErr
	}
	sourceRow, sourceErr := service.store.GetDestination(ctx, source)
	if sourceErr != nil {
		if errors.Is(sourceErr, ErrDestinationNotFound) {
			return AdminDestinationView{}, ErrCopySourceUnavailable
		}
		return AdminDestinationView{}, sourceErr
	}
	if source == target || sourceRow.Pending() || sourceRow.OwnerKind != OwnerApp || sourceRow.OwnerAppID == nil ||
		!copyableURLType(sourceRow.Type) {
		return AdminDestinationView{}, ErrCopySourceUnavailable
	}
	sourceSecrets, openErr := service.openSecrets(sourceRow.Name, sourceRow.SealedSecrets)
	if openErr != nil {
		service.logger.ErrorContext(ctx, "url copy source secrets could not be opened",
			"destination", sourceRow.Name, "error", openErr)
		return AdminDestinationView{}, ErrCopySourceUnavailable
	}
	copied, usable := copiedURLSecrets(sourceRow.Type, sourceSecrets)
	if !usable {
		return AdminDestinationView{}, ErrCopySourceUnavailable
	}
	sourceOwner := *sourceRow.OwnerAppID

	stored, released, updateErr := service.store.UpdateDestination(ctx, target,
		func(locked StoredDestination) (StoredDestination, error) {
			if !locked.Pending() {
				return StoredDestination{}, ErrDestinationAlreadyFilled
			}
			if locked.OwnerKind != OwnerApp || locked.OwnerAppID == nil || *locked.OwnerAppID != sourceOwner ||
				locked.Type != sourceRow.Type {
				return StoredDestination{}, ErrCopySourceUnavailable
			}
			return service.applyDestinationPatch(locked, DestinationPatch{Secrets: copied}, ActorOperator)
		})
	if updateErr != nil {
		return AdminDestinationView{}, updateErr
	}
	service.notifyParkedReleased(released)
	service.logger.InfoContext(ctx, "operator copied destination url",
		"target", target, "source", source, "owner_app_id", sourceOwner, "released", released)
	return service.committedAdminView(ctx, stored), nil
}
