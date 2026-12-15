package heartbeat

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeAccessHostStore records calls and returns scripted errors.
type fakeAccessHostStore struct {
	mutex sync.Mutex

	hosts     []string
	external  []ExternalCheckRef
	addErr    error
	listErr   error
	extErr    error
	removeErr error
	calls     []string
}

func (store *fakeAccessHostStore) record(call string) {
	store.mutex.Lock()
	defer store.mutex.Unlock()
	store.calls = append(store.calls, call)
}

func (store *fakeAccessHostStore) ListAccessHosts(_ context.Context) ([]string, error) {
	store.record("list")
	if store.listErr != nil {
		return nil, store.listErr
	}
	return append([]string{}, store.hosts...), nil
}

func (store *fakeAccessHostStore) AddAccessHost(_ context.Context, host string, _ time.Time) error {
	store.record("add:" + host)
	if store.addErr != nil {
		return store.addErr
	}
	store.hosts = append(store.hosts, host)
	return nil
}

func (store *fakeAccessHostStore) RemoveAccessHost(_ context.Context, host string) (bool, error) {
	store.record("remove:" + host)
	if store.removeErr != nil {
		return false, store.removeErr
	}
	for index, existing := range store.hosts {
		if existing == host {
			store.hosts = append(store.hosts[:index], store.hosts[index+1:]...)
			return true, nil
		}
	}
	return false, nil
}

func (store *fakeAccessHostStore) ListExternalChecks(_ context.Context) ([]ExternalCheckRef, error) {
	store.record("external")
	return store.external, store.extErr
}

func newHostsService(hosts AccessHostStore, client *http.Client, store Store, logger *slog.Logger) *Service {
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return NewService(ServiceConfig{
		Store:       store,
		Messages:    &fakeMessages{},
		Logger:      logger,
		ProbeClient: client,
		Apps:        &fakeApps{known: true},
		AccessHosts: hosts,
	})
}

func TestRegisterAccessHostNormalisesAndCounts(testInstance *testing.T) {
	hosts := &fakeAccessHostStore{external: []ExternalCheckRef{
		{CheckID: 1, URL: "https://app.example.com/a"},
		{CheckID: 2, URL: "https://APP.example.com./b", Paused: true},
		{CheckID: 3, URL: "https://app.example.com/c", HasAccessToken: true},
		{CheckID: 4, URL: "https://other.example.com/"},
		{CheckID: 5, URL: "https://sub.app.example.com/"},
	}}
	service := newHostsService(hosts, nil, &externalFakeStore{}, nil)
	summary, err := service.RegisterAccessHost(context.Background(), "  App.Example.COM. ")
	if err != nil {
		testInstance.Fatalf("register: %v", err)
	}
	if summary.Host != "app.example.com" || summary.ExternalCheckCount != 3 {
		testInstance.Fatalf("summary = %+v, want app.example.com with 3", summary)
	}
}

func TestRegisterAccessHostInvalidAndDuplicate(testInstance *testing.T) {
	hosts := &fakeAccessHostStore{}
	service := newHostsService(hosts, nil, &externalFakeStore{}, nil)
	cases := map[string]string{
		"":                       MessageAccessHostRequired,
		"https://a.example.com":  MessageAccessHostHostnameOnly,
		"a.example.com/path":     MessageAccessHostPath,
		"*.example.com":          MessageAccessHostWildcard,
		"10.0.0.1":               MessageAccessHostIPAddress,
		"a.example.com:8443":     MessageAccessHostPort,
		"localhost":              MessageAccessHostLocalhost,
		"intranet":               MessageAccessHostSingleLabel,
		"a b.example.com":        MessageAccessHostControlChars,
		"user@a.example.com":     MessageAccessHostUserinfo,
		"a_b.example.com":        MessageAccessHostCharacters,
		".example.com":           MessageAccessHostEmptyLabel,
		"-a.example.com":         MessageAccessHostCharacters,
		"a..example.com":         MessageAccessHostEmptyLabel,
		"a.localhost":            MessageAccessHostLocalhost,
		"a.example.com/?x":       MessageAccessHostPath,
		"[::1]":                  MessageAccessHostIPAddress,
		"example.com#frag":       MessageAccessHostPath,
		"1.2.3":                  MessageAccessHostIPAddress,
		"a.example.com\x00":      MessageAccessHostControlChars,
		"user:pw@a.example.com":  MessageAccessHostUserinfo,
		"ftp://a.example.com/x":  MessageAccessHostHostnameOnly,
		"a.example.com.:443":     MessageAccessHostPort,
		"0x7f.1":                 MessageAccessHostIPAddress,
		"a.example.com.example*": MessageAccessHostWildcard,
	}
	for input, want := range cases {
		_, err := service.RegisterAccessHost(context.Background(), input)
		requireValidationMessage(testInstance, err, want)
	}
	if len(hosts.calls) != 0 {
		testInstance.Fatalf("store called for invalid input: %v", hosts.calls)
	}
	hosts.addErr = ErrAccessHostExists
	_, err := service.RegisterAccessHost(context.Background(), "a.example.com")
	if !errors.Is(err, ErrAccessHostExists) {
		testInstance.Fatalf("duplicate err = %v", err)
	}
}

