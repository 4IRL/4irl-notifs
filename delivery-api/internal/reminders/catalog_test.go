package reminders

import (
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"
)

type catalogCase struct {
	Name    string          `json:"name"`
	Catalog json.RawMessage `json:"catalog"`
	Raw     *string         `json:"raw"`
	Valid   bool            `json:"valid"`
	Field   *string         `json:"field"`
}

func loadCatalogCases(t *testing.T) []catalogCase {
	t.Helper()
	data, err := os.ReadFile("catalog_cases.json")
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var cases []catalogCase
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	if len(cases) == 0 {
		t.Fatal("fixture is empty")
	}
	return cases
}

func (testCase catalogCase) body(t *testing.T) []byte {
	t.Helper()
	if (testCase.Raw != nil) == (testCase.Catalog != nil) {
		t.Fatalf("case %q must have exactly one of catalog and raw", testCase.Name)
	}
	if testCase.Raw != nil {
		return []byte(*testCase.Raw)
	}
	return []byte(testCase.Catalog)
}

func TestParseCatalogFixture(t *testing.T) {
	seen := map[string]bool{}
	for _, testCase := range loadCatalogCases(t) {
		if seen[testCase.Name] {
			t.Fatalf("duplicate case name %q", testCase.Name)
		}
		seen[testCase.Name] = true
		t.Run(testCase.Name, func(t *testing.T) {
			_, err := ParseCatalog(testCase.body(t))
			if testCase.Valid {
				if err != nil {
					t.Fatalf("want valid, got %v", err)
				}
				return
			}
			var validationErr *ValidationError
			if !errors.As(err, &validationErr) {
				t.Fatalf("want *ValidationError, got %v", err)
			}
			if testCase.Field == nil {
				t.Fatal("invalid case needs a field")
			}
			if validationErr.Field != *testCase.Field {
				t.Fatalf("field = %q (%s), want %q", validationErr.Field, validationErr.Problem, *testCase.Field)
			}
		})
	}
}

func fixtureProblem(name string) (string, bool) {
	explicit := map[string]string{
		"malformed JSON":                              problemMalformed,
		"empty body is malformed":                     problemMalformed,
		"trailing data after the object":              problemTrailing,
		"trailing closing brace":                      problemTrailing,
		"trailing bare word":                          problemTrailing,
		"duplicate slot_minutes key":                  problemDuplicateKey,
		"duplicate key in caps":                       problemDuplicateKey,
		"duplicate id key in a type":                  problemDuplicateKey,
		"duplicate title key in templates":            problemDuplicateKey,
		"case variant Slot_Minutes is an unknown key": problemUnknownKey,
		"top-level array":                             problemWrongType,
		"top-level number":                            problemWrongType,
	}
	if want, ok := explicit[name]; ok {
		return want, true
	}
	switch {
	case strings.HasPrefix(name, "unknown key in"), strings.HasPrefix(name, "unknown key at"),
		strings.HasPrefix(name, "case variant"):
		return problemUnknownKey, true
	case strings.HasPrefix(name, "null "):
		return problemNull, true
	case strings.Contains(name, " as a"):
		return problemWrongType, true
	}
	return "", false
}

func TestParseCatalogFixtureProblems(t *testing.T) {
	checked := 0
	for _, testCase := range loadCatalogCases(t) {
		want, ok := fixtureProblem(testCase.Name)
		if !ok {
			continue
		}
		checked++
		_, err := ParseCatalog(testCase.body(t))
		var validationErr *ValidationError
		if !errors.As(err, &validationErr) || validationErr.Problem != want {
			t.Errorf("%s: err = %v, want problem %q", testCase.Name, err, want)
		}
	}
	if checked < 50 {
		t.Fatalf("checked only %d rows", checked)
	}
}

func TestParseCatalogRejectsInvalidUTF8(t *testing.T) {
	raw := []byte("{\"version\":1,\"slot_minutes\":15,\"types\":[{\"id\":\"p\",\"kind\":\"ping\",\"stages\":[\"s\"],\"templates\":{\"title\":\"a\xffb\",\"body\":\"b\"}}]}")
	_, err := ParseCatalog(raw)
	var validationErr *ValidationError
	if !errors.As(err, &validationErr) || validationErr.Field != "$" || validationErr.Problem != problemMalformed {
		t.Fatalf("err = %v, want malformed JSON at $", err)
	}
}

func TestParseCatalogRejectsDeepNesting(t *testing.T) {
	inputs := map[string]string{
		"arrays":                "" + strings.Repeat("[", 100000),
		"objects":               strings.Repeat(`{"a":`, 100000),
		"inside an unknown key": `{"version":1,"slot_minutes":15,"x":` + strings.Repeat("[", 100000),
	}
	for name, input := range inputs {
		_, err := ParseCatalog([]byte(input))
		var validationErr *ValidationError
		if !errors.As(err, &validationErr) || validationErr.Field != "$" || validationErr.Problem != problemMalformed {
			t.Errorf("%s: err = %v, want malformed JSON at $", name, err)
		}
	}
}

