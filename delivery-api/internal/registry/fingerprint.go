package registry

import (
	"cmp"
	"context"
	"slices"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/urlfingerprint"
)

// SharedURLEntry is one non-registry destination's URL digest, for the "shared with" lookup. ID only orders
// entries that share a name; it is never serialized. Source SharedSourceDestination is reserved for registry
// rows (the list builds those itself); a source emits SharedSourcePersonal.
type SharedURLEntry struct {
	Digest  urlfingerprint.Digest
	Name    string
	Source  string
	Enabled bool
	ID      int64
}

// SharedURLSource lists the digests of the destinations outside the registry (personal destinations).
type SharedURLSource interface {
	SharedURLEntries(ctx context.Context) ([]SharedURLEntry, error)
}

// WithURLFingerprintKey sets the key behind fingerprints. Without it every fingerprint is null, no URL
// suggestions are offered, and nothing is shared (fail closed).
func WithURLFingerprintKey(key urlfingerprint.Key) Option {
	return func(service *Service) { service.fingerprintKey = &key }
}

// WithSharedURLSource sets where the admin list finds destinations outside the registry. Without it the
// list's shared_with is null on every row.
func WithSharedURLSource(source SharedURLSource) Option {
	return func(service *Service) { service.sharedSource = source }
}

// secretsDigest returns the digest of the URL held in secrets for destinationType. It reports false when no
// key is configured, the type has no URL, or the URL is empty. The plaintext is not retained.
func (service *Service) secretsDigest(destinationType string, secrets map[string]string) (urlfingerprint.Digest, bool) {
	if service.fingerprintKey == nil {
		return urlfingerprint.Digest{}, false
	}
	urlKey := URLSecretKey(destinationType)
	if urlKey == "" || secrets[urlKey] == "" {
		return urlfingerprint.Digest{}, false
	}
	return service.fingerprintKey.Digest(secrets[urlKey]), true
}

// fingerprintString returns the display form of digest, or nil when there is none.
func fingerprintString(digest *urlfingerprint.Digest) *string {
	if digest == nil {
		return nil
	}
	display := digest.Display()
	return &display
}

// fillSharedWith sets SharedWith on every view whose digest is non-nil: the other members of its digest
// group, destinations by name first, then personal entries by label and id. views and digests are parallel.
func fillSharedWith(views []AdminDestinationView, digests []*urlfingerprint.Digest, external []SharedURLEntry) {
	groups := map[urlfingerprint.Digest][]SharedURLEntry{}
	for index, digest := range digests {
		if digest == nil {
			continue
		}
		groups[*digest] = append(groups[*digest], SharedURLEntry{
			Digest: *digest, Name: views[index].Name, Source: SharedSourceDestination,
			Enabled: views[index].Enabled, ID: views[index].ID,
		})
	}
	for _, entry := range external {
		groups[entry.Digest] = append(groups[entry.Digest], entry)
	}
	for _, members := range groups {
		slices.SortFunc(members, compareMembers)
	}
	for index, digest := range digests {
		if digest == nil {
			continue
		}
		shared := []SharedDestination{}
		for _, member := range groups[*digest] {
			if member.Source == SharedSourceDestination && member.ID == views[index].ID {
				continue
			}
			shared = append(shared, SharedDestination{
				Name: member.Name, Source: member.Source, Enabled: member.Enabled,
			})
		}
		views[index].SharedWith = shared
	}
}

// compareMembers orders destinations before personal entries, then by name, then id.
func compareMembers(left, right SharedURLEntry) int {
	if byRank := cmp.Compare(sourceRank(left.Source), sourceRank(right.Source)); byRank != 0 {
		return byRank
	}
	if byName := cmp.Compare(left.Name, right.Name); byName != 0 {
		return byName
	}
	return cmp.Compare(left.ID, right.ID)
}

// sourceRank sorts registry destinations ahead of everything else.
func sourceRank(source string) int {
	if source == SharedSourceDestination {
		return 0
	}
	return 1
}