func TestListAccessHostsCountsManyAndSorts(testInstance *testing.T) {
	refs := make([]ExternalCheckRef, 0, 14)
	for index := 0; index < 13; index++ {
		refs = append(refs, ExternalCheckRef{CheckID: int64(index), URL: "https://b.example.com/x", Paused: index%2 == 0})
	}
	refs = append(refs, ExternalCheckRef{CheckID: 99, URL: "https://c.example.com:8443/"})
	hosts := &fakeAccessHostStore{hosts: []string{"b.example.com", "a.example.com"}, external: refs}
	service := newHostsService(hosts, nil, &externalFakeStore{}, nil)
	summaries, err := service.ListAccessHosts(context.Background())
	if err != nil {
		testInstance.Fatalf("list: %v", err)
	}
	if len(summaries) != 2 || summaries[0].Host != "a.example.com" || summaries[0].ExternalCheckCount != 0 ||
		summaries[1].Host != "b.example.com" || summaries[1].ExternalCheckCount != 13 {
		testInstance.Fatalf("summaries = %+v", summaries)
	}
	empty := newHostsService(&fakeAccessHostStore{}, nil, &externalFakeStore{}, nil)
	none, noneErr := empty.ListAccessHosts(context.Background())
	if noneErr != nil || none == nil || len(none) != 0 {
		testInstance.Fatalf("empty list = %#v, %v; want non-nil empty", none, noneErr)
	}
}

func TestRemoveAccessHostVariantsAndMissing(testInstance *testing.T) {
	ref := ExternalCheckRef{CheckID: 1, URL: "https://app.example.com/", Paused: true}
	for _, variant := range []string{"app.example.com", "APP.Example.com", "app.example.com."} {
		hosts := &fakeAccessHostStore{hosts: []string{"app.example.com"}, external: []ExternalCheckRef{ref}}
		service := newHostsService(hosts, nil, &externalFakeStore{}, nil)
		affected, err := service.RemoveAccessHost(context.Background(), variant)
		if err != nil || affected != 1 {
			testInstance.Fatalf("remove %q = %d, %v; want 1", variant, affected, err)
		}
		if hosts.calls[0] != "remove:app.example.com" {
			testInstance.Fatalf("remove %q hit %q", variant, hosts.calls[0])
		}
	}
	service := newHostsService(&fakeAccessHostStore{}, nil, &externalFakeStore{}, nil)
	for _, input := range []string{"not a host", "absent.example.com"} {
		if _, err := service.RemoveAccessHost(context.Background(), input); !errors.Is(err, ErrAccessHostNotFound) {
			testInstance.Fatalf("remove %q err = %v", input, err)
		}
	}
}

func TestAccessHostMethodsNilStore(testInstance *testing.T) {
	service := newHostsService(nil, nil, &externalFakeStore{}, nil)
	ctx := context.Background()
	if _, err := service.RegisterAccessHost(ctx, "a.example.com"); !errors.Is(err, ErrAccessHostsUnavailable) {
		testInstance.Fatalf("register err = %v", err)
	}
	if _, err := service.ListAccessHosts(ctx); !errors.Is(err, ErrAccessHostsUnavailable) {
		testInstance.Fatalf("list err = %v", err)
	}
	if _, err := service.RemoveAccessHost(ctx, "a.example.com"); !errors.Is(err, ErrAccessHostsUnavailable) {
		testInstance.Fatalf("remove err = %v", err)
	}
	set, err := service.AccessHostSet(ctx)
	if err != nil || len(set) != 0 {
		testInstance.Fatalf("set = %v, %v; want empty nil", set, err)
	}
}

