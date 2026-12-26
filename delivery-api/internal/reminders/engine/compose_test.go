package engine

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

func composeType(title, body string) reminders.CatalogType {
	return reminders.CatalogType{ID: "t", Templates: reminders.Templates{Title: title, Body: body}}
}

func labelled(count int, label func(int) string) []reminders.StoredItem {
	items := make([]reminders.StoredItem, count)
	for index := range items {
		items[index] = reminders.StoredItem{Item: reminders.Item{Key: fmt.Sprintf("k%04d", index), Label: label(index)}}
	}
	return items
}

func countLines(body string) int {
	lines := 0
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(line, "- ") {
			lines++
		}
	}
	return lines
}

func checkDisplay(t *testing.T, title, body string) {
	t.Helper()
	if err := message.ValidateDisplay(&message.Display{Title: title, Body: body}); err != nil {
		t.Fatalf("ValidateDisplay: %v", err)
	}
	if utf8.RuneCountInString(body) > MaxBodyRunes || len(body) > MaxBodyBytes || len(title) > MaxTitleBytes {
		t.Fatalf("over budget: %d runes %d bytes title %d", utf8.RuneCountInString(body), len(body), len(title))
	}
}

func TestComposeBasic(t *testing.T) {
	typ := composeType("{count} for {group}", "Due:\n{list}\n{more}")
	items := labelled(3, func(index int) string { return fmt.Sprintf("item%d", index) })
	title, body, kept, err := ComposeDigest(typ, "Home", items)
	if err != nil || kept != 3 {
		t.Fatalf("err %v kept %d", err, kept)
	}
	if title != "3 for Home" || body != "Due:\n- item0\n- item1\n- item2" {
		t.Fatalf("title %q body %q", title, body)
	}
	if strings.Contains(title+body, "{") {
		t.Fatal("placeholder left")
	}
}

func TestComposeTruncatesToRuneBudget(t *testing.T) {
	typ := composeType("t {count}", "{list}")
	items := labelled(400, func(index int) string { return strings.Repeat("x", 60) })
	title, body, kept, err := ComposeDigest(typ, "G", items)
	if err != nil {
		t.Fatal(err)
	}
	checkDisplay(t, title, body)
	if kept >= 400 || countLines(body) != kept {
		t.Fatalf("kept %d lines %d", kept, countLines(body))
	}
	wantMore := fmt.Sprintf("+%d more", 400-kept)
	if !strings.HasSuffix(body, "\n"+wantMore) {
		t.Fatalf("missing %q at end: %q", wantMore, body[len(body)-30:])
	}
	if title != "t 400" {
		t.Fatalf("count is pre-truncation: %q", title)
	}
}

func TestComposeExactBudgetFits(t *testing.T) {
	typ := composeType("t", "{list}")
	build := func(lastLabel int) []reminders.StoredItem {
		return labelled(20, func(index int) string {
			if index == 19 {
				return strings.Repeat("y", lastLabel)
			}
			return strings.Repeat("x", 98)
		})
	}
	// 19 lines of 100 runes + one of 2+79, joined by 19 newlines = exactly 2000.
	_, body, kept, err := ComposeDigest(typ, "G", build(79))
	if err != nil || kept != 20 || utf8.RuneCountInString(body) != 2000 {
		t.Fatalf("err %v kept %d runes %d", err, kept, utf8.RuneCountInString(body))
	}
	// One rune more must drop lines and add the +N more line.
	_, body, kept, err = ComposeDigest(typ, "G", build(80))
	if err != nil || kept >= 20 || !strings.HasSuffix(body, fmt.Sprintf("+%d more", 20-kept)) {
		t.Fatalf("err %v kept %d", err, kept)
	}
	if utf8.RuneCountInString(body) > MaxBodyRunes {
		t.Fatalf("runes %d", utf8.RuneCountInString(body))
	}
}

