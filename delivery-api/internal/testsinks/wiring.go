package testsinks

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"os"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/registry"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/transport"
)

// Wiring is the guard configuration main.go applies: the outbound client config, the registration-time
// address policy and the Discord host policy. Off, every field is the production value.
type Wiring struct {
	Transport    transport.Config
	AddrPolicy   transport.AddrPolicy
	DiscordHosts registry.DiscordHostPolicy
}

// errCAUnusable never carries the file path contents or the path itself.
var errCAUnusable = errors.New(CAFileEnvVar + " unreadable or holds no certificate")

// Wire builds the guard wiring. Off it returns the production wiring. On it trusts only the test CA, lets the
// dial guard reach private networks (https stays mandatory; loopback, link-local and metadata stay blocked)
// and adds the one configured Discord host:port.
func (settings Settings) Wire() (Wiring, error) {
	if !settings.Enabled {
		return Wiring{
			Transport:    transport.Config{},
			AddrPolicy:   transport.PublicOnly{},
			DiscordHosts: registry.ProductionDiscordHosts{},
		}, nil
	}
	pem, readErr := os.ReadFile(settings.CAFile)
	if readErr != nil {
		return Wiring{}, errCAUnusable
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		return Wiring{}, errCAUnusable
	}
	policy := transport.PublicOrPrivateNetwork{}
	return Wiring{
		Transport: transport.Config{
			AllowAddr: policy.Allow,
			TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool},
		},
		AddrPolicy:   policy,
		DiscordHosts: registry.NewDiscordHostsWithExtra(settings.DiscordHost),
	}, nil
}
