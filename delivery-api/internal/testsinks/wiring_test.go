package testsinks

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
)

// writeServerCA writes the httptest server's certificate as a PEM file and returns its path.
func writeServerCA(testInstance *testing.T, server *httptest.Server) string {
	testInstance.Helper()
	path := filepath.Join(testInstance.TempDir(), "ca.pem")
	block := &pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}
	if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
		testInstance.Fatalf("write CA: %v", err)
	}
	return path
}

// writeUnrelatedCA writes a freshly generated self-signed CA that signed nothing, and returns its path.
func writeUnrelatedCA(testInstance *testing.T) string {
	testInstance.Helper()
	key, keyErr := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if keyErr != nil {
		testInstance.Fatalf("generate key: %v", keyErr)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "unrelated test ca"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, certErr := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if certErr != nil {
		testInstance.Fatalf("create cert: %v", certErr)
	}
	path := filepath.Join(testInstance.TempDir(), "unrelated.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		testInstance.Fatalf("write CA: %v", err)
	}
	return path
}

func TestWireOffIsTheProductionWiring(testInstance *testing.T) {
	wiring, err := Settings{}.Wire()
	if err != nil {
		testInstance.Fatalf("Wire: %v", err)
	}
	if wiring.Transport.AllowAddr != nil || wiring.Transport.TLSConfig != nil {
		testInstance.Fatalf("off transport config = %+v, want zero", wiring.Transport)
	}
	if _, ok := wiring.AddrPolicy.(transport.PublicOnly); !ok {
		testInstance.Fatalf("off AddrPolicy = %T, want PublicOnly", wiring.AddrPolicy)
	}
	if wiring.DiscordHosts.AllowDiscordHost("test-sink:8443") || !wiring.DiscordHosts.AllowDiscordHost("discord.com") {
		testInstance.Fatal("off DiscordHosts is not the production allowlist")
	}

	// The off wiring blocks a loopback TLS server even though it would be reachable with the test CA.
	var hits atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	testInstance.Cleanup(server.Close)
	if _, getErr := transport.New(wiring.Transport).Get(server.URL); getErr == nil || !transport.IsBlocked(getErr) {
		testInstance.Fatalf("off wiring Get err = %v, want blocked", getErr)
	}
	if hits.Load() != 0 {
		testInstance.Fatalf("blocked request reached the server %d times", hits.Load())
	}
}

func TestWireOnTrustsOnlyTheTestCAAndRelaxesToPrivateNetworks(testInstance *testing.T) {
	var hits atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	testInstance.Cleanup(server.Close)
	settings := Settings{Enabled: true, DiscordHost: "test-sink:8443", CAFile: writeServerCA(testInstance, server)}

	wiring, err := settings.Wire()
	if err != nil {
		testInstance.Fatalf("Wire: %v", err)
	}
	if wiring.Transport.AllowAddr == nil || wiring.Transport.TLSConfig == nil || wiring.Transport.TLSConfig.RootCAs == nil {
		testInstance.Fatalf("on transport config = %+v, want AllowAddr and RootCAs", wiring.Transport)
	}
	if !wiring.DiscordHosts.AllowDiscordHost("test-sink:8443") || wiring.DiscordHosts.AllowDiscordHost("test-sink:8444") {
		testInstance.Fatal("on DiscordHosts must allow exactly the configured host:port")
	}
	if !wiring.AddrPolicy.Allow(netip.MustParseAddr("10.0.0.1")) || wiring.AddrPolicy.Allow(netip.MustParseAddr("127.0.0.1")) {
		testInstance.Fatal("on AddrPolicy must allow private networks and deny loopback")
	}
	if wiring.Transport.AllowAddr(netip.MustParseAddr("127.0.0.1")) || wiring.Transport.AllowAddr(netip.MustParseAddr("169.254.169.254")) {
		testInstance.Fatal("on dial guard must still deny loopback and metadata")
	}

	// The real on-wiring still refuses loopback.
	if _, getErr := transport.New(wiring.Transport).Get(server.URL); getErr == nil || !transport.IsBlocked(getErr) {
		testInstance.Fatalf("on wiring Get against loopback err = %v, want blocked", getErr)
	}

	// With a test-only address policy that also allows loopback, the test CA is trusted.
	trusted := wiring.Transport
	trusted.AllowAddr = func(addr netip.Addr) bool { return addr.Unmap().IsLoopback() }
	response, getErr := transport.New(trusted).Get(server.URL)
	if getErr != nil {
		testInstance.Fatalf("Get with test CA: %v", getErr)
	}
	_ = response.Body.Close()
	if hits.Load() != 1 {
		testInstance.Fatalf("server hits = %d, want 1", hits.Load())
	}

	// A server signed by a different CA is not trusted (hermetic: system roots are not used).
	// httptest servers share one built-in certificate, so trust an unrelated CA instead.
	unrelated, unrelatedErr := Settings{Enabled: true, DiscordHost: "test-sink:8443", CAFile: writeUnrelatedCA(testInstance)}.Wire()
	if unrelatedErr != nil {
		testInstance.Fatalf("Wire unrelated: %v", unrelatedErr)
	}
	unrelated.Transport.AllowAddr = trusted.AllowAddr
	if _, otherErr := transport.New(unrelated.Transport).Get(server.URL); otherErr == nil {
		testInstance.Fatal("a server outside the test CA was trusted")
	}

	// Plain http stays refused.
	plain := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	testInstance.Cleanup(plain.Close)
	if _, plainErr := transport.New(trusted).Get(plain.URL); plainErr == nil {
		testInstance.Fatal("plain http was allowed")
	}
}

func TestWireOnRefusesAnUnusableCAWithoutEchoingIt(testInstance *testing.T) {
	garbage := filepath.Join(testInstance.TempDir(), "garbage.pem")
	if err := os.WriteFile(garbage, []byte("SECRET-NOT-A-CERT"), 0o600); err != nil {
		testInstance.Fatalf("write: %v", err)
	}
	empty := filepath.Join(testInstance.TempDir(), "empty.pem")
	if err := os.WriteFile(empty, nil, 0o600); err != nil {
		testInstance.Fatalf("write: %v", err)
	}
	for name, path := range map[string]string{"garbage": garbage, "empty": empty, "missing": filepath.Join(testInstance.TempDir(), "nope.pem")} {
		_, err := Settings{Enabled: true, DiscordHost: "test-sink:8443", CAFile: path}.Wire()
		if err == nil || !strings.Contains(err.Error(), CAFileEnvVar+" unreadable or holds no certificate") {
			testInstance.Fatalf("%s: err = %v, want the unreadable-CA error", name, err)
		}
		if strings.Contains(err.Error(), "SECRET") || strings.Contains(err.Error(), path) {
			testInstance.Fatalf("%s: error echoes file content or path: %v", name, err)
		}
	}
}