func TestParseCatalogCanonicalDefaults(t *testing.T) {
	raw := `{"version":1,"slot_minutes":5,"types":[
		{"id":"p","kind":"ping","stages":["s"],"templates":{"title":"t","body":"{s}"}},
		{"id":"d","kind":"digest","stages":["s"],"digest_window":"since_last","defaults":{"enabled":false},"templates":{"title":"t","body":"b"}}]}`
	catalog, err := ParseCatalog([]byte(raw))
	if err != nil {
		t.Fatal(err)
	}
	wantCaps := CatalogCaps{Items: 2000, Groups: 200, Persons: 500, SendsPerTick: 100}
	if catalog.Caps != wantCaps {
		t.Fatalf("caps = %+v", catalog.Caps)
	}
	ping := catalog.Types[0]
	if !ping.Defaults.Enabled || ping.Defaults.Routing != CatalogRoutingNtfy ||
		ping.Defaults.Cadence == nil || ping.Defaults.Cadence.Every != CatalogEveryOnce ||
		ping.ExpiresAfterSeconds != 604800 {
		t.Fatalf("ping defaults = %+v", ping)
	}
	digest := catalog.Types[1]
	if digest.Defaults.Enabled || digest.Defaults.Cadence != nil || digest.Defaults.Routing != CatalogRoutingNtfy {
		t.Fatalf("digest defaults = %+v", digest.Defaults)
	}
	if catalog.Types[0].ID != "p" || catalog.Types[1].ID != "d" {
		t.Fatal("type order changed")
	}
}

func TestParseCatalogRoundTrip(t *testing.T) {
	for _, testCase := range loadCatalogCases(t) {
		if !testCase.Valid {
			continue
		}
		first, err := ParseCatalog(testCase.body(t))
		if err != nil {
			t.Fatalf("%s: %v", testCase.Name, err)
		}
		marshalled, err := json.Marshal(first)
		if err != nil {
			t.Fatal(err)
		}
		second, err := ParseCatalog(marshalled)
		if err != nil {
			t.Fatalf("%s: reparse: %v", testCase.Name, err)
		}
		if !reflect.DeepEqual(first, second) {
			t.Fatalf("%s: round trip differs:\n%+v\n%+v", testCase.Name, first, second)
		}
	}
}

func canonicalHandBuilt() Catalog {
	return Catalog{
		Version: 1, SlotMinutes: 15,
		Caps: CatalogCaps{Items: 2000, Groups: 200, Persons: 500, SendsPerTick: 100},
		Types: []CatalogType{{
			ID: "p", Kind: CatalogKindPing, Stages: []string{"due"},
			Defaults:            TypeDefaults{Enabled: true, Routing: CatalogRoutingNtfy, Cadence: &Cadence{Every: CatalogEveryOnce}},
			ExpiresAfterSeconds: 604800,
			Templates:           Templates{Title: "t", Body: "{due}"},
		}},
	}
}

func TestValidateCatalogRefusesNonCanonical(t *testing.T) {
	if err := ValidateCatalog(canonicalHandBuilt()); err != nil {
		t.Fatalf("canonical refused: %v", err)
	}
	cases := []struct {
		name   string
		change func(*Catalog)
		field  string
	}{
		{"zero items", func(c *Catalog) { c.Caps.Items = 0 }, "caps.items"},
		{"zero groups", func(c *Catalog) { c.Caps.Groups = 0 }, "caps.groups"},
		{"zero persons", func(c *Catalog) { c.Caps.Persons = 0 }, "caps.persons"},
		{"zero sends per tick", func(c *Catalog) { c.Caps.SendsPerTick = 0 }, "caps.sends_per_tick"},
		{"zero expiry", func(c *Catalog) { c.Types[0].ExpiresAfterSeconds = 0 }, "types[0].expires_after_seconds"},
		{"empty routing", func(c *Catalog) { c.Types[0].Defaults.Routing = "" }, "types[0].defaults.routing"},
		{"ping without cadence", func(c *Catalog) { c.Types[0].Defaults.Cadence = nil }, "types[0].defaults.cadence"},
		{"digest with cadence", func(c *Catalog) {
			c.Types[0].Kind = CatalogKindDigest
			c.Types[0].DigestWindow = CatalogWindowState
			c.Types[0].Templates.Body = "b"
		}, "types[0].defaults.cadence"},
		{"ping with digest window", func(c *Catalog) { c.Types[0].DigestWindow = CatalogWindowState }, "types[0].digest_window"},
		{"every_n_days with zero days", func(c *Catalog) {
			c.Types[0].Defaults.Cadence = &Cadence{Every: CatalogEveryNDays}
		}, "types[0].defaults.cadence.days"},
		{"unknown kind", func(c *Catalog) { c.Types[0].Kind = "nudge" }, "types[0].kind"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			catalog := canonicalHandBuilt()
			testCase.change(&catalog)
			var validationErr *ValidationError
			if !errors.As(ValidateCatalog(catalog), &validationErr) || validationErr.Field != testCase.field {
				t.Fatalf("want field %q, got %v", testCase.field, validationErr)
			}
		})
	}
}

