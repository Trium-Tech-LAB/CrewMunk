// Each fault control replaces one exact guard text in one file; the text must occur exactly once.
// A refactor that rewrites, moves or duplicates a guarded line makes its control stale. The bench
// checks this before its first clone on the Mac; `--check-guards` runs the same check alone, on
// any OS, right after the build, so a stale guard fails Speed 1 in minutes.

// Returns one entry per stale guard text: `count` is how often it occurs (0 when unreadable).
export function staleGuards(controls, read) {
  const stale = [];
  for (const control of controls) {
    let source;
    let error;
    try {
      source = read(control.file);
    } catch (cause) {
      error = cause.code ?? cause.message;
    }
    for (const [find] of control.edits ?? [[control.find]]) {
      const count = source === undefined ? 0 : source.split(find).length - 1;
      if (count !== 1)
        stale.push({ id: control.id, file: control.file, find, count, ...(error && { error }) });
    }
  }
  return stale;
}
