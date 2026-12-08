package heartbeat

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
)

// probeHostname is the hostname the tests give checks and probeBase is its https URL: the validator
// rejects loopback literals, so the client below redirects the dial to the httptest server while
// keeping the guarded transport.
const (
	probeHostname = "probe.example.com"
	probeBase     = "https://" + probeHostname
)

// hostRewriter sends requests for probeHostname to target (a host:port) and delegates to next;
// any other host (a redirect target, say) is requested as is.
type hostRewriter struct {
	next   http.RoundTripper
	target string
}

func (rewriter hostRewriter) RoundTrip(request *http.Request) (*http.Response, error) {
	if request.URL.Hostname() != probeHostname {
		return rewriter.next.RoundTrip(request)
	}
	rewritten := request.Clone(request.Context())
	rewritten.URL.Host = rewriter.target
	return rewriter.next.RoundTrip(rewritten)
}

// redirectedProbeClient is the real guarded client (loopback allowed, server TLS trusted, no
// redirect following, https only) with the request host rewritten to the httptest server.
func redirectedProbeClient(testInstance *testing.T, server *httptest.Server) *http.Client {
	testInstance.Helper()
	return rewrittenClient(loopbackProbeClient(testInstance, server), server)
}

func rewrittenClient(guarded *http.Client, server *httptest.Server) *http.Client {
	return &http.Client{
		Transport:     hostRewriter{next: guarded.Transport, target: server.Listener.Addr().String()},
		CheckRedirect: guarded.CheckRedirect,
		Timeout:       guarded.Timeout,
	}
}

// externalFakeStore is a Store whose Get returns a configured check and which records whether a
// write ran, so tests can assert the Access test request happens before any store write.
type externalFakeStore struct {
	Store
	mutex sync.Mutex

	stored    StoredCheck
	getErr    error
	getCalls  int
	created   int
	patched   int
	patchSeen []CheckPatch
}

func (store *externalFakeStore) Get(_ context.Context, id int64) (StoredCheck, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	store.getCalls++
	stored := store.stored
	stored.ID = id
	return stored, store.getErr
}

func (store *externalFakeStore) Create(_ context.Context, check NewCheck, _ time.Time) (StoredCheck, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	store.created++
	return StoredCheck{AppID: check.AppID, Name: check.Name}, nil
}

func (store *externalFakeStore) Patch(_ context.Context, id int64, patch CheckPatch, _ time.Time) (StoredCheck, error) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	store.patched++
	store.patchSeen = append(store.patchSeen, patch)
	return StoredCheck{ID: id}, nil
}

func (store *externalFakeStore) writes() int {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	return store.created + store.patched
}

func newExternalService(store Store, client *http.Client) *Service {
	return NewService(ServiceConfig{
		Store:       store,
		Messages:    &fakeMessages{},
		Logger:      slog.New(slog.DiscardHandler),
		ProbeClient: client,
		Apps:        &fakeApps{known: true},
	})
}

// storedProbeCheck is a stored operator probe check at url.
func storedProbeCheck(url string, external bool, hasToken bool) StoredCheck {
	return StoredCheck{
		AppID: "ops",
		Name:  "site",
		Probe: &ProbeState{
			Config: ProbeConfig{
				URL: url, ExpectedStatuses: []int{200}, TimeoutSeconds: 5, IntervalSeconds: 60, External: external,
			},
			HasAccessToken: hasToken,
		},
	}
}

func externalNewCheck(url string, expected []int, external bool) NewCheck {
	return NewCheck{
		AppID: "ops", Name: "site",
		Probe: &ProbeConfig{URL: url, ExpectedStatuses: expected, TimeoutSeconds: 5, IntervalSeconds: 60, External: external},
	}
}

func boolPointer(value bool) *bool { return &value }

func requireValidationMessage(testInstance *testing.T, err error, want string) {
	testInstance.Helper()
	var validationErr *ValidationError
	if !errors.As(err, &validationErr) {
		testInstance.Fatalf("error = %v, want a *ValidationError %q", err, want)
	}
	if validationErr.Message != want {
		testInstance.Fatalf("validation message = %q, want %q", validationErr.Message, want)
	}
}

