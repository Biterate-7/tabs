import { isSafeOpenUrl } from "@/lib/browser/protocol";
import { refKey } from "@/lib/memory/items";
import { AI_PROVIDERS, isAiProviderId } from "@/lib/providers/registry";
import { AI_EXTENSION_ERRORS, AI_EXTENSION_FOCUS_KINDS, AI_EXTENSION_LIMITS, AI_EXTENSION_STAGES, TERMINAL_STAGES } from "./types";
import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { AiProviderId } from "@/lib/providers/registry";
import type { ResourceContent } from "@/lib/resources/types";
import type { Workspace, WorkspaceStore } from "@/lib/workspace/types";
import type { AiExtension, AiExtensionError, AiExtensionFocus, AiExtensionFocusKind, AiExtensionStage, AiExtensionText, AiExtensionTraceEntry } from "./types";

/**
 * The AI Extensions on a project (`Workspace.aiExtensions`): reading them
 * back, and the store with one added, changed or removed. Pure: the caller
 * passes the clock and commits the store.
 */

export const AI_EXTENSION_ID = /^aix_[0-9a-f]{24}$/;

export function newAiExtensionId(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `aix_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const time = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);
const HASH = /^[0-9a-f]{16}$/;
const ITEM_ID = /^[^\s]{1,200}$/;

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

/** A ref, re-read: a source's tab id or a note's id. */
export function readItemRef(raw: unknown): KnowledgeItemRef | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const source = raw as Record<string, unknown>;
  if (source.kind === "source" && typeof source.tabId === "string" && ITEM_ID.test(source.tabId)) return { kind: "source", tabId: source.tabId };
  if (source.kind === "note" && typeof source.noteId === "string" && ITEM_ID.test(source.noteId)) return { kind: "note", noteId: source.noteId };
  return undefined;
}

function readFocus(raw: unknown): AiExtensionFocus {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const kind = AI_EXTENSION_FOCUS_KINDS.includes(source.kind as AiExtensionFocusKind) ? (source.kind as AiExtensionFocusKind) : "conversation";
  const focus: AiExtensionFocus = { kind };
  const text = clean(source.text, AI_EXTENSION_LIMITS.focusText);
  if (text && kind !== "conversation") focus.text = text;
  const messageIndex = count(source.messageIndex);
  if (messageIndex !== undefined) focus.messageIndex = messageIndex;
  if (typeof source.factId === "string" && source.factId.length <= 400) focus.factId = source.factId;
  return focus;
}

/** Whether `url` is an http(s) address on `provider`'s own host — the only kind of chat address kept. */
export function isProviderChatUrl(provider: AiProviderId, url: unknown): url is string {
  if (!isSafeOpenUrl(url)) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return AI_PROVIDERS[provider].hosts.includes(host);
  } catch {
    return false;
  }
}

/** Where a run failed: a side and a stage name (`chrome:inserting`, `hubble:connecting`). */
export const FAILED_AT = /^(?:hubble|chrome):[a-z][a-z-]{1,40}$/;
const TRACE_WORD = /^[a-z][a-z-]{1,40}$/;

/** A run's trace, re-read: well-formed entries only, in time order, bounded. */
export function readTrace(raw: unknown): AiExtensionTraceEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: AiExtensionTraceEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const source = entry as Record<string, unknown>;
    const at = time(source.at);
    if (at === undefined || (source.side !== "hubble" && source.side !== "chrome") || typeof source.stage !== "string" || !TRACE_WORD.test(source.stage)) continue;
    out.push({ at, side: source.side, stage: source.stage, ...(typeof source.error === "string" && TRACE_WORD.test(source.error) ? { error: source.error } : {}) });
  }
  return out.sort((a, b) => a.at - b.at).slice(-AI_EXTENSION_LIMITS.trace);
}

/** One stored extension, re-read field by field; `undefined` when it is not one. */
export function readAiExtension(raw: unknown): AiExtension | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const id = typeof source.id === "string" && AI_EXTENSION_ID.test(source.id) ? source.id : undefined;
  const parentRaw = source.parent && typeof source.parent === "object" ? (source.parent as Record<string, unknown>) : undefined;
  const parentRef = readItemRef(parentRaw?.ref);
  const identity = clean(parentRaw?.identity, 2_100);
  const parentTitle = clean(parentRaw?.title, 300);
  const provider = isAiProviderId(source.provider) ? source.provider : undefined;
  const stage = AI_EXTENSION_STAGES.includes(source.stage as AiExtensionStage) ? (source.stage as AiExtensionStage) : undefined;
  const createdAt = time(source.createdAt);
  const promptHash = typeof source.promptHash === "string" && HASH.test(source.promptHash) ? source.promptHash : undefined;
  if (!id || !parentRef || !identity || !provider || !stage || createdAt === undefined || !promptHash) return undefined;
  const sources = (Array.isArray(source.sources) ? source.sources : [])
    .map(readItemRef)
    .filter((ref): ref is KnowledgeItemRef => Boolean(ref))
    .slice(0, AI_EXTENSION_LIMITS.sources);
  const extension: AiExtension = {
    id,
    parent: { ref: parentRef, identity, title: parentTitle || "Conversation" },
    provider,
    instruction: clean(source.instruction, AI_EXTENSION_LIMITS.instruction),
    focus: readFocus(source.focus),
    sources: sources.some((ref) => refKey(ref) === refKey(parentRef)) ? sources : [parentRef, ...sources].slice(0, AI_EXTENSION_LIMITS.sources),
    stage,
    createdAt,
    updatedAt: time(source.updatedAt) ?? createdAt,
    attempts: Math.max(1, Math.min(count(source.attempts) ?? 1, 1000)),
    contextChars: count(source.contextChars) ?? 0,
    promptChars: count(source.promptChars) ?? 0,
    promptHash,
  };
  if (AI_EXTENSION_ERRORS.includes(source.error as AiExtensionError) && (stage === "failed" || stage === "interrupted")) extension.error = source.error as AiExtensionError;
  const detail = clean(source.detail, AI_EXTENSION_LIMITS.detail);
  if (detail && extension.error) extension.detail = detail;
  const failedAt = typeof source.failedAt === "string" && FAILED_AT.test(source.failedAt) ? source.failedAt : undefined;
  if (failedAt && (stage === "failed" || stage === "interrupted")) extension.failedAt = failedAt;
  const trace = readTrace(source.trace);
  if (trace.length > 0) extension.trace = trace;
  if (source.submitted === true) extension.submitted = true;
  const submittedAt = time(source.submittedAt);
  if (submittedAt !== undefined) extension.submittedAt = submittedAt;
  const completedAt = time(source.completedAt);
  const responseChars = count(source.responseChars);
  const responseHash = typeof source.responseHash === "string" && HASH.test(source.responseHash) ? source.responseHash : undefined;
  if (responseChars !== undefined && responseHash) {
    extension.responseChars = responseChars;
    extension.responseHash = responseHash;
  }
  // Completed means a reply is on this device: a record claiming completion without one is not believed.
  if (stage === "completed") {
    if (completedAt === undefined || !extension.responseHash) {
      extension.stage = "failed";
      extension.error = "save-failed";
    } else extension.completedAt = completedAt;
  }
  if (isProviderChatUrl(provider, source.chatUrl)) extension.chatUrl = source.chatUrl;
  const chatTitle = clean(source.chatTitle, AI_EXTENSION_LIMITS.chatTitle);
  if (chatTitle) extension.chatTitle = chatTitle;
  if (source.partial === true) extension.partial = true;
  if (source.truncated === true) extension.truncated = true;
  return extension;
}

/** A project's extensions, re-read: malformed ones dropped, each id once, bounded. */
export function readAiExtensions(raw: unknown): AiExtension[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AiExtension[] = [];
  for (const entry of raw) {
    const extension = readAiExtension(entry);
    if (!extension || seen.has(extension.id)) continue;
    seen.add(extension.id);
    out.push(extension);
    if (out.length >= AI_EXTENSION_LIMITS.perProject) break;
  }
  return out;
}

export function isTerminal(extension: Pick<AiExtension, "stage">): boolean {
  return TERMINAL_STAGES.has(extension.stage);
}

/** The extensions of one saved conversation, oldest first (their order of creation is their number). */
export function extensionsOfParent(workspace: Pick<Workspace, "aiExtensions">, parent: KnowledgeItemRef): AiExtension[] {
  const key = refKey(parent);
  return (workspace.aiExtensions ?? []).filter((extension) => refKey(extension.parent.ref) === key).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

export function findAiExtension(store: Pick<WorkspaceStore, "workspaces"> | null | undefined, workspaceId: string, id: string): AiExtension | undefined {
  return store?.workspaces.find((workspace) => workspace.id === workspaceId)?.aiExtensions?.find((extension) => extension.id === id);
}

function withExtensions(store: WorkspaceStore, workspaceId: string, update: (extensions: AiExtension[]) => AiExtension[] | null, now: number): WorkspaceStore {
  let changed = false;
  const workspaces = store.workspaces.map((workspace) => {
    if (workspace.id !== workspaceId) return workspace;
    const next = update(workspace.aiExtensions ?? []);
    if (!next) return workspace;
    changed = true;
    const { aiExtensions: _old, ...rest } = workspace;
    void _old;
    return next.length > 0 ? { ...rest, aiExtensions: next, updatedAt: now } : { ...rest, updatedAt: now };
  });
  return changed ? { ...store, workspaces } : store;
}

/** The store with a new extension — refused (unchanged) when its project is gone, full, or already has that id. */
export function addAiExtension(store: WorkspaceStore, workspaceId: string, extension: AiExtension, now: number): WorkspaceStore {
  return withExtensions(store, workspaceId, (list) => (list.length >= AI_EXTENSION_LIMITS.perProject || list.some((entry) => entry.id === extension.id) ? null : [...list, extension]), now);
}

export type AiExtensionPatch = Partial<
  Pick<AiExtension, "stage" | "error" | "detail" | "failedAt" | "trace" | "submitted" | "submittedAt" | "completedAt" | "attempts" | "responseChars" | "responseHash" | "chatUrl" | "chatTitle" | "partial" | "truncated">
>;

/**
 * The store with one extension changed. An extension that is gone (its
 * conversation was deleted meanwhile) changes nothing. Leaving a failed or
 * interrupted stage drops its error; `undefined` in the patch removes a field.
 */
export function updateAiExtension(store: WorkspaceStore, workspaceId: string, id: string, patch: AiExtensionPatch, now: number): WorkspaceStore {
  return withExtensions(
    store,
    workspaceId,
    (list) => {
      const index = list.findIndex((entry) => entry.id === id);
      if (index === -1) return null;
      const next: AiExtension = { ...list[index]!, updatedAt: now };
      for (const [key, value] of Object.entries(patch) as [keyof AiExtensionPatch, unknown][]) {
        if (value === undefined) delete (next as Record<string, unknown>)[key];
        else (next as Record<string, unknown>)[key] = value;
      }
      if (next.stage !== "failed" && next.stage !== "interrupted") {
        delete next.error;
        delete next.detail;
        delete next.failedAt;
      }
      if (next.chatUrl !== undefined && !isProviderChatUrl(next.provider, next.chatUrl)) delete next.chatUrl;
      const copy = [...list];
      copy[index] = next;
      return copy;
    },
    now
  );
}

/** The store without these extensions (their text is the caller's to delete). */
export function removeAiExtensions(store: WorkspaceStore, workspaceId: string, ids: readonly string[], now: number): WorkspaceStore {
  const gone = new Set(ids);
  return withExtensions(store, workspaceId, (list) => (list.some((entry) => gone.has(entry.id)) ? list.filter((entry) => !gone.has(entry.id)) : null), now);
}

/** The extensions whose parent is one of these items: removing a conversation takes its extensions with it. */
export function extensionIdsOfParents(workspace: Pick<Workspace, "aiExtensions">, parents: readonly KnowledgeItemRef[]): string[] {
  const keys = new Set(parents.map(refKey));
  return (workspace.aiExtensions ?? []).filter((extension) => keys.has(refKey(extension.parent.ref))).map((extension) => extension.id);
}

/** What goes in the content store for an extension: the context as its text, the prompt and (once there) the reply as turns. */
export function extensionContent(text: AiExtensionText, now: number): ResourceContent {
  return {
    kind: "conversation",
    text: text.context,
    turns: [{ role: "user", text: text.prompt }, ...(text.response !== undefined ? [{ role: "assistant" as const, text: text.response }] : [])],
    extractedAt: now,
  };
}

/** An extension's text, read back from its content store entry. */
export function extensionText(content: ResourceContent | undefined): AiExtensionText | undefined {
  if (!content) return undefined;
  const prompt = content.turns?.[0];
  if (!prompt || prompt.role !== "user") return undefined;
  const reply = content.turns?.[1];
  return { context: content.text ?? "", prompt: prompt.text, ...(reply && reply.role === "assistant" ? { response: reply.text } : {}) };
}
