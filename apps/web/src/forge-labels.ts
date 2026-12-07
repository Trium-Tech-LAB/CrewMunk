import { forgeForId } from "@crewmunk/contracts";

const labels = {
  github: { provider: "GitHub", review: "PR", symbol: "#" },
  gitlab: { provider: "GitLab", review: "MR", symbol: "!" },
};
export function forgeLabels(id: string) {
  return labels[forgeForId(id)];
}
