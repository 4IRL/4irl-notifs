import type { PersonRow, PersonSummary } from './api/personClient';

/**
 * Union of person-service people (provisioned for ntfy) and person hashes seen only on personal
 * destinations (webhook-only: hash known, no email, no ntfy account).
 */
export function buildPersonRows({
  people,
  personalHashes,
}: {
  people: PersonSummary[];
  personalHashes: string[];
}): PersonRow[] {
  const provisioned = new Set(people.map((person) => person.personHash));
  const hashOnly = [...new Set(personalHashes)]
    .filter((personHash) => !provisioned.has(personHash))
    .sort();
  return [
    ...people.map(({ personHash, email, createdAt }): PersonRow => ({
      personHash,
      email,
      createdAt,
      provisioned: true,
    })),
    ...hashOnly.map((personHash): PersonRow => ({
      personHash,
      email: null,
      createdAt: null,
      provisioned: false,
    })),
  ];
}
