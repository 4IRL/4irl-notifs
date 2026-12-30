import { strings } from '../strings';
import { formatInZone, formatUtcMinute, toIsoInstant } from './formatLocalTime';

interface ZonedTimeProps {
  /** Server timestamp (RFC 3339; an offset-less value is read as UTC). */
  timestamp: string;
  /** The recipient's IANA zone; null or invalid falls back to UTC. */
  zone: string | null;
  className?: string;
  /** A server-side instant with no recipient zone: only `YYYY-MM-DD HH:mm UTC`. */
  utcOnly?: boolean;
}

/** A time in the recipient's zone with the UTC instant visible beside it; never throws. */
export function ZonedTime({ timestamp, zone, className, utcOnly = false }: ZonedTimeProps) {
  const iso = toIsoInstant({ timestamp });
  const parsed = iso !== timestamp || !Number.isNaN(Date.parse(timestamp));
  const dateTime = parsed ? iso : undefined;
  const utcText = `${formatUtcMinute({ timestamp })} UTC`;
  const zoned = utcOnly ? null : formatInZone({ timestamp, zone });

  if (zoned === null) {
    return (
      <span className={className}>
        <time dateTime={dateTime}>{utcText}</time>
        {utcOnly ? null : (
          <span className="reminders__zone-note"> {strings.reminderNoTimeZone}</span>
        )}
      </span>
    );
  }
  return (
    <span className={className}>
      <time dateTime={dateTime}>{zoned.local}</time>
      <span className="reminders__utc-line">
        {zoned.zoneLabel} · UTC {zoned.utc}
      </span>
    </span>
  );
}