// The whole list fits only without a "+N more" line: it must not be truncated.
func TestComposeWholeListFitsWithoutMoreLine(t *testing.T) {
	typ := composeType("t", "{list}")
	// 19 lines of 100, one of 77, one of 3, plus 20 newlines = exactly 2000. Dropping the
	// 3-rune line would add "\n+1 more" (8), so only the whole list fits.
	items := labelled(21, func(index int) string {
		switch index {
		case 19:
			return strings.Repeat("y", 75)
		case 20:
			return "a"
		}
		return strings.Repeat("x", 98)
	})
	_, body, kept, err := ComposeDigest(typ, "G", items)
	if err != nil || kept != 21 || utf8.RuneCountInString(body) != 2000 {
		t.Fatalf("err %v kept %d runes %d", err, kept, utf8.RuneCountInString(body))
	}
}

func TestComposeInvalidTextNeverRefusedBySubmit(t *testing.T) {
	typ := composeType("t", "{list}")
	items := []reminders.StoredItem{{Item: reminders.Item{Key: "k\xff", Label: "bad\xffutf8"}}}
	title, body, _, err := ComposeDigest(typ, "G\xff", items)
	if err != nil {
		t.Fatal(err)
	}
	checkDisplay(t, title, body)
	if _, _, _, err := ComposeDigest(composeType("t", "a\x00{list}"), "G", items); !errors.Is(err, ErrMissingTemplate) {
		t.Fatalf("control char in template: %v", err)
	}
}

func TestComposeBytesBound(t *testing.T) {
	typ := composeType("t", "{list}")
	// 3-byte runes: 60 per label, line = 2 + 180 + 1 bytes = 183; runes well under 2000 for ~25 lines (65 runes each).
	items := labelled(60, func(index int) string { return strings.Repeat("世", 60) })
	title, body, kept, err := ComposeDigest(typ, "G", items)
	if err != nil {
		t.Fatal(err)
	}
	checkDisplay(t, title, body)
	if kept >= 60 || len(body) > MaxBodyBytes {
		t.Fatalf("kept %d bytes %d", kept, len(body))
	}
}

func TestComposeTitleByteCutOnRuneBoundary(t *testing.T) {
	typ := composeType("{group}", "{list}")
	group := strings.Repeat("a", 248) + "世" // 251 bytes
	title, body, _, err := ComposeDigest(typ, group, labelled(1, func(int) string { return "x" }))
	if err != nil {
		t.Fatal(err)
	}
	if len(title) != 248 || !utf8.ValidString(title) {
		t.Fatalf("title %d bytes valid=%v", len(title), utf8.ValidString(title))
	}
	checkDisplay(t, title, body)
}

func TestComposeTextNormalisation(t *testing.T) {
	typ := composeType("{group}: {list}", "G={group}\n{list}")
	items := []reminders.StoredItem{
		{Item: reminders.Item{Key: "a", Label: "two\nlines\tand\x00ctrl"}},
		{Item: reminders.Item{Key: "emptykey", Label: "   \n "}},
	}
	title, body, kept, err := ComposeDigest(typ, "Ho\nme", items)
	if err != nil || kept != 2 {
		t.Fatalf("err %v kept %d", err, kept)
	}
	if strings.ContainsAny(title, "\n\t\x00") {
		t.Fatalf("title %q", title)
	}
	if body != "G=Ho me\n- two lines and ctrl\n- emptykey" {
		t.Fatalf("body %q", body)
	}
	checkDisplay(t, title, body)
}

func TestComposeNoTrailingWhitespaceWhenMoreEmpty(t *testing.T) {
	typ := composeType("t", "{list}\n\n{more}")
	_, body, _, err := ComposeDigest(typ, "G", labelled(2, func(int) string { return "x" }))
	if err != nil || body != "- x\n- x" {
		t.Fatalf("err %v body %q", err, body)
	}
}

