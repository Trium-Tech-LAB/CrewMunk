export function compileImportedWeb(
  stateRoot: string,
  sources: { imported: Buffer; head: Buffer },
): { attempts: [{ blob: string }, { blob: string }] };
