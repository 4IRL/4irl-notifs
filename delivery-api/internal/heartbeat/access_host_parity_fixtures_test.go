package heartbeat

// AccessParityHost is the one registered Access host every parity fixture is judged against.
const AccessParityHost = "parity.example.com"

// AccessParityFixture is one probe URL case with the ownership answer all three callers of
// SendsAccessToken (the checker tick, the VPS prober and the watchdog targets) must agree on.
type AccessParityFixture struct {
	Name        string
	URL         string
	External    bool
	HasOwnToken bool
	// Owned is the expected answer: the outside watchdog alone probes this check.
	Owned bool
	// UnitOnly marks a case that cannot be stored as a probe check (the store requires https), so
	// only the unit-level tables run it.
	UnitOnly bool
}

// AccessParityFixtures is the single shared case list. It is exported from this test file only so the
// integration (heartbeat_test) table and the prober unit table read the same slice. Tests must not
// mutate it (no append, no sort).
var AccessParityFixtures = []AccessParityFixture{
	{Name: "plain registered host", URL: "https://parity.example.com/health", External: true, Owned: true},
	{Name: "trailing dot host", URL: "https://parity.example.com./health", External: true, Owned: true},
	{Name: "upper case host", URL: "https://PARITY.Example.com/health", External: true, Owned: true},
	{Name: "port 443", URL: "https://parity.example.com:443/health", External: true, Owned: true},
	{Name: "port 8443", URL: "https://parity.example.com:8443/health", External: true, Owned: false},
	{Name: "subdomain of registered host", URL: "https://sub.parity.example.com/health", External: true, Owned: false},
	{Name: "userinfo", URL: "https://user:pw@parity.example.com/health", External: true, Owned: true},
	{Name: "own token not external", URL: "https://parity.example.com/health", External: false, HasOwnToken: true, Owned: false},
	{Name: "not external no token", URL: "https://parity.example.com/health", External: false, Owned: false},
	{Name: "unregistered host", URL: "https://elsewhere.example.com/health", External: true, Owned: false},
	{Name: "http scheme", URL: "http://parity.example.com/health", External: true, Owned: false, UnitOnly: true},
}
