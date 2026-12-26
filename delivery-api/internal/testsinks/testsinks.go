// Package testsinks parses the test-only switch that relaxes delivery-api's
// SSRF guards for private fake sinks. It is off unless set exactly right, and
// production never sets it.
package testsinks

import (
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
)

const (
	// EnvVar is the switch; only the exact value "1" turns it on.
	EnvVar = "DELIVERY_TEST_SINKS"
	// DiscordHostEnvVar is the extra lowercase host:port the Discord guard accepts.
	DiscordHostEnvVar = "DELIVERY_TEST_SINK_DISCORD_HOST"
	// CAFileEnvVar is the PEM file holding the throwaway CA the sink presents.
	CAFileEnvVar = "DELIVERY_TEST_SINK_CA_FILE"
)

// Settings is the parsed test-sink configuration. The zero value is off.
type Settings struct {
	Enabled     bool
	DiscordHost string
	CAFile      string
}

// FromEnv parses the three variables. lookup must distinguish an unset
// variable from an empty one. Errors name the variable and never its value.
func FromEnv(lookup func(string) (string, bool)) (Settings, error) {
	flagValue, flagSet := lookup(EnvVar)
	discordHost, discordSet := lookup(DiscordHostEnvVar)
	caFile, caSet := lookup(CAFileEnvVar)

	if !flagSet {
		for _, companion := range []struct {
			name string
			set  bool
		}{{DiscordHostEnvVar, discordSet}, {CAFileEnvVar, caSet}} {
			if companion.set {
				return Settings{}, fmt.Errorf("%s requires %s=1", companion.name, EnvVar)
			}
		}
		return Settings{}, nil
	}
	if flagValue != "1" {
		return Settings{}, errors.New("invalid " + EnvVar)
	}
	if discordHost == "" {
		return Settings{}, fmt.Errorf("%s=1 requires %s", EnvVar, DiscordHostEnvVar)
	}
	if caFile == "" {
		return Settings{}, fmt.Errorf("%s=1 requires %s", EnvVar, CAFileEnvVar)
	}
	if !validHostPort(discordHost) {
		return Settings{}, errors.New("invalid " + DiscordHostEnvVar)
	}
	return Settings{Enabled: true, DiscordHost: discordHost, CAFile: caFile}, nil
}

// validHostPort accepts only a lowercase host:port with a numeric port in
// 1-65535 and no scheme, path or userinfo.
func validHostPort(value string) bool {
	if value != strings.ToLower(value) || strings.ContainsAny(value, "/@?#\\ ") {
		return false
	}
	host, port, splitErr := net.SplitHostPort(value)
	if splitErr != nil || host == "" {
		return false
	}
	portNumber, portErr := strconv.Atoi(port)
	if portErr != nil || portNumber < 1 || portNumber > 65535 {
		return false
	}
	for _, character := range port {
		if character < '0' || character > '9' {
			return false
		}
	}
	return true
}
