package engine

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strconv"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// periodKeyPrefix versions the period key format.
const periodKeyPrefix = "rem1:"

// PeriodTuple encodes parts as a compact JSON array of strings (D6), so no two
// different part lists share one string.
func PeriodTuple(parts ...string) string {
	if parts == nil {
		parts = []string{}
	}
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	// A []string always encodes.
	_ = encoder.Encode(parts)
	return string(bytes.TrimRight(buffer.Bytes(), "\n"))
}

// PeriodKey is "rem1:" plus the lowercase hex sha256 of the tuple.
func PeriodKey(tuple string) string {
	sum := sha256.Sum256([]byte(tuple))
	return periodKeyPrefix + hex.EncodeToString(sum[:])
}

// DigestTuple is the digest dedup tuple for one local date. It holds no slot
// and no zone, so two slot minutes on the same date give the same key.
func DigestTuple(appID string, target reminders.Target, groupKey, typeID, localDate string) string {
	return PeriodTuple("digest", appID, string(target.Kind), target.Ref, groupKey, typeID, localDate)
}

// PingTuple is the ping dedup tuple (E3). It holds no slot and no zone. The
// cadence token keeps a changed override from landing on another cadence's bucket.
func PingTuple(appID string, target reminders.Target, groupKey, typeID, itemKey, stage string, stageEpoch int, cadence reminders.Cadence, bucket string) string {
	token := cadence.Every
	if cadence.Every == reminders.CatalogEveryNDays {
		token += ":" + strconv.Itoa(cadence.Days)
	}
	return PeriodTuple("ping", appID, string(target.Kind), target.Ref, groupKey, typeID, itemKey, stage, strconv.Itoa(stageEpoch), token, bucket)
}

// LookaheadTuple is the weekly lookahead dedup tuple (E4); isoWeek is "YYYY-Www".
func LookaheadTuple(appID string, target reminders.Target, groupKey, typeID, isoWeek string) string {
	return PeriodTuple("lookahead", appID, string(target.Kind), target.Ref, groupKey, typeID, isoWeek)
}

// personTarget is the person target of a ledger row or tuple.
func personTarget(personHash string) reminders.Target {
	return reminders.Target{Kind: reminders.TargetPerson, Ref: personHash}
}

// OrphanTuple is the tuple for an item whose type or stage the catalog lacks (D17).
func OrphanTuple(appID string, target reminders.Target, groupKey, typeID, itemKey, localDate string) string {
	return PeriodTuple("orphan", appID, string(target.Kind), target.Ref, groupKey, typeID, itemKey, localDate)
}
