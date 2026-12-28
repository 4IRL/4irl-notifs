package dispatch

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/envint"
)

const (
	// DefaultRetentionDays is how long messages are kept when
	// DELIVERY_RETENTION_DAYS is unset.
	DefaultRetentionDays = 30
	// MaxRetentionDays is the largest accepted DELIVERY_RETENTION_DAYS.
	MaxRetentionDays = 3650
	// RetentionEnvVar names the optional environment variable that overrides
	// the retention window.
	RetentionEnvVar = "DELIVERY_RETENTION_DAYS"
	// DefaultHeldTTLDays is how long an unreleased held message is kept before
	// the sweeper expires it.
	DefaultHeldTTLDays = 7
	// MaxHeldTTLDays is the largest accepted DELIVERY_HELD_TTL_DAYS.
	MaxHeldTTLDays = 365
	// HeldTTLEnvVar names the optional environment variable that overrides the
	// held-message expiry.
	HeldTTLEnvVar = "DELIVERY_HELD_TTL_DAYS"
	// DefaultSweepInterval is how often the sweeper runs after its immediate
	// first sweep.
	DefaultSweepInterval = time.Hour

	hoursPerDay = 24
)

// Expirer deletes messages that have outlived the retention window. It is
// satisfied by *message.PGStore.
type Expirer interface {
	// DeleteExpired deletes messages older than cutoff that have no pending or
	// scheduled delivery and returns how many. A message's age counts from the
	// latest of created_at, deliver_at, released_at and release_failed_at, or
	// from cancelled_at for a cancelled message; a still-held message is exempt.
	DeleteExpired(ctx context.Context, cutoff time.Time) (int64, error)
	// DeleteExpiredHeld deletes held messages whose held_at is older than
	// heldCutoff and returns how many.
	DeleteExpiredHeld(ctx context.Context, heldCutoff time.Time) (int64, error)
}

// ReminderPurger deletes expired reminder items and old reminder ledger rows. It
// is satisfied by *reminders.PGStore and is separate from Expirer so the message
// phases never depend on it.
type ReminderPurger interface {
	// PurgeExpiredItems deletes items with expires_at <= now and returns how many.
	PurgeExpiredItems(ctx context.Context, now time.Time) (int64, error)
	// PurgeAgedFires deletes ledger rows older than cutoff, keeping each key's
	// latest row and latest sent row, and returns how many.
	PurgeAgedFires(ctx context.Context, cutoff time.Time) (int64, error)
}

// RetentionFromEnv reads DELIVERY_RETENTION_DAYS through getenv. An empty value
// gives DefaultRetentionDays; anything else must be an integer from 1 to
// MaxRetentionDays. The error text never echoes the value.
func RetentionFromEnv(getenv func(string) string) (time.Duration, error) {
	days, err := envint.Bounded(getenv, RetentionEnvVar, DefaultRetentionDays, MaxRetentionDays)
	if err != nil {
		return 0, err
	}
	return time.Duration(days) * hoursPerDay * time.Hour, nil
}

// HeldTTLFromEnv reads DELIVERY_HELD_TTL_DAYS through getenv. An empty value
// gives DefaultHeldTTLDays; anything else must be an integer from 1 to
// MaxHeldTTLDays. The error text never echoes the value.
func HeldTTLFromEnv(getenv func(string) string) (time.Duration, error) {
	days, err := envint.Bounded(getenv, HeldTTLEnvVar, DefaultHeldTTLDays, MaxHeldTTLDays)
	if err != nil {
		return 0, err
	}
	return time.Duration(days) * hoursPerDay * time.Hour, nil
}

// SweeperConfig configures RunSweeper. Expirer, Retention, HeldTTL and Interval
// are required; Now is time.Now and Logger is slog.Default() when left zero.
type SweeperConfig struct {
	Expirer   Expirer
	Retention time.Duration
	// HeldTTL is how long an unreleased held message is kept, counted from
	// held_at.
	HeldTTL  time.Duration
	Interval time.Duration

	// Reminders, when non-nil, adds the reminders phases after the message
	// phases: an expired-item purge (cutoff now) and a ledger purge (cutoff now -
	// ReminderFireRetention). A non-positive ReminderFireRetention logs an error
	// and skips only these phases.
	Reminders             ReminderPurger
	ReminderFireRetention time.Duration

	// Now supplies the sweep time, so tests can run on a fake clock.
	Now    func() time.Time
	Logger *slog.Logger
}

// RunSweeper deletes expired messages immediately and then every
// config.Interval until ctx is done. A sweep removes messages older than
// config.Retention that have no pending, scheduled or parked delivery; age counts from
// the latest of created_at, deliver_at, released_at and release_failed_at, or
// from cancelled_at for a cancelled message (see message.PGStore.DeleteExpired),
// and independently expires held
// messages whose held_at is older than config.HeldTTL. It logs each deleted
// count at Info when it is above 0 and a failure at Error; a failed sweep never
// stops the loop or skips the other phase. It returns at once, after logging an
// error, when Retention, HeldTTL or Interval is not positive or Expirer is nil.
func RunSweeper(ctx context.Context, config SweeperConfig) {
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	expirer, retention, heldTTL, interval := config.Expirer, config.Retention, config.HeldTTL, config.Interval
	if expirer == nil || retention <= 0 || heldTTL <= 0 || interval <= 0 {
		logger.Error("sweeper not started: invalid configuration",
			"expirer_nil", expirer == nil, "retention_valid", retention > 0,
			"held_ttl_valid", heldTTL > 0, "interval_valid", interval > 0)
		return
	}

	reminderRetentionValid := config.Reminders != nil && config.ReminderFireRetention > 0
	if config.Reminders != nil && !reminderRetentionValid {
		logger.Error("reminder sweeps disabled: invalid fire retention", "retention_valid", false)
	}
	runner := &sweeper{
		expirer:         expirer,
		reminders:       config.Reminders,
		retention:       retention,
		heldTTL:         heldTTL,
		fireRetention:   config.ReminderFireRetention,
		runReminders:    reminderRetentionValid,
		logger:          logger,
		now:             now,
		phaseTimeSource: time.Now,
	}

	if ctx.Err() != nil {
		return
	}
	runner.sweep(ctx)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			runner.sweep(ctx)
		}
	}
}