// countingServer answers every request with handler and counts them.
func countingServer(testInstance *testing.T, requests *atomic.Int64, handler http.HandlerFunc) *httptest.Server {
	testInstance.Helper()
	return newProbeServer(testInstance, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		requests.Add(1)
		handler(writer, request)
	}))
}

func TestCreateExternalRefusesAccessGated403EvenWhenExpected(testInstance *testing.T) {
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusForbidden)
	})
	client := redirectedProbeClient(testInstance, server)

	for _, expected := range [][]int{{200}, {200, 403}} {
		testInstance.Run(fmt.Sprintf("expected %v", expected), func(subTest *testing.T) {
			store := &externalFakeStore{}
			service := newExternalService(store, client)
			_, err := service.Create(context.Background(), externalNewCheck(probeBase, expected, true))
			requireValidationMessage(subTest, err, MessageExternalAccessGated)
			if store.writes() != 0 {
				subTest.Fatalf("store writes = %d, want 0", store.writes())
			}
		})
	}
}

func TestCreateExternalRefusesRedirectToAccessHost(testInstance *testing.T) {
	for _, location := range []string{
		"https://team.cloudflareaccess.com/cdn-cgi/access/login/x",
		"https://TEAM.CloudflareAccess.com/cdn-cgi/access/login/x",
		"https://team.cloudflareaccess.com./cdn-cgi/access/login/x",
		"https://cloudflareaccess.com/login",
	} {
		testInstance.Run(location, func(subTest *testing.T) {
			var requests atomic.Int64
			server := countingServer(subTest, &requests, func(writer http.ResponseWriter, _ *http.Request) {
				writer.Header().Set("Location", location)
				writer.WriteHeader(http.StatusFound)
			})
			store := &externalFakeStore{}
			service := newExternalService(store, redirectedProbeClient(subTest, server))

			_, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200, 302}, true))
			requireValidationMessage(subTest, err, MessageExternalAccessGated)
			if store.writes() != 0 {
				subTest.Fatalf("store writes = %d, want 0", store.writes())
			}
		})
	}
}

func TestCreateExternalSavesNonAccessResponses(testInstance *testing.T) {
	// redirectTarget is a separate server with its own counter: a followed redirect would reach it.
	var targetRequests atomic.Int64
	redirectTarget := countingServer(testInstance, &targetRequests, func(http.ResponseWriter, *http.Request) {})

	cases := map[string]http.HandlerFunc{
		"redirect to a non-Access host": func(writer http.ResponseWriter, _ *http.Request) {
			writer.Header().Set("Location", redirectTarget.URL+"/next")
			writer.WriteHeader(http.StatusFound)
		},
		"relative redirect": func(writer http.ResponseWriter, _ *http.Request) {
			writer.Header().Set("Location", "/login")
			writer.WriteHeader(http.StatusFound)
		},
		"unparseable location": func(writer http.ResponseWriter, _ *http.Request) {
			writer.Header().Set("Location", "http://[::1")
			writer.WriteHeader(http.StatusFound)
		},
		"empty location": func(writer http.ResponseWriter, _ *http.Request) {
			writer.WriteHeader(http.StatusFound)
		},
		"server error": func(writer http.ResponseWriter, _ *http.Request) { writer.WriteHeader(http.StatusInternalServerError) },
		"ok":           func(writer http.ResponseWriter, _ *http.Request) { writer.WriteHeader(http.StatusOK) },
	}
	for label, handler := range cases {
		testInstance.Run(label, func(subTest *testing.T) {
			targetRequests.Store(0)
			var requests atomic.Int64
			server := countingServer(subTest, &requests, handler)
			store := &externalFakeStore{}
			service := newExternalService(store, redirectedProbeClient(subTest, server))

			if _, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200, 302}, true)); err != nil {
				subTest.Fatalf("create error = %v, want saved", err)
			}
			if store.created != 1 {
				subTest.Fatalf("store creates = %d, want 1", store.created)
			}
			if requests.Load() != 1 {
				subTest.Fatalf("test requests = %d, want exactly 1", requests.Load())
			}
			if targetRequests.Load() != 0 {
				subTest.Fatalf("redirect target saw %d requests, want 0 (redirects are never followed)", targetRequests.Load())
			}
		})
	}
}

