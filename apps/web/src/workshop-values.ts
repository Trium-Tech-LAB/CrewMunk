import {
  type AttemptDto,
  type ConversationResponse,
  type CreateAttemptBody,
  type DraftDto,
  E2ErrorMessages,
  type ExcerptSelection,
  type PreviewDto,
  type SourceVersionDto,
  type UploadAttachmentBody,
  UploadAttachmentBodySchema,
} from "@crewmunk/contracts";
import { ApiError } from "./api";
import { errorMessage, t } from "./i18n";
export type DraftValues = Pick<DraftDto, "objective" | "result" | "criteria" | "impacts">;
export type DraftState = {
  revision: number;
  values: DraftValues;
  dirty: boolean;
  conflict: boolean;
};
export type DraftAction =
  | { type: "edit"; values: DraftValues }
  | { type: "saved" | "replace"; draft: DraftDto }
  | { type: "conflict" };
export function createDraftState(draft: DraftDto): DraftState {
  return {
    revision: draft.revision,
    values: {
      objective: draft.objective,
      result: draft.result,
      criteria: [...draft.criteria],
      impacts: draft.impacts,
    },
    dirty: false,
    conflict: false,
  };
}
export function draftReducer(state: DraftState, action: DraftAction): DraftState {
  if (action.type === "edit")
    return {
      ...state,
      values: { ...action.values, criteria: [...action.values.criteria] },
      dirty: true,
    };
  if (action.type === "saved" || action.type === "replace") return createDraftState(action.draft);
  if (action.type === "conflict") return { ...state, conflict: true };
  return state;
}

export type SelectedExcerpt = {
  selection: ExcerptSelection;
  title: string;
  sha256: string;
  text: string;
  status: "active" | "superseded";
  latestVersion: number;
};
export async function prepareAttachment(file: File): Promise<UploadAttachmentBody> {
  const invalid = () =>
    new ApiError(
      400,
      "UNSUPPORTED_ATTACHMENT",
      errorMessage("UNSUPPORTED_ATTACHMENT", E2ErrorMessages.UNSUPPORTED_ATTACHMENT),
    );
  const tooLarge = () =>
    new ApiError(
      400,
      "LIMIT_EXCEEDED",
      errorMessage("LIMIT_EXCEEDED", E2ErrorMessages.LIMIT_EXCEEDED),
    );
  const name = file.name.toLowerCase();
  if (!name.endsWith(".txt") && !name.endsWith(".md")) throw invalid();
  if (file.size > 262144) throw tooLarge();
  if (file.size < 1) throw invalid();
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > 262144) throw tooLarge();
  if (bytes.length === 0 || (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf))
    throw invalid();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid();
  }
  if (
    text.startsWith("%PDF-") ||
    Array.from(text).some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return (
        (code < 32 && code !== 9 && code !== 10 && code !== 13) || (code >= 127 && code <= 159)
      );
    })
  )
    throw invalid();
  const payload = {
    name: file.name,
    mediaType: name.endsWith(".md") ? "text/markdown" : "text/plain",
    base64: btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")),
  };
  const parsed = UploadAttachmentBodySchema.safeParse(payload);
  if (!parsed.success) throw invalid();
  return parsed.data;
}
export function selectExcerpt(
  source: SourceVersionDto,
  start: number,
  end: number,
): SelectedExcerpt {
  const length = Array.from(source.text).length;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= end ||
    end > length
  )
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      errorMessage("VALIDATION_ERROR", E2ErrorMessages.VALIDATION_ERROR),
    );
  return {
    selection: { sourceId: source.sourceId, version: source.version, start, end },
    title: source.title,
    sha256: source.sha256,
    text: Array.from(source.text).slice(start, end).join(""),
    status: source.status,
    latestVersion: source.latestVersion,
  };
}

export function bindPreviewConfirmation(current: PreviewDto, response: PreviewDto): PreviewDto {
  if (
    response.id !== current.id ||
    response.purpose !== current.purpose ||
    response.sha256 !== current.sha256 ||
    response.canonicalJson !== current.canonicalJson ||
    response.createdAt !== current.createdAt ||
    response.expiresAt !== current.expiresAt ||
    !response.confirmed
  )
    throw new ApiError(0, "UNAVAILABLE", t("workshop.confirmationMismatch"));
  return response;
}

export function admissionRequestFor(
  preview: PreviewDto,
  prior: CreateAttemptBody | null,
  createKey: () => string,
): CreateAttemptBody {
  if (preview.purpose !== "inference" || !preview.confirmed)
    throw new ApiError(
      409,
      "PREVIEW_NOT_CONFIRMED",
      errorMessage("PREVIEW_NOT_CONFIRMED", E2ErrorMessages.PREVIEW_NOT_CONFIRMED),
    );
  if (prior?.previewId === preview.id) {
    if (prior.sha256 !== preview.sha256)
      throw new ApiError(409, "CONFLICT", errorMessage("CONFLICT", E2ErrorMessages.CONFLICT));
    return prior;
  }
  return { requestKey: createKey(), previewId: preview.id, sha256: preview.sha256 };
}

export function mergeAttemptUpdate(
  current: AttemptDto | undefined,
  incoming: AttemptDto,
): AttemptDto {
  if (current && (current.id !== incoming.id || current.requestKey !== incoming.requestKey))
    throw new ApiError(0, "UNAVAILABLE", t("workshop.mismatchAttempt"));
  if (current && current.state !== "running" && current.state !== incoming.state) return current;
  return incoming;
}
export function mergeWorkshopSnapshot(
  current: ConversationResponse,
  incoming: ConversationResponse,
): ConversationResponse {
  if (
    current.conversation.id !== incoming.conversation.id ||
    current.conversation.projectId !== incoming.conversation.projectId
  )
    throw new ApiError(0, "UNAVAILABLE", t("workshop.detailMismatch"));
  if (incoming.conversation.revision < current.conversation.revision) return current;
  return {
    ...incoming,
    attempts: [
      ...incoming.attempts.map((attempt) =>
        mergeAttemptUpdate(
          current.attempts.find((known) => known.id === attempt.id),
          attempt,
        ),
      ),
      ...current.attempts.filter(
        (known) => !incoming.attempts.some((attempt) => attempt.id === known.id),
      ),
    ],
  };
}
export function reserveWait(used: Set<string>, active: boolean, attempt: AttemptDto): boolean {
  if (active || used.has(attempt.id) || attempt.state !== "running") return false;
  used.add(attempt.id);
  return true;
}