func TestAccessHostServiceErrorPaths(testInstance *testing.T) {
	sentinel := errors.New("store down")
	ctx := context.Background()
	cases := map[string]struct {
		store *fakeAccessHostStore
		call  func(service *Service) error
	}{
		"register add": {
			store: &fakeAccessHostStore{addErr: sentinel},
			call: func(service *Service) error {
				_, err := service.RegisterAccessHost(ctx, "a.example.com")
				return err
			},
		},
		"list hosts": {
			store: &fakeAccessHostStore{listErr: sentinel},
			call: func(service *Service) error {
				_, err := service.ListAccessHosts(ctx)
				return err
			},
		},
		"list external": {
			store: &fakeAccessHostStore{hosts: []string{"a.example.com"}, extErr: sentinel},
			call: func(service *Service) error {
				_, err := service.ListAccessHosts(ctx)
				return err
			},
		},
		"remove": {
			store: &fakeAccessHostStore{hosts: []string{"a.example.com"}, removeErr: sentinel},
			call: func(service *Service) error {
				_, err := service.RemoveAccessHost(ctx, "a.example.com")
				return err
			},
		},
		"remove count": {
			store: &fakeAccessHostStore{hosts: []string{"a.example.com"}, extErr: sentinel},
			call: func(service *Service) error {
				_, err := service.RemoveAccessHost(ctx, "a.example.com")
				return err
			},
		},
		"allowlist set": {
			store: &fakeAccessHostStore{listErr: sentinel},
			call: func(service *Service) error {
				_, err := service.AccessHostSet(ctx)
				return err
			},
		},
	}
	for name, testCase := range cases {
		service := newHostsService(testCase.store, nil, &externalFakeStore{}, nil)
		if err := testCase.call(service); !errors.Is(err, sentinel) {
			testInstance.Errorf("%s: err = %v, want it to wrap the store error", name, err)
		}
	}
}

func TestRegisterAccessHostCountReadFailureStillRegistered(testInstance *testing.T) {
	hosts := &fakeAccessHostStore{extErr: errors.New("count read down")}
	var logs bytes.Buffer
	service := newHostsService(hosts, nil, &externalFakeStore{}, slog.New(slog.NewTextHandler(&logs, nil)))
	summary, err := service.RegisterAccessHost(context.Background(), "a.example.com")
	if err != nil {
		testInstance.Fatalf("register err = %v, want nil (host was added)", err)
	}
	if summary.Host != "a.example.com" || summary.ExternalCheckCount != 0 {
		testInstance.Fatalf("summary = %+v, want a.example.com with 0", summary)
	}
	if len(hosts.hosts) != 1 {
		testInstance.Fatalf("hosts = %v, want the host added", hosts.hosts)
	}
	if !bytes.Contains(logs.Bytes(), []byte("count read failed")) {
		testInstance.Fatalf("count read failure not logged: %s", logs.String())
	}
}

func gatedServerClient(testInstance *testing.T, requests *atomic.Int64) *http.Client {
	testInstance.Helper()
	server := countingServer(testInstance, requests, func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusForbidden)
	})
	guarded := loopbackProbeClient(testInstance, server)
	return &http.Client{
		Transport:     anyHostRewriter{next: guarded.Transport, target: server.Listener.Addr().String()},
		CheckRedirect: guarded.CheckRedirect,
		Timeout:       guarded.Timeout,
	}
}

// anyHostRewriter sends every request, whatever its host, to target.
type anyHostRewriter struct {
	next   http.RoundTripper
	target string
}

func (rewriter anyHostRewriter) RoundTrip(request *http.Request) (*http.Response, error) {
	rewritten := request.Clone(request.Context())
	rewritten.URL.Host = rewriter.target
	return rewriter.next.RoundTrip(rewritten)
}

func TestCreateExternalCarveOut(testInstance *testing.T) {
	var requests atomic.Int64
	client := gatedServerClient(testInstance, &requests)
	hosts := &fakeAccessHostStore{hosts: []string{probeHostname}}
	ctx := context.Background()

	store := &externalFakeStore{}
	service := newHostsService(hosts, client, store, nil)
	if _, err := service.Create(ctx, externalNewCheck(probeBase, []int{200}, true)); err != nil {
		testInstance.Fatalf("registered host create: %v", err)
	}
	if requests.Load() != 0 || store.writes() != 1 {
		testInstance.Fatalf("requests = %d writes = %d, want 0 and 1", requests.Load(), store.writes())
	}

	// A registered host keeps the exclusivity error for external + own token.
	tokenCheck := externalNewCheck(probeBase, []int{200}, true)
	tokenCheck.AccessToken = &AccessToken{ClientID: "id", ClientSecret: "secret"}
	_, tokenErr := service.Create(ctx, tokenCheck)
	requireValidationMessage(testInstance, tokenErr, MessageExternalWithAccessToken)
	if requests.Load() != 0 || store.writes() != 1 {
		testInstance.Fatalf("own-token create changed state: requests = %d writes = %d", requests.Load(), store.writes())
	}
}

