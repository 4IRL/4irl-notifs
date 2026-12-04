import { screen } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';

/** The row's kebab trigger (every admin table row keeps its actions in one). */
export async function findRowKebab(row: string): Promise<HTMLElement> {
  return screen.findByRole('button', { name: `Actions for ${row}` });
}

/** Opens a row's actions menu by clicking its kebab. */
export async function openRowMenu({
  user,
  row,
}: {
  user: UserEvent;
  row: string;
}): Promise<HTMLElement> {
  await user.click(await findRowKebab(row));
  return screen.getByRole('menu', { name: `Actions for ${row}` });
}

/** Opens a row's menu and chooses the item with the given accessible name. */
export async function chooseRowAction({
  user,
  row,
  name,
}: {
  user: UserEvent;
  row: string;
  name: string;
}): Promise<void> {
  await openRowMenu({ user, row });
  await user.click(screen.getByRole('menuitem', { name }));
}
