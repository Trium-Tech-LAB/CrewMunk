import { ProjectRepositoriesResponseSchema } from "@crewmunk/contracts";
import { useEffect } from "react";
import { type ApiError, requestJson } from "./api";

export type GithubPanelProps = {
  projectId: string;
  requestId: string;
  signal: AbortSignal;
  disabled: boolean;
  onUnauthorized: (error: ApiError) => void;
};

export async function readLinkedRepositories(projectId: string, signal: AbortSignal) {
  const { repositories } = await requestJson(
    `/api/e1/projects/${encodeURIComponent(projectId)}/repositories?accessMode=1`,
    ProjectRepositoriesResponseSchema,
    signal,
  );
  return repositories;
}

export function useGithubAccessRefresh(
  signal: AbortSignal,
  refresh: () => Promise<void>,
  clear: () => void,
  offline: () => void,
) {
  useEffect(() => {
    const events = new AbortController();
    const options = { signal: events.signal };
    const reload = () => void refresh();
    signal.addEventListener("abort", clear, options);
    window.addEventListener("focus", reload, options);
    window.addEventListener("online", reload, options);
    window.addEventListener("offline", offline, options);
    window.addEventListener("pageshow", reload, options);
    window.addEventListener("pagehide", clear, options);
    document.addEventListener("visibilitychange", reload, options);
    reload();
    return () => {
      events.abort();
      clear();
    };
  }, [clear, offline, refresh, signal]);
}
