import { GitOriginSchema, type GithubOwner } from "@crewmunk/contracts";
import { WorkflowError } from "@crewmunk/domain";
import { z } from "zod";
import { E1Error } from "../access.js";
import {
  type CreationGrants,
  GitReaderError,
  configuredGithub,
  githubNumericId,
  readGithubJson,
} from "./git-reader.js";

const organization = z.object({
  login: z.string(),
  id: githubNumericId,
  type: z.literal("Organization"),
});
const repository = z.object({
  id: githubNumericId,
  full_name: GitOriginSchema.shape.repository,
  owner: organization,
  private: z.boolean(),
  visibility: z.string(),
  description: z.string().nullable(),
});

// Only an explicit rejection of the POST permits Crewmunk to send it again.
export class RepositoryCreateRejected extends Error {
  constructor(readonly failure: E1Error | WorkflowError | GitReaderError) {
    super("Forge rejected repository creation");
  }
}

export function createGithubProvisioner(
  loadGrants: CreationGrants = configuredGithub.creationGrants,
  transport: typeof fetch = fetch,
) {
  return {
    async owners(org: string, actor: string): Promise<GithubOwner[]> {
      return (await loadGrants(org, actor)).map(({ owner, ownerId }) => ({ owner, ownerId }));
    },
    async target(org: string, actor: string, target: GithubOwner) {
      const { owner, ownerId } = target;
      async function token() {
        const grant = (await loadGrants(org, actor)).find(
          (g) => g.owner === owner && g.ownerId === ownerId,
        );
        if (!grant) throw new E1Error("FORBIDDEN");
        return grant.token;
      }
      const credential = await token();
      async function authorize() {
        if ((await token()) !== credential) throw new E1Error("FORBIDDEN");
      }
      async function call(
        path: string,
        init?: { name: string; description: string; private: true; auto_init: true },
        onDispatch?: () => void,
      ) {
        await authorize();
        let response: Response;
        try {
          onDispatch?.();
          response = await transport(`https://api.github.com${path}`, {
            method: init ? "POST" : "GET",
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: `Bearer ${credential}`,
              "User-Agent": "Crewmunk",
              "X-GitHub-Api-Version": "2026-03-10",
              ...(init && { "Content-Type": "application/json" }),
            },
            ...(init && { body: JSON.stringify(init) }),
          });
        } catch {
          throw new GitReaderError("UNAVAILABLE");
        }
        if (response.redirected || response.status !== (init ? 201 : 200)) {
          await response.body?.cancel();
          if (!init && response.status === 404 && !response.redirected) return null;
          const limited =
            response.headers.get("x-ratelimit-remaining") === "0" ||
            response.headers.has("retry-after");
          const error =
            response.status === 422
              ? new WorkflowError("REQUEST_CONFLICT")
              : [401, 403, 404].includes(response.status) && !limited
                ? new E1Error("FORBIDDEN")
                : new GitReaderError("UNAVAILABLE");
          if (init && !response.redirected && [401, 403, 404, 422, 429].includes(response.status))
            throw new RepositoryCreateRejected(error);
          throw error;
        }
        try {
          const data: unknown = await readGithubJson(response);
          if (data === null) throw new GitReaderError("UNAVAILABLE");
          return data;
        } catch {
          throw new GitReaderError("UNAVAILABLE");
        }
      }
      function verified(data: unknown, name: string) {
        const result = repository.safeParse(data);
        if (!result.success) throw new GitReaderError("UNAVAILABLE");
        const repo = result.data;
        if (
          !repo.private ||
          repo.visibility !== "private" ||
          repo.owner.id !== ownerId ||
          repo.owner.login.toLowerCase() !== owner ||
          repo.full_name.toLowerCase() !== `${owner}/${name.toLowerCase()}`
        )
          throw new WorkflowError("REQUEST_CONFLICT");
        return { id: repo.id, full_name: repo.full_name, description: repo.description };
      }
      return {
        authorize,
        async verifyOwner() {
          const result = organization.safeParse(await call(`/orgs/${owner}`));
          if (
            !result.success ||
            result.data.id !== ownerId ||
            result.data.login.toLowerCase() !== owner
          )
            throw new E1Error("FORBIDDEN");
        },
        async find(name: string) {
          const data = await call(`/repos/${owner}/${name}`);
          return data === null ? null : verified(data, name);
        },
        async create(name: string, description: string, onDispatch: () => void) {
          const data = await call(
            `/orgs/${owner}/repos`,
            {
              name,
              private: true,
              auto_init: true,
              description,
            },
            onDispatch,
          );
          return verified(data, name);
        },
      };
    },
  };
}
export type GithubProvisioner = ReturnType<typeof createGithubProvisioner>;
