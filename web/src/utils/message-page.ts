export interface MessageCursor {
  id: string;
  createdAt: string;
}

// Only a server page can advance the sync cursor. A send receipt or broadcast
// can be newer than messages that haven't been polled yet.
export function pageCursor(rows: readonly MessageCursor[]): MessageCursor | null {
  const last = rows[rows.length - 1];
  return last ? { id: last.id, createdAt: last.createdAt } : null;
}

export function mergeMessages<T extends MessageCursor>(current: T[], incoming: T[], onlyNew = false): T[] {
  if (onlyNew && !incoming.length) return current;
  const rows = new Map<string, T>();
  for (const row of current) rows.set(row.id, row);
  // Polls keep receipts already displayed. Repeated IDs in one page still use the last value.
  const added = onlyNew ? incoming.filter(row => !rows.has(row.id)) : incoming;
  if (onlyNew && !added.length) return current;
  for (const row of added) rows.set(row.id, row);
  return [...rows.values()].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}