// stallServer answers every request only when the request context ends or after three seconds.
func stallServer(testInstance *testing.T, requests *atomic.Int64) *httptest.Server {
	testInstance.Helper()
	return countingServer(testInstance, requests, func(_ http.ResponseWriter, request *http.Request) {
		select {
		case <-request.Context().Done():
		case <-time.After(3 * time.Second):
		}
	})
}

// requireBoundedByTimeout fails unless elapsed is about the one second timeout: at least ~1 s (so
// the timeout, not an early failure, ended the call) and well under the 3 s stall.
func requireBoundedByTimeout(testInstance *testing.T, elapsed time.Duration) {
	testInstance.Helper()
	if elapsed < 900*time.Millisecond || elapsed > 2500*time.Millisecond {
		testInstance.Fatalf("test request took %s, want it ended by the 1 s timeout", elapsed)
	}
}

func TestCreateExternalSavesOnConnectionRefusedAndTimeout(testInstance *testing.T) {
	testInstance.Run("connection refused", func(subTest *testing.T) {
		refused := newProbeServer(subTest, http.NotFoundHandler())
		refusedClient := redirectedProbeClient(subTest, refused)
		refused.Close()

		store := &externalFakeStore{}
		service := newExternalService(store, refusedClient)
		if _, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200}, true)); err != nil {
			subTest.Fatalf("create error = %v, want saved", err)
		}
		if store.created != 1 {
			subTest.Fatalf("store creates = %d, want 1", store.created)
		}
	})

	testInstance.Run("timeout", func(subTest *testing.T) {
		var requests atomic.Int64
		stalled := stallServer(subTest, &requests)
		slowCheck := externalNewCheck(probeBase, []int{200}, true)
		slowCheck.Probe.TimeoutSeconds = 1
		store := &externalFakeStore{}
		service := newExternalService(store, redirectedProbeClient(subTest, stalled))

		started := time.Now()
		if _, err := service.Create(context.Background(), slowCheck); err != nil {
			subTest.Fatalf("create error = %v, want saved", err)
		}
		requireBoundedByTimeout(subTest, time.Since(started))
		if store.created != 1 {
			subTest.Fatalf("store creates = %d, want 1", store.created)
		}
	})
}

func TestPatchExternalSavesOnTimeoutUsingTheMergedConfigValue(testInstance *testing.T) {
	var requests atomic.Int64
	stalled := stallServer(testInstance, &requests)
	stored := storedProbeCheck(probeBase, false, false)
	stored.Probe.Config.TimeoutSeconds = 1
	store := &externalFakeStore{stored: stored}
	service := newExternalService(store, redirectedProbeClient(testInstance, stalled))

	started := time.Now()
	if _, err := service.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}}); err != nil {
		testInstance.Fatalf("patch error = %v, want saved", err)
	}
	requireBoundedByTimeout(testInstance, time.Since(started))
	if store.patched != 1 {
		testInstance.Fatalf("store patches = %d, want 1", store.patched)
	}
}

func TestExternalOffMakesNoRequest(testInstance *testing.T) {
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(http.ResponseWriter, *http.Request) {})
	store := &externalFakeStore{stored: storedProbeCheck(probeBase, true, false)}
	service := newExternalService(store, redirectedProbeClient(testInstance, server))

	if _, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200}, false)); err != nil {
		testInstance.Fatalf("create external=false: %v", err)
	}
	if _, err := service.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{External: boolPointer(false)}}); err != nil {
		testInstance.Fatalf("patch external off: %v", err)
	}
	if requests.Load() != 0 {
		testInstance.Fatalf("requests = %d, want 0", requests.Load())
	}
	if store.getCalls != 0 {
		testInstance.Fatalf("store Get calls = %d, want 0 for a patch turning external off", store.getCalls)
	}
}

