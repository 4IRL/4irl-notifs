package main

import (
	"bytes"
	"crypto/x509"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newTestSink() (*recorder, http.Handler) {
	rec := &recorder{}
	return rec, newSinkHandler(rec, slog.New(slog.NewJSONHandler(io.Discard, nil)))
}

func post(handler http.Handler, target string, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, target, strings.NewReader(body))
	request.Header.Set("X-Signature", "sig-1")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

type recordsResponse struct {
	Records []record `json:"records"`
}

func readRecords(t *testing.T, handler http.Handler, query string) []record {
	t.Helper()
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/records"+query, nil))
	if response.Code != http.StatusOK {
		t.Fatalf("GET /records status = %d", response.Code)
	}
	var decoded recordsResponse
	if err := json.Unmarshal(response.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode records: %v", err)
	}
	return decoded.Records
}

func TestRouteTable(t *testing.T) {
	rec, sink := newTestSink()
	recorderHandler := newRecorderHandler(rec, func() bool { return true })

	discord := post(sink, "/api/webhooks/123/abc_DEF-9?wait=true", `{"content":"hi"}`)
	if discord.Code != http.StatusOK || strings.TrimSpace(discord.Body.String()) != `{"id":"1"}` {
		t.Fatalf("discord = %d %q", discord.Code, discord.Body.String())
	}
	hook := post(sink, "/hook/my-id_1", "payload")
	if hook.Code != http.StatusNoContent {
		t.Fatalf("webhook status = %d", hook.Code)
	}
	for _, target := range []string{"/api/webhooks/abc/tok", "/hook/", "/hook/a/b", "/other", "/api/webhooks/1"} {
		if got := post(sink, target, "x").Code; got != http.StatusNotFound {
			t.Fatalf("POST %s = %d, want 404", target, got)
		}
	}
	getResponse := httptest.NewRecorder()
	sink.ServeHTTP(getResponse, httptest.NewRequest(http.MethodGet, "/hook/x", nil))
	if getResponse.Code != http.StatusNotFound {
		t.Fatalf("GET /hook/x = %d, want 404", getResponse.Code)
	}

	records := readRecords(t, recorderHandler, "")
	if len(records) != 2 {
		t.Fatalf("records = %d, want 2", len(records))
	}
	if records[0].Seq != 1 || records[0].Kind != "discord" || records[0].Path != "/api/webhooks/123/abc_DEF-9" {
		t.Fatalf("first record = %+v", records[0])
	}
	if records[0].Body != `{"content":"hi"}` || records[0].Headers["X-Signature"] != "sig-1" {
		t.Fatalf("first record body/headers = %+v", records[0])
	}
	if records[1].Seq != 2 || records[1].Kind != "webhook" || records[1].Path != "/hook/my-id_1" {
		t.Fatalf("second record = %+v", records[1])
	}
}

func TestPathPrefixFilterAndDelete(t *testing.T) {
	rec, sink := newTestSink()
	recorderHandler := newRecorderHandler(rec, func() bool { return true })
	post(sink, "/hook/a", "1")
	post(sink, "/hook/b", "2")
	post(sink, "/api/webhooks/1/t", "3")

	if got := len(readRecords(t, recorderHandler, "?path=/hook/")); got != 2 {
		t.Fatalf("hook prefix = %d, want 2", got)
	}
	if got := len(readRecords(t, recorderHandler, "?path=/hook/b")); got != 1 {
		t.Fatalf("exact prefix = %d, want 1", got)
	}
	response := httptest.NewRecorder()
	recorderHandler.ServeHTTP(response, httptest.NewRequest(http.MethodDelete, "/records", nil))
	if response.Code != http.StatusNoContent {
		t.Fatalf("DELETE status = %d", response.Code)
	}
	if got := len(readRecords(t, recorderHandler, "")); got != 0 {
		t.Fatalf("after delete = %d, want 0", got)
	}
	post(sink, "/hook/c", "4")
	if records := readRecords(t, recorderHandler, ""); len(records) != 1 || records[0].Seq != 4 {
		t.Fatalf("seq must stay monotonic after clear: %+v", records)
	}
}

func TestBodyOverLimitRejected(t *testing.T) {
	rec, sink := newTestSink()
	big := strings.Repeat("a", maxBodyBytes+1)
	if got := post(sink, "/hook/big", big).Code; got != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize status = %d, want 413", got)
	}
	if got := len(rec.list("")); got != 0 {
		t.Fatalf("oversize body was recorded")
	}
	if got := post(sink, "/hook/ok", strings.Repeat("a", maxBodyBytes)).Code; got != http.StatusNoContent {
		t.Fatalf("limit-sized status = %d, want 204", got)
	}
}

