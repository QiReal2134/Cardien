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

export function mergeMessages<T extends MessageCursor>(current: T[], incoming: T[]): T[] {
  const rows = new Map(current.map(row => [row.id, row]));
  for (const row of incoming) rows.set(row.id, row);
  return [...rows.values()].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}