func TestComposeBadTemplates(t *testing.T) {
	one := labelled(1, func(int) string { return "x" })
	cases := map[string]struct {
		typ   reminders.CatalogType
		group string
	}{
		"empty title":        {composeType("  ", "{list}"), "G"},
		"empty body":         {composeType("t", ""), "G"},
		"unknown":            {composeType("t", "{label}"), "G"},
		"only more":          {composeType("t", "{more}"), "G"},
		"title only list":    {composeType("{more}", "{list}"), ""},
		"fixed over runes":   {composeType("t", strings.Repeat("a", 1950)+"{list}"), "G"},
		"fixed over bytes":   {composeType("t", strings.Repeat("世", 1300)+"{list}"), "G"},
		"group repeated":     {composeType("t", "{group}{group}{group}{group}{group}{group}{group}{group}{group}{group}{list}"), strings.Repeat("g", 200)},
		"fixed fits no line": {composeType("t", strings.Repeat("a", 1890)+"{list}"), "G"},
		"stray close brace":  {composeType("t", "a } {list}"), "G"},
		"unclosed brace":     {composeType("t", "{list"), "G"},
		"unclosed title":     {composeType("{count", "{list}"), "G"},
	}
	for name, testCase := range cases {
		if _, _, _, err := ComposeDigest(testCase.typ, testCase.group, one); !errors.Is(err, ErrMissingTemplate) {
			t.Errorf("%s: err %v", name, err)
		}
	}
}

func TestComposeLabelCap(t *testing.T) {
	typ := composeType("t", "{list}")
	cases := map[string]reminders.StoredItem{
		"ascii":      {Item: reminders.Item{Key: "k", Label: strings.Repeat("x", 5000)}},
		"multibyte":  {Item: reminders.Item{Key: "k", Label: strings.Repeat("世", 5000)}},
		"empty+long": {Item: reminders.Item{Key: strings.Repeat("k", 5000), Label: ""}},
	}
	for name, item := range cases {
		title, body, kept, err := ComposeDigest(typ, "G", []reminders.StoredItem{item})
		if err != nil || kept != 1 {
			t.Fatalf("%s: err %v kept %d", name, err, kept)
		}
		checkDisplay(t, title, body)
		label := strings.TrimPrefix(body, "- ")
		if utf8.RuneCountInString(label) != MaxLabelRunes || !strings.HasSuffix(label, "…") {
			t.Errorf("%s: label %d runes", name, utf8.RuneCountInString(label))
		}
	}
}

func TestComposeKeptAtLeastOneAtLimit(t *testing.T) {
	// Fixed text that exactly leaves room for one maximum line plus the +N more line.
	more := "\n+" + strings.Repeat("9", maxMoreDigits) + " more"
	reserve := MaxLabelRunes + 3 + utf8.RuneCountInString(more)
	typ := composeType("t", strings.Repeat("a", MaxBodyRunes-reserve-1)+"\n{list}")
	items := labelled(5, func(int) string { return strings.Repeat("x", 5000) })
	title, body, kept, err := ComposeDigest(typ, "G", items)
	if err != nil || kept < 1 {
		t.Fatalf("err %v kept %d", err, kept)
	}
	checkDisplay(t, title, body)
}

func TestComposeKeptPlusDroppedEqualsCount(t *testing.T) {
	typ := composeType("t", "Items {count}:\n{list}\n{more}")
	items := labelled(250, func(index int) string { return strings.Repeat("w", 40+index%7) })
	title, body, kept, err := ComposeDigest(typ, "G", items)
	if err != nil {
		t.Fatal(err)
	}
	checkDisplay(t, title, body)
	var dropped int
	if _, err := fmt.Sscanf(body[strings.LastIndex(body, "+"):], "+%d more", &dropped); err != nil {
		t.Fatal(err)
	}
	if kept+dropped != 250 || countLines(body) != kept {
		t.Fatalf("kept %d dropped %d lines %d", kept, dropped, countLines(body))
	}
}
