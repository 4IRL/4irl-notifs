package heartbeat

import (
	"context"
	"fmt"
	"sort"
)

// AccessHostSummary is one registered Access host and how many outside-probed checks sit on it.
type AccessHostSummary struct {
	Host               string
	ExternalCheckCount int
}

// RegisterAccessHost normalises and registers a host, returning it with its current check count. An
// invalid host is a *ValidationError; a duplicate is ErrAccessHostExists.
func (service *Service) RegisterAccessHost(ctx context.Context, raw string) (AccessHostSummary, error) {
	if service.accessHosts == nil {
		return AccessHostSummary{}, ErrAccessHostsUnavailable
	}
	host, normalizeErr := NormalizeAccessHost(raw)
	if normalizeErr != nil {
		return AccessHostSummary{}, normalizeErr
	}
	if addErr := service.accessHosts.AddAccessHost(ctx, host, service.now()); addErr != nil {
		return AccessHostSummary{}, addErr
	}
	refs, listErr := service.accessHosts.ListExternalChecks(ctx)
	if listErr != nil {
		// The host is already registered; a 500 here would mislead the operator and make a retry 409.
		service.logger.Error("access host registered; external check count read failed",
			"step", "access_host_register_count", "host", host, "error", listErr)
		return AccessHostSummary{Host: host}, nil
	}
	return AccessHostSummary{Host: host, ExternalCheckCount: countChecksOnHost(host, refs)}, nil
}

// ListAccessHosts returns every registered host sorted by host with its check count, never nil.
func (service *Service) ListAccessHosts(ctx context.Context) ([]AccessHostSummary, error) {
	if service.accessHosts == nil {
		return nil, ErrAccessHostsUnavailable
	}
	hosts, listErr := service.accessHosts.ListAccessHosts(ctx)
	if listErr != nil {
		return nil, fmt.Errorf("list access hosts: %w", listErr)
	}
	refs, refsErr := service.accessHosts.ListExternalChecks(ctx)
	if refsErr != nil {
		return nil, fmt.Errorf("list external checks: %w", refsErr)
	}
	summaries := make([]AccessHostSummary, 0, len(hosts))
	for _, host := range hosts {
		summaries = append(summaries, AccessHostSummary{Host: host, ExternalCheckCount: countChecksOnHost(host, refs)})
	}
	sort.Slice(summaries, func(left, right int) bool { return summaries[left].Host < summaries[right].Host })
	return summaries, nil
}

// RemoveAccessHost unregisters a host and returns how many outside-probed checks (paused included) sat
// on it. An invalid form or an absent host is ErrAccessHostNotFound.
func (service *Service) RemoveAccessHost(ctx context.Context, raw string) (int, error) {
	if service.accessHosts == nil {
		return 0, ErrAccessHostsUnavailable
	}
	host, normalizeErr := NormalizeAccessHost(raw)
	if normalizeErr != nil {
		return 0, ErrAccessHostNotFound
	}
	existed, removeErr := service.accessHosts.RemoveAccessHost(ctx, host)
	if removeErr != nil {
		return 0, removeErr
	}
	if !existed {
		return 0, ErrAccessHostNotFound
	}
	refs, listErr := service.accessHosts.ListExternalChecks(ctx)
	if listErr != nil {
		return 0, fmt.Errorf("list external checks: %w", listErr)
	}
	return countChecksOnHost(host, refs), nil
}

// AccessHostSet returns the registered hosts as the shared match set. A nil store is an empty set.
func (service *Service) AccessHostSet(ctx context.Context) (AccessHostSet, error) {
	if service.accessHosts == nil {
		return NewAccessHostSet(nil), nil
	}
	hosts, listErr := service.accessHosts.ListAccessHosts(ctx)
	if listErr != nil {
		return nil, fmt.Errorf("list access hosts: %w", listErr)
	}
	return NewAccessHostSet(hosts), nil
}

func countChecksOnHost(host string, refs []ExternalCheckRef) int {
	single := NewAccessHostSet([]string{host})
	count := 0
	for _, ref := range refs {
		if single.Matches(ref.URL) {
			count++
		}
	}
	return count
}

// carvesOutAccessRefusal reports whether rawURL is an https URL on a registered Access host, so the
// Access refusal is skipped. It fails closed: no store or a read error returns false.
func (service *Service) carvesOutAccessRefusal(ctx context.Context, rawURL string, logAttrs ...any) bool {
	if service.accessHosts == nil {
		return false
	}
	readCtx, cancel := context.WithTimeout(ctx, AccessHostReadTimeout)
	defer cancel()
	set, setErr := service.AccessHostSet(readCtx)
	if setErr != nil {
		attrs := append([]any{"step", "access_host_lookup", "error", setErr}, logAttrs...)
		service.logger.Error("access host allowlist read failed; keeping refusal", attrs...)
		return false
	}
	if !set.CarvesOut(rawURL) {
		return false
	}
	attrs := append([]any{"outcome", "allowlisted_host"}, logAttrs...)
	service.logger.Info("heartbeat external opt-in access test skipped", attrs...)
	return true
}
