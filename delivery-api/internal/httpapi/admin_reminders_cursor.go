package httpapi

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"strings"
)

const (
	adminCursorVersion      = 1
	adminCursorChecksumSize = 12

	adminCursorKindGroups      = "groups"
	adminCursorKindItems       = "items"
	adminCursorKindPreferences = "preferences"
	adminCursorKindFires       = "fires"
)

// errInvalidAdminCursor is the single failure decodeAdminCursor reports; the route answers 400 with it.
var errInvalidAdminCursor = errors.New("invalid cursor")

// adminCursor is the payload of an admin list cursor. A fires cursor carries At (created_at, unix
// microseconds) and ID; every other kind carries Key.
type adminCursor struct {
	Version int    `json:"v"`
	App     string `json:"app"`
	Kind    string `json:"kind"`
	Key     string `json:"key,omitempty"`
	At      int64  `json:"at,omitempty"`
	ID      int64  `json:"id,omitempty"`
}

// keyOrEmpty returns the cursor's key, or "" for the first page (a nil cursor).
func (cursor *adminCursor) keyOrEmpty() string {
	if cursor == nil {
		return ""
	}
	return cursor.Key
}

func adminCursorChecksum(payload []byte) []byte {
	sum := sha256.Sum256(payload)
	return sum[:adminCursorChecksumSize]
}

// encodeAdminCursor returns base64url(payloadJSON) + "." + base64url(sha256(payloadJSON)[:12]). The cursor is
// opaque and checksummed against corruption; it is not an HMAC, because forging a position inside the
// caller's own app reveals nothing.
func encodeAdminCursor(payload adminCursor) string {
	payload.Version = adminCursorVersion
	// A struct of strings and integers always marshals.
	encoded, _ := json.Marshal(payload)
	return base64.RawURLEncoding.EncodeToString(encoded) + "." +
		base64.RawURLEncoding.EncodeToString(adminCursorChecksum(encoded))
}

// decodeAdminCursor parses and verifies a cursor for appID and kind. Any defect (a bad split or base64, a
// checksum mismatch, an unknown field or trailing data, a version other than 1, a foreign app or a foreign
// kind) returns errInvalidAdminCursor.
func decodeAdminCursor(raw, appID, kind string) (adminCursor, error) {
	parts := strings.Split(raw, ".")
	if len(parts) != 2 {
		return adminCursor{}, errInvalidAdminCursor
	}
	encoded, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return adminCursor{}, errInvalidAdminCursor
	}
	checksum, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || subtle.ConstantTimeCompare(checksum, adminCursorChecksum(encoded)) != 1 {
		return adminCursor{}, errInvalidAdminCursor
	}
	var payload adminCursor
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err = decoder.Decode(&payload); err != nil {
		return adminCursor{}, errInvalidAdminCursor
	}
	if _, err = decoder.Token(); !errors.Is(err, io.EOF) {
		return adminCursor{}, errInvalidAdminCursor
	}
	if payload.Version != adminCursorVersion || payload.App != appID || payload.Kind != kind {
		return adminCursor{}, errInvalidAdminCursor
	}
	if kind == adminCursorKindFires {
		if payload.At <= 0 || payload.ID <= 0 || payload.Key != "" {
			return adminCursor{}, errInvalidAdminCursor
		}
	} else if payload.Key == "" || payload.At != 0 || payload.ID != 0 {
		return adminCursor{}, errInvalidAdminCursor
	}
	return payload, nil
}
