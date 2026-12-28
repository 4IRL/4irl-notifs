// Shared helpers for the docs contract tests (not a test file, so importing it runs no tests).

// Every json tag declared anywhere in a Go source.
export function jsonTagsOf(goSource) {
  return new Set(
    [...goSource.matchAll(/`json:"([a-z_]+)(?:,[a-z]+)?"`/g)].map((match) => match[1]),
  );
}

// The text from a heading to the next heading of the same or higher level.
export function sectionOf(docText, heading) {
  const start = docText.indexOf(`${heading}\n`);
  if (start === -1) return null;
  const level = heading.match(/^#+/)[0].length;
  const rest = docText.slice(start + heading.length + 1);
  const nextHeading = rest.match(new RegExp(`^#{1,${level}} `, 'm'));
  return nextHeading ? rest.slice(0, nextHeading.index) : rest;
}

// Heuristic: catches a 32-hex-character id and a *.cloudflareaccess.com hostname.
export function realIdentifiersIn(text) {
  const found = [];
  const hex = text.match(/\b[0-9a-f]{32}\b/i);
  if (hex) found.push(hex[0]);
  const accessHost = text.match(/[\w.-]+\.cloudflareaccess\.com/i);
  if (accessHost) found.push(accessHost[0]);
  return found;
}
