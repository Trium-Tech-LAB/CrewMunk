import {
  type E3ConfigResponse,
  type E3HandoverResponse,
  type E3PlanRevisionDto,
  E3PrepareSubmissionBodySchema,
  type E3RequestDto,
  type E3RequestRevisionDto,
  type E3RequestSummaryDto,
  type E3RolesResponse,
  E3SubmissionPayloadSchema,
  type E3SubmissionPreviewDto,
  type E3SubmissionSource,
  canonicalJson,
  isE6DocumentChannel,
} from "@crewmunk/contracts";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError } from "./api";
import "./iris-workflow.css";
import type { GithubPanelProps } from "./github-panel-access";
import { GithubPrReviews } from "./github-pr-reviews";
import { GithubPublicationPanel } from "./github-publication";
import { GithubTrackingPanel } from "./github-tracking";
import { t } from "./i18n";
import { type Area, type Locator, formatLocator } from "./locator";
import type { SubjectFacts } from "./next-action";
import { ProjectGitRecipe } from "./project-git-recipe";
import { ProjectIdeaDevelopment } from "./project-idea-development";
import { SubjectStatus } from "./subject-status";
import {
  type ReadReferencedPlanTask,
  type WorkflowClient,
  type WorkflowOperation,
  type WorkflowReading,
  createWorkflowClient,
} from "./workflow-api";
import { WorkflowArchitectureRegister } from "./workflow-architecture";
import type { WorkflowMutation } from "./workflow-decision-panel";
import { WorkflowDocument } from "./workflow-document";
import { type E5Config, WorkflowE5Panel, WorkflowE5Reference } from "./workflow-e5";
import { WorkflowHandover } from "./workflow-handover";
import { planActionLabels } from "./workflow-labels";
import {
  WorkflowRolePanel,
  WorkflowScreenTarget,
  WorkflowSubmissionPreview,
} from "./workflow-presentation";
import { type RequestView, WorkflowRequestIndex } from "./workflow-request-index";
import { WorkflowRequestView } from "./workflow-request-view";
import { useWorkflowStream } from "./workflow-stream";
import {
  type BoardLaunch,
  type BoardTask,
  WorkflowTaskBoard,
  boardHeadingId,
  cardId,
  cardKey,
} from "./workflow-task-board";
import {
  type EditValues,
  admitBody,
  bindSubmissionConfirmation,
  commandKey,
  invalidReturn,
  mergeWorkflowRequest,
} from "./workflow-values";
export type WorkshopSubmissionSource = Extract<E3SubmissionSource, { kind: "workshop" }>;
/** The areas that show a part of the request workspace; Usage, the placeholders and Settings show none. */
export type WorkspaceArea = Extract<Area, "requests" | "work" | "review">;
type Props = {
  projectId: string;
  /**
   * The area showing this workspace (P4 S6): Requests writes and frames requests, Review decides,
   * Work runs them. The state stays here, so changing area keeps the open request.
   */
  area: WorkspaceArea;
  initialRequestId?: string | undefined;
  gitOriginReadable?: boolean;
  /** D11: a solo instance, which registers no forge route. */
  solo?: boolean;
  /** D37 "Formal approval roles" as the server reports it: solo shows the five roles only then. */
  formalRoles?: boolean;
  ideaRequestId?: string | undefined;
  initialFailedBuildId?: string | undefined;
  failureReason?: string | undefined;
  identityId: string;
  disabled: boolean;
  handoff: WorkshopSubmissionSource | null;
  onFailure: (cause: unknown, scope?: string) => void;
  onSubmitted: (correctedBuild?: string) => void;
  /** Each request list this workspace applies, for the Review entry's count (API-S5-1). */
  onRequests?: (requests: E3RequestSummaryDto[]) => void;
  /** Moves to another address in place, as the rail does. */
  onNavigate?: (locator: Locator) => void;
};
const emptyValues = (): EditValues => ({
  title: "",
  objective: "",
  result: "",
  criteria: [""],
  impacts: "",
});
class PlanReadbackUnavailable extends Error {}
// A refused older revision carries the detail re-read after it: a revise copies the previous
// packet, so only the server knows whether the current copy shares the refused item (CLR-B11).
class OlderRevisionUnavailable extends ApiError {
  constructor(
    cause: ApiError,
    readonly request: E3RequestDto,
  ) {
    super(cause.status, cause.code, cause.message);
  }
}
type AdmissionReadback = { requestId: string; runId: string; requestVersion: number };
function admissionObserved(admission: AdmissionReadback, request: E3RequestDto | undefined) {
  return (
    request?.id === admission.requestId &&
    request.version >= admission.requestVersion &&
    request.runs.some((run) => run.id === admission.runId)
  );
}
// "readback" is the read that follows an acknowledged decision: its loss leaves the outcome known.
// "write" is any other command: its interrupted outcome is unknown too, never replayed (B10-R3).
type DecisionOperation = "decision" | "plan" | "readback" | "write";

/**
 * The forge panels of a request: review and publication are decisions (Review), tracking follows
 * the merge (Work). None in solo (D11).
 */
export function CodeChanges({
  solo,
  version,
  area,
  ...panel
}: GithubPanelProps & { solo: boolean; version: number; area: WorkspaceArea }) {
  if (solo) return null;
  if (area === "work") return <GithubTrackingPanel {...panel} />;
  if (area !== "review") return null;
  return (
    <>
      <GithubPrReviews {...panel} />
      <GithubPublicationPanel key={version} {...panel} />
    </>
  );
}

export function WorkspaceRefresh({
  solo,
  busy,
  onRefresh,
}: { solo: boolean; busy: boolean; onRefresh: () => void }) {
  return (
    <button className="button text-button" type="button" disabled={busy} onClick={onRefresh}>
      {solo ? t("solo.refresh") : t("workspace.refresh")}
    </button>
  );
}

/**
 * The first version of an idea project (Requests), or the build trial of a readable Git origin
 * (Work).
 */
export function RequestCorrection({
  area,
  solo,
  ideaRequest,
  originReadable,
  projectId,
  detail,
  members,
  disabled,
}: {
  area: WorkspaceArea;
  solo: boolean;
  ideaRequest: boolean;
  originReadable: boolean;
  projectId: string;
  detail: E3RequestDto;
  members: E3RolesResponse["assignments"];
  disabled: boolean;
}) {
  // D11: solo registers neither the idea development nor the Git build routes.
  if (solo) return null;
  if (ideaRequest)
    return area !== "requests" ? null : (
      <ProjectIdeaDevelopment
        key={`${detail.id}:${detail.version}`}
        projectId={projectId}
        detail={detail}
        members={members}
        disabled={disabled}
      />
    );
  return originReadable && area === "work" ? (
    <ProjectGitRecipe
      key={`${detail.id}:${detail.revision}`}
      projectId={projectId}
      requestId={detail.id}
      disabled={disabled}
    />
  ) : null;
}

