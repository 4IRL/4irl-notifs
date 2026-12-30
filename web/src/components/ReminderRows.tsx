import { Fragment, useState } from 'react';

import type {
  ReminderFire,
  ReminderGroup,
  ReminderGroupDestination,
  ReminderItem,
  ReminderPreference,
  ReminderPreferenceType,
} from '../api/deliveryClient';
import { REMINDER_SHORT_HASH_LENGTH, strings } from '../strings';
import { reminderOutcomeCopy, reminderReasonCopy, reminderStatusCopy } from './reminderReasonCopy';
import { ZonedTime } from './ZonedTime';

import './DeliveryLog.css';
import './DestinationsTable.css';
import './Reminders.css';
import './visuallyHidden.css';

const ITEM_COLUMN_COUNT = 5;

function destinationPillClass(status: string): string {
  if (status === 'active') {
    return 'reminders__pill reminders__pill--sent';
  }
  if (status === 'missing') {
    return 'reminders__pill reminders__pill--failed';
  }
  return 'reminders__pill';
}

function GroupDestination({ destination }: { destination: ReminderGroupDestination }) {
  const name =
    destination.name ?? strings.reminderDestinationNamed({ id: destination.destinationId });
  return (
    <span>
      {name} <span className={destinationPillClass(destination.status)}>{destination.status}</span>
    </span>
  );
}

export function GroupRows({ rows }: { rows: ReminderGroup[] }) {
  return (
    <>
      {rows.map((group) => (
        <tr key={group.groupKey}>
          <td className="admin-table__lead">
            <span className="reminders__name">{group.label}</span>
            <span className="reminders__sub reminders__mono">{group.groupKey}</span>
          </td>
          <td>{group.zone ?? strings.reminderNoTimeZone}</td>
          <td>{group.members.length}</td>
          <td className="admin-table__fill">
            {group.destinations.length === 0
              ? strings.reminderNone
              : group.destinations.map((destination) => (
                  <GroupDestination key={destination.destinationId} destination={destination} />
                ))}
          </td>
        </tr>
      ))}
    </>
  );
}