func TestPatchExternalTriggers(testInstance *testing.T) {
	type triggerCase struct {
		label        string
		stored       StoredCheck
		patch        CheckPatch
		wantRequests int64
		wantPath     string
	}
	cases := []triggerCase{
		{"url change on an external check", storedProbeCheck(probeBase+"/old", true, false),
			CheckPatch{Probe: &ProbePatch{URL: stringPointer(probeBase + "/new")}}, 1, "/new"},
		{"neither url nor external on an external check", storedProbeCheck(probeBase+"/old", true, false),
			CheckPatch{Probe: &ProbePatch{TimeoutSeconds: intPointer(4)}}, 0, ""},
		{"turning external on", storedProbeCheck(probeBase+"/stored", false, false),
			CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}}, 1, "/stored"},
		{"turning external on together with a url change", storedProbeCheck(probeBase+"/old", false, false),
			CheckPatch{Probe: &ProbePatch{External: boolPointer(true), URL: stringPointer(probeBase + "/new")}}, 1, "/new"},
		{"url change on a non-external check", storedProbeCheck(probeBase+"/old", false, false),
			CheckPatch{Probe: &ProbePatch{URL: stringPointer(probeBase + "/new")}}, 0, ""},
		{"re-saving external true on an external check", storedProbeCheck(probeBase+"/old", true, false),
			CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}}, 0, ""},
		{"token held: the store refuses, no request", storedProbeCheck(probeBase+"/old", false, true),
			CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}}, 0, ""},
		{"token cleared in the same patch: request runs", storedProbeCheck(probeBase+"/old", false, true),
			CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}, AccessToken: AccessTokenPatch{Action: AccessTokenClear}}, 1, "/old"},
		{"unknown token action fails closed: no request", storedProbeCheck(probeBase+"/old", false, false),
			CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}, AccessToken: AccessTokenPatch{Action: AccessTokenAction(99)}}, 0, ""},
	}

	for _, testCase := range cases {
		testInstance.Run(testCase.label, func(subTest *testing.T) {
			var requests atomic.Int64
			var lastPath atomic.Value
			lastPath.Store("")
			server := countingServer(subTest, &requests, func(_ http.ResponseWriter, request *http.Request) {
				lastPath.Store(request.URL.Path)
			})
			store := &externalFakeStore{stored: testCase.stored}
			service := newExternalService(store, redirectedProbeClient(subTest, server))

			if _, err := service.Patch(context.Background(), 7, testCase.patch); err != nil {
				subTest.Fatalf("patch error = %v", err)
			}
			if requests.Load() != testCase.wantRequests {
				subTest.Fatalf("requests = %d, want %d", requests.Load(), testCase.wantRequests)
			}
			if testCase.wantPath != "" && lastPath.Load().(string) != testCase.wantPath {
				subTest.Fatalf("requested path %q, want %q", lastPath.Load(), testCase.wantPath)
			}
			if store.patched != 1 {
				subTest.Fatalf("store patches = %d, want 1", store.patched)
			}
		})
	}
}

func TestPatchExternalRefusesAccessGated(testInstance *testing.T) {
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusForbidden)
	})
	client := redirectedProbeClient(testInstance, server)

	for _, expected := range [][]int{{200}, {200, 403}} {
		testInstance.Run(fmt.Sprintf("expected %v", expected), func(subTest *testing.T) {
			stored := storedProbeCheck(probeBase, false, false)
			stored.Probe.Config.ExpectedStatuses = expected
			store := &externalFakeStore{stored: stored}
			service := newExternalService(store, client)

			_, err := service.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}})
			requireValidationMessage(subTest, err, MessageExternalAccessGated)
			if store.patched != 0 {
				subTest.Fatalf("store patches = %d, want 0", store.patched)
			}
		})
	}
}

