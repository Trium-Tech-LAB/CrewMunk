import { createHash } from "node:crypto";
import {
  E3Limits,
  E3RequestParamsSchema,
  E6ArchitectureRegistryPageSize,
  E6ArchitectureRegistryQuerySchema,
  E6ArchitectureRegistryResponseSchema,
  E6ConventionRegisterResponseSchema,
  E6DocumentCommandSchema,
  E6DocumentEventDataSchema,
  E6DocumentResponseSchema,
  E6DocumentRevisionResponseSchema,
  E6MemoryIndexBodySchema,
  E6MemoryIndexResponseSchema,
  E6ReferenceExcerptLength,
  E6ReferenceHighlight,
  E6ReferenceSearchLimit,
  E6ReferenceSearchQuerySchema,
  E6ReferenceSearchResponseSchema,
  ProjectIdParamsSchema,
  isE6DocumentChannel,
} from "@crewmunk/contracts";
import type { PoolClient } from "@crewmunk/db";
import { WorkflowError, hashCanonical } from "@crewmunk/domain";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import { E1Error } from "../access.js";
import { supportsScreenRoutes } from "../project-representation.js";
import type { ApplicationServices } from "../services.js";
import {
  authority,
  expected,
  generation,
  iso,
  readTransaction,
  requestRow,
  transaction,
} from "./data.js";
import {
  type MemoryIndex,
  type MemoryIndexDocument,
  bankOf,
  memoryIndexFromEnvironment,
  mergeHits,
  parseDocumentId,
  reconcileProject,
} from "./memory-index.js";

type EventData = z.infer<typeof E6DocumentEventDataSchema>;
type EventKind = EventData["kind"];
type Entry = {
  version: number;
  actorId: string;
  createdAt: string;
  requestKey: string;
  fingerprint: string;
  data: EventData;
};
type RequestContext = {
  id: string;
  title: string;
  author_id: string;
  revision: number;
  version: number;
  channel: string;
  cancelled_at: Date | null;
};
const reviewCapability = "project.review_document";
const acceptCapability = "project.accept_document";

