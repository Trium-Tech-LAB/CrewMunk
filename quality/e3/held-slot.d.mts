export function holdExecutionSlot(
  pool: { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> },
  slot: {
    requestId: string;
    planRevision: number;
    taskKey: string;
    actorId: string;
    live?: boolean;
  },
): Promise<() => Promise<void>>;
