// Constants shared by onboard-manifest.mjs and onboard-reminders.mjs. Kept in a leaf module (no
// imports) so those two never import each other.

// Mirrors delivery-api/internal/registry/validate.go's destinationNamePattern / appIDPattern
// and delivery-api/internal/heartbeat/validate.go's namePattern: lowercase letters, digits and
// underscores, starting with a letter or digit, 1-63 characters. Used for app_id, destination
// names, `use` references and heartbeat names alike.
export const NAME_PATTERN = /^[a-z0-9][a-z0-9_]{0,62}$/;
