import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "./api";
import { t } from "./i18n";
import { createWorkflowClient, e6ProjectPath } from "./workflow-api";

export function parseWorkflowRevision(event: MessageEvent<string>) {
  try {
    const value: unknown = JSON.parse(event.data);
    if (
      !value ||
      typeof value !== "object" ||
      !("revision" in value) ||
      typeof value.revision !== "string" ||
      !/^(0|[1-9]\d{0,18})$/.test(value.revision) ||
      value.revision !== event.lastEventId
    )
      return undefined;
    return BigInt(value.revision);
  } catch {
    return undefined;
  }
}

export function parseWorkflowPresence(data: string) {
  try {
    const value: unknown = JSON.parse(data);
    if (
      value &&
      typeof value === "object" &&
      "count" in value &&
      typeof value.count === "number" &&
      Number.isSafeInteger(value.count) &&
      value.count > 0
    )
      return value.count;
  } catch {
    return undefined;
  }
}

export function useWorkflowStream(
  enabled: boolean,
  projectId: string,
  signal: AbortSignal,
  onAccessLost: (cause: ApiError) => void,
  onInterrupted: (requiredSnapshot: number) => void,
  onRefused: () => void,
) {
  const [connected, setConnected] = useState(false);
  const [saturated, setSaturated] = useState(false);
  const [updates, setUpdates] = useState({ refresh: 0, snapshot: 0 });
  const [presence, setPresence] = useState<number>();
  const latestRefresh = useRef(0);
  const readRefresh = useCallback(() => latestRefresh.current, []);
  useEffect(() => {
    if (!enabled || signal.aborted) return;
    let finished = false;
    let source: EventSource | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let accessCheck: AbortController | undefined;
    let latest = -1n;
    let refusals = 0;
    let offline = !navigator.onLine;
    const cancelReconnect = () => {
      clearTimeout(retry);
      accessCheck?.abort();
      accessCheck = undefined;
    };
    const disconnected = () => {
      setConnected(false);
      setPresence(undefined);
    };
    const interrupt = () => {
      onInterrupted(latestRefresh.current + 1);
      disconnected();
    };
    const stop = () => {
      finished = true;
      disconnected();
      setSaturated(false);
      cancelReconnect();
      source?.close();
      source = undefined;
    };
    const revoked = () => {
      stop();
      onAccessLost(new ApiError(404, "NOT_FOUND", t("error.NOT_FOUND.revoked")));
    };
    async function reconnect() {
      cancelReconnect();
      const check = new AbortController();
      accessCheck = check;
      const active = () => !finished && !offline && !check.signal.aborted;
      const requestSignal = AbortSignal.any([signal, check.signal]);
      try {
        if (!(await createWorkflowClient(projectId, requestSignal).e6.enabled())) {
          if (active()) revoked();
          return;
        }
        // Current authority, yet the server refused the stream (429 or 503).
        if (active()) {
          refusals++;
          setSaturated(true);
          onRefused();
        }
      } catch (cause) {
        if (active() && cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          stop();
          onAccessLost(cause);
          return;
        }
      }
      // Bounded backoff after refusals: 1, 2, 4, 8, then 16 seconds until a revision arrives.
      const delay = 1000 * 2 ** Math.min(Math.max(refusals - 1, 0), 4);
      if (active()) retry = setTimeout(connect, delay);
    }
    function connect() {
      if (finished || offline || source) return;
      cancelReconnect();
      const stream = new EventSource(`${e6ProjectPath(projectId)}/stream`);
      source = stream;
      let first = true;
      stream.onopen = () => {
        first = true;
      };
      stream.addEventListener("revision", (event: MessageEvent<string>) => {
        if (finished || source !== stream) return;
        const revision = parseWorkflowRevision(event);
        // After reopening, the server's current snapshot can come from an older backup.
        if (revision === undefined || (!first && revision <= latest)) return;
        const startsSnapshot = first;
        first = false;
        latest = revision;
        refusals = 0;
        const refresh = ++latestRefresh.current;
        setConnected(true);
        setSaturated(false);
        setUpdates(({ snapshot }) => ({
          refresh,
          snapshot: startsSnapshot ? refresh : snapshot,
        }));
      });
      stream.addEventListener("presence", (event: MessageEvent<string>) => {
        if (finished || source !== stream) return;
        const count = parseWorkflowPresence(event.data);
        if (count !== undefined) setPresence(count);
      });
      stream.addEventListener("revoked", () => {
        if (!finished && source === stream) revoked();
      });
      stream.onerror = () => {
        if (finished || source !== stream) return;
        // A refused retry re-reads by HTTP without retiring an in-flight decision.
        if (refusals === 0) interrupt();
        else disconnected();
        if (stream.readyState === EventSource.CLOSED) {
          source = undefined;
          stream.close();
          void reconnect();
        }
      };
    }
    const stateOffline = () => {
      offline = true;
      cancelReconnect();
      const current = source;
      source = undefined;
      current?.close();
      if (!finished) interrupt();
    };
    const stateOnline = () => {
      if (!offline) return;
      offline = false;
      connect();
    };
    connect();
    window.addEventListener("offline", stateOffline);
    window.addEventListener("online", stateOnline);
    signal.addEventListener("abort", stop, { once: true });
    return () => {
      stop();
      signal.removeEventListener("abort", stop);
      window.removeEventListener("offline", stateOffline);
      window.removeEventListener("online", stateOnline);
    };
  }, [enabled, projectId, signal, onAccessLost, onInterrupted, onRefused]);
  return { connected, saturated, ...updates, presence, readRefresh };
}
