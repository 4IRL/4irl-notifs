package testsinks

import (
	"strings"
	"testing"
)

// lookupFrom returns a lookup over a fixed map; a present key with an empty
// value is "set but empty", an absent key is unset.
func lookupFrom(values map[string]string) func(string) (string, bool) {
	return func(name string) (string, bool) {
		value, found := values[name]
		return value, found
	}
}

func TestFromEnv(testInstance *testing.T) {
	const host = "test-sink:8443"
	const caFile = "/run/harness-ca/ca.pem"
	testCases := []struct {
		label   string
		env     map[string]string
		want    Settings
		wantErr string
		secret  string
	}{
		{label: "unset is off", env: map[string]string{}},
		{
			label: "one with both companions is on",
			env:   map[string]string{EnvVar: "1", DiscordHostEnvVar: host, CAFileEnvVar: caFile},
			want:  Settings{Enabled: true, DiscordHost: host, CAFile: caFile},
		},
		{label: "flag 0", env: map[string]string{EnvVar: "0"}, wantErr: "invalid " + EnvVar, secret: "0"},
		{label: "flag true", env: map[string]string{EnvVar: "true"}, wantErr: "invalid " + EnvVar, secret: "true"},
		{label: "flag yes", env: map[string]string{EnvVar: "yes"}, wantErr: "invalid " + EnvVar, secret: "yes"},
		{label: "flag set but empty", env: map[string]string{EnvVar: ""}, wantErr: "invalid " + EnvVar},
		{label: "flag leading space", env: map[string]string{EnvVar: " 1"}, wantErr: "invalid " + EnvVar},
		{label: "flag trailing space", env: map[string]string{EnvVar: "1 "}, wantErr: "invalid " + EnvVar},
		{label: "flag 01", env: map[string]string{EnvVar: "01"}, wantErr: "invalid " + EnvVar, secret: "01"},
		{label: "flag 2", env: map[string]string{EnvVar: "2"}, wantErr: "invalid " + EnvVar, secret: "2"},
		{
			label:   "host missing",
			env:     map[string]string{EnvVar: "1", CAFileEnvVar: caFile},
			wantErr: EnvVar + "=1 requires " + DiscordHostEnvVar,
		},
		{
			label:   "host empty",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "", CAFileEnvVar: caFile},
			wantErr: EnvVar + "=1 requires " + DiscordHostEnvVar,
		},
		{
			label:   "ca missing",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: host},
			wantErr: EnvVar + "=1 requires " + CAFileEnvVar,
		},
		{
			label:   "ca empty",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: host, CAFileEnvVar: ""},
			wantErr: EnvVar + "=1 requires " + CAFileEnvVar,
		},
		{
			label:   "host companion without the flag",
			env:     map[string]string{DiscordHostEnvVar: host},
			wantErr: DiscordHostEnvVar + " requires " + EnvVar + "=1",
			secret:  host,
		},
		{
			label:   "ca companion without the flag",
			env:     map[string]string{CAFileEnvVar: caFile},
			wantErr: CAFileEnvVar + " requires " + EnvVar + "=1",
			secret:  caFile,
		},
		{
			label:   "companion set empty without the flag",
			env:     map[string]string{CAFileEnvVar: ""},
			wantErr: CAFileEnvVar + " requires " + EnvVar + "=1",
		},
		{
			label:   "uppercase host",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "TEST-SINK:8443", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar, secret: "TEST-SINK",
		},
		{
			label:   "host without a port",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "test-sink", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "port zero",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "test-sink:0", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "port too large",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "test-sink:65536", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "non numeric port",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "test-sink:https", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "scheme",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "https://test-sink:8443", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar, secret: "https://test-sink",
		},
		{
			label:   "path",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "test-sink:8443/x", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "userinfo",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "user@test-sink:8443", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "query",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "test-sink:8443?x", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "fragment",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "test-sink:8443#x", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "empty host",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: ":8443", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
		{
			label:   "signed port",
			env:     map[string]string{EnvVar: "1", DiscordHostEnvVar: "test-sink:+80", CAFileEnvVar: caFile},
			wantErr: "invalid " + DiscordHostEnvVar,
		},
	}
	for _, testCase := range testCases {
		testInstance.Run(testCase.label, func(subTest *testing.T) {
			got, err := FromEnv(lookupFrom(testCase.env))
			if testCase.wantErr == "" {
				if err != nil {
					subTest.Fatalf("FromEnv error = %v, want nil", err)
				}
				if got != testCase.want {
					subTest.Fatalf("FromEnv = %+v, want %+v", got, testCase.want)
				}
				return
			}
			if err == nil {
				subTest.Fatalf("FromEnv = %+v, want error %q", got, testCase.wantErr)
			}
			if got != (Settings{}) {
				subTest.Fatalf("FromEnv returned %+v alongside an error, want the zero value", got)
			}
			if !strings.Contains(err.Error(), testCase.wantErr) {
				subTest.Fatalf("error = %q, want it to contain %q", err, testCase.wantErr)
			}
			if testCase.secret != "" && strings.Contains(strings.ReplaceAll(err.Error(), testCase.wantErr, ""), testCase.secret) {
				subTest.Fatalf("error = %q, must not contain the value %q", err, testCase.secret)
			}
		})
	}
}
