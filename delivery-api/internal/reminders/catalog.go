package reminders

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"slices"
	"strconv"
	"unicode"
	"unicode/utf8"

	"github.com/4IRL/4irl-notifs/delivery-api/internal/message"
)

// The catalog document (v1) an app stores on the hub: slot size, caps and
// reminder types. ParseCatalog is the only place a default is filled in, so a
// Catalog returned by it is canonical. ValidateCatalog rejects a non-canonical
// value (a zero cap, an empty routing) and never fills anything.

// CatalogVersion is the only accepted document version.
const CatalogVersion = 1

// Reminder type kinds.
const (
	CatalogKindPing      = "ping"
	CatalogKindDigest    = "digest"
	CatalogKindLookahead = "lookahead"
)

// Digest windows.
const (
	CatalogWindowState     = "state"
	CatalogWindowSinceLast = "since_last"
)

// Routing values (the P1 preferences CHECK set).
const (
	CatalogRoutingNtfy     = "ntfy"
	CatalogRoutingPersonal = "personal"
	CatalogRoutingBoth     = "both"
)

// Cadence values (the P1 preferences CHECK set).
const (
	CatalogEveryOnce   = "once"
	CatalogEveryDaily  = "daily"
	CatalogEveryNDays  = "every_n_days"
	CatalogEveryWeekly = "weekly"
)

// Cadence and lookahead day bounds.
const (
	MinCadenceDays   = 1
	MaxCadenceDays   = 366
	MinLookaheadDays = 1
	MaxLookaheadDays = 28
)

// Type and stage count bounds.
const (
	MinCatalogTypes  = 1
	MaxCatalogTypes  = 50
	MinCatalogStages = 1
	MaxCatalogStages = 16
)

// Template length bounds, in runes.
const (
	MinCatalogTemplateRunes = 1
	MaxCatalogTitleRunes    = 120
	MaxCatalogBodyRunes     = 1500
)

// maxCatalogJSONDepth bounds nesting while parsing; the document is 5 deep.
const maxCatalogJSONDepth = 8

// maxCatalogInt keeps a parsed integer far from int overflow.
const maxCatalogInt = 1 << 40

// Cap bounds and defaults (a later discovery endpoint exposes these bounds to clients as cap_bounds).
const (
	MinItems     = 1
	MaxItems     = 20000
	DefaultItems = 2000

	MinGroups     = 1
	MaxGroups     = 2000
	DefaultGroups = 200

	MinPersons     = 1
	MaxPersons     = 5000
	DefaultPersons = 500

	MinSendsPerTick     = 1
	MaxSendsPerTick     = 1000
	DefaultSendsPerTick = 100

	MinExpiresAfterSeconds     = 3600
	MaxExpiresAfterSeconds     = 31536000
	DefaultExpiresAfterSeconds = 604800
)

// CatalogSlotMinutes is the allowed slot sizes (all divide 1440).
var CatalogSlotMinutes = []int{5, 10, 15, 30, 60}

// TypeByID returns the catalog type with the given id.
func (catalog Catalog) TypeByID(id string) (CatalogType, bool) {
	for _, catalogType := range catalog.Types {
		if catalogType.ID == id {
			return catalogType, true
		}
	}
	return CatalogType{}, false
}

// Catalog is the canonical catalog document.
type Catalog struct {
	Version     int `json:"version"`
	SlotMinutes int `json:"slot_minutes"`
	// Channel is the message channel the app's reminders use; empty means the
	// default (DefaultChannel) and is never stored or emitted.
	Channel string        `json:"channel,omitempty"`
	Caps    CatalogCaps   `json:"caps"`
	Types   []CatalogType `json:"types"`
}

// CatalogCaps are the per-app size and send caps.
type CatalogCaps struct {
	Items        int `json:"items"`
	Groups       int `json:"groups"`
	Persons      int `json:"persons"`
	SendsPerTick int `json:"sends_per_tick"`
}

// CatalogType is one reminder type.
type CatalogType struct {
	ID                  string       `json:"id"`
	Kind                string       `json:"kind"`
	Stages              []string     `json:"stages"`
	Defaults            TypeDefaults `json:"defaults"`
	DigestWindow        string       `json:"digest_window,omitempty"`
	LookaheadDays       int          `json:"lookahead_days,omitempty"`
	ExpiresAfterSeconds int          `json:"expires_after_seconds"`
	Templates           Templates    `json:"templates"`
}

