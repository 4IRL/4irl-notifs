//go:build integration

package sharerace

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/appteardown"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/heartbeat"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/pgtest"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/seal"
)

const (
	raceBudget     = 60 * time.Second
	blockedWindow  = 400 * time.Millisecond
	ownerApp       = "app_a"
	granteeApp     = "app_b"
	sharedDestName = "app_a_hook"
)

var raceNow = time.Date(2026, time.October, 18, 12, 0, 0, 0, time.UTC)

type rig struct {
	ctx       context.Context
	pool      *pgxpool.Pool
	registry  *registry.PGStore
	heartbeat *heartbeat.PGStore
	teardown  *appteardown.PGStore
}

func newRig(testInstance *testing.T) rig {
	testInstance.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), raceBudget)
	testInstance.Cleanup(cancel)
	pool := pgtest.IsolatedPool(ctx, testInstance)
	sealer, sealErr := seal.New([]byte("0123456789abcdef0123456789abcdef"))
	if sealErr != nil {
		testInstance.Fatalf("seal.New: %v", sealErr)
	}
	stack := rig{
		ctx:       ctx,
		pool:      pool,
		registry:  registry.NewPGStore(pool),
		heartbeat: heartbeat.NewPGStore(pool, sealer, map[string]bool{registry.TypeWebhook: true}, nil),
		teardown:  appteardown.NewPGStore(pool),
	}
	owner := ownerApp
	if _, insertErr := stack.registry.InsertDestination(ctx, registry.StoredDestination{
		Name: sharedDestName, Type: registry.TypeNtfy, Config: map[string]string{"topic": "alerts_hook"},
		SealedSecrets: []byte{0x01}, Enabled: true, OwnerKind: registry.OwnerApp, OwnerAppID: &owner,
	}); insertErr != nil {
		testInstance.Fatalf("insert destination: %v", insertErr)
	}
	return stack
}

func (stack rig) knownApp(context.Context) error { return nil }

func (stack rig) share(testInstance *testing.T, appID string) {
	testInstance.Helper()
	if _, err := stack.registry.AddSharedApp(stack.ctx, sharedDestName, appID, stack.knownApp); err != nil {
		testInstance.Fatalf("share with %s: %v", appID, err)
	}
}

func (stack rig) begin(testInstance *testing.T) pgx.Tx {
	testInstance.Helper()
	tx, err := stack.pool.Begin(stack.ctx)
	if err != nil {
		testInstance.Fatalf("begin: %v", err)
	}
	testInstance.Cleanup(func() { _ = tx.Rollback(context.Background()) })
	return tx
}

func (stack rig) createRoute() error {
	_, err := stack.registry.InsertRoute(stack.ctx, registry.StoredRoute{
		AppPattern: granteeApp, ChannelPattern: "*", DestinationNames: []string{sharedDestName}, Enabled: true,
	})
	return err
}

func (stack rig) createCheck() error {
	_, err := stack.heartbeat.Create(stack.ctx, heartbeat.NewCheck{
		AppID: granteeApp, Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300,
		DestinationNames: []string{sharedDestName},
	}, raceNow)
	return err
}

// runBlocked starts work in a goroutine and asserts it has not finished while the holder transaction is open.
func runBlocked(testInstance *testing.T, work func() error) <-chan error {
	testInstance.Helper()
	done := make(chan error, 1)
	go func() { done <- work() }()
	select {
	case err := <-done:
		testInstance.Fatalf("operation finished while the conflicting transaction was open: %v", err)
	case <-time.After(blockedWindow):
	}
	return done
}

func awaitResult(testInstance *testing.T, done <-chan error) error {
	testInstance.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(raceBudget):
		testInstance.Fatalf("operation never finished after the holder committed")
		return nil
	}
}

func commit(testInstance *testing.T, stack rig, tx pgx.Tx) {
	testInstance.Helper()
	if err := tx.Commit(stack.ctx); err != nil {
		testInstance.Fatalf("commit: %v", err)
	}
}

func TestUnshareHeldRefusesALinkCreatedAfterwards(testInstance *testing.T) {
	for name, create := range map[string]func(rig) error{
		"route": rig.createRoute,
		"check": rig.createCheck,
	} {
		testInstance.Run(name, func(subTest *testing.T) {
			stack := newRig(subTest)
			stack.share(subTest, granteeApp)
			tx := stack.begin(subTest)
			if err := registry.RemoveSharedAppInTx(stack.ctx, tx, sharedDestName, granteeApp); err != nil {
				subTest.Fatalf("unshare in tx: %v", err)
			}
			done := runBlocked(subTest, func() error { return create(stack) })
			commit(subTest, stack, tx)
			if err := awaitResult(subTest, done); !errors.Is(err, registry.ErrUnknownDestination) {
				subTest.Fatalf("create after the unshare committed = %v, want ErrUnknownDestination", err)
			}
		})
	}
}

