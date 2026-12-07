import { CreatePrivateRepositorySchema, GitlabNamespaceSchema } from "@crewmunk/contracts";
import { WorkflowError } from "@crewmunk/domain";
import { z } from "zod";
import { E1Error } from "../access.js";
import { GitReaderError } from "./git-reader.js";
import { type GithubProvisioner, RepositoryCreateRejected } from "./github-creation.js";
import { gitlabDenied, gitlabRequest, readGitlabJson } from "./gitlab-api.js";
import { gitlabCreationGrants, gitlabGroup, gitlabProject } from "./gitlab-directory.js";

const project = gitlabProject.extend({ description: z.string().nullable() });

export function createGitlabProvisioner(transport: typeof fetch = fetch): GithubProvisioner {
  return {
    async owners(org, actor) {
      return (await gitlabCreationGrants(org, actor)).map(({ owner, ownerId }) => ({
        owner,
        ownerId,
      }));
    },
    async target(org, actor, { owner, ownerId }) {
      async function token() {
        const grants = await gitlabCreationGrants(org, actor);
        const grant = grants.find((g) => g.owner === owner && g.ownerId === ownerId);
        if (!grant) throw new E1Error("FORBIDDEN");
        return grant.token;
      }
      const credential = await token();
      const nativeId = ownerId.slice("gitlab:".length);
      async function authorize() {
        if ((await token()) !== credential) throw new E1Error("FORBIDDEN");
      }
      function fullName(name: string) {
        const path = `${owner}/${name.toLowerCase()}`;
        if (
          !CreatePrivateRepositorySchema.shape.name.safeParse(name).success ||
          !GitlabNamespaceSchema.safeParse(path).success
        )
          throw new E1Error("VALIDATION_ERROR");
        return path;
      }
      async function call<T extends z.ZodType>(
        path: string,
        schema: T,
        body?: object,
        onDispatch?: () => void,
      ) {
        await authorize();
        const response = await gitlabRequest(transport, path, {
          method: body ? "POST" : "GET",
          body,
          token: credential,
          onDispatch,
        });
        if (response.status !== (body ? 201 : 200)) {
          await response.body?.cancel().catch(() => undefined);
          if (!body && response.status === 404 && gitlabDenied(response)) return null;
          const failure = [400, 409, 422].includes(response.status)
            ? new WorkflowError("REQUEST_CONFLICT")
            : gitlabDenied(response)
              ? new E1Error("FORBIDDEN")
              : new GitReaderError("UNAVAILABLE");
          if (body && [400, 401, 403, 404, 409, 422, 429].includes(response.status))
            throw new RepositoryCreateRejected(failure);
          throw failure;
        }
        const result = await readGitlabJson(response, schema);
        await authorize();
        return result;
      }
      function verified(data: z.infer<typeof project>, expectedPath: string) {
        if (
          data.visibility !== "private" ||
          data.namespace.id !== ownerId ||
          data.namespace.full_path.toLowerCase() !== owner ||
          data.path_with_namespace.toLowerCase() !== expectedPath
        )
          throw new WorkflowError("REQUEST_CONFLICT");
        return { id: data.id, full_name: data.path_with_namespace, description: data.description };
      }
      return {
        authorize,
        async verifyOwner() {
          const group = await call(`/groups/${nativeId}?with_projects=false`, gitlabGroup);
          if (!group || group.id !== ownerId || group.full_path.toLowerCase() !== owner)
            throw new E1Error("FORBIDDEN");
        },
        async find(name) {
          const path = fullName(name);
          const data = await call(`/projects/${encodeURIComponent(path)}`, project);
          return data === null ? null : verified(data, path);
        },
        async create(name, description, onDispatch) {
          const path = fullName(name);
          const data = await call(
            "/projects",
            project,
            {
              name,
              path: name.toLowerCase(),
              // GitLab accepts a decimal string for IDs exceeding JavaScript's safe integer range.
              namespace_id: Number.isSafeInteger(Number(nativeId)) ? Number(nativeId) : nativeId,
              visibility: "private",
              initialize_with_readme: true,
              description,
            },
            onDispatch,
          );
          if (data === null) throw new GitReaderError("UNAVAILABLE");
          return verified(data, path);
        },
      };
    },
  };
}