func TestCreateExternalUnregisteredStillRefused(testInstance *testing.T) {
	var requests atomic.Int64
	client := gatedServerClient(testInstance, &requests)
	hosts := &fakeAccessHostStore{hosts: []string{"other.example.com"}}
	for _, url := range []string{probeBase, "https://sub." + probeHostname, "https://" + probeHostname + ":8443"} {
		requests.Store(0)
		store := &externalFakeStore{}
		service := newHostsService(hosts, client, store, nil)
		_, err := service.Create(context.Background(), externalNewCheck(url, []int{200}, true))
		if err == nil || requests.Load() != 1 {
			testInstance.Fatalf("url %q err = %v requests = %d", url, err, requests.Load())
		}
	}
	// A parent registered does not cover a subdomain, and a subdomain does not cover its parent.
	for _, registered := range []string{"example.com", "sub." + probeHostname} {
		requests.Store(0)
		service := newHostsService(&fakeAccessHostStore{hosts: []string{registered}}, client, &externalFakeStore{}, nil)
		_, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200}, true))
		requireValidationMessage(testInstance, err, MessageExternalAccessGated)
		if requests.Load() != 1 {
			testInstance.Fatalf("registered %q requests = %d, want 1", registered, requests.Load())
		}
	}
}

func TestCreateAndPatchAllowlistReadErrorKeepsRefusal(testInstance *testing.T) {
	var requests atomic.Int64
	client := gatedServerClient(testInstance, &requests)
	hosts := &fakeAccessHostStore{hosts: []string{probeHostname}, listErr: errors.New("db down")}
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))

	service := newHostsService(hosts, client, &externalFakeStore{}, logger)
	_, err := service.Create(context.Background(), externalNewCheck(probeBase, []int{200}, true))
	requireValidationMessage(testInstance, err, MessageExternalAccessGated)

	patchStore := &externalFakeStore{stored: storedProbeCheck(probeBase, false, false)}
	patchService := newHostsService(hosts, client, patchStore, logger)
	_, patchErr := patchService.Patch(context.Background(), 1, CheckPatch{Probe: &ProbePatch{External: boolPointer(true)}})
	requireValidationMessage(testInstance, patchErr, MessageExternalAccessGated)
	if requests.Load() != 2 {
		testInstance.Fatalf("requests = %d, want 2", requests.Load())
	}
	if bytes.Count(logs.Bytes(), []byte("access host allowlist read failed; keeping refusal")) != 2 ||
		!bytes.Contains(logs.Bytes(), []byte("access_host_lookup")) {
		testInstance.Fatalf("read error not logged: %s", logs.String())
	}
}

func TestPatchExternalCarveOutTransitions(testInstance *testing.T) {
	var requests atomic.Int64
	client := gatedServerClient(testInstance, &requests)
	hosts := &fakeAccessHostStore{hosts: []string{probeHostname}}
	ctx := context.Background()

	onStore := &externalFakeStore{stored: storedProbeCheck("https://unregistered.example.org", false, false)}
	service := newHostsService(hosts, client, onStore, nil)
	// unregistered -> registered while turning external on: no request.
	patch := CheckPatch{Probe: &ProbePatch{External: boolPointer(true), URL: stringPointer(probeBase)}}
	if _, err := service.Patch(ctx, 1, patch); err != nil {
		testInstance.Fatalf("to registered: %v", err)
	}
	if requests.Load() != 0 {
		testInstance.Fatalf("requests = %d, want 0", requests.Load())
	}

	// registered -> unregistered on an external check: request made and refused.
	moveStore := &externalFakeStore{stored: storedProbeCheck(probeBase, true, false)}
	moveService := newHostsService(hosts, client, moveStore, nil)
	_, err := moveService.Patch(ctx, 1, CheckPatch{Probe: &ProbePatch{URL: stringPointer("https://unregistered.example.org")}})
	requireValidationMessage(testInstance, err, MessageExternalAccessGated)
	if requests.Load() != 1 {
		testInstance.Fatalf("requests = %d, want 1", requests.Load())
	}
}

func TestPatchExternalNilProbeClientCarveOut(testInstance *testing.T) {
	hosts := &fakeAccessHostStore{hosts: []string{probeHostname}}
	ctx := context.Background()

	store := &externalFakeStore{stored: storedProbeCheck("https://elsewhere.example.org", false, false)}
	service := newHostsService(hosts, nil, store, nil)
	patch := CheckPatch{Probe: &ProbePatch{External: boolPointer(true), URL: stringPointer(probeBase)}}
	if _, err := service.Patch(ctx, 1, patch); err != nil {
		testInstance.Fatalf("registered host with nil client: %v", err)
	}
	if store.writes() != 1 {
		testInstance.Fatalf("store writes = %d, want 1", store.writes())
	}
	other := CheckPatch{Probe: &ProbePatch{External: boolPointer(true), URL: stringPointer("https://unregistered.example.org")}}
	_, err := service.Patch(ctx, 1, other)
	requireValidationMessage(testInstance, err, MessageExternalProbeUnavailable)
}