func TestLinkCommittedFirstMakesTheUnshareRefuse(testInstance *testing.T) {
	for name, create := range map[string]func(rig) error{
		"route": rig.createRoute,
		"check": rig.createCheck,
	} {
		testInstance.Run(name, func(subTest *testing.T) {
			stack := newRig(subTest)
			stack.share(subTest, granteeApp)
			if err := create(stack); err != nil {
				subTest.Fatalf("create while shared: %v", err)
			}
			_, err := stack.registry.RemoveSharedApp(stack.ctx, sharedDestName, granteeApp)
			var inUse *registry.SharedAppInUseError
			if !errors.As(err, &inUse) || inUse.AppID != granteeApp {
				subTest.Fatalf("unshare = %v, want *SharedAppInUseError for %s", err, granteeApp)
			}
		})
	}
}

// A link writer holding the destination FOR SHARE (an uncommitted create) makes the unshare wait, then see it.
func TestUnshareWaitsForAnOpenLinkCreate(testInstance *testing.T) {
	stack := newRig(testInstance)
	stack.share(testInstance, granteeApp)
	tx := stack.begin(testInstance)
	if _, err := registry.ResolveUsableDestinationIDs(stack.ctx, tx, []string{sharedDestName}, granteeApp); err != nil {
		testInstance.Fatalf("resolve in tx: %v", err)
	}
	done := runBlocked(testInstance, func() error {
		_, err := stack.registry.RemoveSharedApp(stack.ctx, sharedDestName, granteeApp)
		return err
	})
	if _, err := tx.Exec(stack.ctx,
		`INSERT INTO routes (app_pattern, channel_pattern) VALUES ($1, '*')`, granteeApp); err != nil {
		testInstance.Fatalf("insert route: %v", err)
	}
	if _, err := tx.Exec(stack.ctx,
		`INSERT INTO route_destinations SELECT r.id, d.id FROM routes r, destinations d WHERE d.name = $1`,
		sharedDestName); err != nil {
		testInstance.Fatalf("link route: %v", err)
	}
	commit(testInstance, stack, tx)
	var inUse *registry.SharedAppInUseError
	if err := awaitResult(testInstance, done); !errors.As(err, &inUse) {
		testInstance.Fatalf("unshare after the link committed = %v, want *SharedAppInUseError", err)
	}
}

func TestTeardownHeldRefusesAnOperatorCheckOnTheDeletedDestination(testInstance *testing.T) {
	stack := newRig(testInstance)
	tx := stack.begin(testInstance)
	if _, err := appteardown.DeleteOwnedObjectsInTx(stack.ctx, tx, ownerApp); err != nil {
		testInstance.Fatalf("teardown in tx: %v", err)
	}
	done := runBlocked(testInstance, func() error {
		_, err := stack.heartbeat.Create(stack.ctx, heartbeat.NewCheck{
			AppID: ownerApp, Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300,
			DestinationNames: []string{sharedDestName},
		}, raceNow)
		return err
	})
	commit(testInstance, stack, tx)
	if err := awaitResult(testInstance, done); !errors.Is(err, registry.ErrUnknownDestination) {
		testInstance.Fatalf("create after teardown = %v, want ErrUnknownDestination", err)
	}
}

// The grantee owns no destination, so only the widened teardown lock (destinations shared with the app) holds
// the link writers back.
func TestGranteeTeardownHeldRefusesALinkToTheSharedDestination(testInstance *testing.T) {
	for name, create := range map[string]func(rig) error{
		"route": rig.createRoute,
		"check": rig.createCheck,
	} {
		testInstance.Run(name, func(subTest *testing.T) {
			stack := newRig(subTest)
			stack.share(subTest, granteeApp)
			tx := stack.begin(subTest)
			if _, err := appteardown.DeleteOwnedObjectsInTx(stack.ctx, tx, granteeApp); err != nil {
				subTest.Fatalf("teardown in tx: %v", err)
			}
			done := runBlocked(subTest, func() error { return create(stack) })
			commit(subTest, stack, tx)
			if err := awaitResult(subTest, done); !errors.Is(err, registry.ErrUnknownDestination) {
				subTest.Fatalf("create after the grantee teardown = %v, want ErrUnknownDestination", err)
			}
			if got := stack.linkRows(subTest); got != 0 {
				subTest.Fatalf("link rows = %d, want 0", got)
			}
			if got := stack.sharedRows(subTest); got != 0 {
				subTest.Fatalf("share rows = %d, want 0", got)
			}
		})
	}
}