func verifyLeaf(t *testing.T, caPEM []byte, material tlsMaterial) {
	t.Helper()
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		t.Fatal("ca.pem does not parse")
	}
	leaf, err := x509.ParseCertificate(material.Leaf.Certificate[0])
	if err != nil {
		t.Fatalf("parse leaf: %v", err)
	}
	for _, name := range []string{"test-sink", "localhost"} {
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: pool, DNSName: name}); err != nil {
			t.Fatalf("leaf does not verify for %s: %v", name, err)
		}
	}
}

func TestCAPemVerifiesLeaf(t *testing.T) {
	dir := t.TempDir()
	material, err := loadOrCreateTLS(dir, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	caPEM, err := os.ReadFile(filepath.Join(dir, caCertFile))
	if err != nil {
		t.Fatal(err)
	}
	verifyLeaf(t, caPEM, material)
	for name, want := range map[string]os.FileMode{caCertFile: 0o644, caKeyFile: 0o600, leafKeyFile: 0o600, leafCertFile: 0o600} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != want {
			t.Fatalf("%s mode = %o, want %o", name, info.Mode().Perm(), want)
		}
	}
}

func TestSecondStartReusesCAAndClearsRecords(t *testing.T) {
	dir := t.TempDir()
	first, err := loadOrCreateTLS(dir, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	firstPEM, _ := os.ReadFile(filepath.Join(dir, caCertFile))
	firstRecorder := &recorder{}
	firstRecorder.add("webhook", "/hook/x", nil, "b")

	second, err := loadOrCreateTLS(dir, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	secondPEM, _ := os.ReadFile(filepath.Join(dir, caCertFile))
	if !first.Generated || second.Generated {
		t.Fatalf("generated flags = %v, %v; want true, false", first.Generated, second.Generated)
	}
	if !bytes.Equal(firstPEM, secondPEM) || !bytes.Equal(first.Leaf.Certificate[0], second.Leaf.Certificate[0]) {
		t.Fatal("restart did not reuse the persisted CA and leaf")
	}
	verifyLeaf(t, secondPEM, second)
	if got := len((&recorder{}).list("")); got != 0 {
		t.Fatalf("fresh recorder has %d records", got)
	}
}

func TestInvalidPersistedMaterialRegenerates(t *testing.T) {
	cases := map[string]func(t *testing.T, dir string){
		"garbage leaf key": func(t *testing.T, dir string) {
			writeFile(t, filepath.Join(dir, leafKeyFile), "garbage")
		},
		"garbage ca key": func(t *testing.T, dir string) {
			writeFile(t, filepath.Join(dir, caKeyFile), "garbage")
		},
		"garbage ca cert": func(t *testing.T, dir string) {
			writeFile(t, filepath.Join(dir, caCertFile), "garbage")
		},
		"missing ca cert": func(t *testing.T, dir string) {
			if err := os.Remove(filepath.Join(dir, caCertFile)); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, corrupt := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			first, err := loadOrCreateTLS(dir, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			corrupt(t, dir)
			second, err := loadOrCreateTLS(dir, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			if !second.Generated || bytes.Equal(first.Leaf.Certificate[0], second.Leaf.Certificate[0]) {
				t.Fatal("expected regeneration")
			}
			caPEM, _ := os.ReadFile(filepath.Join(dir, caCertFile))
			verifyLeaf(t, caPEM, second)
		})
	}
}

func TestExpiredPersistedMaterialRegenerates(t *testing.T) {
	dir := t.TempDir()
	first, err := loadOrCreateTLS(dir, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	second, err := loadOrCreateTLS(dir, time.Now().Add(certLifetime+time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !second.Generated || bytes.Equal(first.Leaf.Certificate[0], second.Leaf.Certificate[0]) {
		t.Fatal("expired material was reused")
	}
}

func writeFile(t *testing.T, path string, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestHealthzGatedOnCA(t *testing.T) {
	ready := false
	handler := newRecorderHandler(&recorder{}, func() bool { return ready })
	get := func() int {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/healthz", nil))
		return response.Code
	}
	if got := get(); got == http.StatusOK {
		t.Fatalf("healthz before CA = %d, want non-200", got)
	}
	ready = true
	if got := get(); got != http.StatusOK {
		t.Fatalf("healthz after CA = %d, want 200", got)
	}
}
