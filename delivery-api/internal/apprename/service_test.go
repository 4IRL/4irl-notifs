package apprename

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"reflect"
	"strings"
	"testing"
	"time"
)

type recorder struct {
	calls        []string
	rows         map[string]bool // directory rows present
	preflight    StoreResult
	renameResult StoreResult
	recount      Moved
	errs         map[string]error // call name -> one-shot error
	ctxHasDeadl  map[string]bool
	blockRename  bool
	// cancelInPreflight cancels the caller's context from inside the preflight call.
	cancelInPreflight context.CancelFunc
	cancelledCalls    []string
}

func newRecorder() *recorder {
	return &recorder{
		rows:         map[string]bool{"old_app": true},
		renameResult: StoreResult{Moved: Moved{Bindings: 1, Keys: 2}},
		errs:         map[string]error{},
		ctxHasDeadl:  map[string]bool{},
	}
}

// observe records, per call, whether the context carried a deadline and was already cancelled.
func (rec *recorder) observe(name string, ctx context.Context) {
	_, has := ctx.Deadline()
	rec.ctxHasDeadl[name] = has
	if ctx.Err() != nil {
		rec.cancelledCalls = append(rec.cancelledCalls, name)
	}
}

func (rec *recorder) take(name string) error {
	rec.calls = append(rec.calls, name)
	takeErr := rec.errs[name]
	delete(rec.errs, name)
	return takeErr
}

func (rec *recorder) Rename(ctx context.Context, from, to string, dryRun bool) (StoreResult, error) {
	name := "rename"
	if dryRun {
		name = "preflight"
	}
	rec.observe(name, ctx)
	if dryRun && rec.cancelInPreflight != nil {
		rec.cancelInPreflight()
	}
	if rec.blockRename && !dryRun {
		rec.calls = append(rec.calls, name)
		<-ctx.Done()
		return StoreResult{}, ctx.Err()
	}
	if takeErr := rec.take(name); takeErr != nil {
		return StoreResult{}, takeErr
	}
	if dryRun {
		return rec.preflight, nil
	}
	return rec.renameResult, nil
}

func (rec *recorder) CountOldRows(ctx context.Context, from string) (Moved, error) {
	rec.observe("recount", ctx)
	if takeErr := rec.take("recount"); takeErr != nil {
		return Moved{}, takeErr
	}
	return rec.recount, nil
}

func (rec *recorder) LookupApp(ctx context.Context, appID string) (string, *string, bool, error) {
	which := "old"
	key := "old_app"
	if appID == "new_app" {
		which, key = "new", "new_app"
	}
	rec.observe("lookup:"+which, ctx)
	if takeErr := rec.take("lookup:" + which); takeErr != nil {
		return "", nil, false, takeErr
	}
	desc := "desc"
	return "Display", &desc, rec.rows[key], nil
}

func (rec *recorder) CreateAppWithDescription(ctx context.Context, appID, displayName string, description *string) error {
	rec.observe("create:new", ctx)
	if takeErr := rec.take("create:new"); takeErr != nil {
		return takeErr
	}
	if displayName != "Display" || description == nil || *description != "desc" {
		return errors.New("wrong copy")
	}
	rec.rows[appID] = true
	return nil
}

func (rec *recorder) DeleteApp(ctx context.Context, appID string) error {
	which := "old"
	if appID == "new_app" {
		which = "new"
	}
	rec.observe("delete:"+which, ctx)
	return rec.take("delete:" + which)
}

func (rec *recorder) service(logs *bytes.Buffer) *Service {
	var logger *slog.Logger
	if logs != nil {
		logger = slog.New(slog.NewTextHandler(logs, nil))
	}
	return NewService(ServiceConfig{Store: rec, Directory: rec, Logger: logger})
}

var request = Request{AppID: "old_app", NewAppID: "new_app"}

func assertCalls(testInstance *testing.T, rec *recorder, want ...string) {
	testInstance.Helper()
	if !reflect.DeepEqual(rec.calls, want) {
		testInstance.Fatalf("calls = %v, want %v", rec.calls, want)
	}
}

