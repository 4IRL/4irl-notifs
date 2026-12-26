// Package testutil holds helpers shared by tests in more than one delivery-api package.
package testutil

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// WriteSelfSignedCA writes a freshly generated self-signed CA certificate PEM, with the given common
// name, into the test's temp dir and returns its path. The CA signed nothing.
func WriteSelfSignedCA(testInstance *testing.T, commonName string) string {
	testInstance.Helper()
	key, keyErr := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if keyErr != nil {
		testInstance.Fatalf("generate key: %v", keyErr)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: commonName},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, certErr := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if certErr != nil {
		testInstance.Fatalf("create certificate: %v", certErr)
	}
	path := filepath.Join(testInstance.TempDir(), "ca.pem")
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if writeErr := os.WriteFile(path, pemBytes, 0o600); writeErr != nil {
		testInstance.Fatalf("write ca file: %v", writeErr)
	}
	return path
}
