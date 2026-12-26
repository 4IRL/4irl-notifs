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
	recorderState := &recorder{}
	return recorderState, newSinkHandler(recorderState, slog.New(slog.NewJSONHandler(io.Discard, nil)))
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

func readRecords(testInstance *testing.T, handler http.Handler, query string) []record {
	testInstance.Helper()
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/records"+query, nil))
	if response.Code != http.StatusOK {
		testInstance.Fatalf("GET /records status = %d", response.Code)
	}
	var decoded recordsResponse
	if err := json.Unmarshal(response.Body.Bytes(), &decoded); err != nil {
		testInstance.Fatalf("decode records: %v", err)
	}
	return decoded.Records
}

func TestRouteTable(testInstance *testing.T) {
	recorderState, sink := newTestSink()
	recorderHandler := newRecorderHandler(recorderState, func() bool { return true })

	discord := post(sink, "/api/webhooks/123/abc_DEF-9?wait=true", `{"content":"hi"}`)
	if discord.Code != http.StatusOK || strings.TrimSpace(discord.Body.String()) != `{"id":"1"}` {
		testInstance.Fatalf("discord = %d %q", discord.Code, discord.Body.String())
	}
	hook := post(sink, "/hook/my-id_1", "payload")
	if hook.Code != http.StatusNoContent {
		testInstance.Fatalf("webhook status = %d", hook.Code)
	}
	for _, target := range []string{"/api/webhooks/abc/tok", "/hook/", "/hook/a/b", "/other", "/api/webhooks/1"} {
		if got := post(sink, target, "x").Code; got != http.StatusNotFound {
			testInstance.Fatalf("POST %s = %d, want 404", target, got)
		}
	}
	getResponse := httptest.NewRecorder()
	sink.ServeHTTP(getResponse, httptest.NewRequest(http.MethodGet, "/hook/x", nil))
	if getResponse.Code != http.StatusNotFound {
		testInstance.Fatalf("GET /hook/x = %d, want 404", getResponse.Code)
	}

	records := readRecords(testInstance, recorderHandler, "")
	if len(records) != 2 {
		testInstance.Fatalf("records = %d, want 2", len(records))
	}
	if records[0].Seq != 1 || records[0].Kind != "discord" || records[0].Path != "/api/webhooks/123/abc_DEF-9" {
		testInstance.Fatalf("first record = %+v", records[0])
	}
	if records[0].Body != `{"content":"hi"}` || records[0].Headers["X-Signature"] != "sig-1" {
		testInstance.Fatalf("first record body/headers = %+v", records[0])
	}
	if records[1].Seq != 2 || records[1].Kind != "webhook" || records[1].Path != "/hook/my-id_1" {
		testInstance.Fatalf("second record = %+v", records[1])
	}
}

func TestPathPrefixFilterAndDelete(testInstance *testing.T) {
	recorderState, sink := newTestSink()
	recorderHandler := newRecorderHandler(recorderState, func() bool { return true })
	post(sink, "/hook/a", "1")
	post(sink, "/hook/b", "2")
	post(sink, "/api/webhooks/1/t", "3")

	if got := len(readRecords(testInstance, recorderHandler, "?path=/hook/")); got != 2 {
		testInstance.Fatalf("hook prefix = %d, want 2", got)
	}
	if got := len(readRecords(testInstance, recorderHandler, "?path=/hook/b")); got != 1 {
		testInstance.Fatalf("exact prefix = %d, want 1", got)
	}
	response := httptest.NewRecorder()
	recorderHandler.ServeHTTP(response, httptest.NewRequest(http.MethodDelete, "/records", nil))
	if response.Code != http.StatusNoContent {
		testInstance.Fatalf("DELETE status = %d", response.Code)
	}
	if got := len(readRecords(testInstance, recorderHandler, "")); got != 0 {
		testInstance.Fatalf("after delete = %d, want 0", got)
	}
	post(sink, "/hook/c", "4")
	if records := readRecords(testInstance, recorderHandler, ""); len(records) != 1 || records[0].Seq != 4 {
		testInstance.Fatalf("seq must stay monotonic after clear: %+v", records)
	}
}

func TestBodyOverLimitRejected(testInstance *testing.T) {
	recorderState, sink := newTestSink()
	big := strings.Repeat("a", maxBodyBytes+1)
	if got := post(sink, "/hook/big", big).Code; got != http.StatusRequestEntityTooLarge {
		testInstance.Fatalf("oversize status = %d, want 413", got)
	}
	if got := len(recorderState.list("")); got != 0 {
		testInstance.Fatalf("oversize body was recorded")
	}
	if got := post(sink, "/hook/ok", strings.Repeat("a", maxBodyBytes)).Code; got != http.StatusNoContent {
		testInstance.Fatalf("limit-sized status = %d, want 204", got)
	}
}

func verifyLeaf(testInstance *testing.T, caPEM []byte, material tlsMaterial) {
	testInstance.Helper()
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		testInstance.Fatal("ca.pem does not parse")
	}
	leaf, err := x509.ParseCertificate(material.Leaf.Certificate[0])
	if err != nil {
		testInstance.Fatalf("parse leaf: %v", err)
	}
	for _, name := range []string{"test-sink", "localhost"} {
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: pool, DNSName: name}); err != nil {
			testInstance.Fatalf("leaf does not verify for %s: %v", name, err)
		}
	}
}

