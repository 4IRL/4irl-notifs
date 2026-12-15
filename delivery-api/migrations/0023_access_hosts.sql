-- Access host allowlist: exact Cloudflare Access hostnames the operator has registered, so outside
-- heartbeat probes of those hosts are allowed and the outside watchdog may send its dedicated Access
-- token to them.
--
-- The CHECK is the database backstop for the Go normaliser (NormalizeAccessHost): a stored host is
-- lowercase, 3 to 253 characters, dot-separated labels of letters, digits and inner hyphens, with at
-- least one dot (so no single label, port, IP-looking colon form, underscore or trailing dot).
--
-- Forward-only: there is no down migration.

CREATE TABLE access_hosts (
  host       text        PRIMARY KEY,
  created_at timestamptz NOT NULL,
  CONSTRAINT access_hosts_host_check CHECK (
    host = lower(host)
    AND char_length(host) BETWEEN 3 AND 253
    AND host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
  )
);
