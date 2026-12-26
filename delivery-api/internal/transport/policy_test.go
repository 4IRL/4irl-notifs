package transport

import (
	"net/netip"
	"testing"
)

func TestPublicOrPrivateNetworkAllow(testInstance *testing.T) {
	cases := []struct {
		address string
		want    bool
	}{
		{"10.0.0.1", true},
		{"172.20.0.5", true},
		{"192.168.1.1", true},
		{"172.16.0.1", true},
		{"172.31.255.255", true},
		{"172.32.0.1", true},
		{"fd00::1%eth0", true},
		{"fe80::1%eth0", false},
		{"fd00::1", true},
		{"::ffff:10.0.0.1", true},
		{"8.8.8.8", true},
		{"::ffff:8.8.8.8", true},
		{"127.0.0.1", false},
		{"169.254.169.254", false},
		{"100.64.0.1", false},
		{"0.0.0.0", false},
		{"::1", false},
		{"::ffff:127.0.0.1", false},
		{"::ffff:169.254.169.254", false},
		{"224.0.0.1", false},
		{"fe80::1", false},
	}
	for _, testCase := range cases {
		addr := netip.MustParseAddr(testCase.address)
		if got := (PublicOrPrivateNetwork{}).Allow(addr); got != testCase.want {
			testInstance.Errorf("PublicOrPrivateNetwork.Allow(%s) = %v, want %v", testCase.address, got, testCase.want)
		}
	}
	if (PublicOrPrivateNetwork{}).Allow(netip.Addr{}) {
		testInstance.Error("PublicOrPrivateNetwork allowed the zero address")
	}
}

func TestPublicOnlyMatchesIsPublicAddr(testInstance *testing.T) {
	for _, address := range []string{"10.0.0.1", "8.8.8.8", "127.0.0.1", "::ffff:10.0.0.1", "fd00::1"} {
		addr := netip.MustParseAddr(address)
		if (PublicOnly{}).Allow(addr) != IsPublicAddr(addr) {
			testInstance.Errorf("PublicOnly.Allow(%s) disagrees with IsPublicAddr", address)
		}
	}
}
