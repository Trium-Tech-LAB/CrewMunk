import "./style.css";
import {
  type CreateInvitationResponse,
  E3RequestsResponseSchema,
  type IdeaBriefResponse,
  type MembersResponse,
  type OrganizationDto,
  type ProjectDto,
  type SecondFactorEnrolment as SecondFactorSetup,
  type SessionResponse,
  tolerant,
} from "@crewmunk/contracts";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ApiError, api, requestJson } from "./api";
import { AppearanceSettings } from "./appearance";
import { ChatScreen } from "./chat";
import { ComingSoon } from "./coming-soon";
import { type MessageKey, compare, getLocale, setLocale, subscribeLocale, t } from "./i18n";
import {
  Brand,
  IrisIcon,
  type ProjectMap,
  ProjectNavigation,
  Rail,
  WorkTabs,
  focusVisible,
  offersWorkshop,
  workMap,
} from "./iris-navigation";
import {
  type Locator,
  chatLocator,
  formatLocator,
  landing,
  parseLocator,
  resolveLocator,
} from "./locator";
import {
  type Theme,
  applyUserPreferences,
  chooseLastProject,
  chooseLocale,
  chooseTheme,
  currentTheme,
  initialLocale,
  savedLastProject,
} from "./preferences";
import { type ArchitectureView, ProjectArchitecture } from "./project-architecture";
import { ProjectBranchMap } from "./project-branch-map";
import { GitOriginPanel } from "./project-git";
import { ProjectGitBuilds } from "./project-git-builds";
import { IdeaBriefPanel, ProjectCreationForm } from "./project-idea";
import { InvitationForm, type NewProjectChoice, NewProjectPage } from "./project-new";
import { ProjectTestSettingsPanel } from "./project-test-settings";
import { SecondFactorChallenge, SecondFactorEnrolment, SecondFactorReset } from "./second-factor";
import { SettingsAccess } from "./settings-access";
import { budgetPane } from "./settings-budget";
import { ExpertSettings } from "./settings-expert";
import { HarnessSettings } from "./settings-harness";
import { LanguageSettings, languageName } from "./settings-language";
import { type SettingsGroup, SettingsLayer, paneOfView, projectTexts } from "./settings-layer";
import { MemorySettings } from "./settings-memory";
import { PeopleAccess, SoloPeople } from "./settings-people";
import { PhaseSettings, PhaseTag } from "./settings-phase";
import { RailFoot } from "./solo-shell";
import { UsageView } from "./usage";
import { type WorkshopSubmissionSource, createWorkflowClient } from "./workflow-api";
import { needsYouCount } from "./workflow-request-index";
import { WorkflowWorkspace } from "./workflow-workspace";
import { WorkshopEntry } from "./workshop";

const vps = import.meta.env.VITE_CREWMUNK_DEPLOYMENT === "vps";
/** Where a person may create an idea project: still loading, absent (404, no idea creation on
 * this server), unavailable (the request failed), or the organizations, possibly none. */
type IdeaOrganizations =
  | { state: "loading" }
  | { state: "absent" }
  | { state: "unavailable" }
  | { state: "ready"; organizations: OrganizationDto[] };
const LOADING: IdeaOrganizations = { state: "loading" };
type ProjectSettings = Partial<Pick<ProjectDto, "phase" | "formalApprovalRoles">>;
// Control to refocus per history entry, in memory: one history call per navigation, and Back
// after a reload falls back to the area heading.
const entryFocus = new Map<string, string>();
let entries = 0;
const entryKey = () => String((history.state as { entry?: string } | null)?.entry ?? "");

async function loadContext(signal: AbortSignal) {
  const session = await api.session(signal);
  return { session, ...(await api.projects(signal)) };
}