// TypeDefaults are the preference defaults for a type.
type TypeDefaults struct {
	Enabled bool     `json:"enabled"`
	Routing string   `json:"routing"`
	Cadence *Cadence `json:"cadence,omitempty"`
}

// Cadence is a ping's default repeat cadence.
type Cadence struct {
	Every string `json:"every"`
	Days  int    `json:"days,omitempty"`
}

// Templates are a type's title and body templates.
type Templates struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}

// Fixed problem texts. None ever carries input text.
const (
	problemMalformed      = "malformed JSON"
	problemTrailing       = "trailing data"
	problemUnknownKey     = "unknown key"
	problemDuplicateKey   = "duplicate key"
	problemNull           = "must not be null"
	problemWrongType      = "wrong type"
	problemOutOfRange     = "out of range"
	problemNotAllowed     = "not allowed for this kind"
	problemNotCanonical   = "missing canonical default"
	problemBadValue       = "not an allowed value"
	problemBadID          = "must match ^[a-z0-9][a-z0-9_]{0,62}$"
	problemDuplicate      = "duplicate"
	problemReserved       = "reserved placeholder name"
	problemBadPlaceholder = "invalid placeholder"
	problemBadChars       = "contains a forbidden character"
	problemTemplateLen    = "length out of range"
	problemCountOutRange  = "count out of range"
	problemBadChannel     = "must match ^[a-z0-9][a-z0-9_]{0,31}$ and not be the default"
	problemTopicTooLong   = "makes the ntfy topic longer than 64 characters for this app"
)

// DefaultChannel is the channel reminders use when a catalog names none.
const DefaultChannel = "reminders"

var catalogSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_]{0,62}$`)

var reservedStageNames = map[string]bool{"label": true, "group": true, "count": true, "list": true, "more": true}

// jsonObject is a parsed object: its members plus whether a key repeated.
type jsonObject struct {
	members   map[string]any
	duplicate bool
}

var errJSONTooDeep = errors.New("json nested too deeply")

func parseJSONValue(decoder *json.Decoder, depth int) (any, error) {
	token, err := decoder.Token()
	if err != nil {
		return nil, err
	}
	switch value := token.(type) {
	case json.Delim:
		if depth >= maxCatalogJSONDepth {
			return nil, errJSONTooDeep
		}
		if value == '{' {
			object := &jsonObject{members: map[string]any{}}
			for decoder.More() {
				keyToken, keyErr := decoder.Token()
				if keyErr != nil {
					return nil, keyErr
				}
				key, _ := keyToken.(string)
				member, memberErr := parseJSONValue(decoder, depth+1)
				if memberErr != nil {
					return nil, memberErr
				}
				if _, seen := object.members[key]; seen {
					object.duplicate = true
				}
				object.members[key] = member
			}
			if _, err := decoder.Token(); err != nil {
				return nil, err
			}
			return object, nil
		}
		elements := []any{}
		for decoder.More() {
			element, elementErr := parseJSONValue(decoder, depth+1)
			if elementErr != nil {
				return nil, elementErr
			}
			elements = append(elements, element)
		}
		if _, err := decoder.Token(); err != nil {
			return nil, err
		}
		return elements, nil
	default:
		return token, nil
	}
}

func childPath(parent, key string) string {
	if parent == "$" {
		return key
	}
	return parent + "." + key
}

func indexPath(parent string, index int) string {
	return parent + "[" + strconv.Itoa(index) + "]"
}

// catalogReader walks the parsed tree for one object.
type catalogReader struct {
	object *jsonObject
	path   string
}

func openObject(value any, path string, allowed ...string) (*catalogReader, error) {
	if value == nil {
		return nil, invalid(path, problemNull)
	}
	object, ok := value.(*jsonObject)
	if !ok {
		return nil, invalid(path, problemWrongType)
	}
	for key := range object.members {
		if !slices.Contains(allowed, key) {
			return nil, invalid(path, problemUnknownKey)
		}
	}
	if object.duplicate {
		return nil, invalid(path, problemDuplicateKey)
	}
	return &catalogReader{object: object, path: path}, nil
}

func (reader *catalogReader) has(key string) bool {
	_, ok := reader.object.members[key]
	return ok
}

func (reader *catalogReader) child(key string) string { return childPath(reader.path, key) }

// intField reads an optional integer; present reports whether the key exists.
func (reader *catalogReader) intField(key string) (int, bool, error) {
	value, ok := reader.object.members[key]
	if !ok {
		return 0, false, nil
	}
	if value == nil {
		return 0, true, invalid(reader.child(key), problemNull)
	}
	number, isNumber := value.(json.Number)
	if !isNumber {
		return 0, true, invalid(reader.child(key), problemWrongType)
	}
	parsed, err := number.Int64()
	if err != nil {
		return 0, true, invalid(reader.child(key), problemWrongType)
	}
	if parsed > maxCatalogInt || parsed < -maxCatalogInt {
		return 0, true, invalid(reader.child(key), problemOutOfRange)
	}
	return int(parsed), true, nil
}

func (reader *catalogReader) stringField(key string) (string, bool, error) {
	value, ok := reader.object.members[key]
	if !ok {
		return "", false, nil
	}
	if value == nil {
		return "", true, invalid(reader.child(key), problemNull)
	}
	text, isString := value.(string)
	if !isString {
		return "", true, invalid(reader.child(key), problemWrongType)
	}
	return text, true, nil
}

func (reader *catalogReader) boolField(key string) (bool, bool, error) {
	value, ok := reader.object.members[key]
	if !ok {
		return false, false, nil
	}
	if value == nil {
		return false, true, invalid(reader.child(key), problemNull)
	}
	flag, isBool := value.(bool)
	if !isBool {
		return false, true, invalid(reader.child(key), problemWrongType)
	}
	return flag, true, nil
}

// ParseCatalog strictly reads raw JSON into a canonical, validated Catalog.
// Every failure is a *ValidationError with a schema-built Field and a fixed
// Problem; neither ever contains input text.
func ParseCatalog(raw []byte) (Catalog, error) {
	if !utf8.Valid(raw) {
		return Catalog{}, invalid("$", problemMalformed)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	tree, err := parseJSONValue(decoder, 0)
	if err != nil {
		return Catalog{}, invalid("$", problemMalformed)
	}
	if _, trailErr := decoder.Token(); !errors.Is(trailErr, io.EOF) {
		return Catalog{}, invalid("$", problemTrailing)
	}
	catalog, err := readCatalog(tree)
	if err != nil {
		return Catalog{}, err
	}
	if err := ValidateCatalog(catalog); err != nil {
		return Catalog{}, err
	}
	return catalog, nil
}

func readCatalog(tree any) (Catalog, error) {
	root, err := openObject(tree, "$", "version", "slot_minutes", "channel", "caps", "types")
	if err != nil {
		return Catalog{}, err
	}
	var catalog Catalog
	if catalog.Channel, _, err = root.stringField("channel"); err != nil {
		return Catalog{}, err
	}
	if root.has("channel") && message.ValidateChannel(catalog.Channel) != nil {
		return Catalog{}, invalid("channel", problemBadChannel)
	}
	if catalog.Channel == DefaultChannel {
		catalog.Channel = ""
	}
	if catalog.Version, _, err = root.intField("version"); err != nil {
		return Catalog{}, err
	}
	if catalog.SlotMinutes, _, err = root.intField("slot_minutes"); err != nil {
		return Catalog{}, err
	}
	catalog.Caps = CatalogCaps{
		Items: DefaultItems, Groups: DefaultGroups,
		Persons: DefaultPersons, SendsPerTick: DefaultSendsPerTick,
	}
	if root.has("caps") {
		capsReader, capsErr := openObject(root.object.members["caps"], "caps",
			"items", "groups", "persons", "sends_per_tick")
		if capsErr != nil {
			return Catalog{}, capsErr
		}
		targets := []struct {
			key  string
			dest *int
		}{
			{"items", &catalog.Caps.Items}, {"groups", &catalog.Caps.Groups},
			{"persons", &catalog.Caps.Persons}, {"sends_per_tick", &catalog.Caps.SendsPerTick},
		}
		for _, target := range targets {
			value, present, fieldErr := capsReader.intField(target.key)
			if fieldErr != nil {
				return Catalog{}, fieldErr
			}
			if present {
				*target.dest = value
			}
		}
	}
	if root.has("types") {
		typesValue := root.object.members["types"]
		if typesValue == nil {
			return Catalog{}, invalid("types", problemNull)
		}
		elements, isArray := typesValue.([]any)
		if !isArray {
			return Catalog{}, invalid("types", problemWrongType)
		}
		catalog.Types = make([]CatalogType, 0, len(elements))
		for index, element := range elements {
			catalogType, typeErr := readCatalogType(element, indexPath("types", index))
			if typeErr != nil {
				return Catalog{}, typeErr
			}
			catalog.Types = append(catalog.Types, catalogType)
		}
	}
	return catalog, nil
}

func readCatalogType(element any, path string) (CatalogType, error) {
	reader, err := openObject(element, path, "id", "kind", "stages", "defaults",
		"digest_window", "lookahead_days", "expires_after_seconds", "templates")
	if err != nil {
		return CatalogType{}, err
	}
	var catalogType CatalogType
	if catalogType.ID, _, err = reader.stringField("id"); err != nil {
		return CatalogType{}, err
	}
	if catalogType.Kind, _, err = reader.stringField("kind"); err != nil {
		return CatalogType{}, err
	}
	if reader.has("stages") {
		stagesValue := reader.object.members["stages"]
		stagesPath := reader.child("stages")
		if stagesValue == nil {
			return CatalogType{}, invalid(stagesPath, problemNull)
		}
		stageElements, isArray := stagesValue.([]any)
		if !isArray {
			return CatalogType{}, invalid(stagesPath, problemWrongType)
		}
		catalogType.Stages = make([]string, 0, len(stageElements))
		for index, stageElement := range stageElements {
			if stageElement == nil {
				return CatalogType{}, invalid(indexPath(stagesPath, index), problemNull)
			}
			stage, isString := stageElement.(string)
			if !isString {
				return CatalogType{}, invalid(indexPath(stagesPath, index), problemWrongType)
			}
			catalogType.Stages = append(catalogType.Stages, stage)
		}
	}
	if err := readDefaults(reader, &catalogType); err != nil {
		return CatalogType{}, err
	}
	if reader.has("digest_window") {
		if catalogType.DigestWindow, _, err = reader.stringField("digest_window"); err != nil {
			return CatalogType{}, err
		}
		if catalogType.Kind != CatalogKindDigest {
			return CatalogType{}, invalid(reader.child("digest_window"), problemNotAllowed)
		}
	}
	if reader.has("lookahead_days") {
		if catalogType.LookaheadDays, _, err = reader.intField("lookahead_days"); err != nil {
			return CatalogType{}, err
		}
		if catalogType.Kind != CatalogKindLookahead {
			return CatalogType{}, invalid(reader.child("lookahead_days"), problemNotAllowed)
		}
	}
	catalogType.ExpiresAfterSeconds = DefaultExpiresAfterSeconds
	if value, present, expErr := reader.intField("expires_after_seconds"); expErr != nil {
		return CatalogType{}, expErr
	} else if present {
		catalogType.ExpiresAfterSeconds = value
	}
	if reader.has("templates") {
		templates, tmplErr := openObject(reader.object.members["templates"], reader.child("templates"), "title", "body")
		if tmplErr != nil {
			return CatalogType{}, tmplErr
		}
		if catalogType.Templates.Title, _, err = templates.stringField("title"); err != nil {
			return CatalogType{}, err
		}
		if catalogType.Templates.Body, _, err = templates.stringField("body"); err != nil {
			return CatalogType{}, err
		}
	}
	return catalogType, nil
}

func readDefaults(reader *catalogReader, catalogType *CatalogType) error {
	catalogType.Defaults = TypeDefaults{Enabled: true, Routing: CatalogRoutingNtfy}
	if catalogType.Kind == CatalogKindPing {
		catalogType.Defaults.Cadence = &Cadence{Every: CatalogEveryOnce}
	}
	if !reader.has("defaults") {
		return nil
	}
	defaultsPath := reader.child("defaults")
	defaults, err := openObject(reader.object.members["defaults"], defaultsPath, "enabled", "routing", "cadence")
	if err != nil {
		return err
	}
	if enabled, present, enabledErr := defaults.boolField("enabled"); enabledErr != nil {
		return enabledErr
	} else if present {
		catalogType.Defaults.Enabled = enabled
	}
	if routing, present, routingErr := defaults.stringField("routing"); routingErr != nil {
		return routingErr
	} else if present {
		catalogType.Defaults.Routing = routing
	}
	if !defaults.has("cadence") {
		return nil
	}
	if catalogType.Kind != CatalogKindPing {
		if defaults.object.members["cadence"] == nil {
			return invalid(defaults.child("cadence"), problemNull)
		}
		return invalid(defaults.child("cadence"), problemNotAllowed)
	}
	cadence, err := openObject(defaults.object.members["cadence"], defaults.child("cadence"), "every", "days")
	if err != nil {
		return err
	}
	var parsed Cadence
	if parsed.Every, _, err = cadence.stringField("every"); err != nil {
		return err
	}
	days, daysPresent, err := cadence.intField("days")
	if err != nil {
		return err
	}
	if daysPresent && parsed.Every != CatalogEveryNDays {
		return invalid(cadence.child("days"), problemNotAllowed)
	}
	parsed.Days = days
	catalogType.Defaults.Cadence = &parsed
	return nil
}

// ValidateCatalog checks a canonical Catalog against every rule. It never
// fills a default: a zero cap, zero expiry, empty routing or a ping without
// cadence is refused at its own path.
func ValidateCatalog(catalog Catalog) error {
	if catalog.Version != CatalogVersion {
		return invalid("version", problemBadValue)
	}
	if !slices.Contains(CatalogSlotMinutes, catalog.SlotMinutes) {
		return invalid("slot_minutes", problemBadValue)
	}
	if catalog.Channel != "" && (catalog.Channel == DefaultChannel || message.ValidateChannel(catalog.Channel) != nil) {
		return invalid("channel", problemBadChannel)
	}
	capChecks := []struct {
		field         string
		value, lo, hi int
	}{
		{"caps.items", catalog.Caps.Items, MinItems, MaxItems},
		{"caps.groups", catalog.Caps.Groups, MinGroups, MaxGroups},
		{"caps.persons", catalog.Caps.Persons, MinPersons, MaxPersons},
		{"caps.sends_per_tick", catalog.Caps.SendsPerTick, MinSendsPerTick, MaxSendsPerTick},
	}
	for _, check := range capChecks {
		if check.value < check.lo || check.value > check.hi {
			return invalid(check.field, problemOutOfRange)
		}
	}
	if len(catalog.Types) < MinCatalogTypes || len(catalog.Types) > MaxCatalogTypes {
		return invalid("types", problemCountOutRange)
	}
	seenIDs := map[string]bool{}
	for index, catalogType := range catalog.Types {
		path := indexPath("types", index)
		if err := validateCatalogType(catalogType, path); err != nil {
			return err
		}
		if seenIDs[catalogType.ID] {
			return invalid(path+".id", problemDuplicate)
		}
		seenIDs[catalogType.ID] = true
	}
	return nil
}

func validateCatalogType(catalogType CatalogType, path string) error {
	if !catalogSlugPattern.MatchString(catalogType.ID) {
		return invalid(path+".id", problemBadID)
	}
	switch catalogType.Kind {
	case CatalogKindPing, CatalogKindDigest, CatalogKindLookahead:
	default:
		return invalid(path+".kind", problemBadValue)
	}
	if len(catalogType.Stages) < MinCatalogStages || len(catalogType.Stages) > MaxCatalogStages {
		return invalid(path+".stages", problemCountOutRange)
	}
	seenStages := map[string]bool{}
	for index, stage := range catalogType.Stages {
		stagePath := indexPath(path+".stages", index)
		if !catalogSlugPattern.MatchString(stage) {
			return invalid(stagePath, problemBadID)
		}
		if reservedStageNames[stage] {
			return invalid(stagePath, problemReserved)
		}
		if seenStages[stage] {
			return invalid(stagePath, problemDuplicate)
		}
		seenStages[stage] = true
	}
	if err := validateTypeDefaults(catalogType, path); err != nil {
		return err
	}
	if catalogType.Kind == CatalogKindDigest {
		if catalogType.DigestWindow != CatalogWindowState && catalogType.DigestWindow != CatalogWindowSinceLast {
			return invalid(path+".digest_window", problemBadValue)
		}
	} else if catalogType.DigestWindow != "" {
		return invalid(path+".digest_window", problemNotAllowed)
	}
	if catalogType.Kind == CatalogKindLookahead {
		if catalogType.LookaheadDays < MinLookaheadDays || catalogType.LookaheadDays > MaxLookaheadDays {
			return invalid(path+".lookahead_days", problemOutOfRange)
		}
	} else if catalogType.LookaheadDays != 0 {
		return invalid(path+".lookahead_days", problemNotAllowed)
	}
	if catalogType.ExpiresAfterSeconds < MinExpiresAfterSeconds || catalogType.ExpiresAfterSeconds > MaxExpiresAfterSeconds {
		return invalid(path+".expires_after_seconds", problemOutOfRange)
	}
	allowed := map[string]bool{"group": true}
	if catalogType.Kind == CatalogKindPing {
		allowed["label"] = true
		for _, stage := range catalogType.Stages {
			allowed[stage] = true
		}
	} else {
		allowed["count"] = true
		allowed["list"] = true
		allowed["more"] = true
	}
	if err := validateTemplate(catalogType.Templates.Title, path+".templates.title", MaxCatalogTitleRunes, false, allowed); err != nil {
		return err
	}
	return validateTemplate(catalogType.Templates.Body, path+".templates.body", MaxCatalogBodyRunes, true, allowed)
}

func validateTypeDefaults(catalogType CatalogType, path string) error {
	defaults := catalogType.Defaults
	switch defaults.Routing {
	case CatalogRoutingNtfy, CatalogRoutingPersonal, CatalogRoutingBoth:
	case "":
		return invalid(path+".defaults.routing", problemNotCanonical)
	default:
		return invalid(path+".defaults.routing", problemBadValue)
	}
	cadencePath := path + ".defaults.cadence"
	if catalogType.Kind != CatalogKindPing {
		if defaults.Cadence != nil {
			return invalid(cadencePath, problemNotAllowed)
		}
		return nil
	}
	if defaults.Cadence == nil {
		return invalid(cadencePath, problemNotCanonical)
	}
	switch defaults.Cadence.Every {
	case CatalogEveryOnce, CatalogEveryDaily, CatalogEveryWeekly:
		if defaults.Cadence.Days != 0 {
			return invalid(cadencePath+".days", problemNotAllowed)
		}
	case CatalogEveryNDays:
		if defaults.Cadence.Days < MinCadenceDays || defaults.Cadence.Days > MaxCadenceDays {
			return invalid(cadencePath+".days", problemOutOfRange)
		}
	default:
		return invalid(cadencePath+".every", problemBadValue)
	}
	return nil
}

func validateTemplate(text, field string, maxRunes int, allowNewline bool, allowed map[string]bool) error {
	if !utf8.ValidString(text) {
		return invalid(field, problemBadChars)
	}
	runes := []rune(text)
	if len(runes) < MinCatalogTemplateRunes || len(runes) > maxRunes {
		return invalid(field, problemTemplateLen)
	}
	for _, char := range runes {
		// U+FFFD is what a lone surrogate escape decodes to.
		if char == utf8.RuneError {
			return invalid(field, problemBadChars)
		}
		if char == '\u2028' || char == '\u2029' {
			return invalid(field, problemBadChars)
		}
		if unicode.IsControl(char) && (!allowNewline || char != '\n') {
			return invalid(field, problemBadChars)
		}
	}
	for index := 0; index < len(runes); index++ {
		switch runes[index] {
		case '}':
			return invalid(field, problemBadPlaceholder)
		case '{':
			end := -1
			for scan := index + 1; scan < len(runes); scan++ {
				if runes[scan] == '{' {
					return invalid(field, problemBadPlaceholder)
				}
				if runes[scan] == '}' {
					end = scan
					break
				}
			}
			if end < 0 || !allowed[string(runes[index+1:end])] {
				return invalid(field, problemBadPlaceholder)
			}
			index = end
		}
	}
	return nil
}