function ItemStages({ item }: { item: ReminderItem }) {
  return (
    <tr>
      <td colSpan={ITEM_COLUMN_COUNT} className="destinations__reveal-cell">
        <div className="destinations__reveal-row">
          <div className="delivery-log__inset">
            <table
              className="admin-table"
              aria-label={strings.reminderStagesLabel({ label: item.label })}
            >
              <thead>
                <tr>
                  <th scope="col">{strings.columnReminderStage}</th>
                  <th scope="col">{strings.columnReminderStageAt}</th>
                </tr>
              </thead>
              <tbody>
                {item.stages.map((stage) => (
                  <tr key={stage.stage}>
                    <td>{stage.stage}</td>
                    <td>
                      <ZonedTime timestamp={stage.at} zone={item.zone} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </td>
    </tr>
  );
}

/** Item rows; which stage tables are open is keyed by item id so Load more never collapses one. */
export function ItemRows({ rows }: { rows: ReminderItem[] }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  function toggle(itemId: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      return next;
    });
  }

  return (
    <>
      {rows.map((item) => {
        const open = expanded.has(item.itemId);
        return (
          <Fragment key={item.itemId}>
            <tr>
              <td className="admin-table__lead">
                <span className="reminders__name">{item.label}</span>
                <span className="reminders__sub reminders__mono">
                  {item.itemId} · {item.type}
                </span>
              </td>
              <td>{item.groupKey}</td>
              <td>
                {item.audience.length === 0
                  ? strings.reminderAllMembers
                  : strings.reminderAudienceCount({ count: item.audience.length })}
              </td>
              <td>
                <ZonedTime timestamp={item.expiresAt} zone={item.zone} />
              </td>
              <td className="admin-table__fill">
                <button
                  type="button"
                  className="reminders__button reminders__button--ghost"
                  aria-expanded={open}
                  onClick={() => toggle(item.itemId)}
                >
                  {open
                    ? strings.hideReminderStages({ label: item.label })
                    : strings.showReminderStages({ label: item.label })}
                </button>
              </td>
            </tr>
            {open && <ItemStages item={item} />}
          </Fragment>
        );
      })}
    </>
  );
}

function firePillClass(fire: ReminderFire): string {
  const key = fire.outcome ?? fire.status;
  if (key === 'sent') {
    return 'reminders__pill reminders__pill--sent';
  }
  if (key === 'sent_fallback') {
    return 'reminders__pill reminders__pill--fallback';
  }
  if (key === 'failed') {
    return 'reminders__pill reminders__pill--failed';
  }
  return 'reminders__pill';
}

function FirePerson({
  fire,
  onShowPerson,
}: {
  fire: ReminderFire;
  onShowPerson: (personHash: string) => void;
}) {
  if (fire.personHash !== null) {
    const hash = fire.personHash;
    return (
      <button
        type="button"
        className="reminders__button reminders__button--ghost reminders__person"
        aria-label={strings.showOnlyReminderPerson({ hash })}
        onClick={() => onShowPerson(hash)}
      >
        {hash.slice(0, REMINDER_SHORT_HASH_LENGTH)}
      </button>
    );
  }
  if (fire.groupKey !== null) {
    return <span className="reminders__mono">{fire.groupKey}</span>;
  }
  if (fire.destinationId !== null) {
    return <span>{strings.reminderDestinationNamed({ id: fire.destinationId })}</span>;
  }
  return <span>{strings.noValue}</span>;
}

/** Fire rows, newest first as the server sent them; the person button narrows the filter. */
export function FireRows({
  rows,
  onShowPerson,
}: {
  rows: ReminderFire[];
  onShowPerson: (personHash: string) => void;
}) {
  return (
    <>
      {rows.map((fire, index) => {
        const subLine = fire.item ?? fire.groupKey;
        return (
          // The server sends no row id; a fire is identified by its slot, person/group and type.
          <tr
            key={`${fire.slotAt}|${fire.personHash ?? fire.groupKey ?? fire.destinationId ?? ''}|${fire.type}|${fire.item ?? ''}|${index}`}
          >
            <td className="admin-table__lead">
              <ZonedTime timestamp={fire.slotAt} zone={fire.zone} />
            </td>
            <td>
              <span className={firePillClass(fire)}>
                {fire.outcome !== null
                  ? reminderOutcomeCopy({ outcome: fire.outcome })
                  : reminderStatusCopy({ status: fire.status })}
              </span>
            </td>
            <td>
              {fire.reason !== null ? reminderReasonCopy({ reason: fire.reason }) : strings.noValue}
            </td>
            <td>
              {fire.type}
              {subLine !== null && (
                <span className="reminders__sub reminders__mono">{subLine}</span>
              )}
            </td>
            <td className="admin-table__fill">
              <FirePerson fire={fire} onShowPerson={onShowPerson} />
            </td>
          </tr>
        );
      })}
    </>
  );
}

function typeState(entry: ReminderPreferenceType): string {
  if (entry.enabled === null) {
    return strings.reminderDefault;
  }
  return entry.enabled ? strings.reminderOn : strings.reminderOff;
}

export function PreferenceRows({
  rows,
  fallbacksByPerson,
}: {
  rows: ReminderPreference[];
  fallbacksByPerson: Record<string, number>;
}) {
  return (
    <>
      {rows.map((preference) => (
        <tr key={preference.personHash}>
          <td className="admin-table__lead reminders__person">
            <span aria-hidden="true">
              {preference.personHash.slice(0, REMINDER_SHORT_HASH_LENGTH)}
            </span>
            <span className="visually-hidden">{preference.personHash}</span>
          </td>
          <td>{preference.zone ?? strings.reminderNoTimeZone}</td>
          <td>{preference.enabled ? strings.reminderOn : strings.reminderOff}</td>
          <td>
            {preference.types.length === 0
              ? strings.reminderNone
              : preference.types.map((entry) => (
                  <span key={entry.type} className="reminders__sub">
                    {strings.reminderPreferenceType({
                      type: entry.type,
                      state: typeState(entry),
                      routing: entry.routing,
                    })}
                  </span>
                ))}
          </td>
          <td>{fallbacksByPerson[preference.personHash] ?? 0}</td>
          <td className="admin-table__fill">
            {preference.mutedItems.length === 0
              ? strings.reminderNone
              : strings.reminderMutedCount({ count: preference.mutedItems.length })}
          </td>
        </tr>
      ))}
    </>
  );
}
