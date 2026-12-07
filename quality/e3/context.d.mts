export interface E3Context {
  databaseUrl: string;
  authSecret: string;
  apiOrigin: string;
  webOrigin: string;
  artifactRoot: string;
  fixturePath: string;
  stateRoot: string;
}
export function readE3Context(file: string | undefined): E3Context;
export function e3Environment(
  role: "api" | "worker" | "preview" | "tests" | "base",
  context: E3Context,
  contextPath: string,
  inherited?: Record<string, string | undefined>,
): Record<string, string | undefined>;