func TestCAPemVerifiesLeaf(testInstance *testing.T) {
	dir := testInstance.TempDir()
	material, err := loadOrCreateTLS(dir, time.Now())
	if err != nil {
		testInstance.Fatal(err)
	}
	caPEM, err := os.ReadFile(filepath.Join(dir, caCertFile))
	if err != nil {
		testInstance.Fatal(err)
	}
	verifyLeaf(testInstance, caPEM, material)
	for name, want := range map[string]os.FileMode{caCertFile: 0o644, caKeyFile: 0o600, leafKeyFile: 0o600, leafCertFile: 0o600} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			testInstance.Fatal(err)
		}
		if info.Mode().Perm() != want {
			testInstance.Fatalf("%s mode = %o, want %o", name, info.Mode().Perm(), want)
		}
	}
}

func TestSecondStartReusesCAAndClearsRecords(testInstance *testing.T) {
	dir := testInstance.TempDir()
	first, err := loadOrCreateTLS(dir, time.Now())
	if err != nil {
		testInstance.Fatal(err)
	}
	firstPEM, _ := os.ReadFile(filepath.Join(dir, caCertFile))
	firstRecorder := &recorder{}
	firstRecorder.add("webhook", "/hook/x", nil, "b")

	second, err := loadOrCreateTLS(dir, time.Now())
	if err != nil {
		testInstance.Fatal(err)
	}
	secondPEM, _ := os.ReadFile(filepath.Join(dir, caCertFile))
	if !first.Generated || second.Generated {
		testInstance.Fatalf("generated flags = %v, %v; want true, false", first.Generated, second.Generated)
	}
	if !bytes.Equal(firstPEM, secondPEM) || !bytes.Equal(first.Leaf.Certificate[0], second.Leaf.Certificate[0]) {
		testInstance.Fatal("restart did not reuse the persisted CA and leaf")
	}
	verifyLeaf(testInstance, secondPEM, second)
	if got := len((&recorder{}).list("")); got != 0 {
		testInstance.Fatalf("fresh recorder has %d records", got)
	}
}

func TestInvalidPersistedMaterialRegenerates(testInstance *testing.T) {
	cases := map[string]func(testInstance *testing.T, dir string){
		"garbage leaf key": func(testInstance *testing.T, dir string) {
			writeFile(testInstance, filepath.Join(dir, leafKeyFile), "garbage")
		},
		"garbage ca key": func(testInstance *testing.T, dir string) {
			writeFile(testInstance, filepath.Join(dir, caKeyFile), "garbage")
		},
		"garbage ca cert": func(testInstance *testing.T, dir string) {
			writeFile(testInstance, filepath.Join(dir, caCertFile), "garbage")
		},
		"missing ca cert": func(testInstance *testing.T, dir string) {
			if err := os.Remove(filepath.Join(dir, caCertFile)); err != nil {
				testInstance.Fatal(err)
			}
		},
	}
	for name, corrupt := range cases {
		testInstance.Run(name, func(testInstance *testing.T) {
			dir := testInstance.TempDir()
			first, err := loadOrCreateTLS(dir, time.Now())
			if err != nil {
				testInstance.Fatal(err)
			}
			corrupt(testInstance, dir)
			second, err := loadOrCreateTLS(dir, time.Now())
			if err != nil {
				testInstance.Fatal(err)
			}
			if !second.Generated || bytes.Equal(first.Leaf.Certificate[0], second.Leaf.Certificate[0]) {
				testInstance.Fatal("expected regeneration")
			}
			caPEM, _ := os.ReadFile(filepath.Join(dir, caCertFile))
			verifyLeaf(testInstance, caPEM, second)
		})
	}
}

func TestExpiredPersistedMaterialRegenerates(testInstance *testing.T) {
	dir := testInstance.TempDir()
	first, err := loadOrCreateTLS(dir, time.Now())
	if err != nil {
		testInstance.Fatal(err)
	}
	second, err := loadOrCreateTLS(dir, time.Now().Add(certLifetime+time.Hour))
	if err != nil {
		testInstance.Fatal(err)
	}
	if !second.Generated || bytes.Equal(first.Leaf.Certificate[0], second.Leaf.Certificate[0]) {
		testInstance.Fatal("expired material was reused")
	}
}

func writeFile(testInstance *testing.T, path string, content string) {
	testInstance.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		testInstance.Fatal(err)
	}
}

func TestHealthzGatedOnCA(testInstance *testing.T) {
	ready := false
	handler := newRecorderHandler(&recorder{}, func() bool { return ready })
	get := func() int {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/healthz", nil))
		return response.Code
	}
	if got := get(); got == http.StatusOK {
		testInstance.Fatalf("healthz before CA = %d, want non-200", got)
	}
	ready = true
	if got := get(); got != http.StatusOK {
		testInstance.Fatalf("healthz after CA = %d, want 200", got)
	}
}