function latest<K extends EventKind>(entries: Entry[], kind: K) {
  return entries.findLast(
    (entry): entry is Entry & { data: Extract<EventData, { kind: K }> } => entry.data.kind === kind,
  );
}
function metadata(entry: Entry) {
  const { version, actorId, createdAt } = entry;
  return { version, actorId, createdAt };
}
function sha256(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
function draftDto(entry: Entry & { data: Extract<EventData, { kind: "draft" }> }) {
  const { kind: _kind, ...draft } = entry.data;
  if (draft.sha256 !== sha256(draft.text)) throw new WorkflowError("CONTENT_UNAVAILABLE");
  return { ...metadata(entry), ...draft };
}

async function readJournal(client: PoolClient, projectId: string, requestId: string) {
  const result = await client.query(
    `SELECT version,actor_id,created_at,request_key,fingerprint,data
     FROM workflow_document_events WHERE request_id=$1 AND project_id=$2 ORDER BY version`,
    [requestId, projectId],
  );
  return result.rows.map(
    (row): Entry => ({
      version: row.version,
      actorId: row.actor_id,
      createdAt: iso(row.created_at),
      requestKey: row.request_key,
      fingerprint: row.fingerprint,
      data: E6DocumentEventDataSchema.parse(row.data),
    }),
  );
}

async function documentGrant(
  client: PoolClient,
  projectId: string,
  actorId: string,
  capability: typeof reviewCapability | typeof acceptCapability,
) {
  if (!(await authority(client, projectId, actorId, capability))) return null;
  const { rows } = await client.query<{ grant_id: string }>(
    "SELECT grant_id FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
    [projectId, actorId, capability],
  );
  const [grant] = rows;
  return grant
    ? { grantId: grant.grant_id, generation: await generation(client, projectId, actorId) }
    : null;
}

// D37: the members other than the requester who can take a step now, managers marked, in the
// order of `authority`'s test (membership, organization, project.read and the step's right).
async function otherHolders(
  client: PoolClient,
  projectId: string,
  requesterId: string,
  capability: typeof reviewCapability | typeof acceptCapability,
) {
  const { rows } = await client.query<{ id: string; manages: boolean }>(
    `SELECT u.id,EXISTS(SELECT 1 FROM project_capabilities m WHERE m.project_id=$1
        AND m.user_id=u.id AND m.capability='project.manage_access') AS manages
     FROM "user" u JOIN project_memberships pm ON pm.user_id=u.id AND pm.project_id=$1
     JOIN projects p ON p.id=pm.project_id
     JOIN organization_memberships om ON om.organization_id=p.organization_id AND om.user_id=u.id
     JOIN project_capabilities rd ON rd.project_id=$1 AND rd.user_id=u.id AND rd.capability='project.read'
     JOIN project_capabilities held ON held.project_id=$1 AND held.user_id=u.id AND held.capability=$3
     WHERE u.id<>$2 ORDER BY u.name,u.id`,
    [projectId, requesterId, capability],
  );
  return rows;
}

async function readState(
  client: PoolClient,
  projectId: string,
  request: RequestContext,
  actorId: string,
  // D37: only a client that shows "Approved without independent review" takes a lone step.
  showsMark = true,
) {
  const entries = await readJournal(client, projectId, request.id);
  const current = latest(entries, "draft");
  const assignment = latest(entries, "mandate");
  const reviewed = latest(entries, "review");
  const accepted = latest(entries, "accept");
  const draft = current ? draftDto(current) : null;
  const mandate = assignment
    ? {
        ...metadata(assignment),
        reviewerId: assignment.data.reviewerId,
        acceptorId: assignment.data.acceptorId,
      }
    : null;
  const isArchitecture = request.channel === "architecture";
  const isDocument = isE6DocumentChannel(request.channel);
  if (!isDocument && entries.length === 0) throw new E1Error("NOT_FOUND");
  const active = isDocument && !request.cancelled_at;
  const author = request.author_id;
  const authorMayDraft = await authority(client, projectId, author, "project.submit_requests");

  let basis: string | null = null;
  if (
    active &&
    authorMayDraft &&
    draft?.requestVersion === request.version &&
    draft.requestRevision === request.revision &&
    Boolean(draft.architecture) === isArchitecture &&
    mandate
  ) {
    const [reviewer, acceptor] = await Promise.all([
      documentGrant(client, projectId, mandate.reviewerId, reviewCapability),
      documentGrant(client, projectId, mandate.acceptorId, acceptCapability),
    ]);
    if (reviewer && acceptor)
      basis = hashCanonical({
        projectId,
        requestId: request.id,
        requestVersion: request.version,
        requestRevision: request.revision,
        document: [draft.version, draft.sha256],
        ...(draft.architecture && { architecture: draft.architecture }),
        ...(draft.convention && { convention: draft.convention }),
        mandate,
        authorGeneration: await generation(client, projectId, author),
        reviewer,
        acceptor,
      });
  }
  const currentReview =
    basis && reviewed?.data.basis === basis && reviewed.actorId === mandate?.reviewerId
      ? reviewed
      : null;
  const approved = currentReview?.data.outcome === "approved";
  const currentAcceptance =
    approved && basis && accepted?.data.basis === basis && accepted.actorId === mandate?.acceptorId
      ? accepted
      : null;
  // D37 fallback: the requester takes a step only while nobody else in the project can, read at
  // each decision, never frozen at the mandate. Solo has one person, so it falls here too.
  const others = {
    review: await otherHolders(client, projectId, author, reviewCapability),
    accept: await otherHolders(client, projectId, author, acceptCapability),
  };
  const alone = { review: others.review.length === 0, accept: others.accept.length === 0 };
  const requesterMay = (step: "review" | "accept") =>
    actorId !== author || (alone[step] && showsMark);
  // The suggestion is a valid mandate: managers first, two different people whenever the project
  // has them, else the one other person for both steps (review finding, pending the owner).
  const managersFirst = (list: typeof others.review) => [
    ...list.filter((x) => x.manages),
    ...list.filter((x) => !x.manages),
  ];
  const pair = (() => {
    for (const r of managersFirst(others.review))
      for (const a of managersFirst(others.accept)) if (r.id !== a.id) return [r.id, a.id];
    return [managersFirst(others.review)[0]?.id, managersFirst(others.accept)[0]?.id];
  })();
  const choice = async (step: "review" | "accept", capability: string) => {
    const requesterOnly = alone[step] && (await authority(client, projectId, author, capability));
    return {
      candidateIds: requesterOnly ? [author] : others[step].map((x) => x.id),
      suggestedId: pair[step === "review" ? 0 : 1] ?? (requesterOnly ? author : null),
      requesterOnly,
    };
  };
  const response = E6DocumentResponseSchema.parse({
    requestId: request.id,
    requestVersion: request.version,
    version: entries.at(-1)?.version ?? 0,
    basis,
    status: currentAcceptance
      ? "accepted"
      : approved
        ? "reviewed"
        : currentReview
          ? "changes_requested"
          : draft
            ? "draft"
            : "empty",
    draft,
    mandate,
    actions: {
      draft: active && actorId === author && authorMayDraft,
      mandate: active && (await authority(client, projectId, actorId, "project.manage_workflow")),
      review:
        !!basis && actorId === mandate?.reviewerId && !currentReview && requesterMay("review"),
      accept:
        !!basis &&
        actorId === mandate?.acceptorId &&
        approved &&
        !currentAcceptance &&
        requesterMay("accept"),
    },
    approvers: {
      review: await choice("review", reviewCapability),
      accept: await choice("accept", acceptCapability),
    },
    history: entries.map((entry) => {
      const data = entry.data;
      switch (data.kind) {
        case "draft":
          return {
            ...metadata(entry),
            kind: data.kind,
            sha256: data.sha256,
            requestVersion: data.requestVersion,
            requestRevision: data.requestRevision,
            ...(data.architecture && { architecture: data.architecture }),
            ...(data.convention && { convention: data.convention }),
          };
        case "mandate":
          return { ...metadata(entry), ...data };
        case "review":
          return {
            ...metadata(entry),
            kind: data.kind,
            sha256: data.sha256,
            outcome: data.outcome,
            note: data.note,
            current: entry === currentReview,
            ...(data.withoutIndependentReview && { withoutIndependentReview: true }),
          };
        case "accept":
          return {
            ...metadata(entry),
            kind: data.kind,
            sha256: data.sha256,
            current: entry === currentAcceptance,
            ...(data.withoutIndependentReview && { withoutIndependentReview: true }),
          };
      }
    }),
  });
  return { response, entries, basis, active, alone, others };
}
// N/N-1 (contract 2.11): representation 2 knows neither the approver choice nor the D37 mark.
function exposeDocument(
  req: FastifyRequest,
  response: z.infer<typeof E6DocumentResponseSchema>,
): z.infer<typeof E6DocumentResponseSchema> {
  if (supportsScreenRoutes(req)) return response;
  const { approvers: _approvers, draft, ...legacy } = response;
  return {
    ...legacy,
    draft: draft && withoutConvention(draft),
    history: legacy.history.map((entry) => {
      if ("convention" in entry) return withoutConvention(entry);
      if (!("withoutIndependentReview" in entry)) return entry;
      const { withoutIndependentReview: _alone, ...rest } = entry;
      return rest;
    }),
  };
}
// E10 lot 2, representation 3 only: an older client sees the ADR or contract alone. A draft it
// writes over a convention carries none, and goes through review and acceptance as an ADR.
function withoutConvention<T extends { convention?: unknown }>(value: T) {
  const { convention: _convention, ...rest } = value;
  return rest;
}

// French elision ("l’archivage") splits at an ASCII apostrophe whatever the database's LC_CTYPE:
// under the C locale every non-ASCII character counts as a letter, so the typographic apostrophes
// become ASCII ones in the indexed text, the excerpt and the query.
const elided = "’ʼ‘ʻ＇";
const asciiApostrophes = "'".repeat(elided.length);
const elidedPattern = new RegExp(`[${elided}]`, "g");
// The excerpt's highlight marks are private-use characters, deleted from the text beforehand (a
// draft may hold them; the excerpt then lacks them), so a client can tell them from the French
// quotation marks a document uses. The bound counts UTF-16 units, as the contract does, and never
// splits a surrogate pair or leaves a mark open.
const { start: mark, end: unmark } = E6ReferenceHighlight;
export function boundedExcerpt(text: string) {
  if (text.length <= E6ReferenceExcerptLength) return text;
  let cut = text.slice(0, E6ReferenceExcerptLength - 2);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  if (cut.lastIndexOf(mark) > cut.lastIndexOf(unmark)) cut += unmark;
  return `${cut}…`;
}

// E10 lot 2: each request's latest accepted architecture draft, with the request as it is now.
// The draft an acceptance accepted is the latest draft before it (an accept names the current
// draft's SHA-256); an acceptance of a plain draft, after the request left the architecture
// channel, never hides the ADR or contract accepted before it. Withdrawn requests and drafts never
// accepted are left out, so they reveal neither title nor text; the reader is any project reader,
// as for the register. The title is the one the accepted draft was written under.
export const acceptedReferences = `WITH accepted AS (
    SELECT DISTINCT ON (a.request_id) a.request_id,a.actor_id AS accept_actor,
      a.created_at AS accepted_at,a.data AS accept,d.version AS draft_version,d.data AS draft
    FROM workflow_document_events a
    CROSS JOIN LATERAL (
      SELECT version,data FROM workflow_document_events d
      WHERE d.project_id=a.project_id AND d.request_id=a.request_id
        AND d.version<a.version AND d.data->>'kind'='draft'
      ORDER BY d.version DESC LIMIT 1
    ) d
    WHERE a.project_id=$1 AND a.data->>'kind'='accept'
      AND d.data ? 'architecture' AND d.data->>'sha256'=a.data->>'sha256'
    ORDER BY a.request_id,a.version DESC
  ), accepted_references AS (
    SELECT x.accept_actor,x.accepted_at,x.accept,x.draft_version,x.draft,
      r.id,av.title,r.author_id,r.revision,r.version,r.channel,r.cancelled_at
    FROM accepted x
    JOIN workflow_requests r ON r.id=x.request_id AND r.project_id=$1
    JOIN workflow_request_revisions av ON av.request_id=r.id
      AND av.revision=(x.draft->>'requestRevision')::int
    WHERE r.cancelled_at IS NULL
  )`;
// E10 lot 3: a plan task may retain a decision only at its latest accepted draft, in this
// project, on a request still open. One query checks every reference of a plan.
export async function retainableReferences(
  client: PoolClient,
  projectId: string,
  references: readonly { requestId: string; draftVersion: number; sha256: string }[],
) {
  const keys = new Map(
    references.map((r) => [[r.requestId, r.draftVersion, r.sha256].join(), r] as const),
  );
  if (!keys.size) return true;
  const wanted = [...keys.values()];
  const { rows } = await client.query<{ found: number }>(
    `${acceptedReferences}
     SELECT count(*)::int AS found FROM accepted_references x
     JOIN unnest($2::uuid[],$3::int[],$4::text[]) AS k(id,version,sha256)
       ON k.id=x.id AND k.version=x.draft_version AND k.sha256=x.draft->>'sha256'`,
    [
      projectId,
      wanted.map((r) => r.requestId),
      wanted.map((r) => r.draftVersion),
      wanted.map((r) => r.sha256),
    ],
  );
  return rows[0]?.found === keys.size;
}
export type ReferenceRow = RequestContext & {
  accept_actor: string;
  accepted_at: Date;
  accept: unknown;
  draft_version: number;
  draft: unknown;
};
// The accepted draft as the register keeps it, and its status now: still accepted, no longer
// accepted as is (`invalidated`), followed by a newer draft (`revision_pending`), or the request
// left the architecture channel (`archived`, as in the register).
export async function referenceItem(
  client: PoolClient,
  projectId: string,
  actorId: string,
  row: ReferenceRow,
  shown: boolean,
) {
  const draft = E6DocumentEventDataSchema.parse(row.draft);
  const accept = E6DocumentEventDataSchema.parse(row.accept);
  if (
    draft.kind !== "draft" ||
    !draft.architecture ||
    accept.kind !== "accept" ||
    draft.sha256 !== sha256(draft.text)
  )
    throw new WorkflowError("CONTENT_UNAVAILABLE");
  const { response } = await readState(client, projectId, row, actorId);
  const status: "accepted" | "invalidated" | "revision_pending" | "archived" =
    row.channel !== "architecture"
      ? "archived"
      : response.draft?.version !== row.draft_version
        ? "revision_pending"
        : response.status === "accepted"
          ? "accepted"
          : "invalidated";
  return {
    requestId: row.id,
    title: row.title,
    status,
    draftVersion: row.draft_version,
    requestRevision: draft.requestRevision,
    sha256: draft.sha256,
    architecture: draft.architecture,
    convention: draft.convention,
    acceptedAt: iso(row.accepted_at),
    acceptedBy: row.accept_actor,
    // N/N-1 (contract 2.11): representation 2 does not know the D37 mark.
    ...(accept.withoutIndependentReview && shown && { withoutIndependentReview: true as const }),
  };
}
// Two scopes are the same when they differ only by case, accents or spacing.
const scopeKey = (scope: string) =>
  scope.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();
const sameScope = (a: string, b: string) => scopeKey(a) === scopeKey(b);

export function registerWorkflowDocument(
  app: FastifyInstance,
  services: ApplicationServices,
  index: MemoryIndex | undefined = memoryIndexFromEnvironment(process.env),
) {
  const projectPath = "/api/e6/projects/:projectId";
  if (index) startMemoryIndexer(app, services, index);
  app.get(
    `${projectPath}/architecture-register`,
    { onRequest: services.access.gate() },
    async (req) => {
      const { projectId } = ProjectIdParamsSchema.parse(req.params);
      const { after } = E6ArchitectureRegistryQuerySchema.parse(req.query);
      const shown = supportsScreenRoutes(req);
      return transaction(services, req, projectId, undefined, async (client, actorId) => {
        const { rows } = await client.query<RequestContext>(
          `SELECT r.id,v.title,r.author_id,r.revision,r.version,r.channel,r.cancelled_at
           FROM workflow_requests r
           JOIN workflow_request_revisions v ON v.request_id=r.id AND v.revision=r.revision
           WHERE r.project_id=$1 AND ($2::uuid IS NULL OR r.id>$2)
             AND EXISTS (
               SELECT 1 FROM workflow_document_events e
               WHERE e.project_id=r.project_id AND e.request_id=r.id
                 AND e.data->>'kind'='draft' AND e.data ? 'architecture'
             )
           ORDER BY r.id LIMIT $3`,
          [projectId, after ?? null, E6ArchitectureRegistryPageSize + 1],
        );
        const items = [];
        for (const request of rows.slice(0, E6ArchitectureRegistryPageSize)) {
          const { active, entries, response } = await readState(
            client,
            projectId,
            request,
            actorId,
          );
          const entry = latest(
            entries.filter(({ data }) => data.kind === "draft" && data.architecture),
            "draft",
          );
          if (!entry) throw new WorkflowError("CONTENT_UNAVAILABLE");
          const draft = draftDto(entry);
          items.push({
            requestId: request.id,
            title: request.title,
            ownerId: request.author_id,
            status:
              active &&
              request.channel === "architecture" &&
              response.draft?.version === draft.version
                ? response.status
                : "archived",
            draftVersion: draft.version,
            sha256: draft.sha256,
            architecture: draft.architecture,
            ...(draft.convention && shown && { convention: draft.convention }),
          });
        }
        return E6ArchitectureRegistryResponseSchema.parse({
          items,
          nextAfter:
            rows.length > E6ArchitectureRegistryPageSize ? (items.at(-1)?.requestId ?? null) : null,
        });
      });
    },
  );

  // E10 lot 2: French text search over the register, and its conventions.
  app.get(`${projectPath}/references`, { onRequest: services.access.gate() }, async (req) => {
    const { projectId } = ProjectIdParamsSchema.parse(req.params);
    const q = E6ReferenceSearchQuerySchema.parse(req.query).q.replace(elidedPattern, "'");
    const shown = supportsScreenRoutes(req);
    // E10 lot 5 (H2): where the project chose it, the index suggests documents first; any failure
    // or a slow answer leaves PostgreSQL's search alone. A hit is only an id: it is shown once read
    // again below from the register, as any reference.
    let suggested: NonNullable<ReturnType<typeof parseDocumentId>>[] = [];
    if (
      index &&
      (await readTransaction(services, req, projectId, (client) =>
        memoryIndexEnabled(client, projectId),
      ))
    )
      suggested = (await index.recall(bankOf(projectId), q).catch(() => []))
        .map(parseDocumentId)
        .filter((hit) => hit !== undefined)
        .slice(0, E6ReferenceSearchLimit);
    return readTransaction(services, req, projectId, async (client, actorId) => {
      const { rows } = await client.query<ReferenceRow & { excerpt: string }>(
        `${acceptedReferences},
         found AS (
           SELECT x.*,ts_rank(doc,query) AS rank,query
           FROM accepted_references x
           CROSS JOIN websearch_to_tsquery('french',$2) query
           CROSS JOIN LATERAL (
             SELECT setweight(to_tsvector('french',translate(x.title,$3,$4)),'A')
               || setweight(to_tsvector('french',translate(x.draft->>'text',$3,$4)),'B') AS doc
           ) t
           WHERE doc @@ query
           ORDER BY rank DESC,x.id LIMIT $5
         )
         SELECT *,ts_headline('french',translate(draft->>'text',$3||$6,$4),query,$7) AS excerpt
         FROM found ORDER BY rank DESC,id`,
        [
          projectId,
          q,
          elided,
          asciiApostrophes,
          E6ReferenceSearchLimit,
          mark + unmark,
          `StartSel=${mark},StopSel=${unmark},MaxWords=30,MinWords=12,MaxFragments=2,FragmentDelimiter=" … "`,
        ],
      );
      // The index's hits that are still an accepted reference of an open request, as found.
      const { rows: indexed } = suggested.length
        ? await client.query<ReferenceRow & { excerpt: string }>(
            `${acceptedReferences}
             SELECT x.*,ts_headline('french',translate(x.draft->>'text',$5||$6,$7),
               websearch_to_tsquery('french',$8),$9) AS excerpt
             FROM accepted_references x
             JOIN unnest($2::uuid[],$3::int[],$4::text[]) WITH ORDINALITY AS hit(id,version,sha256,n)
               ON hit.id=x.id AND hit.version=x.draft_version AND hit.sha256=x.draft->>'sha256'
             ORDER BY hit.n`,
            [
              projectId,
              suggested.map((hit) => hit.requestId),
              suggested.map((hit) => hit.draftVersion),
              suggested.map((hit) => hit.sha256),
              elided,
              mark + unmark,
              asciiApostrophes,
              q,
              `StartSel=${mark},StopSel=${unmark},MaxWords=30,MinWords=12,MaxFragments=2,FragmentDelimiter=" … "`,
            ],
          )
        : { rows: [] };
      const items = [];
      for (const row of mergeHits(
        indexed.map((row) => ({ ...row, requestId: row.id })),
        rows.map((row) => ({ ...row, requestId: row.id })),
        E6ReferenceSearchLimit,
      )) {
        const { convention, ...item } = await referenceItem(client, projectId, actorId, row, shown);
        items.push({
          ...item,
          ...(convention && shown && { convention }),
          excerpt: boundedExcerpt(row.excerpt),
        });
      }
      return E6ReferenceSearchResponseSchema.parse({ items });
    });
  });
  // The conventions in the register, whatever a search finds, so that a plan always meets the ones
  // in force for its scope.
  app.get(`${projectPath}/conventions`, { onRequest: services.access.gate() }, async (req) => {
    const { projectId } = ProjectIdParamsSchema.parse(req.params);
    const shown = supportsScreenRoutes(req);
    return readTransaction(services, req, projectId, async (client, actorId) => {
      const { rows } = await client.query<ReferenceRow>(
        `${acceptedReferences}
         SELECT * FROM accepted_references WHERE draft ? 'convention' ORDER BY title,id`,
        [projectId],
      );
      const items = [];
      for (const row of rows) {
        const item = await referenceItem(client, projectId, actorId, row, shown);
        if (item.convention) items.push({ ...item, convention: item.convention });
      }
      const inForce = items.filter((item) => item.status === "accepted");
      return E6ConventionRegisterResponseSchema.parse({
        items: items.map((item) => ({
          ...item,
          conflictsWith:
            item.status === "accepted"
              ? inForce
                  .filter(
                    (other) =>
                      other.requestId !== item.requestId &&
                      sameScope(other.convention.scope, item.convention.scope),
                  )
                  .map((other) => other.requestId)
              : [],
        })),
      });
    });
  });

  // E10 lot 5 (H2): the project's choice for the index; kept even where none runs.
  const memoryIndexPath = `${projectPath}/memory-index`;
  const memoryIndexAnswer = (enabled: boolean, canManage: boolean) =>
    E6MemoryIndexResponseSchema.parse({
      available: index !== undefined,
      enabled,
      canManage,
      provider: index?.provider ?? null,
    });
  app.get(memoryIndexPath, { onRequest: services.access.gate() }, async (req) => {
    const { projectId } = ProjectIdParamsSchema.parse(req.params);
    return readTransaction(services, req, projectId, async (client, userId) => {
      const project = await services.access.projectFor(client, userId, projectId);
      return memoryIndexAnswer(
        await memoryIndexEnabled(client, projectId),
        project.capabilities.includes("project.manage_workflow"),
      );
    });
  });
  app.put(memoryIndexPath, { onRequest: services.access.gate(true) }, async (req) => {
    const { projectId } = ProjectIdParamsSchema.parse(req.params);
    const { enabled } = E6MemoryIndexBodySchema.parse(req.body);
    return transaction(
      services,
      req,
      projectId,
      "project.manage_workflow",
      async (client, actorId) => {
        await client.query(
          `INSERT INTO project_memory_index (project_id,enabled,changed_by) VALUES ($1,$2,$3)
           ON CONFLICT (project_id) DO UPDATE SET enabled=$2,changed_by=$3,changed_at=now()
           WHERE project_memory_index.enabled<>$2`,
          [projectId, enabled, actorId],
        );
        return memoryIndexAnswer(enabled, true);
      },
    );
  });

  const path = `${projectPath}/requests/:requestId/document`;
  app.get(path, { onRequest: services.access.gate() }, async (req) => {
    const { projectId, requestId } = E3RequestParamsSchema.parse(req.params);
    return transaction(services, req, projectId, undefined, async (client, actorId) => {
      const request = (await requestRow(client, projectId, requestId)) as RequestContext;
      const shown = supportsScreenRoutes(req);
      return exposeDocument(
        req,
        (await readState(client, projectId, request, actorId, shown)).response,
      );
    });
  });
  app.get(`${path}/revisions/:version`, { onRequest: services.access.gate() }, async (req) => {
    const { version, ...params } = req.params as { version: string };
    const { projectId, requestId } = E3RequestParamsSchema.parse(params);
    return transaction(services, req, projectId, undefined, async (client) => {
      await requestRow(client, projectId, requestId);
      const entries = await readJournal(client, projectId, requestId);
      const entry = latest(
        entries.filter((event) => String(event.version) === version),
        "draft",
      );
      if (!entry) throw new E1Error("NOT_FOUND");
      const draft = draftDto(entry);
      return E6DocumentRevisionResponseSchema.parse({
        draft: supportsScreenRoutes(req) ? draft : withoutConvention(draft),
      });
    });
  });

  app.post(path, { onRequest: services.access.gate(true), bodyLimit: 100 * 1024 }, async (req) => {
    const { projectId, requestId } = E3RequestParamsSchema.parse(req.params);
    const body = E6DocumentCommandSchema.parse(req.body);
    const capability = {
      draft: "project.submit_requests",
      mandate: "project.manage_workflow",
      review: reviewCapability,
      accept: acceptCapability,
    } as const;
    const shown = supportsScreenRoutes(req);
    return transaction(services, req, projectId, capability[body.kind], async (client, actorId) => {
      const request = (await requestRow(client, projectId, requestId)) as RequestContext;
      const { response, entries, basis, active, alone, others } = await readState(
        client,
        projectId,
        request,
        actorId,
        shown,
      );
      if (!active) throw new WorkflowError("REVISION_CONFLICT");
      if (body.kind === "draft" && actorId !== request.author_id) throw new E1Error("FORBIDDEN");
      // D37: the requester never reviews or accepts their own document while anyone else in the
      // project could; then only, and the event records that no independent review took place.
      // A client that cannot show that mark (representation < 3) never takes the step.
      const selfStep =
        (body.kind === "review" || body.kind === "accept") && actorId === request.author_id;
      if (body.kind === "review" || body.kind === "accept") {
        if (selfStep && !(alone[body.kind] && shown))
          throw new WorkflowError("SELF_REVIEW_FORBIDDEN");
        const nominated =
          body.kind === "review" ? response.mandate?.reviewerId : response.mandate?.acceptorId;
        if (actorId !== nominated) throw new WorkflowError("NOT_ASSIGNED");
      }

      const fingerprint = hashCanonical(body);
      const prior = entries.find(
        (entry) => entry.actorId === actorId && entry.requestKey === body.requestKey,
      );
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new WorkflowError("REQUEST_CONFLICT");
        return exposeDocument(req, response);
      }
      expected(request, body.expectedRequestVersion);
      if (body.expectedVersion !== response.version) throw new WorkflowError("REVISION_CONFLICT");
      if (response.version >= E3Limits.documentEvents)
        throw new WorkflowError("LIMIT_EXCEEDED", "documentEvents");

      let data: EventData;
      switch (body.kind) {
        case "draft": {
          const { architecture, convention } = body;
          // E10 lot 2: only an architecture draft is adopted as a convention, and only by a
          // client that shows conventions (representation 3).
          if (
            Boolean(architecture) !== (request.channel === "architecture") ||
            (convention && (!architecture || !shown))
          )
            throw new E1Error("VALIDATION_ERROR");
          if (architecture) {
            const { task } = architecture;
            const { rowCount } = await client.query(
              `SELECT 1 FROM workflow_plans p
               JOIN workflow_requests r ON r.id=p.request_id
               WHERE r.project_id=$1 AND p.request_id=$2 AND p.revision=$3
                 AND p.payload->'tasks' @> jsonb_build_array(jsonb_build_object('key',$4::text))`,
              [projectId, task.requestId, task.planRevision, task.taskKey],
            );
            if (!rowCount) throw new E1Error("NOT_FOUND");
          }
          data = {
            kind: body.kind,
            text: body.text,
            ...(architecture && { architecture }),
            ...(convention && { convention }),
            sha256: sha256(body.text),
            requestVersion: request.version,
            requestRevision: request.revision,
          };
          break;
        }
        case "mandate": {
          const { reviewerId, acceptorId } = body;
          // D37: the requester may hold a step nobody else can take, whoever names them; both
          // steps may then fall to them. Review finding (pending the owner's word): a workflow
          // manager may name themself, and one person other than the requester may take both
          // steps only when nobody else besides the requester holds either right; whenever the
          // project has two such people, the two steps go to different people.
          const fallback = (id: string, step: "review" | "accept") =>
            id === request.author_id && alone[step];
          const holders = new Set([...others.review, ...others.accept].map((x) => x.id));
          const bothSteps =
            fallback(reviewerId, "review") || (holders.size === 1 && holders.has(reviewerId));
          if (
            !(fallback(reviewerId, "review") || reviewerId !== request.author_id) ||
            !(fallback(acceptorId, "accept") || acceptorId !== request.author_id) ||
            (reviewerId === acceptorId && !bothSteps)
          )
            throw new WorkflowError("SELF_REVIEW_FORBIDDEN");
          if (
            !(await authority(client, projectId, reviewerId, reviewCapability)) ||
            !(await authority(client, projectId, acceptorId, acceptCapability))
          )
            throw new E1Error("FORBIDDEN");
          data = { kind: body.kind, reviewerId, acceptorId };
          break;
        }
        case "review":
        case "accept":
          if (body.sha256 !== response.draft?.sha256 || body.basis !== basis)
            throw new WorkflowError("REVISION_CONFLICT");
          if (!basis || !response.actions[body.kind]) throw new WorkflowError("DECISION_REQUIRED");
          data =
            body.kind === "review"
              ? {
                  kind: body.kind,
                  sha256: body.sha256,
                  outcome: body.outcome,
                  note: body.note,
                  basis,
                  ...(selfStep && { withoutIndependentReview: true as const }),
                }
              : {
                  kind: body.kind,
                  sha256: body.sha256,
                  basis,
                  ...(selfStep && { withoutIndependentReview: true as const }),
                };
          break;
      }
      await client.query(
        `INSERT INTO workflow_document_events(request_id,project_id,version,actor_id,request_key,fingerprint,data)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          requestId,
          projectId,
          response.version + 1,
          actorId,
          body.requestKey,
          fingerprint,
          JSON.stringify(data),
        ],
      );
      // Wake the E6 stream without invalidating the versioned document context.
      await client.query("UPDATE workflow_requests SET updated_at=clock_timestamp() WHERE id=$1", [
        requestId,
      ]);
      return exposeDocument(
        req,
        (await readState(client, projectId, request, actorId, shown)).response,
      );
    });
  });
}

async function memoryIndexEnabled(client: PoolClient, projectId: string) {
  const { rows } = await client.query<{ enabled: boolean }>(
    "SELECT enabled FROM project_memory_index WHERE project_id=$1",
    [projectId],
  );
  // Owner, 2026-12-10: on by default wherever the deployment runs an index; a project may opt out.
  return rows[0]?.enabled ?? true;
}
// The accepted references of a project's open requests, as the index holds them.
async function indexableDocuments(client: PoolClient, projectId: string) {
  const { rows } = await client.query<{
    id: string;
    draft_version: number;
    sha256: string;
    title: string;
    text: string;
  }>(
    `${acceptedReferences}
     SELECT id,draft_version,draft->>'sha256' AS sha256,title,draft->>'text' AS text
     FROM accepted_references ORDER BY id`,
    [projectId],
  );
  return rows.map(
    (row): MemoryIndexDocument => ({
      requestId: row.id,
      draftVersion: row.draft_version,
      sha256: row.sha256,
      title: row.title,
      text: row.text,
    }),
  );
}
export const MEMORY_INDEX_SWEEP_MS = 30_000;
/**
 * The API runs with Fastify's logger off, so the indexer reports on stderr, one JSON line per
 * failure, as main.ts does for its own events: that is what `docker compose logs api` shows.
 */
function memoryIndexWarning(fields: Record<string, unknown>) {
  console.warn(JSON.stringify({ event: "memory-index", ...fields }));
}

function errorFields(error: unknown) {
  const { status, code } = error as { status?: unknown; code?: unknown };
  return {
    ...(status === undefined ? {} : { status }),
    ...(code === undefined ? {} : { code }),
    error: error instanceof Error ? error.message : String(error),
    // fetch() says only "fetch failed": the socket's own reason is in its cause.
    ...(error instanceof Error && error.cause instanceof Error
      ? { cause: error.cause.message }
      : {}),
  };
}

/**
 * Every MEMORY_INDEX_SWEEP_MS, each project is reconciled: on (the default), its bank follows its
 * register; switched off, its bank is deleted as a whole. One API process at a time per
 * project (an advisory lock); a failure leaves the project for the next sweep.
 */
export function startMemoryIndexer(
  app: FastifyInstance,
  services: ApplicationServices,
  index: MemoryIndex,
  every = MEMORY_INDEX_SWEEP_MS,
) {
  let running = false;
  let cappedOn = "";
  const sweep = async () => {
    if (running) return;
    running = true;
    try {
      const { rows } = await services.pool.query<{ project_id: string; enabled: boolean }>(
        `SELECT p.id AS project_id,COALESCE(m.enabled,true) AS enabled
         FROM projects p LEFT JOIN project_memory_index m ON m.project_id=p.id ORDER BY p.id`,
      );
      for (const { project_id: projectId, enabled } of rows) {
        const client = await services.pool.connect();
        try {
          const { rows: locked } = await client.query<{ ok: boolean }>(
            "SELECT pg_try_advisory_lock(hashtext('crewmunk-memory-index'),hashtext($1)) AS ok",
            [projectId],
          );
          if (!locked[0]?.ok) continue;
          try {
            const wanted = enabled ? await indexableDocuments(client, projectId) : [];
            await reconcileProject(index, projectId, wanted);
          } finally {
            await client.query(
              "SELECT pg_advisory_unlock(hashtext('crewmunk-memory-index'),hashtext($1))",
              [projectId],
            );
          }
        } catch (error) {
          // A Hindsight outage (a socket error) or a database error has no status: the error
          // itself is logged. Nothing in it is secret: the key travels in a header only.
          // Once capped, every sweep would say so again for every waiting project: the first
          // one of the UTC day says it for all.
          const capped = (error as { status?: unknown }).status === "daily_cap";
          const today = new Date().toISOString().slice(0, 10);
          if (!capped || cappedOn !== today)
            memoryIndexWarning({ projectId, ...errorFields(error) });
          if (capped) cappedOn = today;
        } finally {
          client.release();
        }
      }
    } catch (error) {
      // The database is away, or not yet migrated: the next sweep tries again.
      memoryIndexWarning({ phase: "sweep", ...errorFields(error) });
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void sweep(), every);
  timer.unref();
  app.addHook("onClose", async () => clearInterval(timer));
  return sweep;
}
