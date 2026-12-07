import { forgeForId } from "@crewmunk/contracts";
import type { GithubDirectory } from "./git-reader.js";
import type { GithubProvisioner } from "./github-creation.js";

export function forgeDirectory(github: GithubDirectory, gitlab: GithubDirectory): GithubDirectory {
  return async (org, actor, id, created, fullName) => {
    const load = (provider: "github" | "gitlab") =>
      (provider === "github" ? github : gitlab)(
        org,
        actor,
        id,
        (created ?? []).filter(
          (r) => forgeForId(r.ownerId) === provider && forgeForId(r.repositoryId) === provider,
        ),
        fullName,
      );
    if (id) return load(forgeForId(id));
    const [gh, gl] = await Promise.all([load("github"), load("gitlab")]);
    return async () => (await Promise.all([gh(), gl()])).flat();
  };
}

export function forgeProvisioner(
  github: GithubProvisioner,
  gitlab: GithubProvisioner,
): GithubProvisioner {
  return {
    async owners(org, actor) {
      return (await Promise.all([github.owners(org, actor), gitlab.owners(org, actor)])).flat();
    },
    target(org, actor, target) {
      return (forgeForId(target.ownerId) === "gitlab" ? gitlab : github).target(org, actor, target);
    },
  };
}
