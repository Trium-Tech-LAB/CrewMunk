import { type E3RequestSummaryDto, canonicalJson } from "@crewmunk/contracts";
import { useEffect, useState } from "react";
import { ApiError, api } from "./api";
import { t } from "./i18n";
import { type WorkflowClient, createWorkflowClient } from "./workflow-api";
import type { E5Config } from "./workflow-e5";
import { invalidReturn } from "./workflow-values";

export type ArchitectureAccess = {
  projectId: string;
  onFailure: (cause: unknown, projectId: string) => void;
  onUnverified: () => void;
};

export async function verifyArchitectureAccess(projectId: string, signal: AbortSignal) {
  const { project } = await api.project(projectId, signal);
  if (project.id !== projectId) throw invalidReturn();
  if (!project.capabilities.includes("project.read"))
    throw new ApiError(403, "FORBIDDEN", t("arch.accessRemoved"));
}

type Reader<T> = (client: WorkflowClient) => Promise<T>;
type Result<T> = { value: T } | { error: string };
export function useArchitectureSource<T>(
  { projectId, onFailure, onUnverified }: ArchitectureAccess,
  read: Reader<T> | null,
) {
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    read: Reader<T>;
    attempt: number;
    result: Result<T>;
  }>();
  useEffect(() => {
    if (!read) {
      setSnapshot(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    async function load(source: Reader<T>) {
      let result: Result<T>;
      try {
        result = { value: await source(createWorkflowClient(projectId, signal)) };
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) {
          onFailure(cause, projectId);
          return;
        }
        if (cause instanceof ApiError && [403, 404].includes(cause.status)) {
          // Missing optional routes and revoked access can return the same status.
          try {
            await verifyArchitectureAccess(projectId, signal);
          } catch (check) {
            if (signal.aborted) return;
            if (check instanceof ApiError && [401, 403, 404].includes(check.status)) {
              onFailure(check, projectId);
            } else {
              onUnverified();
            }
            return;
          }
        }
        result = { error: cause instanceof ApiError ? cause.message : t("arch.readFailed") };
      }
      if (!signal.aborted) setSnapshot({ read: source, attempt, result });
    }
    void load(read);
    return () => controller.abort();
  }, [attempt, projectId, onFailure, onUnverified, read]);
  const result =
    snapshot?.read === read && snapshot.attempt === attempt ? snapshot.result : undefined;
  return {
    value: result && "value" in result ? result.value : undefined,
    error: result && "error" in result ? result.error : undefined,
    retry: () => setAttempt((count) => count + 1),
  };
}

export const readRequests = (client: WorkflowClient) =>
  client.requests().then((data) => data.requests);
export async function readCatalog(client: WorkflowClient) {
  const catalog = await client.e5.config();
  if (!catalog) throw new ApiError(404, "UNAVAILABLE", t("arch.noCatalog"));
  return catalog;
}

type Target = Extract<E3RequestSummaryDto["target"], { kind: "verified_screen" }>;
export type ScreenEntry = {
  key: string;
  name: string;
  reference: Omit<Target, "kind">;
  inCatalog: boolean;
  requests: E3RequestSummaryDto[];
};
function referenceKey({ route, sourceSha, sha256, captureSha256 }: Omit<Target, "kind">) {
  return [route, sourceSha, sha256, captureSha256 ?? ""].join(":");
}

export function architectureScreens(
  catalog: E5Config | undefined,
  requests: E3RequestSummaryDto[],
) {
  const listed = new Map<string, ScreenEntry>();
  for (const screen of catalog ? [catalog, ...(catalog.screens ?? [])] : []) {
    const reference = { route: screen.route, ...screen.base };
    const key = referenceKey(reference);
    listed.set(key, { key, name: screen.screen, reference, inCatalog: true, requests: [] });
  }
  const other = new Map<string, ScreenEntry>();
  for (const request of requests) {
    const target = request.target;
    if (target.kind !== "verified_screen") continue;
    const key = referenceKey(target);
    // Only the root route accepts legacy references without a capture digest.
    const match = target.captureSha256
      ? listed.get(key)
      : target.route === "/" &&
        [...listed.values()].find(
          ({ reference }) =>
            reference.route === "/" &&
            reference.sourceSha === target.sourceSha &&
            reference.sha256 === target.sha256,
        );
    if (match) {
      match.requests.push(request);
      continue;
    }
    const previous = other.get(key);
    if (previous) previous.requests.push(request);
    else
      other.set(key, {
        key: listed.has(key) ? `request:${key}` : key,
        name: target.route,
        reference: target,
        inCatalog: false,
        requests: [request],
      });
  }
  return [...listed.values(), ...other.values()];
}

export type RegistryItem = Awaited<ReturnType<WorkflowClient["architecture"]>>["items"][number];

export async function readRegisteredDocument(client: WorkflowClient, item: RegistryItem) {
  const { draft } = await client.document.revision(item.requestId, item.draftVersion);
  if (
    draft.sha256 !== item.sha256 ||
    !draft.architecture ||
    canonicalJson(draft.architecture) !== canonicalJson(item.architecture)
  )
    throw invalidReturn();
  return draft;
}
