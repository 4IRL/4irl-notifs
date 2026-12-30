import type { PagedListOp } from '../hooks/usePagedList';
import { strings } from '../strings';

/** Moves focus to the list's note (or heading) unless the user has already moved elsewhere. */
export function moveFocusToNote({
  section,
  target,
}: {
  section: HTMLElement | null;
  target: HTMLElement | null;
}) {
  const active = document.activeElement;
  if (active !== document.body && !section?.contains(active)) {
    return;
  }
  target?.focus();
}

export interface NoteAnnouncement {
  text: string;
  /** `off` when the same settle moves focus to the note, or on the first page of a list. */
  live: 'polite' | 'off';
  focusNote: boolean;
}

/**
 * What the "showing N of M" note says and how it is announced after a list settles. Exactly one
 * announcement per settle: a settle that moves focus to the note (the last page, or a Retry
 * success) turns the live region off, because focusing the note reads its text.
 */
export function noteAnnouncement({
  op,
  retried,
  added,
  hasCursor,
  shown,
  total,
  noun,
}: {
  op: PagedListOp;
  retried: boolean;
  added: number;
  hasCursor: boolean;
  shown: number;
  total: number;
  noun: string;
}): NoteAnnouncement {
  if (shown === 0) {
    // An empty list has no note text: a Retry success moves focus to the heading instead.
    return { text: '', live: 'off', focusNote: retried };
  }
  const loadedMore = op === 'loadMore' && !retried && added > 0;
  const focusNote = retried || (op === 'loadMore' && !hasCursor);
  const silent = focusNote || op === 'first';
  return {
    text: loadedMore
      ? strings.remindersLoadedMore({ added, noun, shown, total })
      : strings.remindersShowingOf({ shown, total, noun }),
    live: silent ? 'off' : 'polite',
    focusNote,
  };
}
