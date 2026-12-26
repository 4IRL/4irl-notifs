package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"time"
)

const (
	caCertFile   = "ca.pem"
	caKeyFile    = "ca-key.pem"
	leafCertFile = "leaf.pem"
	leafKeyFile  = "leaf-key.pem"
	sinkHostName = "test-sink"
	certLifetime = 24 * time.Hour
	// reuseMargin: a persisted pair with less validity left than this is
	// regenerated, so a long-lived volume never serves a near-expiry leaf.
	reuseMargin = time.Hour
)

// tlsMaterial is the CA and leaf the sink serves with.
type tlsMaterial struct {
	CAPEM     []byte
	Leaf      tls.Certificate
	Generated bool

	caKeyPEM   []byte
	leafPEM    []byte
	leafKeyPEM []byte
}

// loadOrCreateTLS reuses the persisted CA and leaf in dir when valid, and
// otherwise generates and persists a fresh pair. ca.pem is written atomically
// (mode 0644) only when generated or missing; the keys and leaf are 0600.
func loadOrCreateTLS(dir string, now time.Time) (tlsMaterial, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return tlsMaterial{}, fmt.Errorf("create CA dir: %w", err)
	}
	if material, err := loadPersisted(dir, now); err == nil {
		return material, nil
	}
	material, err := generateTLS(now)
	if err != nil {
		return tlsMaterial{}, err
	}
	if err := persistTLS(dir, material); err != nil {
		return tlsMaterial{}, err
	}
	return material, nil
}

func loadPersisted(dir string, now time.Time) (tlsMaterial, error) {
	caPEM, err := os.ReadFile(filepath.Join(dir, caCertFile))
	if err != nil {
		return tlsMaterial{}, err
	}
	leafPEM, err := os.ReadFile(filepath.Join(dir, leafCertFile))
	if err != nil {
		return tlsMaterial{}, err
	}
	leafKeyPEM, err := os.ReadFile(filepath.Join(dir, leafKeyFile))
	if err != nil {
		return tlsMaterial{}, err
	}
	// The CA key must also be present and parseable: it is part of the
	// persisted state even though the leaf is already signed.
	caKeyPEM, err := os.ReadFile(filepath.Join(dir, caKeyFile))
	if err != nil {
		return tlsMaterial{}, err
	}
	if _, err := parseECKey(caKeyPEM); err != nil {
		return tlsMaterial{}, err
	}
	caCert, err := parseCert(caPEM)
	if err != nil {
		return tlsMaterial{}, err
	}
	if !caCert.IsCA || now.Add(reuseMargin).After(caCert.NotAfter) || now.Before(caCert.NotBefore) {
		return tlsMaterial{}, errors.New("CA expired or not a CA")
	}
	leafCert, err := parseCert(leafPEM)
	if err != nil {
		return tlsMaterial{}, err
	}
	if now.Add(reuseMargin).After(leafCert.NotAfter) {
		return tlsMaterial{}, errors.New("leaf expiring")
	}
	pool := x509.NewCertPool()
	pool.AddCert(caCert)
	if _, err := leafCert.Verify(x509.VerifyOptions{Roots: pool, DNSName: sinkHostName, CurrentTime: now}); err != nil {
		return tlsMaterial{}, fmt.Errorf("leaf does not verify: %w", err)
	}
	pair, err := tls.X509KeyPair(leafPEM, leafKeyPEM)
	if err != nil {
		return tlsMaterial{}, err
	}
	return tlsMaterial{CAPEM: caPEM, Leaf: pair}, nil
}

func parseCert(pemBytes []byte) (*x509.Certificate, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil || block.Type != "CERTIFICATE" {
		return nil, errors.New("no CERTIFICATE block")
	}
	return x509.ParseCertificate(block.Bytes)
}

func parseECKey(pemBytes []byte) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("no key block")
	}
	return x509.ParseECPrivateKey(block.Bytes)
}

func generateTLS(now time.Time) (tlsMaterial, error) {
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tlsMaterial{}, err
	}
	caTemplate := &x509.Certificate{
		SerialNumber:          randomSerial(),
		Subject:               pkix.Name{CommonName: "notifs harness test CA"},
		NotBefore:             now.Add(-time.Minute),
		NotAfter:              now.Add(certLifetime),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTemplate, caTemplate, &caKey.PublicKey, caKey)
	if err != nil {
		return tlsMaterial{}, err
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return tlsMaterial{}, err
	}
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tlsMaterial{}, err
	}
	leafTemplate := &x509.Certificate{
		SerialNumber: randomSerial(),
		Subject:      pkix.Name{CommonName: sinkHostName},
		DNSNames:     []string{sinkHostName, "localhost"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		NotBefore:    now.Add(-time.Minute),
		NotAfter:     now.Add(certLifetime),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTemplate, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return tlsMaterial{}, err
	}
	caKeyDER, err := x509.MarshalECPrivateKey(caKey)
	if err != nil {
		return tlsMaterial{}, err
	}
	leafKeyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		return tlsMaterial{}, err
	}
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	leafPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
	leafKeyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: leafKeyDER})
	pair, err := tls.X509KeyPair(leafPEM, leafKeyPEM)
	if err != nil {
		return tlsMaterial{}, err
	}
	material := tlsMaterial{CAPEM: caPEM, Leaf: pair, Generated: true}
	material.caKeyPEM = pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: caKeyDER})
	material.leafPEM = leafPEM
	material.leafKeyPEM = leafKeyPEM
	return material, nil
}

func randomSerial() *big.Int {
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 62))
	if err != nil {
		panic(err)
	}
	return serial.Add(serial, big.NewInt(1))
}

// persistTLS writes the keys and leaf (0600) first and ca.pem (0644,
// atomically) last, so ca.pem existing means the rest is in place.
func persistTLS(dir string, material tlsMaterial) error {
	if err := os.Remove(filepath.Join(dir, caCertFile)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove stale %s: %w", caCertFile, err)
	}
	secrets := map[string][]byte{
		caKeyFile:    material.caKeyPEM,
		leafKeyFile:  material.leafKeyPEM,
		leafCertFile: material.leafPEM,
	}
	for name, content := range secrets {
		if err := writeAtomic(filepath.Join(dir, name), content, 0o600); err != nil {
			return fmt.Errorf("write %s: %w", name, err)
		}
	}
	if err := writeAtomic(filepath.Join(dir, caCertFile), material.CAPEM, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", caCertFile, err)
	}
	return nil
}

func writeAtomic(path string, content []byte, mode os.FileMode) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(content); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Chmod(tmpName, mode); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}