function App() {
  const [session, setSession] = useState<SessionResponse | null>(null);
  // D10: the sign-in step still owed after the password, and the enrolment being set up.
  const [secondFactor, setSecondFactor] = useState<"required" | "enrolment_required" | null>(null);
  const [setup, setSetup] = useState<SecondFactorSetup | null>(null);
  const [projects, setProjects] = useState<ProjectDto[]>([]);
  // undefined until the server answered; null when it has no idea routes.
  const [ideaOrganizations, setIdeaOrganizations] = useState<IdeaOrganizations>(LOADING);
  const [briefUnavailable, setBriefUnavailable] = useState(false);
  // The project whose server answers no request workflow routes (apps/api main.ts serves none).
  const [workflowMissing, setWorkflowMissing] = useState<string | null>(null);
  // A creation is in flight in the new-project page: Escape must not close it.
  const [creating, setCreating] = useState(false);
  const [creationEntry, setCreationEntry] = useState<NewProjectChoice | null>(null);
  // D46 L8: Settings opened with no project (first run, a team without any): no address, only
  // the person's own panes, left by Back or Esc to the page it came from.
  const [looseSettings, setLooseSettings] = useState(false);
  // The way the hidden form keeps while the invitation is chosen, so a repository pick survives.
  const formEntry = useRef<"idea" | "git">("idea");
  // The history entry that "New project" pushed over a project's page; empty when it pushed none.
  const creationPushed = useRef("");
  if (creationEntry && creationEntry !== "invite") formEntry.current = creationEntry;
  const [ideaBrief, setIdeaBrief] = useState<IdeaBriefResponse["brief"]>(null);
  const [{ gitOrigin, gitOriginUnavailable }, setOrigin] = useState<
    Omit<IdeaBriefResponse, "brief">
  >({});
  const [requestEntry, setRequestEntry] = useState<{
    failedBuildId?: string;
    failureReason?: string;
    visit: number;
  } | null>(null);
  const [buildRefresh, setBuildRefresh] = useState(0);
  const [project, setProject] = useState<ProjectDto | null>(null);
  // D33 and D37 values saved after the project was read. The project object stays as read, so a
  // saved setting is not a new project for the effects that refocus and reread on one.
  const [changed, setChanged] = useState<ProjectSettings & { projectId: string }>();
  // Bumped by a removal, so People & access reads its list again.
  const [removals, setRemovals] = useState(0);
  const [locator, setLocator] = useState(() => parseLocator(location.search));
  const locatorRef = useRef(locator);
  locatorRef.current = locator;
  // The project the locator last asked for; imperative project changes set it first.
  const requested = useRef<string | undefined>(undefined);
  // After a navigation: "heading" for the area <h1>, otherwise the id of the control to refocus.
  // `from` is the address the request was made from: only a render of another address answers it,
  // so the pending effects of a commit that landed just before the navigation cannot spend it.
  const focusRequest = useRef<{ target: string; from: typeof locator } | null>(null);
  const askFocus = useCallback((target: string) => {
    focusRequest.current = { target, from: locatorRef.current };
  }, []);
  const workshopTrigger = useRef<HTMLElement | null>(null);
  const [handoff, setHandoff] = useState<WorkshopSubmissionSource | null>(null);
  const recheckGitOrigin = useRef<() => void>(() => {});
  const originGeneration = useRef(0);
  const seenGit = useRef(false);
  const [members, setMembers] = useState<MembersResponse["members"]>([]);
  const [invitation, setInvitation] = useState<CreateInvitationResponse | null>(null);
  // The key of the operation in progress, so its text follows the language.
  const [pending, setPending] = useState<MessageKey | "">("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const alert = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const loginForm = useRef<HTMLFormElement>(null);
  const inviteForm = useRef<HTMLFormElement>(null);
  const busy = pending !== "";
  // D11: one implicit owner, so no sign-out, invitation or member list (team routes).
  const solo = session?.mode === "solo";
  // A language switch re-renders in place, so drafts and focus survive (never key on it).
  const locale = useSyncExternalStore(subscribeLocale, getLocale);
  const userId = session?.user.id;
  // Before paint, so a signed-in person never sees the language or theme of the sign-in screen.
  const [theme, setTheme] = useState(currentTheme);
  // The top-bar switch and the Settings tiles share this state, so they never disagree.
  const pickTheme = (next: Theme) => {
    chooseTheme(next, userId);
    setTheme(next);
  };
  useLayoutEffect(() => {
    if (!userId) return;
    applyUserPreferences(userId);
    setTheme(currentTheme());
  }, [userId]);

  const clearProject = useCallback(() => {
    setCreationEntry(null);
    setBriefUnavailable(false);
    setWorkflowMissing(null);
    setIdeaBrief(null);
    originGeneration.current++;
    seenGit.current = false;
    setOrigin({});
    setRequestEntry(null);
    workshopTrigger.current = null;
    setHandoff(null);
    setProject(null);
    setChanged(undefined);
    setMembers([]);
    setInvitation(null);
    inviteForm.current?.reset();
  }, []);

  const clearPrivate = useCallback(() => {
    clearProject();
    requested.current = undefined;
    setSession(null);
    setSecondFactor(null);
    setSetup(null);
    setProjects([]);
    setIdeaOrganizations(LOADING);
    loginForm.current?.reset();
  }, [clearProject]);

  const failure = useCallback(
    (cause: unknown, scope?: string) => {
      // A wrong password or code keeps the current step; an expired session ends it.
      const wrongEntry =
        cause instanceof ApiError &&
        (cause.code === "INVALID_CREDENTIALS" || cause.code === "INVALID_SECOND_FACTOR");
      if (cause instanceof ApiError && cause.code === "SECOND_FACTOR_ENROLMENT_REQUIRED") {
        clearPrivate();
        setSecondFactor("enrolment_required");
      } else if (cause instanceof ApiError && cause.status === 401 && !wrongEntry) clearPrivate();
      else if (scope) {
        clearProject();
        if (cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) {
          setProjects((current) => current.filter((item) => item.id !== scope));
        }
      }
      setError(cause instanceof ApiError ? cause.message : t("shell.serviceUnavailable"));
    },
    [clearPrivate, clearProject],
  );

  // Stable: the workspace re-runs its loading when this callback changes.
  const workflowFailure = useCallback(
    (cause: unknown, scope?: string) => {
      if (!(cause instanceof ApiError) || cause.status !== 404 || !scope)
        return failure(cause, scope);
      // A server without the workflow answers 404 to its config while the project still
      // reads: keep the project and say requests are unavailable, not that access was lost.
      const reading = new AbortController().signal;
      // The reader may open another project during these reads: a late answer only acts on its own.
      const settle = (then: () => void) => () => {
        if (requested.current === scope) then();
      };
      createWorkflowClient(scope, reading)
        .config()
        .then(
          settle(() => failure(cause, scope)),
          (check) => {
            if (requested.current !== scope) return;
            if (!(check instanceof ApiError) || check.status !== 404) return failure(cause, scope);
            return api.project(scope, reading).then(
              settle(() => setWorkflowMissing(scope)),
              settle(() => failure(cause, scope)),
            );
          },
        );
    },
    [failure],
  );

  const perform = useCallback(
    async <T,>(
      label: MessageKey,
      operation: (signal: AbortSignal) => Promise<T>,
      apply: (result: T) => void,
      scope?: string,
    ) => {
      const current = ++generation.current;
      controller.current?.abort();
      const abort = new AbortController();
      controller.current = abort;
      setPending(label);
      setError("");
      setNotice("");
      setInvitation(null);
      try {
        const result = await operation(abort.signal);
        if (current === generation.current && !abort.signal.aborted) apply(result);
      } catch (cause) {
        if (current === generation.current && !abort.signal.aborted) failure(cause, scope);
      } finally {
        if (current === generation.current) setPending("");
      }
    },
    [failure],
  );

  useEffect(() => {
    void perform(
      "shell.checkingSession",
      async (signal) => {
        try {
          return await loadContext(signal);
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 401) return null;
          if (cause instanceof ApiError && cause.code === "SECOND_FACTOR_ENROLMENT_REQUIRED")
            return "enrolment_required" as const;
          throw cause;
        }
      },
      (context) => {
        if (context === "enrolment_required") setSecondFactor(context);
        else if (context) {
          setSession(context.session);
          setProjects(context.projects);
        }
      },
    );
    return () => {
      generation.current++;
      controller.current?.abort();
    };
  }, [perform]);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api
      .ideaOrganizations(signal)
      .then((result) => {
        if (signal.aborted) return;
        setIdeaOrganizations(
          result ? { state: "ready", organizations: result.organizations } : { state: "absent" },
        );
      })
      .catch((cause) => {
        if (signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) failure(cause);
        else setIdeaOrganizations({ state: "unavailable" });
      });
    return () => controller.abort();
  }, [session, failure]);

  const creationUnavailable = ideaOrganizations.state === "unavailable";
  // Absent (404) means no idea feature here: there is no brief to read either.
  const canLoadIdea = ideaOrganizations.state === "ready" || creationUnavailable;
  const organizations = ideaOrganizations.state === "ready" ? ideaOrganizations.organizations : [];
  const observeOrigin = useCallback(
    async <T extends IdeaBriefResponse | null>(
      signal: AbortSignal,
      operation: () => Promise<T>,
    ) => {
      const sequence = ++originGeneration.current;
      try {
        const result = await operation();
        if (!signal.aborted && sequence === originGeneration.current) {
          const gitOrigin = result?.gitOrigin;
          const gitOriginUnavailable = result?.gitOriginUnavailable;
          if (gitOrigin || gitOriginUnavailable) seenGit.current = true;
          setOrigin(document.hidden ? {} : { gitOrigin, gitOriginUnavailable });
        }
        return result;
      } catch (cause) {
        if (!signal.aborted && sequence === originGeneration.current) setOrigin({});
        throw cause;
      }
    },
    [],
  );
  const readBrief: typeof api.ideaBrief = (id, signal, update) =>
    observeOrigin(signal, () => api.ideaBrief(id, signal, update));

  useEffect(() => {
    if (!project || !canLoadIdea) return;
    let active: AbortController | null = null;
    const projectId = project.id;
    async function read(originOnly: boolean) {
      active?.abort();
      active = new AbortController();
      const { signal } = active;
      try {
        const result = await observeOrigin(signal, () => api.readableIdeaBrief(projectId, signal));
        if (signal.aborted) return;
        if (!originOnly) {
          setIdeaBrief(result?.brief ?? null);
          setBriefUnavailable(result === null);
        }
      } catch (cause) {
        if (signal.aborted) return;
        if (cause instanceof ApiError && [401, 403, 404].includes(cause.status))
          failure(cause, projectId);
        else if (!originOnly) {
          setIdeaBrief(null);
          setBriefUnavailable(true);
        }
      } finally {
        if (!signal.aborted) active = null;
      }
    }
    function recheck() {
      if (seenGit.current && !document.hidden) void read(true);
    }
    function visibilityChanged() {
      if (seenGit.current && document.hidden) {
        active?.abort();
        active = null;
        originGeneration.current++;
        setOrigin({});
      } else recheck();
    }
    void read(false);
    recheckGitOrigin.current = recheck;
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      active?.abort();
      recheckGitOrigin.current = () => {};
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [project, canLoadIdea, failure, observeOrigin]);

  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);
  useEffect(() => {
    if (project) heading.current?.focus();
  }, [project]);
  useEffect(() => {
    if (project || !session) setLooseSettings(false);
  }, [project, session]);
  const openId = project?.id;
  // D45: the project opened last on this device, for the next landing.
  useEffect(() => {
    if (userId && openId) chooseLastProject(openId, userId);
  }, [userId, openId]);

  const go = useCallback((next: Locator, from?: string) => {
    const search = formatLocator(next);
    if (search !== location.search) {
      // Back returns focus to the control that was focused when this entry was left.
      const focused = document.activeElement?.id;
      if (focused) entryFocus.set(entryKey(), focused);
      const entry = `${performance.timeOrigin}:${++entries}`;
      // `from`: the project an empty address (the "New project" page) was left from, so that Back
      // onto it can return to that project's Chat.
      history.pushState({ entry, from }, "", search || location.pathname);
    }
    setLocator(next);
  }, []);

  /** Changes the address without a history entry: a setting of the open screen, not a place. */
  const replaceLocator = useCallback((next: Locator) => {
    history.replaceState(history.state, "", formatLocator(next) || location.pathname);
    setLocator(next);
  }, []);

  // D45: a new session (first load, sign-in) leaves an empty address for a Chat, without a history
  // entry. Other empty addresses (new project, refresh, sign-out) are not a new session.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a person starting a session lands; the list is read once with it.
  useLayoutEffect(() => {
    if (!userId) return;
    const target = landing(locatorRef.current, projects, savedLastProject(userId));
    if (target) replaceLocator(target);
  }, [userId]);

  useEffect(() => {
    function restore(event: PopStateEvent) {
      const next = parseLocator(location.search);
      // The empty address of a past "New project" page is no place any more: with projects to open it
      // leads to a Chat (in the same entry), never to an empty page: the Chat of the project the page
      // was opened from, or the last one opened when that one is gone. shortcut: the entry is replaced,
      // not popped, so one more Back shows the same Chat again; popping would trap Forward on the
      // empty address, and Forward to the project chosen there must stay reachable.
      const from = (event.state as { from?: string } | null)?.from;
      const target = userId
        ? landing(
            next,
            projects,
            projects.some((item) => item.id === from) ? from : savedLastProject(userId),
          )
        : undefined;
      if (target) {
        askFocus("chat-title");
        return replaceLocator(target);
      }
      const stored = entryFocus.get(entryKey());
      if (stored) askFocus(stored);
      else if (next?.area !== locatorRef.current?.area) askFocus("heading");
      setLocator(next);
    }
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [askFocus, replaceLocator, projects, userId]);

  // Usage used to be `?area=settings&view=usage`: that address is rewritten to the canonical one.
  useEffect(() => {
    if (
      locator?.area === "usage" &&
      new URLSearchParams(location.search).get("area") === "settings"
    )
      history.replaceState(history.state, "", formatLocator(locator));
  }, [locator]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a new locator project or access list reloads the project.
  useEffect(() => {
    if (!session) return;
    const id = locator?.project;
    if (id === requested.current) return;
    const scope = resolveLocator(locator, projects);
    // An unavailable address loads nothing, so it looks the same whatever the reason.
    requested.current = scope.state === "project" ? id : undefined;
    // Changing scope aborts the reads in flight through perform().
    if (scope.state === "project") selectProject(scope.project);
    else clearProject();
  }, [session, projects, locator]);

  useEffect(() => {
    const request = focusRequest.current;
    if (!request || busy || locator === request.from) return;
    const { target } = request;
    focusRequest.current = null;
    // Without a project the unavailable heading focuses itself when it mounts.
    if (!project) return;
    const element = target === "heading" ? null : document.getElementById(target);
    if (element?.checkVisibility()) element.focus();
    else heading.current?.focus();
  });

  function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get("email") ?? "");
    const password = String(data.get("password") ?? "");
    clearPrivate();
    void perform(
      "shell.signingIn",
      async (signal) => {
        const identity = await api.login(email, password, signal);
        if ("secondFactor" in identity) return identity;
        return { identity, available: await api.projects(signal) };
      },
      (result) => {
        if ("secondFactor" in result) setSecondFactor(result.secondFactor);
        else enter(result);
      },
    );
    form.reset();
  }

  function enter(
    { identity, available }: { identity: SessionResponse; available: { projects: ProjectDto[] } },
    message = t("shell.signedIn"),
  ) {
    setSecondFactor(null);
    setSetup(null);
    setSession(identity);
    setProjects(available.projects);
    setNotice(message);
  }

  function verifySecondFactor(kind: "totp" | "recovery", code: string) {
    void perform(
      "mfa.verifying",
      async (signal) => {
        const identity = await api.secondFactor(kind, code, signal);
        return { identity, available: await api.projects(signal) };
      },
      (result) => enter(result),
    );
  }

  function startEnrolment(password: string, token: string) {
    void perform(
      "mfa.preparing",
      (signal) => api.enrolSecondFactor(password, token.trim(), signal),
      setSetup,
    );
  }

  function confirmEnrolment(code: string) {
    void perform(
      "mfa.verifying",
      async (signal) => {
        const identity = await api.confirmSecondFactor(code, signal);
        return { identity, available: await api.projects(signal) };
      },
      (result) => enter(result, t("mfa.enrolled")),
    );
  }

  function resetSecondFactor(password: string, kind: "totp" | "recovery", code: string) {
    leaveProject();
    void perform(
      "mfa.resetting",
      (signal) => api.resetSecondFactor(password, kind, code, signal),
      () => {
        clearPrivate();
        setSecondFactor("enrolment_required");
        setNotice(t("mfa.resetDone"));
      },
    );
  }

  function leaveProject(from?: string) {
    requested.current = undefined;
    go({}, from);
    clearProject();
  }

  function refresh() {
    const before = locatorRef.current;
    // Replace, don't push: the empty address is a pause, not a place to come back to.
    requested.current = undefined;
    replaceLocator({});
    clearProject();
    void perform("shell.refreshing", loadContext, (context) => {
      setSession(context.session);
      setProjects(context.projects);
      setNotice(t("shell.refreshed"));
      // The rail is the list: the person stays where they were, and a project that is no longer
      // listed leaves them on the Chat the next landing would pick.
      const target = context.projects.some((item) => item.id === before?.project)
        ? before
        : landing({}, context.projects, savedLastProject(context.session.user.id));
      if (target) replaceLocator(target);
    });
  }

  function openCreation(entry: "idea" | "invite") {
    // A new opening starts on the idea: the Git pick of an earlier one must not come back with it.
    formEntry.current = "idea";
    // Leaving a project's address pushes the empty one; from the empty address nothing is pushed.
    // Asked again while the page is open, it changes nothing: the first opening owns the entry.
    const pushes = location.search !== "";
    leaveProject(locatorRef.current?.project);
    if (!creationEntry) creationPushed.current = pushes ? entryKey() : "";
    setNotice("");
    setError("");
    setCreationEntry(entry);
  }

  function projectCreated(created: ProjectDto) {
    setProjects((current) =>
      [...current.filter((item) => item.id !== created.id), created].sort((a, b) =>
        compare(a.name, b.name),
      ),
    );
    openProject(created);
  }

  /**
   * Closing the page is Back: the entry that opened it comes back, so Cancel leaves no duplicate
   * entry, and the page it shows takes the focus on its title, as on any arrival. Where the page
   * was the address already (first run, after a refresh) there is nothing to go back to: it leaves
   * on a Chat when there are projects (the title takes the focus) and, with none, the entry does.
   */
  function closeCreation() {
    if (creationPushed.current && creationPushed.current === entryKey()) {
      creationPushed.current = "";
      return history.back();
    }
    flushSync(() => setCreationEntry(null));
    const target = landing({}, projects, userId ? savedLastProject(userId) : undefined);
    if (target) replaceLocator(target);
    else document.getElementById("rail-create")?.focus();
  }

  // A project opens on its Chat (D45), whichever way it was made or chosen.
  function openProject(item: ProjectDto) {
    requested.current = item.id;
    go(chatLocator(item.id));
    selectProject(item);
  }

  function selectProject(item: ProjectDto, notice?: string) {
    clearProject();
    void perform(
      "shell.loadingProject",
      async (signal) => {
        const current = await api.project(item.id, signal);
        const people =
          current.project.capabilities.includes("project.manage_access") && !solo
            ? await api.members(item.id, signal)
            : { members: [] };
        return { current, people };
      },
      ({ current, people }) => {
        setProject(current.project);
        setMembers(people.members);
        if (notice) setNotice(notice);
      },
      item.id,
    );
  }

  function signOut() {
    leaveProject();
    void perform(
      "shell.signingOut",
      async (signal) => {
        try {
          return await api.logout(signal);
        } catch (cause) {
          if (cause instanceof ApiError && cause.status === 401) return { signedOut: true };
          if (cause instanceof ApiError)
            throw new ApiError(cause.status, cause.code, t("shell.signOutUnconfirmed"));
          throw cause;
        }
      },
      () => {
        clearPrivate();
        setNotice(t("shell.signedOut"));
      },
    );
  }

  function createInvitation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const targetEmail = String(data.get("targetEmail") ?? "");
    const id = project.id;
    void perform(
      "invite.creating",
      (signal) => api.invite(id, targetEmail, signal, data.has("canContribute")),
      (result) => {
        setInvitation(result);
        setNotice(vps ? t("invite.createdTeam") : t("invite.createdLocal"));
      },
      id,
    );
    form.reset();
  }

  function acceptInvitation(token: string) {
    // The page stays open while the token is checked, so a refusal is read where it was typed.
    void perform(
      "accept.checking",
      (signal) => api.accept(token, signal),
      (result) => {
        setProjects((current) =>
          [...current.filter((item) => item.id !== result.project.id), result.project].sort(
            (a, b) => compare(a.name, b.name),
          ),
        );
        requested.current = result.project.id;
        setCreationEntry(null);
        go(chatLocator(result.project.id));
        setProject(result.project);
        setNotice(result.joined ? t("accept.accepted") : t("accept.alreadyActive"));
      },
    );
  }

  function reloadMembers() {
    if (!project) return;
    const id = project.id;
    void perform(
      "shell.loadingProject",
      (signal) => api.members(id, signal),
      (people) => setMembers(people.members),
      id,
    );
  }

  function removeAccess(userId: string) {
    if (!project) return;
    const id = project.id;
    const self = userId === session?.user.id;
    void perform(
      "access.removing",
      async (signal) => {
        try {
          return await api.remove(id, userId, signal);
        } catch (cause) {
          // D37: the server keeps the project's last access manager; say what to do first.
          if (cause instanceof ApiError && cause.code === "SELF_ACCESS_CHANGE")
            throw new ApiError(cause.status, cause.code, t("people.lastManager"));
          throw cause;
        }
      },
      (result) => {
        if (self) {
          leaveProject();
          const rest = projects.filter((item) => item.id !== id);
          setProjects(rest);
          const target = landing({}, rest, savedLastProject(userId));
          if (target) replaceLocator(target);
        } else {
          setMembers((current) => current.filter((item) => item.user.id !== userId));
          setRemovals((count) => count + 1);
          // The row and its button go: the section's heading keeps the reader in place.
          document.getElementById("pane-access-title")?.focus();
        }
        setNotice(
          result.removed || result.cancelledInvitations > 0
            ? t("access.removed")
            : t("access.nothingToRemove"),
        );
      },
      // A refused removal of oneself (the last manager) must not close the project.
      self ? undefined : id,
    );
  }

  /** D33 and D37 settings: one PUT at a time, shown for the open project once the server agrees. */
  const savingSetting = useRef(false);
  function saveSetting<T>(
    label: MessageKey,
    call: (id: string, signal: AbortSignal) => Promise<T>,
    apply: (result: T) => ProjectSettings,
    done?: string,
  ) {
    if (!project || savingSetting.current) return;
    const id = project.id;
    savingSetting.current = true;
    setError("");
    setNotice(t(label));
    call(id, new AbortController().signal).then(
      (result) => {
        const next = apply(result);
        setChanged((old) => ({ ...(old?.projectId === id && old), ...next, projectId: id }));
        setNotice(done ?? "");
        savingSetting.current = false;
      },
      (cause) => {
        setNotice("");
        failure(cause);
        savingSetting.current = false;
      },
    );
  }

  async function copyInvitation() {
    if (!invitation) return;
    const current = generation.current;
    try {
      await navigator.clipboard.writeText(invitation.localDelivery.token);
      if (current === generation.current) {
        setInvitation(null);
        setNotice(t("invite.copied"));
      }
    } catch {
      if (current === generation.current) setNotice(t("invite.copyManually"));
    }
  }

  const area = project ? (locator?.area ?? "requests") : null;
  const views = locator?.view ?? [];
  const map = area === "work" ? workMap(views, solo) : null;
  const architectureView = (locator?.detail as ArchitectureView | undefined) ?? "marketing";
  // P4 S6: one request workspace, shown by Requests, Review and the work board, each its own part.
  const chatOpen = area === "requests" && views.includes("chat");
  const workspaceArea =
    map || chatOpen
      ? null
      : area === "requests" || area === "work" || area === "review"
        ? area
        : null;
  const workflowOpen = workspaceArea !== null;
  // The page and the window say "area · project"; a map is its own title, Chat is an area of Requests.
  const pageArea = area ? t(chatOpen ? "nav.chat" : map ? `nav.${map}` : `nav.${area}`) : "";
  const windowTitle =
    project && pageArea
      ? t("shell.windowTitle", { area: pageArea, project: project.name })
      : t("shell.documentTitle");
  useEffect(() => {
    document.title = windowTitle;
  }, [windowTitle]);
  // Above the title of the board and of each map, so the tabs stay where they are from one to the next.
  const workTabs = project && area === "work" && (
    <WorkTabs
      project={project.id}
      solo={solo}
      map={map}
      request={locator?.request}
      onBoard={openBoard}
      onMap={openMap}
    />
  );
  const workshopOpen = area === "requests" && views.includes("workshop");
  const settingsOpen = area === "settings" && views.includes("tests");
  // API-S5-1: the Review entry's count, kept per project until the next list says otherwise.
  // The open workspace reports each list it applies; outside it the shell reads the list once
  // per project. shortcut: not live outside the workspace, nor re-read on an area change.
  const [counted, setCounted] = useState<{ projectId: string; count: number | undefined }>();
  const needsYou = counted?.projectId === project?.id ? counted?.count : undefined;
  const projectId = project?.id;
  useEffect(() => {
    if (!projectId || workflowOpen) return;
    const reading = new AbortController();
    requestJson(
      `/api/e3/projects/${encodeURIComponent(projectId)}/requests`,
      tolerant(E3RequestsResponseSchema),
      reading.signal,
    ).then(
      ({ requests }) => setCounted({ projectId, count: needsYouCount(requests) }),
      () => {},
    );
    return () => reading.abort();
  }, [projectId, workflowOpen]);

  /** Opens the Requests area, with or without the workshop beside the list, on a request. */
  function showRequests(workshop: boolean, request?: string) {
    if (!project) return;
    go({
      project: project.id,
      area: "requests",
      view: workshop ? ["workshop"] : undefined,
      request,
    });
  }

  function showWorkspace() {
    // Reveal the target before native anchor navigation and keyboard focus run.
    if (map) flushSync(() => showRequests(false));
  }

  function openBoard() {
    if (!project) return;
    recheckGitOrigin.current();
    // Like Requests and Review, Work takes the focus to the page heading.
    if (area === "work" && !map) heading.current?.focus();
    else {
      askFocus("heading");
      go({ project: project.id, area: "work", request: locator?.request });
    }
  }

  /** D46 L8: a map is a tab of Work; its title takes the focus when it opens. */
  function openMap(next: ProjectMap) {
    if (!project) return;
    if (next === map) document.getElementById("project-map-title")?.focus();
    else go({ project: project.id, area: "work", view: [next], request: locator?.request });
  }

  /** D32: Chat opens in the Requests area, beside no request list, for every reader and in solo. */
  function openChat() {
    if (!project) return;
    if (chatOpen) document.getElementById("chat-title")?.focus();
    else go({ project: project.id, area: "requests", view: ["chat"] });
  }

  function changeWorkshop(open: boolean, trigger?: HTMLElement) {
    if (open && trigger) {
      workshopTrigger.current = trigger;
      if (workshopOpen) document.getElementById("workshop-panel-title")?.focus();
      else showRequests(true, locator?.request);
    } else if (!open) {
      showRequests(false, locator?.request);
      focusVisible(workshopTrigger.current);
      workshopTrigger.current = null;
    }
  }

  function openRequest(id?: string) {
    recheckGitOrigin.current();
    setHandoff(null);
    showRequests(workshopOpen, id);
  }

  function openLinkedRequest(id: string) {
    setRequestEntry((previous) => ({ visit: (previous?.visit ?? 0) + 1 }));
    openRequest(id);
  }

  // Also focuses the unavailable heading, so every way into that state is announced.
  const focusTitle = useCallback((title: HTMLHeadingElement | null) => {
    if (title) {
      window.scrollTo(0, 0);
      title.focus({ preventScroll: true });
    }
  }, []);

  /** The Settings layer (DIRECTION section 10): what each person sets for themselves, then the project's. */
  function settingsGroups(): SettingsGroup[] {
    if (!session) return [];
    const you = t("settings.lede.you");
    // The look and the language are the person's own, so they need no project (D46 L8).
    const own: SettingsGroup["panes"] = [
      {
        id: "look",
        icon: "appearance",
        label: t("appearance.title"),
        lede: you,
        content: <AppearanceSettings userId={session.user.id} theme={theme} onTheme={pickTheme} />,
      },
      {
        id: "language",
        icon: "language",
        label: t("settings.pane.language"),
        lede: you,
        content: (
          <LanguageSettings locale={locale} onChange={(code) => chooseLocale(code, userId)} />
        ),
      },
    ];
    if (!project) return [{ id: "you", label: t("settings.group.you"), panes: own }];
    const everyone = projectTexts(solo, project.name);
    const invite = (
      <>
        {canManage && !solo && (
          <section className="work-section" aria-labelledby="invite-title">
            <h3 id="invite-title">{t("invite.title")}</h3>
            <p className="hint">{t("invite.hint")}</p>
            <form ref={inviteForm} className="invite-form" onSubmit={createInvitation}>
              <label className="field">
                {t("invite.target")}
                <input
                  name="targetEmail"
                  type="email"
                  required
                  maxLength={254}
                  autoComplete="off"
                  disabled={busy}
                />
              </label>
              {ideaBrief && project.capabilities.includes("project.submit_requests") && (
                <label className="workshop-choice">
                  <input type="checkbox" name="canContribute" disabled={busy} />
                  {t("invite.contribute")}
                </label>
              )}
              <button type="submit" className="button primary" disabled={busy}>
                {vps ? t("invite.submitTeam") : t("invite.submitLocal")}
              </button>
            </form>
            {invitation && (
              <div className="local-invitation" aria-labelledby="local-invitation-title">
                <h3 id="local-invitation-title">
                  {vps ? t("invite.deliverTeam") : t("invite.deliverLocal")}
                </h3>
                <p>
                  {t("invite.forName", {
                    name: invitation.invitation.targetUser.name,
                  })}
                </p>
                <label className="field">
                  {vps ? t("invite.tokenTeam") : t("invite.tokenLocal")}
                  <input
                    type="password"
                    value={invitation.localDelivery.token}
                    readOnly
                    autoComplete="off"
                    onFocus={(event) => event.currentTarget.select()}
                  />
                </label>
                <div className="actions">
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => void copyInvitation()}
                  >
                    {t("invite.copy")}
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => setInvitation(null)}
                  >
                    {t("invite.clear")}
                  </button>
                  <button
                    type="button"
                    className="button danger"
                    onClick={() => removeAccess(invitation.invitation.targetUser.id)}
                  >
                    {t("invite.cancel")}
                  </button>
                </div>
              </div>
            )}
          </section>
        )}
      </>
    );
    return [
      {
        id: "you",
        label: t("settings.group.you"),
        panes: [
          ...own,
          // D32: the person's own notes, kept per project, so the lede names the project.
          {
            id: "memory",
            icon: "memory",
            label: t("memory.title"),
            lede: t("memory.lede", { project: project.name }),
            content: <MemorySettings projectId={project.id} onFailure={failure} />,
          },
          {
            id: "expert",
            icon: "expert",
            label: t("expert.title"),
            lede: you,
            content: (
              <ExpertSettings
                userId={session.user.id}
                formal={
                  formalRoles === undefined
                    ? undefined
                    : {
                        on: formalRoles,
                        canManage,
                        busy,
                        onChange: (enabled) =>
                          saveSetting(
                            "expert.formalSaving",
                            (id, signal) => api.setFormalApprovalRoles(id, enabled, signal),
                            (result) => ({ formalApprovalRoles: result.formalApprovalRoles }),
                          ),
                      }
                }
              />
            ),
          },
        ],
      },
      {
        id: "project",
        label: t("settings.group.project"),
        panes: [
          // D33: shown and stored; an older server sends no phase, so there is no section.
          ...(phase
            ? [
                {
                  id: "phase",
                  icon: "phase" as const,
                  label: t("phase.title"),
                  lede: t("phase.lede", { project: project.name }),
                  content: (
                    <PhaseSettings
                      phase={phase}
                      canManage={canManage}
                      busy={busy}
                      onChange={(phase) =>
                        saveSetting(
                          "phase.saving",
                          (id, signal) => api.setPhase(id, phase, signal),
                          (result) => ({ phase: result.phase }),
                          t("phase.saved", { phase: t(`phase.${phase}`) }),
                        )
                      }
                    />
                  ),
                },
              ]
            : []),
          {
            id: "harness",
            icon: "harness",
            label: t("harness.title"),
            lede: everyone.lede,
            content: <HarnessSettings projectId={project.id} onFailure={failure} />,
          },
          budgetPane(project.id, failure, solo),
          // D11: one local owner holds every right, so there is nobody to invite or to list: one sentence.
          ...(solo
            ? [
                {
                  id: "access",
                  icon: "team" as const,
                  label: t("settings.pane.access"),
                  lede: everyone.lede,
                  content: <SoloPeople />,
                },
              ]
            : [
                {
                  id: "access",
                  icon: "team" as const,
                  label: t("settings.pane.access"),
                  lede: t("people.lede", { project: project.name }),
                  content: (
                    <PeopleAccess
                      key={`people:${session.user.id}:${project.id}:${removals}`}
                      projectId={project.id}
                      selfId={session.user.id}
                      formal={formalRoles === true}
                      busy={busy}
                      members={members}
                      actorCapabilities={project.capabilities}
                      invite={invite}
                      ownRights={<SettingsAccess solo={solo} project={project} />}
                      onRemove={removeAccess}
                      onMembersChanged={reloadMembers}
                      onFailure={failure}
                    />
                  ),
                },
              ]),
          {
            id: "code",
            icon: "branches",
            label: everyone.code,
            lede: everyone.lede,
            content: (
              <>
                {gitOrigin && !gitOriginUnavailable && <GitOriginPanel origin={gitOrigin} />}
                <ProjectTestSettingsPanel
                  solo={solo}
                  open={settingsOpen}
                  // The panel's state is in the address, kept in this history entry so Back still leaves Settings.
                  onToggle={() =>
                    replaceLocator({
                      project: project.id,
                      area: "settings",
                      view: settingsOpen ? [] : ["tests"],
                    })
                  }
                  key={`test-settings:${session.user.id}:${project.id}`}
                  projectId={project.id}
                  disabled={busy}
                  onFailure={failure}
                />
              </>
            ),
          },
        ],
      },
    ];
  }

  /** Back and Esc: the screen that opened Settings, or Chat for an address typed in directly. */
  function leaveSettings() {
    if (!project) {
      flushSync(() => setLooseSettings(false));
      document.getElementById("nav-area-settings")?.focus();
      return;
    }
    // An entry made by `go` has a previous entry of this app; going back refocuses the rail's Settings.
    if ((history.state as { entry?: string } | null)?.entry) return history.back();
    askFocus("nav-area-settings");
    go({ project: project.id, area: "requests", view: ["chat"] });
  }

  const scope = session ? resolveLocator(locator, projects) : null;
  // D46: no project at all, and nothing asked for: one question and one box instead of a list.
  const firstRun = scope?.state === "none" && !project && !creationEntry && projects.length === 0;
  const canCreate = organizations.length > 0;
  // Without an organization to create in, the new-project page only offers the invitation.
  const invitationChosen = !canCreate || creationEntry === "invite";
  const firstRunBox = firstRun && canCreate;
  const canManage = project?.capabilities.includes("project.manage_access") ?? false;
  const saved = changed?.projectId === project?.id ? changed : undefined;
  const phase = saved?.phase ?? project?.phase;
  const formalRoles = saved?.formalApprovalRoles ?? project?.formalApprovalRoles;
  // The Settings layer replaces the whole view: no rail, no top bar.
  const settingsLayer = !!session && (project ? area === "settings" : looseSettings);

  return (
    <div className="app">
      <a className="skip-link" href="#content">
        {t("shell.skip")}
      </a>
      {/* D46: signed in, the rail carries the brand, the projects, the place and the person. */}
      {!session && (
        <header className="topbar">
          <Brand className="brand" />
          <span className="environment">{vps ? t("shell.teamSpace") : t("shell.localRecipe")}</span>
          <div className="preferences">
            <select
              aria-label={t("shell.language")}
              value={locale}
              onChange={(event) => chooseLocale(event.target.value as "en" | "fr", userId)}
            >
              {(["en", "fr"] as const).map((code) => (
                <option key={code} value={code} lang={code}>
                  {languageName(code)}
                </option>
              ))}
            </select>
            <select
              aria-label={t("shell.theme")}
              value={theme}
              onChange={(event) => pickTheme(event.target.value as Theme)}
            >
              {(["system", "light", "dark"] as const).map((value) => (
                <option key={value} value={value}>
                  {t(`theme.${value}`)}
                </option>
              ))}
            </select>
          </div>
        </header>
      )}
      <div className="feedback" aria-live="polite">
        {pending && <p className="status">{t(pending)}</p>}
        {notice && <p className="status success">{notice}</p>}
        {error && (
          <div className="error" role="alert" tabIndex={-1} ref={alert}>
            {error}
          </div>
        )}
      </div>
      {settingsLayer && (
        <SettingsLayer
          key={project?.id}
          groups={settingsGroups()}
          onBack={leaveSettings}
          titleRef={heading}
          scrollTo={paneOfView(views)}
        />
      )}
      {/* A project's Settings replace the view; with no project the page (a form being typed) stays
          mounted under the layer, hidden, so that nothing typed is lost. */}
      {settingsLayer && project ? null : !session && secondFactor ? (
        <main id="content" tabIndex={-1} className="login-layout">
          <section className="login-panel iris-paper" aria-labelledby="login-title">
            {secondFactor === "required" ? (
              <SecondFactorChallenge
                busy={busy}
                onSubmit={verifySecondFactor}
                onSignOut={signOut}
              />
            ) : (
              <SecondFactorEnrolment
                setup={setup}
                busy={busy}
                onStart={startEnrolment}
                onConfirm={confirmEnrolment}
                onSignOut={signOut}
              />
            )}
          </section>
        </main>
      ) : !session ? (
        <main id="content" tabIndex={-1} className="login-layout">
          <section className="login-panel iris-paper" aria-labelledby="login-title">
            <h1 className="text-4xl font-semibold tracking-tight" id="login-title">
              {t("login.title")}
            </h1>
            <p className="intro">{vps ? t("login.introTeam") : t("login.introLocal")}</p>
            <form onSubmit={signIn} ref={loginForm} className="stack">
              <label className="field">
                {vps ? t("login.email") : t("login.localId")}
                <input
                  name="email"
                  type="email"
                  required
                  maxLength={254}
                  autoComplete="username"
                  disabled={busy}
                />
              </label>
              <label className="field">
                {t("login.password")}
                <input
                  name="password"
                  type="password"
                  required
                  maxLength={128}
                  autoComplete="current-password"
                  disabled={busy}
                />
              </label>
              <button className="button primary" type="submit" disabled={busy}>
                {t("login.submit")}
              </button>
            </form>
            {!vps && <p className="hint">{t("login.syntheticHint")}</p>}
          </section>
          <aside className="login-note">
            <IrisIcon name="lock" />
            <h2>{t("login.noteTitle")}</h2>
            <p>{t("login.noteInvitation")}</p>
            <p>{vps ? t("login.noteTeam") : t("login.noteLocal")}</p>
          </aside>
        </main>
      ) : (
        <div className="workspace" hidden={settingsLayer}>
          <aside
            className="sidebar"
            onClickCapture={(event) => {
              if (map && event.target instanceof Element && event.target.closest('a[href^="#"]')) {
                showWorkspace();
              }
            }}
          >
            <Rail
              head={<Brand className="rail-brand" />}
              project={project}
              message={notice || error}
            >
              <ProjectNavigation
                project={project}
                projects={projects}
                phase={project && <PhaseTag phase={phase} />}
                area={project ? area : null}
                request={locator?.request}
                chatOpen={chatOpen}
                needsYou={needsYou}
                busy={busy}
                canCreate={canCreate}
                creationOpen={!!creationEntry || firstRunBox}
                creationUnavailable={creationUnavailable}
                onProject={openProject}
                onCreate={() => openCreation(canCreate ? "idea" : "invite")}
                onRefresh={solo ? undefined : refresh}
                onArea={(next) => {
                  if (!project) return;
                  if (next === "work") return openBoard();
                  askFocus("heading");
                  // The open request follows the reader into every area that shows a part of it.
                  go({
                    project: project.id,
                    area: next,
                    request:
                      next === "requests" || next === "review" ? locator?.request : undefined,
                  });
                }}
                onChat={openChat}
                onSettings={(trigger) => {
                  if (!project) {
                    // The layer's title takes the focus, as on any arrival.
                    flushSync(() => setLooseSettings(true));
                    return heading.current?.focus();
                  }
                  // Back returns here: focus the entry first, whatever the browser does on a click.
                  trigger.focus();
                  askFocus("heading");
                  go({ project: project.id, area: "settings" });
                }}
                solo={solo}
              />
              <RailFoot
                solo={solo}
                name={solo ? undefined : session.user.name}
                signingOut={pending === "shell.signingOut"}
                onSignOut={signOut}
                reset={
                  vps && !solo ? (
                    <SecondFactorReset busy={busy} onSubmit={resetSecondFactor} />
                  ) : undefined
                }
              />
            </Rail>
          </aside>
          {map && project && (
            <main id="content" className="work-main" tabIndex={-1} key={`${project.id}:${map}`}>
              {workTabs}
              <section id={`${map}-projet`} aria-labelledby="project-map-title">
                <header className="project-map-header">
                  <div>
                    <h1 id="project-map-title" ref={focusTitle} tabIndex={-1}>
                      {t(`map.${map}.title`)}
                    </h1>
                    <p>{project.name}</p>
                  </div>
                </header>
                {map === "branches" ? (
                  <ProjectBranchMap
                    project={project}
                    identityId={session.user.id}
                    origin={gitOrigin ?? null}
                    onFailure={failure}
                  />
                ) : (
                  <ProjectArchitecture
                    project={project}
                    brief={ideaBrief}
                    view={architectureView}
                    onViewChange={(detail) =>
                      go({ project: project.id, area: "work", view: [map], detail })
                    }
                    onOpenRequest={openLinkedRequest}
                    onFailure={failure}
                  />
                )}
              </section>
            </main>
          )}
          <main
            id={map || settingsLayer ? undefined : "content"}
            hidden={Boolean(map)}
            tabIndex={-1}
            className="work-main"
          >
            {creationEntry && !solo ? (
              // D46 L4: one page for the idea, the Git repository and the invitation.
              <NewProjectPage
                choice={canCreate ? creationEntry : "invite"}
                canCreate={canCreate}
                onChoice={setCreationEntry}
                onCancel={closeCreation}
                busy={busy || creating}
              >
                {/* Hidden, not unmounted, while the invitation is chosen: the draft stays. */}
                {canCreate ? (
                  <div hidden={invitationChosen}>
                    <ProjectCreationForm
                      page
                      entry={formEntry.current}
                      organizations={organizations}
                      disabled={busy}
                      onCancel={closeCreation}
                      onCreated={projectCreated}
                      onFailure={failure}
                      onPending={setCreating}
                    />
                  </div>
                ) : null}
                {invitationChosen && (
                  <InvitationForm
                    vps={vps}
                    disabled={busy}
                    onAccept={acceptInvitation}
                    onCancel={closeCreation}
                  />
                )}
              </NewProjectPage>
            ) : (creationEntry || firstRun) && canCreate ? (
              <ProjectCreationForm
                solo={solo}
                key={creationEntry ?? "first-run"}
                entry="idea"
                firstRun={firstRun}
                organizations={organizations}
                disabled={busy}
                onCancel={closeCreation}
                onCreated={projectCreated}
                onFailure={failure}
              />
            ) : scope?.state === "unavailable" && !busy ? (
              <section className="empty-state">
                <h1
                  className="text-4xl font-semibold tracking-tight"
                  ref={focusTitle}
                  tabIndex={-1}
                >
                  {t("shell.unavailableTitle")}
                </h1>
                <p>{t("shell.unavailableHint")}</p>
              </section>
            ) : !project ? (
              // Only a person without any project sees this page; while a project loads (a rail
              // click, a refresh) there is nothing to say. The first-run box waits for the
              // organizations, rather than flash an empty page.
              projects.length === 0 && !(firstRun && ideaOrganizations.state === "loading") ? (
                <section className="empty-state">
                  <h1 className="text-4xl font-semibold tracking-tight">{t("shell.noProject")}</h1>
                  <p>{solo ? t("solo.creationUnavailable") : t("shell.noProjectTeam")}</p>
                </section>
              ) : null
            ) : (
              <>
                {!map && workTabs}
                {/* D46: the area's own title is the page's; the Chat's own hidden heading is its. */}
                {!chatOpen && (
                  <h1 className="sr-only" ref={heading} tabIndex={-1}>
                    {t("shell.pageTitle", { area: pageArea, project: project.name })}
                  </h1>
                )}
                {area === "usage" ? (
                  <UsageView
                    key={`usage:${session.user.id}:${project.id}`}
                    project={project}
                    onFailure={failure}
                  />
                ) : area === "apps" || area === "channels" || area === "vault" ? (
                  <ComingSoon kind={area} />
                ) : (
                  <>
                    {/* P4 S6: each area shows its own panels; nothing sits in a shared view. */}
                    {area === "requests" && !chatOpen && briefUnavailable && (
                      <output className="hint">{t("project.briefUnavailable")}</output>
                    )}
                    {area === "work" && !map && gitOrigin && !gitOriginUnavailable && (
                      <ProjectGitBuilds
                        key={`${session.user.id}:${project.id}:${buildRefresh}`}
                        projectId={project.id}
                        canSubmit={project.capabilities.includes("project.submit_requests")}
                        onCorrect={(failedBuildId, failureReason) => {
                          setRequestEntry((old) => ({
                            failedBuildId,
                            failureReason,
                            visit: (old?.visit ?? 0) + 1,
                          }));
                          openRequest();
                        }}
                        onOpenRequest={(id) => {
                          // A correction is followed on the work board, beside its build trial.
                          setRequestEntry((old) => ({ visit: (old?.visit ?? 0) + 1 }));
                          recheckGitOrigin.current();
                          setHandoff(null);
                          go({ project: project.id, area: "work", request: id });
                        }}
                      />
                    )}
                    {area === "requests" && !chatOpen && gitOriginUnavailable && (
                      <output className="hint">{t("project.originUnavailable")}</output>
                    )}
                    {area === "requests" && !chatOpen && ideaBrief && (
                      <IdeaBriefPanel
                        solo={solo}
                        key={`idea:${session.user.id}:${project.id}`}
                        project={project}
                        brief={ideaBrief}
                        disabled={busy}
                        readBrief={readBrief}
                        onBrief={setIdeaBrief}
                        onFailure={(cause, scope) => {
                          if (cause instanceof ApiError && [403, 404].includes(cause.status))
                            selectProject(project, t("project.accessRefreshed"));
                          else failure(cause, scope);
                        }}
                        onOpenRequest={openLinkedRequest}
                      />
                    )}
                    {workspaceArea && workflowMissing === project.id && (
                      <output className="hint">{t("project.workflowUnavailable")}</output>
                    )}
                    {workspaceArea && workflowMissing !== project.id && (
                      <WorkflowWorkspace
                        key={`${session.user.id}:${project.id}:${requestEntry?.visit ?? 0}:${locator?.request ?? ""}`}
                        projectId={project.id}
                        area={workspaceArea}
                        initialRequestId={locator?.request}
                        initialFailedBuildId={requestEntry?.failedBuildId}
                        gitOriginReadable={!!gitOrigin && !gitOriginUnavailable}
                        solo={solo}
                        formalRoles={formalRoles === true}
                        ideaRequestId={
                          !gitOrigin && !gitOriginUnavailable
                            ? (ideaBrief?.firstRequestId ?? undefined)
                            : undefined
                        }
                        failureReason={requestEntry?.failureReason}
                        identityId={session.user.id}
                        disabled={busy}
                        onRequests={(requests) =>
                          setCounted({ projectId: project.id, count: needsYouCount(requests) })
                        }
                        onNavigate={go}
                        handoff={handoff}
                        onFailure={workflowFailure}
                        onSubmitted={(correctedBuild) => {
                          setHandoff(null);
                          if (correctedBuild) setBuildRefresh((v) => v + 1);
                        }}
                      />
                    )}
                    {chatOpen && (
                      <ChatScreen
                        key={`${session.user.id}:${project.id}`}
                        projectId={project.id}
                        projectName={project.name}
                        userId={session.user.id}
                        returning={focusRequest.current?.target.startsWith("nav-") ?? false}
                        needsYou={needsYou}
                        canSubmit={project.capabilities.includes("project.submit_requests")}
                        onReview={() => go({ project: project.id, area: "review" })}
                        onWriteRequest={() => showRequests(false)}
                        onOpenRequest={openLinkedRequest}
                        onFailure={failure}
                      />
                    )}
                    {area === "requests" && !chatOpen && offersWorkshop(project, solo) && (
                      <WorkshopEntry
                        open={workshopOpen}
                        onOpenChange={changeWorkshop}
                        key={`${session.user.id}:${project.id}`}
                        projectId={project.id}
                        identityId={session.user.id}
                        disabled={busy}
                        onFailure={failure}
                        onPrepareSubmission={
                          project.capabilities.includes("project.submit_requests")
                            ? (source) => {
                                setRequestEntry(null);
                                showRequests(true);
                                setHandoff(source);
                              }
                            : undefined
                        }
                      />
                    )}
                  </>
                )}
              </>
            )}
          </main>
        </div>
      )}
    </div>
  );
}

setLocale(initialLocale());
const root = document.getElementById("root");
if (!root) throw new Error(t("shell.rootMissing"));
document.title = t("shell.documentTitle");
createRoot(root).render(<App />);