func TestPatchExternalInvalidMergedConfigMakesNoRequest(testInstance *testing.T) {
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(http.ResponseWriter, *http.Request) {})
	client := redirectedProbeClient(testInstance, server)

	cases := []struct {
		label          string
		storedExternal bool
		probePatch     *ProbePatch
	}{
		{"userinfo url", false, &ProbePatch{External: boolPointer(true), URL: stringPointer("https://user:pw@example.com/x")}},
		{"http url", false, &ProbePatch{External: boolPointer(true), URL: stringPointer("http://example.com/x")}},
		{"timeout too big", false, &ProbePatch{External: boolPointer(true), TimeoutSeconds: intPointer(99)}},
		{"url change on an external check to a non-https url", true, &ProbePatch{URL: stringPointer("http://example.com/x")}},
		{"url change on an external check to a userinfo url", true, &ProbePatch{URL: stringPointer("https://user:pw@example.com/x")}},
	}
	for _, testCase := range cases {
		testInstance.Run(testCase.label, func(subTest *testing.T) {
			store := &externalFakeStore{stored: storedProbeCheck(probeBase, testCase.storedExternal, false)}
			service := newExternalService(store, client)
			_, err := service.Patch(context.Background(), 7, CheckPatch{Probe: testCase.probePatch})
			var validationErr *ValidationError
			if !errors.As(err, &validationErr) {
				subTest.Fatalf("error = %v, want a validation error", err)
			}
			if store.patched != 0 {
				subTest.Fatalf("store patches = %d, want 0", store.patched)
			}
		})
	}
	if requests.Load() != 0 {
		testInstance.Fatalf("requests = %d, want 0", requests.Load())
	}
}

func TestPatchExternalPreReadEdgeCases(testInstance *testing.T) {
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(http.ResponseWriter, *http.Request) {})
	client := redirectedProbeClient(testInstance, server)

	testInstance.Run("nil patch probe skips the pre-read", func(subTest *testing.T) {
		store := &externalFakeStore{stored: storedProbeCheck(probeBase, false, false)}
		service := newExternalService(store, client)
		if _, err := service.Patch(context.Background(), 7, CheckPatch{PeriodSeconds: intPointer(60)}); err != nil {
			subTest.Fatalf("patch: %v", err)
		}
		if store.getCalls != 0 || store.patched != 1 {
			subTest.Fatalf("gets=%d patches=%d, want 0 and 1", store.getCalls, store.patched)
		}
	})

	testInstance.Run("stored push check", func(subTest *testing.T) {
		store := &externalFakeStore{stored: StoredCheck{AppID: "ops", Name: "push"}}
		service := newExternalService(store, client)
		if _, err := service.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}}); err != nil {
			subTest.Fatalf("patch: %v", err)
		}
		if store.patched != 1 {
			subTest.Fatalf("store patches = %d, want 1", store.patched)
		}
	})

	// Get errors are returned unchanged and the store is not called.
	otherErr := errors.New("boom")
	for label, getErr := range map[string]error{"check not found": ErrCheckNotFound, "other error": otherErr} {
		testInstance.Run(label, func(subTest *testing.T) {
			store := &externalFakeStore{stored: storedProbeCheck(probeBase, false, false), getErr: getErr}
			service := newExternalService(store, client)
			_, err := service.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}})
			if !errors.Is(err, getErr) {
				subTest.Fatalf("patch error = %v, want %v returned unchanged", err, getErr)
			}
			if store.patched != 0 {
				subTest.Fatalf("store patches = %d, want 0", store.patched)
			}
		})
	}
	if requests.Load() != 0 {
		testInstance.Fatalf("requests = %d, want 0", requests.Load())
	}
}

