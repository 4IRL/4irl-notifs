import { strings } from '../strings';

/** The wire actor as shown to the operator; an unrecognised or missing actor reads "unknown". */
export function actorLabel(actor: string | null): string {
  return actor === 'app' || actor === 'operator' || actor === 'system'
    ? actor
    : strings.destinationActorUnknown;
}