func TestUnshareHeldRefusesAPatchLinkedAfterwards(testInstance *testing.T) {
	cases := map[string]func(rig, *testing.T) func() error{
		"route": func(stack rig, subTest *testing.T) func() error {
			operatorDest := stack.insertOperatorDestination(subTest)
			created, err := stack.registry.InsertRoute(stack.ctx, registry.StoredRoute{
				AppPattern: "app_c", ChannelPattern: "*", DestinationNames: []string{operatorDest}, Enabled: true,
			})
			if err != nil {
				subTest.Fatalf("insert route: %v", err)
			}
			return func() error {
				_, updateErr := stack.registry.UpdateRoute(stack.ctx, created.ID,
					func(current registry.StoredRoute) (registry.StoredRoute, error) {
						current.AppPattern = granteeApp
						current.DestinationNames = []string{sharedDestName}
						return current, nil
					})
				return updateErr
			}
		},
		"check": func(stack rig, subTest *testing.T) func() error {
			created, err := stack.heartbeat.Create(stack.ctx, heartbeat.NewCheck{
				AppID: granteeApp, Name: "nightly", PeriodSeconds: 600, GraceSeconds: 300,
			}, raceNow)
			if err != nil {
				subTest.Fatalf("create check: %v", err)
			}
			return func() error {
				_, patchErr := stack.heartbeat.Patch(stack.ctx, created.ID,
					heartbeat.CheckPatch{DestinationNames: []string{sharedDestName}}, raceNow)
				return patchErr
			}
		},
	}
	for name, prepare := range cases {
		testInstance.Run(name, func(subTest *testing.T) {
			stack := newRig(subTest)
			stack.share(subTest, granteeApp)
			patch := prepare(stack, subTest)
			tx := stack.begin(subTest)
			if err := registry.RemoveSharedAppInTx(stack.ctx, tx, sharedDestName, granteeApp); err != nil {
				subTest.Fatalf("unshare in tx: %v", err)
			}
			done := runBlocked(subTest, patch)
			commit(subTest, stack, tx)
			if err := awaitResult(subTest, done); !errors.Is(err, registry.ErrUnknownDestination) {
				subTest.Fatalf("patch after the unshare committed = %v, want ErrUnknownDestination", err)
			}
		})
	}
}

// The fake appKnown below stands in for the lookup. The real lookup also consults the person-service registry,
// so the guarantee tested here holds for apps absent from that registry (see AddSharedApp).
func TestAddSharedAppHeldAgainstTeardownOfTheGrantee(testInstance *testing.T) {
	stack := newRig(testInstance)
	tx := stack.begin(testInstance)
	if _, err := appteardown.DeleteOwnedObjectsInTx(stack.ctx, tx, granteeApp); err != nil {
		testInstance.Fatalf("teardown in tx: %v", err)
	}
	var tornDown atomic.Bool
	appKnown := func(context.Context) error {
		if tornDown.Load() {
			return registry.ErrUnknownApp
		}
		return nil
	}
	done := runBlocked(testInstance, func() error {
		_, err := stack.registry.AddSharedApp(stack.ctx, sharedDestName, granteeApp, appKnown)
		return err
	})
	tornDown.Store(true)
	commit(testInstance, stack, tx)
	if err := awaitResult(testInstance, done); !errors.Is(err, registry.ErrUnknownApp) {
		testInstance.Fatalf("add after teardown = %v, want ErrUnknownApp", err)
	}
	if got := stack.sharedRows(testInstance); got != 0 {
		testInstance.Fatalf("share rows = %d, want 0", got)
	}
}

func TestShareCommittedFirstIsCountedByTheTeardown(testInstance *testing.T) {
	stack := newRig(testInstance)
	stack.share(testInstance, granteeApp)
	deleted, err := stack.teardown.DeleteOwnedObjects(stack.ctx, granteeApp)
	if err != nil {
		testInstance.Fatalf("teardown: %v", err)
	}
	if deleted.RemovedShares != 1 {
		testInstance.Fatalf("removed shares = %d, want 1", deleted.RemovedShares)
	}
	if got := stack.sharedRows(testInstance); got != 0 {
		testInstance.Fatalf("share rows = %d, want 0", got)
	}
}

func (stack rig) insertOperatorDestination(testInstance *testing.T) string {
	testInstance.Helper()
	const operatorName = "op_hook"
	if _, err := stack.registry.InsertDestination(stack.ctx, registry.StoredDestination{
		Name: operatorName, Type: registry.TypeNtfy, Config: map[string]string{"topic": "op_hook"},
		SealedSecrets: []byte{0x01}, Enabled: true, OwnerKind: registry.OwnerOperator,
	}); err != nil {
		testInstance.Fatalf("insert operator destination: %v", err)
	}
	return operatorName
}

func (stack rig) linkRows(testInstance *testing.T) int {
	testInstance.Helper()
	var total int
	if err := stack.pool.QueryRow(stack.ctx,
		`SELECT (SELECT count(*) FROM route_destinations) + (SELECT count(*) FROM heartbeat_check_destinations)`).
		Scan(&total); err != nil {
		testInstance.Fatalf("count links: %v", err)
	}
	return total
}

func (stack rig) sharedRows(testInstance *testing.T) int {
	testInstance.Helper()
	var total int
	if err := stack.pool.QueryRow(stack.ctx, `SELECT count(*) FROM destination_shared_apps`).Scan(&total); err != nil {
		testInstance.Fatalf("count shares: %v", err)
	}
	return total
}
