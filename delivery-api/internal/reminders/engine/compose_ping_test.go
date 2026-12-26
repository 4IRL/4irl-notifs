package engine

import (
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

func pingType(title, body string) reminders.CatalogType {
	typ := composeType(title, body)
	typ.Stages = []string{"due", "overdue"}
	return typ
}

func pingItem(label string, stages ...reminders.Stage) reminders.StoredItem {
	return reminders.StoredItem{Item: reminders.Item{Key: "key-1", Label: label, Stages: stages}}
}

func TestComposePingRendersLabelGroupAndStageInZone(t *testing.T) {
	zone := time.FixedZone("plus13", 13*3600)
	// 2026-01-01 23:30 UTC is 2026-01-02 12:30 at UTC+13: a different local date.
	due := time.Date(2026, 1, 1, 23, 30, 0, 0, time.UTC)
	typ := pingType("{label} in {group}", "Due {due}; overdue [{overdue}]")
	title, body, err := ComposePing(typ, "Home", pingItem("Rent", reminders.Stage{Name: "due", At: due}), zone)
	if err == nil {
		minus, minusBody, minusErr := ComposePing(typ, "Home", pingItem("Rent", reminders.Stage{Name: "due", At: due}), time.FixedZone("minus8", -8*3600))
		if minusErr != nil || minus != "Rent in Home" || minusBody != "Due Thu 1 Jan 15:30; overdue []" {
			t.Fatalf("negative zone: %q %q %v", minus, minusBody, minusErr)
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	if title != "Rent in Home" || body != "Due Fri 2 Jan 12:30; overdue []" {
		t.Fatalf("title %q body %q", title, body)
	}
	checkDisplay(t, title, body)
	if strings.Contains(title+body, "{") {
		t.Fatal("placeholder left")
	}
}

func TestComposePingBadTemplates(t *testing.T) {
	cases := map[string][2]string{
		"count in ping":    {"{count}", "b"},
		"unknown":          {"{nope}", "b"},
		"empty title":      {"", "b"},
		"empty body":       {"t", ""},
		"blank body":       {"t", "{overdue}"},
		"blank title":      {"{overdue}", "b"},
		"stray brace":      {"t", "b}"},
		"unterminated":     {"t", "{label"},
		"whitespace title": {"  ", "b"},
	}
	for name, tpl := range cases {
		t.Run(name, func(t *testing.T) {
			_, _, err := ComposePing(pingType(tpl[0], tpl[1]), "G", pingItem("x"), time.UTC)
			if !errors.Is(err, ErrMissingTemplate) {
				t.Fatalf("err %v", err)
			}
		})
	}
}

func TestComposeDigestRejectsLabelPlaceholder(t *testing.T) {
	if _, _, _, err := ComposeDigest(composeType("{label}", "b {list}"), "G", labelled(1, func(int) string { return "a" })); !errors.Is(err, ErrMissingTemplate) {
		t.Fatalf("err %v", err)
	}
}

func TestComposePingBounds(t *testing.T) {
	long := strings.Repeat("é", 400)
	title, body, err := ComposePing(pingType("{label}", "{label}{label}{label}{label}{label}{label}{label}{label}"), "G", pingItem(long), time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	checkDisplay(t, title, body)
	if !utf8.ValidString(title) || !utf8.ValidString(body) {
		t.Fatal("invalid utf8")
	}
	// A body far over both bounds is cut with a final ellipsis.
	huge := strings.Repeat("日", 3000)
	_, body, err = ComposePing(pingType("t", huge), "G", pingItem("x"), time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(body, "…") || utf8.RuneCountInString(body) > MaxBodyRunes || len(body) > MaxBodyBytes || !utf8.ValidString(body) {
		t.Fatalf("body %d runes %d bytes", utf8.RuneCountInString(body), len(body))
	}
	// Multibyte title cut on a rune boundary.
	title, _, err = ComposePing(pingType(strings.Repeat("日", 200), "b"), "G", pingItem("x"), time.UTC)
	if err != nil || len(title) > MaxTitleBytes || !utf8.ValidString(title) {
		t.Fatalf("title %d err %v", len(title), err)
	}
}

func TestComposePingLabelNormalisation(t *testing.T) {
	title, _, err := ComposePing(pingType("{label}", "b"), "G", pingItem("a\n\tb\x07c"), time.UTC)
	if err != nil || title != "a b c" {
		t.Fatalf("title %q err %v", title, err)
	}
	title, _, err = ComposePing(pingType("{label}", "b"), "G", pingItem(" \n "), time.UTC)
	if err != nil || title != "key-1" {
		t.Fatalf("fallback title %q err %v", title, err)
	}
}

func TestComposePingBodyExactEdges(t *testing.T) {
	// Exactly 2000 ASCII runes fit uncut.
	exact := strings.Repeat("a", MaxBodyRunes)
	_, body, err := ComposePing(pingType("t", exact), "G", pingItem("x"), nil)
	if err != nil || body != exact {
		t.Fatalf("exact: len %d err %v", len(body), err)
	}
	// 2001 runes are cut to 1999 plus the ellipsis.
	_, body, err = ComposePing(pingType("t", exact+"a"), "G", pingItem("x"), nil)
	if err != nil || body != strings.Repeat("a", MaxBodyRunes-1)+"…" {
		t.Fatalf("rune cut: runes %d err %v", utf8.RuneCountInString(body), err)
	}
	// 1400 three-byte runes (4200 bytes, under the rune cap) are cut by bytes.
	_, body, err = ComposePing(pingType("t", strings.Repeat("日", 1400)), "G", pingItem("x"), nil)
	if err != nil || len(body) != 4095 || !strings.HasSuffix(body, "日…") {
		t.Fatalf("byte cut: bytes %d err %v", len(body), err)
	}
}

func TestComposePingUserTextCannotInjectPlaceholders(t *testing.T) {
	typ := pingType("{label}", "{label} / {group} / {due}")
	item := pingItem("a {due} b", reminders.Stage{Name: "due", At: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)})
	title, body, err := ComposePing(typ, "g\n{x}", item, time.UTC)
	if err != nil || strings.ContainsAny(title+body, "{}") {
		t.Fatalf("title %q body %q err %v", title, body, err)
	}
	if body != "a (due) b / g (x) / Thu 1 Jan 00:00" {
		t.Fatalf("body %q", body)
	}
}

func TestComposePingStageNamedLikePlaceholderDoesNotShadow(t *testing.T) {
	typ := pingType("{label}", "{group}")
	typ.Stages = []string{"label", "group"}
	item := pingItem("Rent", reminders.Stage{Name: "label", At: time.Now()}, reminders.Stage{Name: "other", At: time.Now()})
	title, body, err := ComposePing(typ, "Home", item, time.UTC)
	if err != nil || title != "Rent" || body != "Home" {
		t.Fatalf("title %q body %q err %v", title, body, err)
	}
}

func TestComposePingLabelFallbackToItem(t *testing.T) {
	item := reminders.StoredItem{}
	title, _, err := ComposePing(pingType("{label}", "b"), "G", item, time.UTC)
	if err != nil || title != "item" {
		t.Fatalf("title %q err %v", title, err)
	}
}

func TestComposePingRejectsListAndMore(t *testing.T) {
	for _, body := range []string{"{list}", "{more}"} {
		if _, _, err := ComposePing(pingType("t", body), "G", pingItem("x"), time.UTC); !errors.Is(err, ErrMissingTemplate) {
			t.Fatalf("%s err %v", body, err)
		}
	}
}

func TestComposePingRefusedDisplayIsMissingTemplate(t *testing.T) {
	if _, _, err := ComposePing(pingType("t", "bell \x07 here"), "G", pingItem("x"), time.UTC); !errors.Is(err, ErrMissingTemplate) {
		t.Fatalf("body err %v", err)
	}
	if _, _, err := ComposePing(pingType("bad \xff", "b"), "G", pingItem("x"), time.UTC); !errors.Is(err, ErrMissingTemplate) {
		t.Fatalf("title err %v", err)
	}
}