func TestRenameHappyPath(testInstance *testing.T) {
	rec := newRecorder()
	result, renameErr := rec.service(nil).Rename(context.Background(), request)
	if renameErr != nil {
		testInstance.Fatal(renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new", "rename", "delete:old", "recount")
	if result.Outcome != OutcomeRenamed || !result.Directory.Created || !result.Directory.Deleted || result.Moved.Keys != 2 {
		testInstance.Fatalf("unexpected result %+v", result)
	}
	if !rec.ctxHasDeadl["rename"] || !rec.ctxHasDeadl["preflight"] {
		testInstance.Fatal("store calls must run under the phase deadline")
	}
}

func TestRenameLogsStartPhasesAndEnd(testInstance *testing.T) {
	var logs bytes.Buffer
	rec := newRecorder()
	if _, renameErr := rec.service(&logs).Rename(context.Background(), request); renameErr != nil {
		testInstance.Fatal(renameErr)
	}
	for _, want := range []string{
		"app rename start", "app rename end", "outcome=renamed", "rc=ok", "duration=",
		"phase=preflight", "phase=directory_lookup", "phase=directory_create", "phase=rename_tx",
		"phase=directory_delete", "phase=recount", "from=old_app", "to=new_app",
	} {
		if !strings.Contains(logs.String(), want) {
			testInstance.Fatalf("log missing %q: %s", want, logs.String())
		}
	}
}

func TestRenameHeldOnlyBlocksRealRunAndIsReportedOnDryRun(testInstance *testing.T) {
	rec := newRecorder()
	rec.preflight = StoreResult{HeldMessages: 2}
	if _, renameErr := rec.service(nil).Rename(context.Background(), request); !errors.Is(renameErr, ErrPendingDeliveries) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old")

	rec = newRecorder()
	rec.preflight = StoreResult{HeldMessages: 2}
	dry := request
	dry.DryRun = true
	result, renameErr := rec.service(nil).Rename(context.Background(), dry)
	if renameErr != nil || result.HeldMessages != 2 || result.Outcome != OutcomeDryRun {
		testInstance.Fatalf("result %+v renameErr %v", result, renameErr)
	}
}

func TestRenameRepeatWithOnlyNewRowRetriesDeleteIdempotently(testInstance *testing.T) {
	rec := newRecorder()
	rec.rows = map[string]bool{"new_app": true}
	rec.preflight = StoreResult{Repeat: true}
	result, renameErr := rec.service(nil).Rename(context.Background(), request)
	if renameErr != nil || result.Outcome != OutcomeAlreadyRenamed || result.Directory.Created {
		testInstance.Fatalf("result %+v renameErr %v", result, renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "delete:old", "recount")
}

func TestRenameRepeatDeleteFailureThenRetrySucceeds(testInstance *testing.T) {
	rec := newRecorder()
	rec.rows = map[string]bool{"new_app": true, "old_app": true}
	rec.preflight = StoreResult{Repeat: true}
	rec.errs["delete:old"] = errors.New("down")
	if _, renameErr := rec.service(nil).Rename(context.Background(), request); !errors.Is(renameErr, ErrDirectoryCleanup) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	if _, renameErr := rec.service(nil).Rename(context.Background(), request); renameErr != nil {
		testInstance.Fatal(renameErr)
	}
}

func TestRenameDryRunWritesNothing(testInstance *testing.T) {
	rec := newRecorder()
	rec.preflight = StoreResult{Moved: Moved{Bindings: 1}, PendingDeliveries: 3, HeldMessages: 1}
	dry := request
	dry.DryRun = true
	result, renameErr := rec.service(nil).Rename(context.Background(), dry)
	if renameErr != nil {
		testInstance.Fatal(renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old")
	if result.Outcome != OutcomeDryRun || result.PendingDeliveries != 3 || result.HeldMessages != 1 || !result.DryRun {
		testInstance.Fatalf("unexpected result %+v", result)
	}
	if result.Directory != (DirectoryResult{}) {
		testInstance.Fatal("dry run must report no directory work")
	}
}

func TestRenameDryRunRepeatIsAlreadyRenamed(testInstance *testing.T) {
	rec := newRecorder()
	rec.rows = map[string]bool{"new_app": true}
	rec.preflight = StoreResult{Repeat: true}
	dry := request
	dry.DryRun = true
	result, renameErr := rec.service(nil).Rename(context.Background(), dry)
	if renameErr != nil {
		testInstance.Fatal(renameErr)
	}
	if result.Outcome != OutcomeAlreadyRenamed || !result.DryRun || result.Moved != (Moved{}) ||
		result.PendingDeliveries != 0 || result.HeldMessages != 0 || result.Directory != (DirectoryResult{}) {
		testInstance.Fatalf("unexpected result %+v", result)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new")
}

func TestRenamePreflightRefusalMakesNoDirectoryCalls(testInstance *testing.T) {
	rec := newRecorder()
	rec.errs["preflight"] = ErrTargetInUse
	_, renameErr := rec.service(nil).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrTargetInUse) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight")
}

func TestRenameUnclassifiedStoreErrorFailsClosed(testInstance *testing.T) {
	rec := newRecorder()
	rec.errs["preflight"] = errors.New("boom")
	_, renameErr := rec.service(nil).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrUnavailable) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
}

func TestRenameLookupErrorIsUnavailable(testInstance *testing.T) {
	for _, failing := range []string{"lookup:new", "lookup:old"} {
		rec := newRecorder()
		rec.errs[failing] = errors.New("down")
		_, renameErr := rec.service(nil).Rename(context.Background(), request)
		if !errors.Is(renameErr, ErrUnavailable) {
			testInstance.Fatalf("%s: renameErr = %v", failing, renameErr)
		}
		for _, call := range rec.calls {
			if call == "create:new" || call == "rename" || call == "delete:old" {
				testInstance.Fatalf("%s: wrote after a failed lookup: %v", failing, rec.calls)
			}
		}
	}
}

func TestRenameCreateFailureNeverRenames(testInstance *testing.T) {
	rec := newRecorder()
	rec.errs["create:new"] = errors.New("down")
	_, renameErr := rec.service(nil).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrUnavailable) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new")
}

func TestRenameFailureCompensatesOnlyWhenCreatedAndOldRowsRemain(testInstance *testing.T) {
	rec := newRecorder()
	rec.errs["rename"] = errors.New("tx down")
	rec.recount = Moved{Bindings: 1}
	_, renameErr := rec.service(nil).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrUnavailable) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new", "rename", "recount", "delete:new")

	// New row existed before the call: never deleted.
	rec = newRecorder()
	rec.rows["new_app"] = true
	rec.errs["rename"] = errors.New("tx down")
	rec.recount = Moved{Bindings: 1}
	if _, renameErr = rec.service(nil).Rename(context.Background(), request); !errors.Is(renameErr, ErrUnavailable) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "rename")
}

func TestRenameFailureWithZeroRecountKeepsNewRow(testInstance *testing.T) {
	var logs bytes.Buffer
	rec := newRecorder()
	rec.errs["rename"] = errors.New("commit unknown")
	_, renameErr := rec.service(&logs).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrUnavailable) || !strings.Contains(renameErr.Error(), "commit unknown") {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new", "rename", "recount")
	if !strings.Contains(logs.String(), "level=ERROR msg=\"app rename phase failed\"") ||
		!strings.Contains(logs.String(), "phase=directory_compensate") ||
		!strings.Contains(logs.String(), "old id has no rows") {
		testInstance.Fatalf("missing skip log: %s", logs.String())
	}
}

func TestRenameFailureWithRecountErrorKeepsNewRowAndStoreError(testInstance *testing.T) {
	var logs bytes.Buffer
	rec := newRecorder()
	storeErr := ErrPendingDeliveries
	rec.errs["rename"] = storeErr
	rec.errs["recount"] = errors.New("recount down")
	_, renameErr := rec.service(&logs).Rename(context.Background(), request)
	if !errors.Is(renameErr, storeErr) || strings.Contains(renameErr.Error(), "recount down") {
		testInstance.Fatalf("renameErr = %v, want the store's error", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new", "rename", "recount")
	if !strings.Contains(logs.String(), "level=ERROR msg=\"app rename phase failed\"") ||
		!strings.Contains(logs.String(), "phase=directory_compensate") ||
		!strings.Contains(logs.String(), "recount down") {
		testInstance.Fatalf("missing compensate ERROR log: %s", logs.String())
	}
}

func TestRenameFailingCompensationStillReturnsStoreError(testInstance *testing.T) {
	var logs bytes.Buffer
	rec := newRecorder()
	rec.errs["rename"] = errors.New("tx down")
	rec.errs["delete:new"] = errors.New("delete down")
	rec.recount = Moved{Bindings: 1}
	_, renameErr := rec.service(&logs).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrUnavailable) || strings.Contains(renameErr.Error(), "delete down") {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new", "rename", "recount", "delete:new")
	if !strings.Contains(logs.String(), "level=ERROR msg=\"app rename phase failed\"") ||
		!strings.Contains(logs.String(), "phase=directory_compensate") ||
		!strings.Contains(logs.String(), "delete down") {
		testInstance.Fatalf("missing compensate ERROR log: %s", logs.String())
	}
}

func TestRenameRecountErrorStillReturnsRenamed(testInstance *testing.T) {
	var logs bytes.Buffer
	rec := newRecorder()
	rec.errs["recount"] = errors.New("recount down")
	result, renameErr := rec.service(&logs).Rename(context.Background(), request)
	if renameErr != nil || result.Outcome != OutcomeRenamed || result.LeftoverOnOldID != (Moved{}) {
		testInstance.Fatalf("result %+v renameErr %v", result, renameErr)
	}
	if !strings.Contains(logs.String(), "phase=recount") {
		testInstance.Fatalf("missing recount log: %s", logs.String())
	}
}

func TestRenameLeftoverRecountPopulatesResult(testInstance *testing.T) {
	var logs bytes.Buffer
	rec := newRecorder()
	rec.recount = Moved{Messages: 2}
	result, renameErr := rec.service(&logs).Rename(context.Background(), request)
	if renameErr != nil || result.LeftoverOnOldID.Messages != 2 {
		testInstance.Fatalf("result %+v renameErr %v", result, renameErr)
	}
	if !strings.Contains(logs.String(), "app rename leftover rows on old id") {
		testInstance.Fatal("missing leftover log")
	}
}

func TestRenameDeleteFailureIsDirectoryCleanup(testInstance *testing.T) {
	rec := newRecorder()
	rec.errs["delete:old"] = errors.New("down")
	_, renameErr := rec.service(nil).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrDirectoryCleanup) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new", "rename", "delete:old")
}

func TestRenameRepeatSkipsRenameAndCreateWhenNewRowExists(testInstance *testing.T) {
	rec := newRecorder()
	rec.rows = map[string]bool{"new_app": true, "old_app": true}
	rec.preflight = StoreResult{Repeat: true}
	result, renameErr := rec.service(nil).Rename(context.Background(), request)
	if renameErr != nil {
		testInstance.Fatal(renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "delete:old", "recount")
	if result.Outcome != OutcomeAlreadyRenamed || result.Directory.Created || !result.Directory.Deleted {
		testInstance.Fatalf("unexpected result %+v", result)
	}
}

func TestRenameRepeatWithOnlyOldRowCreatesNewRow(testInstance *testing.T) {
	rec := newRecorder()
	rec.preflight = StoreResult{Repeat: true}
	result, renameErr := rec.service(nil).Rename(context.Background(), request)
	if renameErr != nil {
		testInstance.Fatal(renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new", "delete:old", "recount")
	if result.Outcome != OutcomeAlreadyRenamed || !result.Directory.Created {
		testInstance.Fatalf("unexpected result %+v", result)
	}
}

// A mistyped old id aimed at a live app looks like a repeat in the store. With no directory row for either id
// the service must refuse and write nothing.
func TestRenameRepeatTypoWithNoDirectoryRowsFailsClosed(testInstance *testing.T) {
	for _, dry := range []bool{false, true} {
		rec := newRecorder()
		rec.rows = map[string]bool{}
		rec.preflight = StoreResult{Repeat: true}
		typo := Request{AppID: "old_app", NewAppID: "new_app", DryRun: dry}
		_, renameErr := rec.service(nil).Rename(context.Background(), typo)
		if !errors.Is(renameErr, ErrDirectoryRowMissing) {
			testInstance.Fatalf("dry=%v renameErr = %v", dry, renameErr)
		}
		assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old")
	}
}

func TestRenameFirstCallNeitherRowIsMissing(testInstance *testing.T) {
	rec := newRecorder()
	rec.rows = map[string]bool{}
	_, renameErr := rec.service(nil).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrDirectoryRowMissing) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old")
}

func TestRenamePendingBlocksBeforeDirectoryWrites(testInstance *testing.T) {
	rec := newRecorder()
	rec.preflight = StoreResult{PendingDeliveries: 2}
	_, renameErr := rec.service(nil).Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrPendingDeliveries) {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old")
}

func TestRenameInvalidRequestsMakeNoCalls(testInstance *testing.T) {
	cases := map[error]Request{
		ErrInvalidAppID:    {AppID: "Bad Id", NewAppID: "new_app"},
		ErrInvalidNewAppID: {AppID: "old_app", NewAppID: ""},
		ErrSameAppID:       {AppID: "old_app", NewAppID: "old_app"},
	}
	for want, bad := range cases {
		rec := newRecorder()
		_, renameErr := rec.service(nil).Rename(context.Background(), bad)
		if !errors.Is(renameErr, want) {
			testInstance.Fatalf("renameErr = %v, want %v", renameErr, want)
		}
		assertCalls(testInstance, rec)
	}
}

func TestRenameNilDependenciesAreUnavailable(testInstance *testing.T) {
	rec := newRecorder()
	for _, service := range []*Service{
		NewService(ServiceConfig{Directory: rec}),
		NewService(ServiceConfig{Store: rec}),
		NewService(ServiceConfig{}),
	} {
		if _, renameErr := service.Rename(context.Background(), request); !errors.Is(renameErr, ErrUnavailable) {
			testInstance.Fatalf("renameErr = %v", renameErr)
		}
	}
	assertCalls(testInstance, rec)
}

func TestRenameCancelledRequestStillFinishesWithDeadline(testInstance *testing.T) {
	rec := newRecorder()
	ctx, cancel := context.WithCancel(context.Background())
	rec.cancelInPreflight = cancel
	result, renameErr := rec.service(nil).Rename(ctx, request)
	if renameErr != nil || result.Outcome != OutcomeRenamed {
		testInstance.Fatalf("result %+v renameErr %v", result, renameErr)
	}
	// The preflight itself ran before the cancel; every later call must see a live context with a deadline.
	for _, name := range []string{"lookup:new", "lookup:old", "create:new", "rename", "delete:old", "recount"} {
		if !rec.ctxHasDeadl[name] {
			testInstance.Fatalf("%s ran without a deadline", name)
		}
	}
	if len(rec.cancelledCalls) != 0 {
		testInstance.Fatalf("calls saw a cancelled context: %v", rec.cancelledCalls)
	}
}

// The phase deadline bounds the store call (the advisory-lock wait): an expired context is a clean error.
func TestRenameStoreWaitIsBoundedByPhaseDeadline(testInstance *testing.T) {
	rec := newRecorder()
	rec.blockRename = true
	rec.recount = Moved{Bindings: 1}
	service := rec.service(nil)
	service.timeout = 20 * time.Millisecond
	_, renameErr := service.Rename(context.Background(), request)
	if !errors.Is(renameErr, ErrUnavailable) || !strings.Contains(renameErr.Error(), "deadline") {
		testInstance.Fatalf("renameErr = %v", renameErr)
	}
	// The compensation ran on the same expired context against this ctx-ignoring fake.
	assertCalls(testInstance, rec, "preflight", "lookup:new", "lookup:old", "create:new", "rename", "recount", "delete:new")
}
