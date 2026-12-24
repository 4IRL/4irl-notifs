package webpush

import (
	"errors"
	"strings"
	"testing"
)

func TestCheckEndpoint(t *testing.T) {
	t.Parallel()
	tests := []struct {
		name     string
		endpoint string
		want     error
	}{
		{"fcm", "https://fcm.googleapis.com/fcm/send/abc", nil},
		{"mozilla", "https://updates.push.services.mozilla.com/wpush/v2/abc", nil},
		{"apple", "https://web.push.apple.com/3/device/abc", nil},
		{"windows", "https://wns2-par02p.notify.windows.com/w/?token=abc", nil},
		{"fcm explicit 443", "https://fcm.googleapis.com:443/fcm/send/abc", nil},
		{"apple explicit 443", "https://web.push.apple.com:443/3/device/abc", nil},
		{"uppercase host", "https://FCM.GoogleAPIs.com/fcm/send/abc", nil},

		{"uppercase scheme", "HTTPS://fcm.googleapis.com/fcm/send/abc", nil},
		{"windows uppercase", "https://WNS2.NOTIFY.WINDOWS.COM/w/?token=abc", nil},
		{"query only", "https://fcm.googleapis.com?x=1", nil},

		{"fcm subdomain", "https://evil.fcm.googleapis.com/x", ErrEndpointNotAllowed},
		{"fcm prefix", "https://evilfcm.googleapis.com/x", ErrEndpointNotAllowed},
		{"fcm suffix appended", "https://fcm.googleapis.com.evil.test/x", ErrEndpointNotAllowed},
		{"mozilla subdomain", "https://x.updates.push.services.mozilla.com/x", ErrEndpointNotAllowed},
		{"windows prefix", "https://evilnotify.windows.com/x", ErrEndpointNotAllowed},
		{"empty label", "https://a..push.apple.com/x", ErrEndpointNotAllowed},
		{"leading dot", "https://.push.apple.com/x", ErrEndpointNotAllowed},
		{"sub-delimiter label", "https://a&b.push.apple.com/x", ErrEndpointMalformed},
		{"non-ascii fold", "https://fcm.googleapİs.com/x", ErrEndpointMalformed},
		{"non-ascii fold windows", "https://notİfy.windows.com/x", ErrEndpointMalformed},
		{"percent host", "https://%66cm.googleapis.com/x", ErrEndpointMalformed},
		{"empty userinfo", "https://@fcm.googleapis.com/x", ErrEndpointMalformed},
		{"empty fragment", "https://fcm.googleapis.com/x#", ErrEndpointMalformed},
		{"trailing dot with port", "https://fcm.googleapis.com.:443/x", ErrEndpointMalformed},

		{"apple apex", "https://push.apple.com/x", ErrEndpointNotAllowed},
		{"evil prefix", "https://evilpush.apple.com/x", ErrEndpointNotAllowed},
		{"suffix appended", "https://web.push.apple.com.evil.test/x", ErrEndpointNotAllowed},
		{"windows apex", "https://notify.windows.com/x", ErrEndpointNotAllowed},
		{"example", "https://example.com/x", ErrEndpointNotAllowed},
		{"ipv4", "https://127.0.0.1/x", ErrEndpointNotAllowed},
		{"ipv6", "https://[::1]/x", ErrEndpointNotAllowed},

		{"http scheme", "http://fcm.googleapis.com/fcm/send/abc", ErrEndpointMalformed},
		{"userinfo", "https://user:pw@fcm.googleapis.com/fcm/send/abc", ErrEndpointMalformed},
		{"port 8443", "https://fcm.googleapis.com:8443/fcm/send/abc", ErrEndpointMalformed},
		{"no path or query", "https://fcm.googleapis.com", ErrEndpointMalformed},
		{"fragment", "https://fcm.googleapis.com/fcm/send/abc#frag", ErrEndpointMalformed},
		{"trailing dot", "https://fcm.googleapis.com./fcm/send/abc", ErrEndpointMalformed},
		{"empty", "", ErrEndpointMalformed},
		{"unparsable", "https://fcm.googleapis.com/%zz", ErrEndpointMalformed},
		{"malformed wins over not allowed", "https://127.0.0.1", ErrEndpointMalformed},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := CheckEndpoint(tc.endpoint)
			if tc.want == nil {
				if err != nil {
					t.Fatalf("CheckEndpoint(%q) = %v, want nil", tc.endpoint, err)
				}
				return
			}
			if !errors.Is(err, tc.want) {
				t.Fatalf("CheckEndpoint(%q) = %v, want %v", tc.endpoint, err, tc.want)
			}
			if err.Error() != tc.want.Error() ||
				(tc.endpoint != "" && strings.Contains(err.Error(), tc.endpoint)) {
				t.Fatalf("error text quotes the endpoint: %q", err.Error())
			}
		})
	}
}

func TestIsApplePushHost(t *testing.T) {
	t.Parallel()
	tests := []struct {
		host string
		want bool
	}{
		{"web.push.apple.com", true},
		{"WEB.PUSH.APPLE.COM", true},
		{"push.apple.com", false},
		{"evilpush.apple.com", false},
		{"web.push.apple.com.evil.test", false},
		{"web.push.apple.com.", false},
		{"fcm.googleapis.com", false},
		{"", false},
		{".push.apple.com", false},
		{"a..push.apple.com", false},
		{"web.push.apple.com:443", false},
		{" web.push.apple.com", false},
		{"web.push.appİe.com", false},
		{"WEB.Push.Apple.Com", true},
	}
	for _, tc := range tests {
		t.Run(tc.host, func(t *testing.T) {
			t.Parallel()
			if got := IsApplePushHost(tc.host); got != tc.want {
				t.Fatalf("IsApplePushHost(%q) = %v, want %v", tc.host, got, tc.want)
			}
		})
	}
}
