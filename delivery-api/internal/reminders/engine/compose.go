package engine

import (
	"errors"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
	"github.com/4IRL/4irl-notifs/delivery-api/internal/reminders"
)

// ErrMissingTemplate means the type's templates cannot produce a usable digest
// (D14): empty, an unknown placeholder, renders blank, or fixed text too long.
var ErrMissingTemplate = errors.New("reminders: missing or unusable template")

// maxMoreDigits is the width N is assumed to have when checking fixed text.
const maxMoreDigits = 10

type templatePart struct {
	name    string // placeholder name; empty for literal text
	literal string
}

// parseTemplate splits text into literal and placeholder parts. It returns
// false for an unknown placeholder or a stray brace.
func parseTemplate(text string) ([]templatePart, bool) {
	var parts []templatePart
	for len(text) > 0 {
		open := strings.IndexAny(text, "{}")
		if open < 0 {
			parts = append(parts, templatePart{literal: text})
			break
		}
		if text[open] == '}' {
			return nil, false
		}
		if open > 0 {
			parts = append(parts, templatePart{literal: text[:open]})
		}
		closing := strings.IndexByte(text[open:], '}')
		if closing < 0 {
			return nil, false
		}
		name := text[open+1 : open+closing]
		switch name {
		case "group", "count", "list", "more":
		default:
			return nil, false
		}
		parts = append(parts, templatePart{name: name})
		text = text[open+closing+1:]
	}
	return parts, true
}

func hasPlaceholder(parts []templatePart, name string) bool {
	for _, part := range parts {
		if part.name == name {
			return true
		}
	}
	return false
}

// normalizeText replaces runs of whitespace and control characters with one
// space and trims.
func normalizeText(text string) string {
	return strings.Join(strings.FieldsFunc(text, func(char rune) bool {
		return unicode.IsSpace(char) || unicode.IsControl(char)
	}), " ")
}

func capRunes(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return string([]rune(text)[:limit-1]) + "…"
}

func cutBytes(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

func expand(parts []templatePart, values map[string]string) string {
	var builder strings.Builder
	for _, part := range parts {
		if part.name == "" {
			builder.WriteString(part.literal)
		} else {
			builder.WriteString(values[part.name])
		}
	}
	return builder.String()
}

func fitsBody(body string) bool {
	return utf8.RuneCountInString(body) <= MaxBodyRunes && len(body) <= MaxBodyBytes
}

// ComposeDigest fills the type's templates (D14). items arrive sorted
// ascending by stage instant then key. It returns the title, the body, and
// kept, the number of list lines in the body. A body template without {list}
// has nothing to drop, so kept is len(items). Any unusable template gives
// ErrMissingTemplate, never a truncated or blank message.
func ComposeDigest(typ reminders.CatalogType, groupLabel string, items []reminders.StoredItem) (string, string, int, error) {
	titleParts, titleOK := parseTemplate(typ.Templates.Title)
	bodyParts, bodyOK := parseTemplate(typ.Templates.Body)
	if !titleOK || !bodyOK || strings.TrimSpace(typ.Templates.Title) == "" || strings.TrimSpace(typ.Templates.Body) == "" {
		return "", "", 0, ErrMissingTemplate
	}
	group := normalizeText(strings.ToValidUTF8(groupLabel, ""))
	count := len(items)
	lines := make([]string, count)
	labels := make([]string, count)
	for index, item := range items {
		label := normalizeText(strings.ToValidUTF8(item.Label, ""))
		if label == "" {
			label = normalizeText(strings.ToValidUTF8(item.Key, ""))
		}
		if label == "" {
			label = "item"
		}
		labels[index] = capRunes(label, MaxLabelRunes)
		lines[index] = "- " + labels[index]
	}
	moreText := func(kept int) string {
		if kept >= count {
			return ""
		}
		return fmt.Sprintf("+%d more", count-kept)
	}
	hasList := hasPlaceholder(bodyParts, "list")
	hasMore := hasPlaceholder(bodyParts, "more")
	renderBody := func(kept int, more string) string {
		body := expand(bodyParts, map[string]string{
			"group": group,
			"count": fmt.Sprint(count),
			"list":  strings.Join(lines[:kept], "\n"),
			"more":  more,
		})
		if !hasMore && more != "" {
			body += "\n" + more
		}
		return strings.TrimRightFunc(body, unicode.IsSpace)
	}

	kept := count
	if hasList && count > 0 {
		// Fixed text (no lines, N at ten digits) plus one maximum capped line must fit.
		fixed := renderBody(0, "+"+strings.Repeat("9", maxMoreDigits)+" more")
		reserveRunes := utf8.RuneCountInString(fixed) + MaxLabelRunes + 3
		reserveBytes := len(fixed) + 4*MaxLabelRunes + 3
		if reserveRunes > MaxBodyRunes || reserveBytes > MaxBodyBytes {
			return "", "", 0, ErrMissingTemplate
		}
		low, high := 1, count-1 // largest kept in [low, high] that fits; kept=1 is guaranteed
		if fitsBody(renderBody(count, "")) {
			low, high = count, count // the whole list fits (no +N line needed)
		}
		for low < high {
			middle := (low + high + 1) / 2
			if fitsBody(renderBody(middle, moreText(middle))) {
				low = middle
			} else {
				high = middle - 1
			}
		}
		kept = low
	}
	body := renderBody(kept, moreText(kept))
	if strings.TrimSpace(body) == "" || !fitsBody(body) {
		return "", "", 0, ErrMissingTemplate
	}

	title := normalizeText(expand(titleParts, map[string]string{
		"group": group,
		"count": fmt.Sprint(count),
		"list":  strings.Join(labels, ", "),
		"more":  moreText(kept),
	}))
	title = strings.TrimSpace(cutBytes(title, MaxTitleBytes))
	if title == "" {
		return "", "", 0, ErrMissingTemplate
	}
	// A template holding a character Submit would refuse is a template problem.
	if err := message.ValidateDisplay(&message.Display{Title: title, Body: body}); err != nil {
		return "", "", 0, ErrMissingTemplate
	}
	return title, body, kept, nil
}