func TestExternalTestRequestIsUnauthenticatedAndRunsBeforeStoreWrite(testInstance *testing.T) {
	store := &externalFakeStore{}
	var headers http.Header
	var writesAtRequest int
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(_ http.ResponseWriter, request *http.Request) {
		headers = request.Header.Clone()
		writesAtRequest = store.writes()
	})
	service := newExternalService(store, redirectedProbeClient(testInstance, server))

	if _, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200}, true)); err != nil {
		testInstance.Fatalf("create: %v", err)
	}
	for _, header := range []string{"Cf-Access-Client-Id", "Cf-Access-Client-Secret", "Authorization"} {
		if headers.Get(header) != "" {
			testInstance.Fatalf("test request carried %s", header)
		}
	}
	if headers.Get("User-Agent") != probeUserAgent {
		testInstance.Fatalf("User-Agent = %q, want %q", headers.Get("User-Agent"), probeUserAgent)
	}
	if writesAtRequest != 0 || store.created != 1 {
		testInstance.Fatalf("store writes at request time = %d (created %d), want the request before the write", writesAtRequest, store.created)
	}
}

func TestPatchExternalTestRequestRunsBeforeStoreWrite(testInstance *testing.T) {
	store := &externalFakeStore{stored: storedProbeCheck(probeBase, false, false)}
	var writesAtRequest int
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(http.ResponseWriter, *http.Request) {
		writesAtRequest = store.writes()
	})
	service := newExternalService(store, redirectedProbeClient(testInstance, server))

	if _, err := service.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}}); err != nil {
		testInstance.Fatalf("patch: %v", err)
	}
	if requests.Load() != 1 || writesAtRequest != 0 || store.patched != 1 {
		testInstance.Fatalf("requests=%d writes at request time=%d patches=%d, want 1, 0 and 1",
			requests.Load(), writesAtRequest, store.patched)
	}
}

func TestExternalWithNilProbeClientIsRefused(testInstance *testing.T) {
	store := &externalFakeStore{stored: storedProbeCheck("https://example.com/x", false, false)}
	service := newExternalService(store, nil)

	_, err := service.Create(context.Background(), externalNewCheck("https://example.com/x", []int{200}, true))
	requireValidationMessage(testInstance, err, MessageExternalProbeUnavailable)
	_, err = service.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}})
	requireValidationMessage(testInstance, err, MessageExternalProbeUnavailable)
	// A URL change on an already-external check is an opt-in re-test and is refused too.
	externalStore := &externalFakeStore{stored: storedProbeCheck("https://example.com/x", true, false)}
	externalService := newExternalService(externalStore, nil)
	_, err = externalService.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{URL: stringPointer("https://example.com/y")}})
	requireValidationMessage(testInstance, err, MessageExternalProbeUnavailable)
	if store.writes() != 0 || externalStore.writes() != 0 {
		testInstance.Fatalf("store writes = %d and %d, want 0", store.writes(), externalStore.writes())
	}

	// external unset or turned off is unaffected by a nil client.
	if _, err = service.Create(context.Background(), externalNewCheck("https://example.com/x", []int{200}, false)); err != nil {
		testInstance.Fatalf("create without external: %v", err)
	}
	if _, err = service.Patch(context.Background(), 7, CheckPatch{Probe: &ProbePatch{External: boolPointer(false)}}); err != nil {
		testInstance.Fatalf("patch external off: %v", err)
	}
}

func TestExternalSSRFBlockedTargetIsSavedAsNetworkFailure(testInstance *testing.T) {
	var requests atomic.Int64
	server := countingServer(testInstance, &requests, func(http.ResponseWriter, *http.Request) {})
	// Default policy: loopback is refused by the SSRF guard, so the dial fails.
	store := &externalFakeStore{}
	service := newExternalService(store, rewrittenClient(transport.New(transport.Config{}), server))

	if _, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200}, true)); err != nil {
		testInstance.Fatalf("create: %v", err)
	}
	if store.created != 1 {
		testInstance.Fatalf("store creates = %d, want 1", store.created)
	}
	if requests.Load() != 0 {
		testInstance.Fatalf("server saw %d requests through the default SSRF policy, want 0", requests.Load())
	}
}