func TestMaximalCatalogFitsBodyCap(t *testing.T) {
	var types []map[string]any
	stages := make([]string, 0, MaxCatalogStages)
	for index := 0; index < MaxCatalogStages; index++ {
		stages = append(stages, "s"+strings.Repeat("a", 61)+string(rune('a'+index)))
	}
	title := strings.Repeat("\U0001F600", MaxCatalogTitleRunes)
	body := strings.Repeat("\U0001F600", MaxCatalogBodyRunes)
	for index := 0; index < MaxCatalogTypes; index++ {
		typeID := "t" + strings.Repeat("b", 60) + string(rune('a'+index/26)) + string(rune('a'+index%26))
		types = append(types, map[string]any{
			"id": typeID, "kind": "ping", "stages": stages,
			"defaults": map[string]any{
				"enabled": true, "routing": "personal",
				"cadence": map[string]any{"every": "every_n_days", "days": 366},
			},
			"expires_after_seconds": 31536000,
			"templates":             map[string]any{"title": title, "body": body},
		})
	}
	if len(stages[0]) != 63 || utf8.RuneCountInString(title) != MaxCatalogTitleRunes ||
		utf8.RuneCountInString(body) != MaxCatalogBodyRunes || len(types) != MaxCatalogTypes ||
		len(stages) != MaxCatalogStages || len(types[MaxCatalogTypes-1]["id"].(string)) != 63 {
		t.Fatal("generated catalog is not maximal")
	}
	raw, err := json.Marshal(map[string]any{"version": 1, "slot_minutes": 5, "types": types})
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) > 400000 {
		t.Fatalf("compact raw UTF-8 JSON is %d bytes, want <= 400000", len(raw))
	}
	if _, err := ParseCatalog(raw); err != nil {
		t.Fatalf("maximal catalog refused: %v", err)
	}
}

func TestCatalogErrorsNeverEchoInput(t *testing.T) {
	tokens := []string{"SECRETPLACEHOLDER", "SECRETUNKNOWNKEY", "SECRETDUPKEY", "SECRETWRONGTYPE", "SECRETMALFORMED", "SECRETNESTED"}
	prefix := `{"version":1,"slot_minutes":15,`
	typeJSON := func(extra, body string) string {
		return `"types":[{"id":"p","kind":"ping","stages":["s"]` + extra + `,"templates":{"title":"t","body":"` + body + `"}}]}`
	}
	inputs := []struct {
		input, field, problem string
	}{
		{prefix + typeJSON("", "{SECRETPLACEHOLDER}"), "types[0].templates.body", problemBadPlaceholder},
		{prefix + typeJSON(`,"SECRETUNKNOWNKEY":1`, "b"), "types[0]", problemUnknownKey},
		{prefix + typeJSON(`,"defaults":{"SECRETNESTED":1}`, "b"), "types[0].defaults", problemUnknownKey},
		{prefix + `"caps":{"SECRETDUPKEY":1,"SECRETDUPKEY":2},` + typeJSON("", "b"), "caps", problemUnknownKey},
		{`{"version":1,"slot_minutes":15,"slot_minutes":15,` + typeJSON("", "b"), "$", problemDuplicateKey},
		{`{"version":1,"slot_minutes":"SECRETWRONGTYPE","types":[]}`, "slot_minutes", problemWrongType},
		{`{"version": SECRETMALFORMED`, "$", problemMalformed},
	}
	for index, testCase := range inputs {
		_, err := ParseCatalog([]byte(testCase.input))
		var validationErr *ValidationError
		if !errors.As(err, &validationErr) {
			t.Fatalf("input %d: want *ValidationError, got %v", index, err)
		}
		if validationErr.Field != testCase.field || validationErr.Problem != testCase.problem {
			t.Errorf("input %d: got %q / %q, want %q / %q", index,
				validationErr.Field, validationErr.Problem, testCase.field, testCase.problem)
		}
		for _, token := range tokens {
			for _, text := range []string{validationErr.Field, validationErr.Problem, validationErr.Error()} {
				if strings.Contains(text, token) {
					t.Errorf("input %d: %q echoes %q", index, text, token)
				}
			}
		}
	}
}
