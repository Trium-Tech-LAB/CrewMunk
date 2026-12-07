export function asRuleManager<T>(
  pool: { query(text: string, values?: unknown[]): Promise<{ rowCount: number | null }> },
  projectId: string,
  userId: string,
  command: () => Promise<T>,
): Promise<T>;