// sweeper holds one RunSweeper's validated configuration. Each phase is a
// method so a test can call it directly; every phase has its own recover guard
// so a panic or error in one never skips the others, and the next tick retries.
type sweeper struct {
	expirer       Expirer
	reminders     ReminderPurger
	retention     time.Duration
	heldTTL       time.Duration
	fireRetention time.Duration
	// runReminders is true only when reminders is non-nil and fireRetention is
	// positive; otherwise the reminders phases are skipped.
	runReminders bool
	logger       *slog.Logger
	now          func() time.Time
	// phaseTimeSource times the reminders phases (a test hook, time.Now in use).
	phaseTimeSource func() time.Time
}

// phaseLog names the three log lines a phase can write. timed adds duration_ms
// to each of them.
type phaseLog struct {
	panicked string
	failed   string
	deleted  string
	timed    bool
}

var (
	retentionPhaseLog = phaseLog{
		panicked: "retention sweep panicked",
		failed:   "retention sweep failed",
		deleted:  "retention sweep deleted expired messages",
	}
	heldPhaseLog = phaseLog{
		panicked: "held sweep panicked",
		failed:   "held sweep failed",
		deleted:  "held messages expired",
	}
	reminderItemPhaseLog = phaseLog{
		panicked: "reminder item sweep panicked",
		failed:   "reminder item sweep failed",
		deleted:  "reminder item sweep deleted expired items",
		timed:    true,
	}
	reminderFirePhaseLog = phaseLog{
		panicked: "reminder fire sweep panicked",
		failed:   "reminder fire sweep failed",
		deleted:  "reminder fire sweep deleted old ledger rows",
		timed:    true,
	}
)

// sweep runs every phase once at a single sweep time.
func (s *sweeper) sweep(ctx context.Context) {
	sweepStart := s.now()
	s.retentionSweep(ctx, sweepStart)
	s.heldSweep(ctx, sweepStart)
	if s.runReminders {
		s.reminderItemSweep(ctx, sweepStart)
		s.reminderFireSweep(ctx, sweepStart)
	}
}

func (s *sweeper) retentionSweep(ctx context.Context, sweepStart time.Time) {
	phaseStarted := s.phaseTimeSource()
	defer s.recoverPhase(retentionPhaseLog, phaseStarted)
	deleted, err := s.expirer.DeleteExpired(ctx, sweepStart.Add(-s.retention))
	s.reportPhase(retentionPhaseLog, phaseStarted, deleted, err)
}

func (s *sweeper) heldSweep(ctx context.Context, sweepStart time.Time) {
	phaseStarted := s.phaseTimeSource()
	defer s.recoverPhase(heldPhaseLog, phaseStarted)
	deleted, err := s.expirer.DeleteExpiredHeld(ctx, sweepStart.Add(-s.heldTTL))
	s.reportPhase(heldPhaseLog, phaseStarted, deleted, err)
}

func (s *sweeper) reminderItemSweep(ctx context.Context, sweepStart time.Time) {
	phaseStarted := s.phaseTimeSource()
	defer s.recoverPhase(reminderItemPhaseLog, phaseStarted)
	deleted, err := s.reminders.PurgeExpiredItems(ctx, sweepStart)
	s.reportPhase(reminderItemPhaseLog, phaseStarted, deleted, err)
}

func (s *sweeper) reminderFireSweep(ctx context.Context, sweepStart time.Time) {
	phaseStarted := s.phaseTimeSource()
	defer s.recoverPhase(reminderFirePhaseLog, phaseStarted)
	deleted, err := s.reminders.PurgeAgedFires(ctx, sweepStart.Add(-s.fireRetention))
	s.reportPhase(reminderFirePhaseLog, phaseStarted, deleted, err)
}

// recoverPhase is deferred by each phase and turns a panic into one Error line.
func (s *sweeper) recoverPhase(phase phaseLog, phaseStarted time.Time) {
	if recover() == nil {
		return
	}
	s.logger.Error(phase.panicked, s.phaseAttrs(phase, phaseStarted)...)
}

// reportPhase logs a phase's outcome: a failure at Error (context.Canceled is
// ignored, it is shutdown) and a non-zero delete count at Info.
func (s *sweeper) reportPhase(phase phaseLog, phaseStarted time.Time, deleted int64, err error) {
	if err != nil && !errors.Is(err, context.Canceled) {
		attrs := append([]any{"deleted", deleted, "error", err}, s.phaseAttrs(phase, phaseStarted)...)
		s.logger.Error(phase.failed, attrs...)
		return
	}
	if deleted > 0 {
		attrs := append([]any{"deleted", deleted}, s.phaseAttrs(phase, phaseStarted)...)
		s.logger.Info(phase.deleted, attrs...)
	}
}

// phaseAttrs is the duration_ms attribute for a timed phase and nothing for the
// others.
func (s *sweeper) phaseAttrs(phase phaseLog, phaseStarted time.Time) []any {
	if !phase.timed {
		return nil
	}
	return []any{"duration_ms", s.phaseTimeSource().Sub(phaseStarted).Milliseconds()}
}
