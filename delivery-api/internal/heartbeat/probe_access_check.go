package heartbeat

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// accessHost is the Cloudflare Access sign-in domain; a team's login page is a subdomain.
	accessHost = "cloudflareaccess.com"

	// Outcome classes logged by the Access test request. Never the URL or the error text.
	accessOutcomeGated      = "gated"
	accessOutcomeClear      = "clear"
	accessOutcomeNetworkErr = "network_error"
)

// refuseAccessGatedURL makes one unauthenticated test GET to rawURL and refuses (400
// MessageExternalAccessGated) when the response is Cloudflare Access's: a 403, or a 3xx whose
// Location host is cloudflareaccess.com or a subdomain of it. It ignores the check's
// expected_statuses on purpose: an Access 403 or redirect comes from Cloudflare's edge, so counting
// it "up" would only prove the edge answered. Anything else, including a transport error, an SSRF
// block, a TLS error, a timeout or an unparseable Location, returns nil (this only detects
// Access-style rejection, not health). It fails closed with MessageExternalProbeUnavailable when no
// probe client is configured. It writes nothing; callers run it outside any store transaction.
//
// The request mirrors runProbe's setup (GET under the check's timeout, the probe User-Agent) but
// carries no Access credential and no Authorization header, and the guarded client never follows
// redirects, so the Location header is read straight from the first response.
func (service *Service) refuseAccessGatedURL(ctx context.Context, rawURL string, timeoutSeconds int, logAttrs ...any) error {
	if service.probeClient == nil {
		return &ValidationError{Message: MessageExternalProbeUnavailable}
	}
	started := service.now()
	outcome := accessOutcomeClear
	gated := service.requestIsAccessGated(ctx, rawURL, timeoutSeconds, &outcome)
	attrs := append([]any{"outcome", outcome, "duration_ms", service.now().Sub(started).Milliseconds()}, logAttrs...)
	service.logger.Info("heartbeat external opt-in access test", attrs...)
	if gated {
		return &ValidationError{Message: MessageExternalAccessGated}
	}
	return nil
}

// requestIsAccessGated runs the test GET and reports whether the response is an Access refusal.
// It records the outcome class in outcome.
func (service *Service) requestIsAccessGated(ctx context.Context, rawURL string, timeoutSeconds int, outcome *string) bool {
	requestCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSeconds)*time.Second)
	defer cancel()

	request, buildErr := http.NewRequestWithContext(requestCtx, http.MethodGet, rawURL, nil)
	if buildErr != nil {
		*outcome = accessOutcomeNetworkErr
		return false
	}
	request.Header.Set("User-Agent", probeUserAgent)

	response, requestErr := service.probeClient.Do(request)
	if requestErr != nil {
		*outcome = accessOutcomeNetworkErr
		return false
	}
	// The body is closed without being read.
	_ = response.Body.Close()

	if response.StatusCode == http.StatusForbidden || isAccessRedirect(response) {
		*outcome = accessOutcomeGated
		return true
	}
	return false
}

// isAccessRedirect reports whether response is a 3xx whose Location host is on the Access domain.
func isAccessRedirect(response *http.Response) bool {
	if response.StatusCode < 300 || response.StatusCode > 399 {
		return false
	}
	location, parseErr := url.Parse(response.Header.Get("Location"))
	if parseErr != nil {
		return false
	}
	host := NormalizeHostname(location.Hostname())
	return host == accessHost || strings.HasSuffix(host, "."+accessHost)
}

// holdsAccessTokenAfter reports whether a check holds an Access token once the action applies. An
// unknown action fails closed to true.
func holdsAccessTokenAfter(stored bool, action AccessTokenAction) bool {
	switch action {
	case AccessTokenReplace:
		return true
	case AccessTokenClear:
		return false
	case AccessTokenUnchanged:
		return stored
	default:
		return true
	}
}

// checkExternalOptIn runs the Access test request a patch needs, before the store transaction. It is
// a no-op unless the patch turns external on or changes the URL of an already-external check. It
// never fails open: a Get error is returned unchanged, and a request that is due runs only after
// the merged probe config passes ValidateProbeConfig.
func (service *Service) checkExternalOptIn(ctx context.Context, id int64, patch CheckPatch) error {
	probePatch := patch.Probe
	if probePatch == nil {
		return nil
	}
	if probePatch.External == nil && probePatch.URL == nil {
		return nil
	}
	if probePatch.External != nil && !*probePatch.External {
		return nil
	}
	stored, getErr := service.store.Get(ctx, id)
	if getErr != nil {
		return getErr
	}
	if stored.Probe == nil {
		return nil
	}
	merged := mergeProbeConfig(stored.Probe.Config, probePatch)
	if !merged.External {
		return nil
	}
	turnsOn := probePatch.External != nil && *probePatch.External && !stored.Probe.Config.External
	changesURL := probePatch.URL != nil && stored.Probe.Config.External
	if !turnsOn && !changesURL {
		return nil
	}
	if holdsAccessTokenAfter(stored.Probe.HasAccessToken, patch.AccessToken.Action) {
		// The store returns the exclusivity error; no request is made for an opt-in it will refuse.
		return nil
	}
	if validateErr := ValidateProbeConfig(merged); validateErr != nil {
		return validateErr
	}
	if service.carvesOutAccessRefusal(ctx, merged.URL, "check_id", id) {
		return nil
	}
	return service.refuseAccessGatedURL(ctx, merged.URL, merged.TimeoutSeconds, "check_id", id)
}
