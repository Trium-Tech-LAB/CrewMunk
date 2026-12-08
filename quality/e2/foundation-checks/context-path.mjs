// The recipe hands each check its private E2 context; there is no default location.
export function contextPath() {
  const path = process.env.CREWMUNK_E2_CONTEXT_PATH;
  if (!path) throw new Error("CREWMUNK_E2_CONTEXT_PATH requis.");
  return path;
}
