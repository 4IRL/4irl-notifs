package main

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

const maxBodyBytes = 1 << 20

// discordPathPattern mirrors registry's discordWebhookPathPattern.
var discordPathPattern = regexp.MustCompile(`^/api/webhooks/[0-9]+/[A-Za-z0-9_-]+$`)
var webhookPathPattern = regexp.MustCompile(`^/hook/[A-Za-z0-9_-]+$`)

type record struct {
	Seq     int               `json:"seq"`
	Kind    string            `json:"kind"`
	Path    string            `json:"path"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

// recorder holds received requests in memory, in arrival order.
type recorder struct {
	mu      sync.Mutex
	seq     int
	records []record
}

func (rec *recorder) add(kind string, path string, headers map[string]string, body string) int {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	rec.seq++
	rec.records = append(rec.records, record{Seq: rec.seq, Kind: kind, Path: path, Headers: headers, Body: body})
	return rec.seq
}

func (rec *recorder) list(prefix string) []record {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	out := make([]record, 0, len(rec.records))
	for _, entry := range rec.records {
		if strings.HasPrefix(entry.Path, prefix) {
			out = append(out, entry)
		}
	}
	return out
}

func (rec *recorder) clear() {
	rec.mu.Lock()
	defer rec.mu.Unlock()
	rec.records = nil
}

// newSinkHandler serves the fake Discord and webhook paths. Anything else is
// a 404 and is never recorded.
func newSinkHandler(rec *recorder, logger *slog.Logger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.EscapedPath()
		var kind string
		switch {
		case r.Method == http.MethodPost && discordPathPattern.MatchString(path):
			kind = "discord"
		case r.Method == http.MethodPost && webhookPathPattern.MatchString(path):
			kind = "webhook"
		default:
			http.NotFound(w, r)
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBodyBytes))
		if err != nil {
			var tooLarge *http.MaxBytesError
			if errors.As(err, &tooLarge) {
				http.Error(w, "body too large", http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, "read error", http.StatusBadRequest)
			return
		}
		headers := make(map[string]string, len(r.Header))
		for name, values := range r.Header {
			if len(values) > 0 {
				headers[name] = values[0]
			}
		}
		seq := rec.add(kind, path, headers, string(body))
		logger.Info("recorded", "seq", seq, "kind", kind, "path", path)
		if kind == "discord" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]string{"id": strconv.Itoa(seq)})
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
}

// newRecorderHandler serves the read API. ready gates /healthz.
func newRecorderHandler(rec *recorder, ready func() bool) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /records", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string][]record{"records": rec.list(r.URL.Query().Get("path"))})
	})
	mux.HandleFunc("DELETE /records", func(w http.ResponseWriter, _ *http.Request) {
		rec.clear()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		if !ready() {
			http.Error(w, "ca not ready", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	return mux
}