export function WorkflowWorkspace({
  projectId,
  area,
  initialRequestId,
  gitOriginReadable,
  solo = false,
  formalRoles = false,
  ideaRequestId,
  initialFailedBuildId,
  failureReason,
  identityId,
  disabled,
  handoff,
  onFailure,
  onSubmitted,
  onRequests,
  onNavigate,
}: Props) {
  const [config, setConfig] = useState<E3ConfigResponse | null>(null);
  const [e5, setE5] = useState<E5Config | null>(null);
  const [liveEnabled, setLiveEnabled] = useState(false);
  const collabEnabled = liveEnabled && e5 !== null;
  const [collaboration, setCollaboration] = useState<WorkflowReading>();
  const [members, setMembers] = useState<E3RolesResponse["assignments"]>([]);
  const [requests, setRequests] = useState<E3RequestSummaryDto[]>([]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new list is reported.
  useEffect(() => onRequests?.(requests), [requests]);
  const [requestView, setRequestView] = useState<RequestView>("list");
  // TASK-KANBAN K2: Work's task board, read with the list while Work shows; the card chosen on it;
  // and the « Lancer » confirmation open on a card, with the request detail read for it.
  const [board, setBoard] = useState<BoardTask[]>();
  const [chosen, setChosen] = useState<BoardTask>();
  const [launch, setLaunch] = useState<BoardLaunch>();
  const inWork = useRef(area === "work");
  inWork.current = area === "work";
  // The board must be read again (entering Work, after a launch or a cancel there); and a count of
  // ended operations, so a read one of them held back runs once it ends.
  const boardWanted = useRef(false);
  const [settled, setSettled] = useState(0);
  const [detail, setDetail] = useState<E3RequestDto | null>(null);
  const [lost, setLost] = useState<"revoked" | "unavailable">();
  // Latest detail for async handlers: a refused read with no request on screen leaves it unavailable.
  const shownDetail = useRef(detail);
  shownDetail.current = detail;
  const [handovers, setHandovers] = useState<Record<string, E3HandoverResponse | undefined>>({});
  const [history, setHistory] = useState<E3RequestRevisionDto | E3PlanRevisionDto | null>(null);
  const [failedBuildId, setFailedBuildId] = useState(initialFailedBuildId);
  const [values, setValues] = useState<EditValues>(() =>
    initialFailedBuildId
      ? {
          title: t("workspace.fix.title"),
          objective: failureReason ?? t("workspace.fix.objective"),
          result: t("workspace.fix.result"),
          criteria: [t("workspace.fix.built"), t("workspace.fix.tried")],
          impacts: "",
        }
      : emptyValues(),
  );
  const [source, setSource] = useState<WorkshopSubmissionSource | null>(handoff);
  const [submissionPreview, setPreview] = useState<{
    preview: E3SubmissionPreviewDto;
    focusFrom: HTMLElement | null;
  } | null>(null);
  const preview = submissionPreview?.preview;
  const [showNew, setShowNew] = useState(handoff !== null || !!initialFailedBuildId);
  const [screenRoute, setScreenRoute] = useState("/");
  const [screenTarget, setScreenTarget] =
    useState<Extract<E3RequestDto["target"], { kind: "verified_screen" }>>();
  const [pending, setPending] = useState("");
  const [appliedRefresh, setAppliedRefresh] = useState(0);
  const [appliedCatalogSnapshot, setAppliedCatalogSnapshot] = useState(0);
  const [appliedHttpSnapshot, setAppliedHttpSnapshot] = useState(0);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [requiredDecisionSnapshot, setRequiredDecisionSnapshot] = useState(0);
  const [requiredHttpSnapshot, setRequiredHttpSnapshot] = useState(() =>
    navigator.onLine ? 0 : 1,
  );
  const decisionFence = useRef(0);
  const httpFence = useRef(requiredHttpSnapshot);
  const httpSnapshotSequence = useRef(requiredHttpSnapshot);
  const acknowledgedAdmission = useRef<AdmissionReadback | undefined>(undefined);
  const [syncRetry, setSyncRetry] = useState<{ revision: number; failures: number }>();
  const [error, setError] = useState("");
  const [unknownPlanOutcome, setUnknownPlanOutcome] = useState(false);
  const [decisionRecorded, setDecisionRecorded] = useState(false);
  // The candidate card's own lost command: its decision (unknown) or its read-back (recorded).
  const [candidateOutcome, setCandidateOutcome] = useState<"recorded" | "unknown">();
  const candidateTurn = useRef(false);
  const [notice, setNotice] = useState("");
  const alert = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);
  const operation = useRef<{
    controller: AbortController;
    background: boolean;
    decision?: DecisionOperation | undefined;
    candidate?: boolean;
  } | null>(null);
  const keys = useRef(new Map<string, { payload: string; key: string }>());
  const previousHandoff = useRef(handoff);
  const openingRequest = useRef(initialRequestId);
  const liveMode = useRef<"off" | "project" | "gallery">("off");
  const scope = useMemo(
    () => ({ projectId, identityId, controller: new AbortController() }),
    [projectId, identityId],
  );
  const busy = disabled || pending !== "";
  const screen = e5?.screens?.find((item) => item.route === screenRoute) ?? e5;
  const applyLiveConfig = useCallback((enabled: boolean, catalog: E5Config | null) => {
    const hadGallery = liveMode.current === "gallery";
    liveMode.current = enabled ? (catalog ? "gallery" : "project") : "off";
    setLiveEnabled(enabled);
    setE5(catalog);
    if (liveMode.current !== "gallery") setCollaboration(undefined);
    if (hadGallery && catalog === null) {
      setScreenTarget(undefined);
      setPreview(null);
    }
  }, []);
  const loseAccess = useCallback(
    (cause: ApiError) => {
      scope.controller.abort();
      // An expired session (401) is not a revocation; the shell signs the person out.
      if (cause.status !== 401) setLost("revoked");
      setConfig(null);
      applyLiveConfig(false, null);
      setMembers([]);
      setRequests([]);
      setBoard(undefined);
      setLaunch(undefined);
      setDetail(null);
      setHistory(null);
      setPreview(null);
      setValues(emptyValues());
      setSource(null);
      setScreenTarget(undefined);
      setUnknownPlanOutcome(false);
      setDecisionRecorded(false);
      setCandidateOutcome(undefined);
      acknowledgedAdmission.current = undefined;
      keys.current.clear();
      onFailure(cause, projectId);
    },
    [scope, projectId, onFailure, applyLiveConfig],
  );
  const requireHttpSnapshot = useCallback(() => {
    const required = ++httpSnapshotSequence.current;
    httpFence.current = required;
    setRequiredHttpSnapshot(required);
  }, []);
  const interruptDecision = useCallback(() => {
    const active = operation.current;
    if (!active?.decision) return;
    // Stop waiting locally. The server may already have accepted the decision.
    generation.current++;
    operation.current = null;
    active.controller.abort();
    setPending("");
    // The operation ended here, not in perform: a read it held back runs again.
    setSettled((count) => count + 1);
    if (active.candidate && (active.decision === "decision" || active.decision === "readback"))
      setCandidateOutcome(active.decision === "decision" ? "unknown" : "recorded");
    if (active.decision === "plan") {
      if (acknowledgedAdmission.current && httpFence.current === 0) requireHttpSnapshot();
      setUnknownPlanOutcome(true);
    } else if (active.decision === "readback") {
      // The decision is recorded. Only the displayed state awaits a fresh snapshot.
      if (httpFence.current === 0) requireHttpSnapshot();
      setDecisionRecorded(true);
    } else if (active.decision === "write") {
      // The server may have applied it: re-read, and let the member decide whether to resend.
      if (httpFence.current === 0) requireHttpSnapshot();
      setError(planActionLabels().outcomeUnknown);
    } else setError(planActionLabels().decisionUnknown);
  }, [requireHttpSnapshot]);
  const streamInterrupted = useCallback(
    (requiredSnapshot: number) => {
      decisionFence.current = requiredSnapshot;
      setRequiredDecisionSnapshot(requiredSnapshot);
      // A stream drop says nothing about a write's own HTTP answer: only its loss is unknown.
      if (operation.current?.decision !== "write") interruptDecision();
    },
    [interruptDecision],
  );
  const appliedHttp = useRef(0);
  const streamRefused = useCallback(() => {
    // A refused stream delivers no snapshot: each refusal re-reads by HTTP at the backoff cadence.
    if (decisionFence.current > 0) {
      decisionFence.current = 0;
      setRequiredDecisionSnapshot(0);
    }
    // A fence whose read already applied, but under an older revision, needs another read: the
    // stream will not deliver the newer one while it is refused (B10-RACE).
    if (httpFence.current === 0 || appliedHttp.current >= httpFence.current) requireHttpSnapshot();
  }, [requireHttpSnapshot]);
  const stream = useWorkflowStream(
    liveEnabled,
    projectId,
    scope.controller.signal,
    loseAccess,
    streamInterrupted,
    streamRefused,
  );
  useEffect(() => {
    const disconnected = () => {
      setOnline(false);
      if (liveMode.current === "off") {
        requireHttpSnapshot();
        const active = operation.current;
        if (active?.background) {
          generation.current++;
          operation.current = null;
          active.controller.abort();
          setSettled((count) => count + 1);
        }
      }
      interruptDecision();
    };
    const connected = () => setOnline(true);
    window.addEventListener("offline", disconnected);
    window.addEventListener("online", connected);
    return () => {
      window.removeEventListener("offline", disconnected);
      window.removeEventListener("online", connected);
    };
  }, [interruptDecision, requireHttpSnapshot]);

  appliedHttp.current = appliedHttpSnapshot;
  const readStreamRefresh = stream.readRefresh;
  const decisionSnapshotCurrent =
    requiredDecisionSnapshot > 0 &&
    online &&
    stream.connected &&
    appliedCatalogSnapshot >= requiredDecisionSnapshot &&
    appliedRefresh >= stream.refresh;
  const httpSnapshotCurrent =
    requiredHttpSnapshot > 0 && online && appliedHttpSnapshot >= requiredHttpSnapshot;
  useLayoutEffect(() => {
    if (liveEnabled && appliedRefresh !== readStreamRefresh()) return;
    let satisfied = false;
    if (decisionSnapshotCurrent && decisionFence.current === requiredDecisionSnapshot) {
      decisionFence.current = 0;
      setRequiredDecisionSnapshot(0);
      satisfied = true;
    }
    if (httpSnapshotCurrent && httpFence.current === requiredHttpSnapshot) {
      if (acknowledgedAdmission.current) {
        acknowledgedAdmission.current = undefined;
        setUnknownPlanOutcome(false);
      }
      httpFence.current = 0;
      setRequiredHttpSnapshot(0);
      satisfied = true;
    }
    // An unknown decision outcome is settled by the converged snapshot its fence required.
    if (satisfied && decisionFence.current === 0 && httpFence.current === 0) {
      const unknown = planActionLabels().decisionUnknown;
      setError((current) => (current === unknown ? "" : current));
    }
  }, [
    appliedRefresh,
    decisionSnapshotCurrent,
    httpSnapshotCurrent,
    liveEnabled,
    readStreamRefresh,
    requiredDecisionSnapshot,
    requiredHttpSnapshot,
  ]);

  const decisionRefreshPending =
    requiredHttpSnapshot > 0 ||
    (liveEnabled &&
      ((requiredDecisionSnapshot > 0 && !decisionSnapshotCurrent) ||
        appliedRefresh < stream.refresh));
  const planActionsBlocked =
    !online ||
    requiredDecisionSnapshot > 0 ||
    requiredHttpSnapshot > 0 ||
    (liveEnabled && appliedRefresh < stream.refresh);

  const perform = useCallback(
    async <T,>(
      label: string,
      execute: (client: WorkflowClient) => Promise<T>,
      apply?: (value: T) => void,
      background = false,
      decision?: DecisionOperation,
    ): Promise<T | undefined> => {
      const previous = operation.current;
      if (scope.controller.signal.aborted || (previous && (background || !previous.background)))
        return;
      const version = ++generation.current;
      const controller = new AbortController();
      const candidate = candidateTurn.current;
      candidateTurn.current = false;
      operation.current = { controller, background, decision, candidate };
      previous?.controller.abort();
      const signal = AbortSignal.any([scope.controller.signal, controller.signal]);
      if (!background) {
        setPending(label);
        setError("");
        setNotice("");
      }
      if (decision === "plan") setUnknownPlanOutcome(false);
      if (candidate) setCandidateOutcome(undefined);
      try {
        const value = await execute(createWorkflowClient(projectId, signal));
        if (version !== generation.current || signal.aborted) return;
        if (decision && !navigator.onLine) {
          interruptDecision();
          return;
        }
        apply?.(value);
        if (!background && httpFence.current === 0 && decisionFence.current === 0)
          setNotice(t("workspace.saved"));
        return value;
      } catch (cause) {
        if (version !== generation.current || signal.aborted) return;
        // An unanswered write may have been applied: report it as unknown, never replay it.
        if (
          decision &&
          (cause instanceof PlanReadbackUnavailable ||
            (cause instanceof ApiError &&
              (cause.status === 0 || cause.status === 408 || cause.status >= 500)))
        ) {
          requireHttpSnapshot();
          interruptDecision();
          return;
        }
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          if (liveMode.current === "off" || cause.status === 401) {
            loseAccess(cause);
            return;
          }
          try {
            await createWorkflowClient(projectId, signal).config();
            if (version !== generation.current || signal.aborted) return;
          } catch (check) {
            if (version !== generation.current || signal.aborted) return;
            if (check instanceof ApiError && [401, 403, 404].includes(check.status)) {
              loseAccess(check);
              return;
            }
          }
        }
        if (
          liveMode.current !== "gallery" &&
          cause instanceof ApiError &&
          cause.code === "CONTENT_UNAVAILABLE"
        ) {
          // Detail reads return the redacted recovery view, so only the refused payload goes
          // (contract 2.5, L6-RES-UI); clearing the request would hide cancel, revise and replan.
          // A shared copy read before the refusal is dropped too, and the card says its content is
          // unavailable, until the next read shows the server's state. A refused older revision
          // drops the history copies and takes the detail the server returned right after it.
          if (cause instanceof OlderRevisionUnavailable) {
            setHistory(null);
            setDetail((current) => (current?.id === cause.request.id ? cause.request : current));
          } else {
            if (!shownDetail.current) setLost("unavailable");
            setDetail(
              (current) =>
                current && {
                  ...current,
                  packet: null,
                  packetAvailable: current.packetAvailable && !current.packet,
                },
            );
            setPreview(null);
            setHistory(null);
          }
        }
        if (cause instanceof ApiError && cause.code === "SUBMISSION_STALE") {
          keys.current.delete("prepare");
          setPreview(null);
        }
        if (!background)
          setError(cause instanceof ApiError ? cause.message : t("workspace.invalid"));
      } finally {
        if (version === generation.current) {
          operation.current = null;
          if (!background) setPending("");
          // K2 review: a read this one held back (a stream sync, the board) runs on this render.
          setSettled((count) => count + 1);
        }
      }
    },
    [scope, projectId, loseAccess, interruptDecision, requireHttpSnapshot],
  );
  const performDecision = useCallback(
    async <T,>(
      label: string,
      execute: (client: WorkflowClient) => Promise<T>,
      apply?: (value: T) => void,
      decision: DecisionOperation = "decision",
    ) => {
      // An interruption or revision can arrive before React updates the controls.
      if (
        !navigator.onLine ||
        decisionFence.current > 0 ||
        httpFence.current > 0 ||
        (liveMode.current !== "off" && appliedRefresh < readStreamRefresh())
      )
        return;
      return perform(label, execute, apply, false, decision);
    },
    [appliedRefresh, perform, readStreamRefresh],
  );
  const performPlanAction = useCallback<WorkflowOperation>(
    (label, execute, apply) => performDecision(label, execute, apply, "plan"),
    [performDecision],
  );
  const performWrite = useCallback<WorkflowOperation>(
    (label, execute, apply) => perform(label, execute, apply, false, "write"),
    [perform],
  );
  const performReadback = useCallback<WorkflowOperation>(
    (label, execute, apply) => perform(label, execute, apply, false, "readback"),
    [perform],
  );
  // The candidate card's commands, marked so a lost answer shows on that card only.
  const performCandidateDecision = useCallback<WorkflowOperation>(
    (label, execute, apply) => {
      candidateTurn.current = true;
      return performDecision(label, execute, apply);
    },
    [performDecision],
  );
  const performCandidateReadback = useCallback<WorkflowOperation>(
    (label, execute, apply) => {
      candidateTurn.current = true;
      return performReadback(label, execute, apply);
    },
    [performReadback],
  );
  const load = useCallback(
    (background = false) => {
      // Only recovery of initial bootstrap reads the linked request as part of this operation.
      const snapshot = background ? httpFence.current : 0;
      return perform(
        t("workspace.loading"),
        async (client) => {
          const [config, requests, roles, e5, liveEnabled, board] = await Promise.all([
            client.config(),
            client.requests(),
            client.roles(),
            client.e5.config(),
            client.e6.enabled(),
            inWork.current ? client.taskBoard() : undefined,
          ]);
          const id = openingRequest.current;
          const initial = id ? await client.request(id) : undefined;
          if (initial && initial.request.id !== id) throw invalidReturn();
          return { config, requests, roles, e5, liveEnabled, initial, board };
        },
        (data) => {
          setConfig(data.config);
          applyLiveConfig(data.liveEnabled, data.e5);
          setRequests(data.requests.requests);
          if (data.board) {
            setBoard(data.board.tasks);
            boardWanted.current = false;
          }
          setMembers(data.roles.assignments);
          if (data.initial) {
            setLost(undefined);
            setDetail(data.initial.request);
            openingRequest.current = undefined;
          }
          if (snapshot) setAppliedHttpSnapshot(snapshot);
          setError("");
        },
        background,
      );
    },
    [applyLiveConfig, perform],
  );
  // The board is read with the list (load, sync); on entering Work and after a launch or a cancel
  // there, it is read alone, in the background, once no other operation runs: a read started while
  // one ran would be dropped and never retried (K2 review, bug 1).
  const shownArea = useRef(area);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settled` re-runs it once an operation ends.
  useEffect(() => {
    if (area === "work" && shownArea.current !== "work") boardWanted.current = true;
    shownArea.current = area;
    if (!boardWanted.current || area !== "work" || !config || operation.current) return;
    // The wish ends with an answer: the board, or an error (no loop on a refusal). A read another
    // operation aborts keeps it, so the read runs again once that one ends (K2 delta review).
    void perform(
      t("workspace.syncing"),
      async (client) => {
        try {
          return await client.taskBoard();
        } catch (cause) {
          if (!(cause instanceof DOMException && cause.name === "AbortError"))
            boardWanted.current = false;
          throw cause;
        }
      },
      (value) => {
        boardWanted.current = false;
        setBoard(value.tasks);
      },
      true,
    );
  }, [area, config, perform, settled]);
  useEffect(() => {
    if (navigator.onLine) void load();
    heading.current?.focus();
    return () => {
      generation.current++;
      scope.controller.abort();
      operation.current?.controller.abort();
      operation.current = null;
      keys.current.clear();
    };
  }, [scope, load]);
  useEffect(() => {
    const changed = handoff !== previousHandoff.current;
    previousHandoff.current = handoff;
    if (handoff && changed) {
      generation.current++;
      operation.current?.controller.abort();
      operation.current = null;
      setPending("");
      setFailedBuildId(undefined);
      setSource(handoff);
      setScreenTarget(undefined);
      setPreview(null);
      setShowNew(true);
      setError("");
      setUnknownPlanOutcome(false);
      if (!config) void load();
    }
  }, [handoff, config, load]);
  useEffect(() => {
    if (error || unknownPlanOutcome) alert.current?.focus();
  }, [error, unknownPlanOutcome]);
  useEffect(() => {
    if (showNew && !source) title.current?.focus();
  }, [showNew, source]);
  // `open` false (a launch from the board) updates the open request only when it is this one.
  const adopt = useCallback((received: E3RequestDto, open = true) => {
    if (open || shownDetail.current?.id === received.id) {
      // A request reading was applied, so an earlier loss no longer describes the detail.
      setLost(undefined);
      setDetail((current) =>
        current?.id === received.id ? mergeWorkflowRequest(current, received) : received,
      );
    }
    // In E6, both views use the list response because request state depends on the reader's permissions.
    if (liveMode.current === "off")
      setRequests((current) => [received, ...current.filter((x) => x.id !== received.id)]);
  }, []);
  const adoptCollaboration = useCallback(
    (received: WorkflowReading) => {
      adopt(received.request);
      setCollaboration(received);
    },
    [adopt],
  );
  const selectedId = detail?.id;
  const currentCollaboration = collaboration?.request.id === selectedId ? collaboration : undefined;
  const boundTarget = detail?.target.kind === "verified_screen" ? detail.target : undefined;
  const boundScreen =
    e5?.screens?.find((item) => item.route === boundTarget?.route) ??
    (e5?.route === boundTarget?.route ? e5 : undefined);
  const unavailableScreen =
    boundTarget !== undefined &&
    (!boundScreen ||
      boundScreen.base.sourceSha !== boundTarget.sourceSha ||
      boundScreen.base.sha256 !== boundTarget.sha256 ||
      (boundTarget.captureSha256 !== undefined &&
        boundScreen.base.captureSha256 !== boundTarget.captureSha256) ||
      currentCollaboration?.result === null);
  const bootstrapComplete = config !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `settled` re-runs a held-back sync.
  useEffect(() => {
    const signal = scope.controller.signal;
    const httpSnapshot = requiredHttpSnapshot > appliedHttpSnapshot ? requiredHttpSnapshot : 0;
    const streamUpdate = liveEnabled && stream.connected && stream.refresh > appliedRefresh;
    if (!online || (!httpSnapshot && !streamUpdate) || busy || signal.aborted) return;
    const revision = stream.refresh;
    const snapshot = stream.snapshot;
    const startsSnapshot = httpSnapshot > 0 || snapshot > appliedCatalogSnapshot;
    const failures = syncRetry?.revision === revision ? syncRetry.failures : 0;
    async function sync() {
      if (operation.current || signal.aborted) return;
      const admission = requiredHttpSnapshot ? acknowledgedAdmission.current : undefined;
      const reading = bootstrapComplete
        ? perform(
            t("workspace.syncing"),
            async (client) => {
              // Reconnecting can reveal a different gallery even when the base revision has not changed.
              const catalog = liveEnabled && startsSnapshot ? client.e5.config() : undefined;
              // A missing catalog can also mean that project access was revoked.
              const authority = catalog ? catalog.then(() => client.config()) : client.config();
              async function readSelection(id: string) {
                if (liveEnabled && (await (catalog ?? e5)) !== null) {
                  try {
                    return await client.e6.collaboration(id);
                  } catch (cause) {
                    if (!startsSnapshot || !(cause instanceof ApiError) || cause.status !== 404)
                      throw cause;
                  }
                }
                try {
                  const { request } = await client.request(id);
                  if (request.id !== id) throw invalidReturn();
                  return { request, result: null, registry: null };
                } catch (cause) {
                  if (!(cause instanceof ApiError) || cause.status !== 404) throw cause;
                  await client.config();
                  return null;
                }
              }
              const [config, requests, roles, current, gallery, admissionRequest, board] =
                await Promise.all([
                  authority,
                  client.requests(),
                  client.roles(),
                  selectedId ? readSelection(selectedId) : undefined,
                  catalog,
                  admission && admission.requestId !== selectedId
                    ? readSelection(admission.requestId)
                    : undefined,
                  inWork.current ? client.taskBoard() : undefined,
                ]);
              if (
                admission &&
                !admissionObserved(
                  admission,
                  (admission.requestId === selectedId ? current : admissionRequest)?.request,
                )
              )
                throw new PlanReadbackUnavailable();
              return { config, requests, roles, current, gallery, board };
            },
            (data) => {
              setConfig(data.config);
              setRequests(data.requests.requests);
              if (data.board) {
                setBoard(data.board.tasks);
                boardWanted.current = false;
              }
              setMembers(data.roles.assignments);
              if (data.gallery !== undefined) {
                applyLiveConfig(true, data.gallery);
                setAppliedCatalogSnapshot(snapshot);
              }
              if (data.current === null) {
                setLost("unavailable");
                setDetail(null);
                setHistory(null);
                setCollaboration(undefined);
              } else if (data.current) {
                if (startsSnapshot) {
                  setLost(undefined);
                  setDetail(data.current.request);
                  setHistory(null);
                } else adopt(data.current.request);
                if (liveMode.current === "gallery") setCollaboration(data.current);
              }
              setAppliedRefresh(revision);
              if (httpSnapshot) setAppliedHttpSnapshot(httpSnapshot);
              setSyncRetry(undefined);
              setDecisionRecorded(false);
              setCandidateOutcome((outcome) => (outcome === "recorded" ? undefined : outcome));
            },
            true,
          )
        : load(true);
      const version = generation.current;
      const applied = await reading;
      if (!applied && !signal.aborted && version === generation.current)
        setSyncRetry({ revision, failures: failures + 1 });
    }
    if (failures === 0) {
      void sync();
      return;
    }
    const timer = setTimeout(() => void sync(), 250 * 2 ** Math.min(failures - 1, 4));
    const cancel = () => clearTimeout(timer);
    signal.addEventListener("abort", cancel, { once: true });
    return () => {
      cancel();
      signal.removeEventListener("abort", cancel);
    };
  }, [
    adopt,
    applyLiveConfig,
    appliedCatalogSnapshot,
    appliedHttpSnapshot,
    appliedRefresh,
    bootstrapComplete,
    busy,
    e5,
    liveEnabled,
    load,
    online,
    perform,
    requiredHttpSnapshot,
    scope,
    selectedId,
    stream.connected,
    stream.refresh,
    stream.snapshot,
    syncRetry,
    // K2 review, bug 2: a sync that found a background read in flight (the board's) returned
    // without a retry; it runs again once that read ends, so every update is applied (COLLAB14).
    settled,
  ]);
  const select = async (id: string) => {
    setLost(undefined);
    setDetail(null);
    setCollaboration(undefined);
    setHistory(null);
    if (id !== selectedId) {
      setUnknownPlanOutcome(false);
      setCandidateOutcome(undefined);
    }
    if (collabEnabled) {
      await perform(
        t("workspace.loadingRequest"),
        (client) => client.e6.collaboration(id),
        adoptCollaboration,
      );
      return;
    }
    await perform(
      t("workspace.loadingRequest"),
      async (client) => {
        const value = await client.request(id);
        if (value.request.id !== id) throw invalidReturn();
        return value;
      },
      (value) => adopt(value.request),
    );
  };
  const refresh = async () => {
    if (!detail) return;
    const id = detail.id;
    if (collabEnabled) {
      await perform(
        t("workspace.refreshing"),
        async (client) => {
          const [reading, roles] = await Promise.all([client.e6.collaboration(id), client.roles()]);
          return { reading, roles };
        },
        ({ reading, roles }) => {
          adoptCollaboration(reading);
          setMembers(roles.assignments);
        },
      );
      return;
    }
    await perform(
      t("workspace.refreshing"),
      async (client) => {
        const result = await client.request(id);
        if (result.request.id !== id) throw invalidReturn();
        return result;
      },
      (result) => adopt(result.request),
    );
  };
  const action: WorkflowMutation = async (label, execute, subject) => {
    const id = detail?.id;
    if (!id) return;
    const dispatch = subject === "plan-decision" ? performPlanAction : performWrite;
    const response = await dispatch(
      label,
      async (client) => {
        const result = await execute(client);
        if (result.request.id !== id) throw invalidReturn();
        return result;
      },
      (value) => adopt(value.request),
    );
    return response?.request;
  };
  const readRequest = async (id: string) => {
    const response = await perform(t("workspace.readingDependency"), async (client) => {
      const result = await client.request(id);
      if (result.request.id !== id) throw invalidReturn();
      return result;
    });
    return response?.request;
  };
  function change(field: keyof EditValues, value: string) {
    setPreview(null);
    setValues((old) => ({ ...old, [field]: field === "criteria" ? value.split(/\r?\n/) : value }));
  }
  function startDirect(screen?: E5Config) {
    if (failedBuildId) setValues(emptyValues());
    setFailedBuildId(undefined);
    setShowNew(true);
    setSource(null);
    setPreview(null);
    setLost(undefined);
    setDetail(null);
    setScreenTarget(
      screen ? { kind: "verified_screen", route: screen.route, ...screen.base } : undefined,
    );
    if (showNew && !source) title.current?.focus();
  }
  async function updateSubmissionPreview(
    origin: HTMLElement,
    label: string,
    execute: (client: WorkflowClient) => Promise<{ preview: E3SubmissionPreviewDto }>,
    onPreview?: () => void,
  ) {
    const focused = document.activeElement;
    let focusFrom = focused instanceof HTMLElement && origin.contains(focused) ? focused : null;
    // Disabling the control during the request can move focus to the document.
    const movedFocus = (event: FocusEvent) => {
      if (event.target !== focused && event.target !== document.body) focusFrom = null;
    };
    if (focusFrom) document.addEventListener("focusin", movedFocus);
    try {
      await perform(label, execute, (response) => {
        onPreview?.();
        setPreview({ preview: response.preview, focusFrom });
      });
    } finally {
      document.removeEventListener("focusin", movedFocus);
    }
  }
  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setPreview(null);
    const selected: E3SubmissionSource = source ?? {
      kind: "direct",
      ...values,
      criteria: values.criteria.filter((x) => x.trim()),
      target: screenTarget ?? { kind: "unqualified" },
    };
    const body = { source: selected, ...(failedBuildId && { failedBuildId }) };
    await updateSubmissionPreview(
      event.currentTarget,
      t("workspace.preparing"),
      async (client) => {
        const result = await client.prepare(
          E3PrepareSubmissionBodySchema.parse({
            ...body,
            requestKey: commandKey(keys.current, "prepare", body),
          }),
        );
        const payload = E3SubmissionPayloadSchema.parse(JSON.parse(result.preview.canonicalJson));
        if (
          payload.projectId !== projectId ||
          result.preview.sourceKind !== selected.kind ||
          (selected.kind === "direct" &&
            canonicalJson(payload.target) !== canonicalJson(selected.target))
        )
          throw invalidReturn();
        return result;
      },
      () => keys.current.delete("prepare"),
    );
  }
  async function confirm(button: HTMLButtonElement) {
    if (busy || !preview) return;
    const expected = preview;
    await updateSubmissionPreview(button, t("workspace.confirming"), async (client) => {
      const response = await client.confirm(expected.id, expected.sha256, failedBuildId);
      return { preview: bindSubmissionConfirmation(expected, response.preview) };
    });
  }
  async function transmit() {
    if (!preview?.confirmed) return;
    const expected = preview;
    const body = {
      previewId: expected.id,
      sha256: expected.sha256,
      ...(failedBuildId && { failedBuildId }),
    };
    await performWrite(
      t("workspace.transmitting"),
      async (client) => {
        const response = await client.submit({
          ...body,
          requestKey: commandKey(keys.current, "submit", body),
        });
        const submitted = E3SubmissionPayloadSchema.parse(JSON.parse(expected.canonicalJson));
        if (canonicalJson(response.request.target) !== canonicalJson(submitted.target))
          throw invalidReturn();
        const current = collabEnabled
          ? await client.e6.collaboration(response.request.id)
          : undefined;
        return { response, current };
      },
      ({ response, current }) => {
        setHistory(null);
        if (current) adoptCollaboration(current);
        else adopt(response.request);
        setPreview(null);
        setFailedBuildId(undefined);
        setShowNew(false);
        setSource(null);
        setScreenTarget(undefined);
        setValues(emptyValues());
        onSubmitted(failedBuildId);
      },
    );
  }
  async function roles(
    userId: string,
    role: E3ConfigResponse["roles"][number]["id"],
    checked: boolean,
  ) {
    await performWrite(
      t("workspace.changingRole"),
      async (client) => {
        if (checked) await client.assignRole(userId, role);
        else await client.removeRole(userId, role);
        return client.roles();
      },
      (result) => setMembers(result.assignments),
    );
  }
  // `from`: the request detail the board's « Lancer » read; the pane launches its open request.
  async function runCommand(type: "admit" | "cancel", id: string, from?: E3RequestDto) {
    const expected = from ?? detail;
    if (!expected) return;
    const dispatch = type === "admit" ? performPlanAction : performWrite;
    const done = await dispatch(
      type === "admit" ? t("workspace.admitting") : t("workspace.cancellingRun"),
      async (client) => {
        let admission: AdmissionReadback | undefined;
        if (type === "admit") {
          const body = admitBody(expected, id);
          if (!body) throw invalidReturn();
          const { run, requestVersion } = await client.admit(expected.id, id, {
            ...body,
            requestKey: commandKey(keys.current, `admit:${expected.id}:${id}`, body),
          });
          if (run.taskKey !== id || run.planRevision !== body.planRevision) throw invalidReturn();
          admission = { requestId: expected.id, runId: run.id, requestVersion };
          acknowledgedAdmission.current = admission;
        } else
          await client.cancelRun(expected.id, id, {
            requestKey: commandKey(keys.current, `cancel:${id}`, {}),
          });
        try {
          const current = await client.request(expected.id);
          if (current.request.id !== expected.id) throw invalidReturn();
          if (admission && !admissionObserved(admission, current.request))
            throw new PlanReadbackUnavailable();
          return current;
        } catch (cause) {
          if (admission && !(cause instanceof ApiError && cause.status === 401))
            throw new PlanReadbackUnavailable();
          throw cause;
        }
      },
      (response) => {
        if (type === "admit") acknowledgedAdmission.current = undefined;
        adopt(response.request, !from);
        // The board is read once this command ends (the effect above, on `settled`).
        if (inWork.current) boardWanted.current = true;
      },
    );
    const task = expected.plan?.payload.tasks.find((item) => item.key === id)?.title ?? id;
    const saved = t("workspace.saved");
    if (done && type === "admit")
      setNotice((notice) => (notice === saved ? t("step.launched", { task }) : notice));
  }
  // TASK-KANBAN K2: a card opens its request, as a row did; « Fermer » closes it.
  function choose(task: BoardTask) {
    setChosen(task);
    // The open request has its own launch: one accent button at a time (UI-FLOW rule 2).
    setLaunch(undefined);
    void select(task.requestId);
  }
  function closeRequest() {
    // The card stays mounted beside the request, so the focus moves before the pane goes.
    const card =
      chosen?.requestId === detail?.id && chosen && document.getElementById(cardId(chosen));
    (card || document.getElementById(boardHeadingId))?.focus();
    setChosen(undefined);
    setLost(undefined);
    setDetail(null);
    setHistory(null);
    setCollaboration(undefined);
  }
  // D61 point 3: « Lancer » on a ready card reads the request detail, then shows the step card's
  // launch (its button and cost line); pressed again, it closes.
  async function openLaunch(task: BoardTask) {
    if (launch?.request.id === task.requestId && launch.taskKey === task.taskKey) {
      setLaunch(undefined);
      return;
    }
    await perform(
      t("workspace.loadingRequest"),
      async (client) => {
        const { request } = await client.request(task.requestId);
        if (request.id !== task.requestId) throw invalidReturn();
        return request;
      },
      (request) => setLaunch({ request, taskKey: task.taskKey }),
    );
  }
  async function confirmLaunch() {
    if (!launch) return;
    await runCommand("admit", launch.taskKey, launch.request);
    setLaunch(undefined);
  }
  async function historyRead(kind: "revision" | "plan", revision: number) {
    if (!detail) return;
    const { id, revision: current } = detail;
    await perform(
      t("workspace.readingVersion"),
      async (client) => {
        const value =
          kind === "revision"
            ? (
                await client.revision(id, revision).catch(async (cause: unknown) => {
                  if (
                    !(cause instanceof ApiError) ||
                    cause.code !== "CONTENT_UNAVAILABLE" ||
                    revision >= current
                  )
                    throw cause;
                  // Without a re-read the current copy is dropped too (fail closed).
                  const reread = await client.request(id).then(
                    ({ request }) => (request.id === id ? request : null),
                    () => null,
                  );
                  throw reread ? new OlderRevisionUnavailable(cause, reread) : cause;
                })
              ).revision
            : (await client.planRevision(id, revision)).plan;
        if (value.requestId !== id || value.revision !== revision) throw invalidReturn();
        return value;
      },
      setHistory,
    );
  }
  const readReferencedTask: ReadReferencedPlanTask = (reference) =>
    perform(t("workspace.readingTask"), (client) => client.referencedPlanTask(reference));
  const documentChannel = detail !== null && isE6DocumentChannel(detail.channel);
  // UI-FLOW U3: the step card reads these server facts in every area, inside the request view.
  const subjectFacts: SubjectFacts = {
    lost,
    connection: !online ? "offline" : liveEnabled ? (stream.connected ? "live" : "gap") : "http",
    request: detail,
    summary: requests.find((item) => item.id === detail?.id),
    capabilities: config?.capabilities.current ?? [],
    decisionFenced: decisionRefreshPending,
    planActionsBlocked,
    handover: (taskKey) => handovers[`${detail?.id}:${taskKey}`],
  };
  const githubPanel = {
    projectId,
    signal: scope.controller.signal,
    disabled: busy,
    onUnauthorized: loseAccess,
  };
  return (
    <section className="workflow workflow-workspace work-section" aria-label={t("workspace.label")}>
      <div className="section-heading">
        <h2 id="tableau-de-travail" tabIndex={-1} ref={heading}>
          {t(`workspace.title.${area}`)}
        </h2>
        {area === "requests" &&
          config?.capabilities.current.includes("project.submit_requests") && (
            <button
              className="button primary"
              type="button"
              disabled={busy}
              onClick={() => startDirect()}
            >
              {t("workspace.newDirect")}
            </button>
          )}
      </div>
      {liveEnabled && (
        // Shown only when something is wrong; connected, it stays for screen readers.
        <output
          className={
            stream.connected && !(syncRetry && syncRetry.failures >= 3) ? "sr-only" : "hint"
          }
        >
          {stream.connected
            ? t("workspace.connected")
            : stream.saturated
              ? t("workspace.saturated")
              : t("workspace.reconnecting")}
          {stream.connected &&
            stream.presence !== undefined &&
            ` · ${t("workspace.online", { count: stream.presence })}`}
          {stream.connected &&
            syncRetry &&
            syncRetry.failures >= 3 &&
            ` · ${t("workspace.syncRetry")}`}
        </output>
      )}
      <div className="feedback" aria-live="polite">
        {pending && <p aria-live="polite">{pending}</p>}
        {notice && <p className="status success">{notice}</p>}
        {decisionRecorded && <p className="status">{planActionLabels().decisionRecorded}</p>}
        {(error || unknownPlanOutcome) && (
          <div ref={alert} role="alert" tabIndex={-1} className="error">
            {error || planActionLabels().outcomeUnknown}
          </div>
        )}
      </div>
      {/* A request lost before it showed has no request view: its step says why. */}
      {area === "requests" && lost && !detail && (
        <SubjectStatus members={members} facts={subjectFacts} />
      )}
      {!config ? (
        <button
          className="button secondary"
          type="button"
          disabled={busy}
          onClick={() => void load()}
        >
          {t("workspace.reload")}
        </button>
      ) : (
        <>
          <div className="button-row">
            <WorkspaceRefresh solo={solo} busy={busy} onRefresh={() => void load()} />
          </div>
          {area === "requests" &&
            showNew &&
            config.capabilities.current.includes("project.submit_requests") && (
              <section
                className="workflow-section workflow-compose"
                aria-label={t("workspace.newLabel")}
              >
                <h3>{source ? t("workspace.fromWorkshop") : t("workspace.direct")}</h3>
                <form className="stack" onSubmit={(event) => void prepare(event)}>
                  <fieldset disabled={busy}>
                    {source ? (
                      <>
                        <p>{t("workspace.packetOnly")}</p>
                        <button
                          className="button secondary"
                          type="button"
                          onClick={() => {
                            setSource(null);
                            setPreview(null);
                          }}
                        >
                          {t("workspace.backToDirect")}
                        </button>
                      </>
                    ) : (
                      <>
                        <label className="field">
                          {t("workspace.titleField")}
                          <input
                            ref={title}
                            required
                            value={values.title}
                            maxLength={200}
                            onChange={(event) => change("title", event.target.value)}
                          />
                        </label>
                        <label className="field">
                          {t("request.objective")}
                          <textarea
                            required
                            value={values.objective}
                            maxLength={4096}
                            onChange={(event) => change("objective", event.target.value)}
                          />
                        </label>
                        <label className="field">
                          {t("request.result")}
                          <textarea
                            required
                            value={values.result}
                            maxLength={4096}
                            onChange={(event) => change("result", event.target.value)}
                          />
                        </label>
                        <label className="field">
                          {t("request.criteriaField")}
                          <textarea
                            required
                            value={values.criteria.join("\n")}
                            maxLength={22000}
                            onChange={(event) => change("criteria", event.target.value)}
                          />
                        </label>
                        <label className="field">
                          {t("request.impacts")}
                          <textarea
                            value={values.impacts}
                            maxLength={4096}
                            onChange={(event) => change("impacts", event.target.value)}
                          />
                        </label>
                      </>
                    )}
                    {!source && screenTarget && (
                      <>
                        <WorkflowScreenTarget target={screenTarget} />
                        <button
                          className="button secondary"
                          type="button"
                          onClick={() => {
                            setScreenTarget(undefined);
                            setPreview(null);
                            title.current?.focus();
                          }}
                        >
                          {t("workspace.unlinkScreen")}
                        </button>
                      </>
                    )}
                    {!source && screen && !screenTarget && (
                      <button
                        className="button secondary"
                        type="button"
                        onClick={() => startDirect(screen)}
                      >
                        {t("workspace.linkScreen")}
                      </button>
                    )}
                    <button className="button primary" type="submit">
                      {t("workspace.preparePreview")}
                    </button>
                  </fieldset>
                </form>
                {preview && (
                  <WorkflowSubmissionPreview
                    preview={preview}
                    focusFrom={submissionPreview?.focusFrom}
                    busy={busy}
                    onConfirm={confirm}
                    onTransmit={transmit}
                    solo={solo}
                  />
                )}
              </section>
            )}
          <div className="workflow-overview">
            <div className="workflow-overview-list">
              {area === "work" ? (
                <WorkflowTaskBoard
                  tasks={board}
                  requests={requests}
                  reviewHref={formatLocator({ project: projectId, area: "review" })}
                  onReview={
                    onNavigate && (() => onNavigate({ project: projectId, area: "review" }))
                  }
                  busy={busy}
                  current={chosen && chosen.requestId === selectedId ? cardKey(chosen) : undefined}
                  openRequestId={selectedId}
                  launch={launch}
                  admissionBlocked={planActionsBlocked}
                  onSelect={choose}
                  onLaunch={(task) => void openLaunch(task)}
                  onConfirm={() => void confirmLaunch()}
                />
              ) : (
                <WorkflowRequestIndex
                  requests={requests}
                  selectedId={selectedId}
                  busy={busy}
                  view={collabEnabled ? requestView : "list"}
                  area={area}
                  review={area === "review"}
                  onViewChange={collabEnabled ? setRequestView : undefined}
                  onSelect={(id) => void select(id)}
                />
              )}
              {area === "requests" && screen && (
                <aside className="workflow-reference">
                  {e5?.screens && e5.screens.length > 1 && (
                    <div className="field">
                      <label htmlFor="e6-screen-route">{t("workspace.screenField")}</label>
                      <select
                        id="e6-screen-route"
                        value={screen.route}
                        disabled={busy}
                        onChange={(event) => setScreenRoute(event.target.value)}
                      >
                        {e5.screens.map((item) => (
                          <option key={item.route} value={item.route}>
                            {item.screen} · {item.route}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <WorkflowE5Reference
                    key={`${screen.route}:${screen.base.sourceSha}:${screen.base.sha256}`}
                    projectId={projectId}
                    config={screen}
                    busy={busy}
                    perform={perform}
                    onRequestChange={
                      config.capabilities.current.includes("project.submit_requests")
                        ? () => startDirect(screen)
                        : undefined
                    }
                  />
                </aside>
              )}
            </div>
            {detail && (
              <WorkflowRequestView
                key={detail.id}
                area={area}
                detail={detail}
                facts={subjectFacts}
                workHref={formatLocator({ project: projectId, area: "work", request: detail.id })}
                reviewHref={formatLocator({
                  project: projectId,
                  area: "review",
                  request: detail.id,
                })}
                onFollow={
                  onNavigate &&
                  ((to) => onNavigate({ project: projectId, area: to, request: detail.id }))
                }
                requests={requests}
                members={members}
                config={config}
                busy={busy}
                planActionsBlocked={planActionsBlocked}
                identityId={identityId}
                planOutcome={unknownPlanOutcome ? "unknown" : undefined}
                onClose={area === "work" ? closeRequest : undefined}
                onAction={action}
                readRequest={readRequest}
                onRun={runCommand}
                onRefresh={refresh}
                onHistory={historyRead}
                history={history?.requestId === detail.id ? history : null}
                handovers={detail.plan?.payload.tasks
                  .filter((task) =>
                    detail.runs.some(
                      (run) =>
                        run.taskKey === task.key &&
                        run.reason &&
                        [
                          "AUTHORIZATION_CHANGED",
                          "SESSION_ENDED",
                          "CANCELLED_BY_USER",
                          "CONTEXT_CHANGED",
                          "LEASE_LOST",
                          "RECOVERY_REQUIRED",
                        ].includes(run.reason),
                    ),
                  )
                  .map((task) => (
                    <WorkflowHandover
                      key={task.key}
                      projectId={projectId}
                      requestId={detail.id}
                      requestVersion={detail.version}
                      taskKey={task.key}
                      taskTitle={task.title}
                      identityId={identityId}
                      signal={scope.controller.signal}
                      revision={stream.refresh}
                      members={members}
                      disabled={busy || decisionRefreshPending}
                      perform={performDecision}
                      performReadback={performReadback}
                      onAdopt={adopt}
                      onRefreshRequest={refresh}
                      onView={(view) => {
                        const key = `${detail.id}:${task.key}`;
                        setHandovers((all) => (all[key] === view ? all : { ...all, [key]: view }));
                      }}
                    />
                  ))}
                codeChanges={
                  <CodeChanges
                    {...githubPanel}
                    area={area}
                    solo={solo}
                    requestId={detail.id}
                    version={detail.version}
                  />
                }
                deliverable={
                  <WorkflowDocument
                    projectId={projectId}
                    requestId={detail.id}
                    requestVersion={detail.version}
                    refresh={stream.refresh}
                    signal={scope.controller.signal}
                    members={members}
                    busy={busy}
                    activeChannel={documentChannel}
                    architectureChannel={detail.channel === "architecture"}
                    plan={detail.plan}
                    onReadTask={readReferencedTask}
                  />
                }
                gitCorrection={
                  <RequestCorrection
                    area={area}
                    solo={solo}
                    ideaRequest={detail.id === ideaRequestId}
                    originReadable={!!gitOriginReadable}
                    projectId={projectId}
                    detail={detail}
                    members={members}
                    disabled={busy}
                  />
                }
                candidate={
                  unavailableScreen ? (
                    <p className="hint">{t("workspace.screenUnavailable")}</p>
                  ) : (
                    e5 &&
                    !documentChannel && (
                      <WorkflowE5Panel
                        key={collabEnabled ? detail.id : `${detail.id}:${detail.version}`}
                        projectId={projectId}
                        identityId={identityId}
                        detail={detail}
                        members={members}
                        busy={busy}
                        decisionRefreshPending={decisionRefreshPending}
                        perform={perform}
                        performDecision={performCandidateDecision}
                        performReadback={performCandidateReadback}
                        commandOutcome={candidateOutcome}
                        collaboration={
                          collabEnabled
                            ? {
                                snapshot: currentCollaboration?.result
                                  ? currentCollaboration
                                  : undefined,
                                refresh,
                                adopt: adoptCollaboration,
                              }
                            : undefined
                        }
                      />
                    )
                  )
                }
              />
            )}
          </div>
          {area === "work" && (
            <WorkflowArchitectureRegister
              projectId={projectId}
              signal={scope.controller.signal}
              refresh={stream.refresh}
              busy={busy}
              members={members}
              onSelect={(id) => void select(id)}
              onReadTask={readReferencedTask}
            />
          )}
          {/* D37: the role panel lives in Settings › People & access; solo has no such section. */}
          {area === "requests" && solo && formalRoles && (
            <WorkflowRolePanel
              roles={config.roles}
              members={members}
              busy={busy}
              canManage={config.capabilities.current.includes("project.manage_roles")}
              onChange={roles}
            />
          )}
        </>
      )}
    </section>
  );
}
