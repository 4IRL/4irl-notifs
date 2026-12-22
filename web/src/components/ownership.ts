import type { ManifestForm, OwnerFields } from '../api/deliveryClient';
import { strings } from '../strings';

/** Owner fields plus the optional manifest form; routes and heartbeats pass no form. */
type OwnerWithForm = OwnerFields & { manifestForm?: ManifestForm | null };

/**
 * The one reading of an owner that the badge and the note both use, so they can
 * never disagree. Fail closed: only a well-formed operator (no app id) or app (a
 * non-empty app id) is trusted; everything else, including an unrecognised kind,
 * is `unknown` and is never treated as the operator.
 */
export type OwnerClass =
  { kind: 'operator' } | { kind: 'app'; appId: string } | { kind: 'unknown' };

export function classifyOwner({ ownerKind, ownerAppId }: OwnerFields): OwnerClass {
  if (ownerKind === 'operator' && ownerAppId === null) {
    return { kind: 'operator' };
  }
  if (ownerKind === 'app' && typeof ownerAppId === 'string' && ownerAppId !== '') {
    return { kind: 'app', appId: ownerAppId };
  }
  return { kind: 'unknown' };
}

/**
 * Mirrors the Go `registry.DestinationUsableBy`: an operator-owned destination is usable by every
 * app id (even an empty or wildcard one); an app-owned one only by its owner or a literal member
 * of its share list (an empty or `*`-containing id never matches a share); anything else is
 * unusable (fail closed).
 */
export function destinationUsableBy({
  destination,
  appId,
}: {
  destination: OwnerFields & { sharedApps: readonly string[] };
  appId: string;
}): boolean {
  const classified = classifyOwner(destination);
  switch (classified.kind) {
    case 'operator':
      return true;
    case 'app':
      if (classified.appId === appId) {
        return true;
      }
      if (appId === '' || appId.includes('*')) {
        return false;
      }
      return destination.sharedApps.includes(appId);
    default:
      return false;
  }
}

/**
 * The note shown on a row the operator does not own outright, or null for an
 * operator-owned row. An unknown owner gets a note too: it is never presented as
 * safe to edit.
 */
export function ownerNoteOf(owner: OwnerWithForm): string | null {
  const classified = classifyOwner(owner);
  switch (classified.kind) {
    case 'operator':
      return null;
    case 'app':
      switch (owner.manifestForm) {
        case 'env':
          return strings.ownerManagedEnvNote({ appId: classified.appId });
        case 'runtime':
          return strings.ownerManagedRuntimeNote({ appId: classified.appId });
        default:
          return strings.ownerManagedNote({ appId: classified.appId });
      }
    default:
      return strings.ownerUnknownNote;
  }
}

/**
 * The owner part of a delete confirm notice: what the app's next deploy does to the deleted row.
 * Falls back to {@link ownerNoteOf} whenever the form is unknown (fail closed).
 */
export function ownerDeleteNoteOf(owner: OwnerWithForm): string | null {
  const classified = classifyOwner(owner);
  if (classified.kind === 'app') {
    if (owner.manifestForm === 'env') {
      return strings.ownerManagedEnvDeleteNote({ appId: classified.appId });
    }
    if (owner.manifestForm === 'runtime') {
      return strings.ownerManagedRuntimeDeleteNote({ appId: classified.appId });
    }
  }
  return ownerNoteOf(owner);
}

/**
 * The tone of the menu note: neutral (reassurance) only for an app row declared in the runtime
 * form; accent for everything else, so an unknown case never reads as safe.
 */
export function ownerInlineNoteToneOf(owner: OwnerWithForm): 'accent' | 'neutral' {
  return classifyOwner(owner).kind === 'app' && owner.manifestForm === 'runtime'
    ? 'neutral'
    : 'accent';
}

/**
 * The short form of {@link ownerNoteOf} for the single line under a row's buttons and the first
 * line of the row menu, which is never cut off. It does not name the app (the Owner badge does);
 * the long note stays in the destructive-action confirm notices. Null exactly when `ownerNoteOf`
 * is.
 */
export function ownerInlineNoteOf(owner: OwnerWithForm): string | null {
  const classified = classifyOwner(owner);
  switch (classified.kind) {
    case 'operator':
      return null;
    case 'app':
      switch (owner.manifestForm) {
        case 'env':
          return strings.ownerManagedEnvInlineNote;
        case 'runtime':
          return strings.ownerManagedRuntimeInlineNote;
        default:
          return strings.ownerManagedInlineNote;
      }
    default:
      return strings.ownerUnknownInlineNote;
  }
}
