import { isProviderChatUrl, readItemRef } from "@/lib/ai-extensions/store";
import { refKey } from "@/lib/memory/items";
import { isAiProviderId } from "@/lib/providers/registry";
import { SETTLED_STATUSES, TRANSMISSION_CHANNELS, TRANSMISSION_LIMITS, TRANSMISSION_STATUSES } from "./types";
import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { AiProviderId } from "@/lib/providers/registry";
import type { ResourceContent } from "@/lib/resources/types";
import type { WorkspaceStore } from "@/lib/workspace/types";
import type { ContextTransmission, TransmissionChannel, TransmissionScope, TransmissionStatus } from "./types";

/**
 * A project's context transmissions (`Workspace.contextTransmissions`):
 * reading them back, and the store with one written. Pure: the caller passes
 * the clock and commits the store.
 */

/** A run's id: `ctx_…` (context transfer), `op_…` (Use in AI in Chrome), `cpy_…` (Copy & open). */
export const TRANSMISSION_ID = /^(?:ctx|op|cpy)_[0-9a-f]{16,64}$/;

export function newCopyTransmissionId(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `cpy_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const time = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);
const CODE = /^[a-z][a-z-]{1,40}$/;

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max) : "";
}

function readItems(raw: unknown): KnowledgeItemRef[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: KnowledgeItemRef[] = [];
  for (const entry of raw) {
    const ref = readItemRef(entry);
    if (!ref || seen.has(refKey(ref))) continue;
    seen.add(refKey(ref));
    out.push(ref);
    if (out.length >= TRANSMISSION_LIMITS.items) break;
  }
  return out;
}

/** One stored transmission, re-read field by field; `undefined` when it is not one. */
export function readContextTransmission(raw: unknown): ContextTransmission | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const id = typeof source.id === "string" && TRANSMISSION_ID.test(source.id) ? source.id : undefined;
  const channel = TRANSMISSION_CHANNELS.includes(source.channel as TransmissionChannel) ? (source.channel as TransmissionChannel) : undefined;
  const provider = isAiProviderId(source.provider) ? source.provider : undefined;
  const scope = source.scope === "project" || source.scope === "selection" ? source.scope : undefined;
  const status = TRANSMISSION_STATUSES.includes(source.status as TransmissionStatus) ? (source.status as TransmissionStatus) : undefined;
  const createdAt = time(source.createdAt);
  const items = readItems(source.items);
  if (!id || !channel || !provider || !scope || !status || createdAt === undefined || items.length === 0) return undefined;
  const record: ContextTransmission = {
    id,
    channel,
    provider,
    scope,
    items,
    status,
    createdAt,
    updatedAt: time(source.updatedAt) ?? createdAt,
    attempts: Math.max(1, Math.min(count(source.attempts) ?? 1, 1000)),
    chars: count(source.chars) ?? 0,
  };
  // A copy is never more than a copy, and only Hubble for Chrome's channels can claim a send.
  if (channel === "copy" && status !== "copied") return undefined;
  if (channel !== "copy" && status === "copied") return undefined;
  if (source.submitted === true) record.submitted = true;
  if (typeof source.error === "string" && CODE.test(source.error) && (status === "failed" || status === "unconfirmed" || status === "cancelled" || status === "prepared")) record.error = source.error;
  const detail = clean(source.detail, TRANSMISSION_LIMITS.detail);
  if (detail && record.error) record.detail = detail;
  if (typeof source.replyError === "string" && CODE.test(source.replyError) && status === "sent") record.replyError = source.replyError;
  const sentAt = time(source.sentAt);
  if (sentAt !== undefined && status === "sent") record.sentAt = sentAt;
  const request = clean(source.request, TRANSMISSION_LIMITS.request);
  if (request) record.request = request;
  if (Array.isArray(source.files)) {
    const files = source.files.map((name) => clean(name, TRANSMISSION_LIMITS.fileName)).filter(Boolean).slice(0, TRANSMISSION_LIMITS.files);
    if (files.length > 0) record.files = files;
  }
  if (isProviderChatUrl(provider, source.chatUrl)) record.chatUrl = source.chatUrl;
  const chatTitle = clean(source.chatTitle, TRANSMISSION_LIMITS.chatTitle);
  if (chatTitle) record.chatTitle = chatTitle;
  const replyRaw = source.reply && typeof source.reply === "object" ? (source.reply as Record<string, unknown>) : undefined;
  const replyTitle = clean(replyRaw?.title, TRANSMISSION_LIMITS.replyTitle);
  if (replyTitle && status === "sent") record.reply = { title: replyTitle, ...(typeof replyRaw?.itemId === "string" && /^[^\s]{1,200}$/.test(replyRaw.itemId) ? { itemId: replyRaw.itemId } : {}) };
  return record;
}

/** A project's transmissions, re-read: malformed ones dropped, each id once, the newest kept when over the bound. */
export function readContextTransmissions(raw: unknown): ContextTransmission[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, ContextTransmission>();
  for (const entry of raw) {
    const record = readContextTransmission(entry);
    if (record && !byId.has(record.id)) byId.set(record.id, record);
  }
  return bounded([...byId.values()]);
}

function bounded(list: ContextTransmission[]): ContextTransmission[] {
  if (list.length <= TRANSMISSION_LIMITS.perProject) return list;
  return [...list].sort((a, b) => b.createdAt - a.createdAt).slice(0, TRANSMISSION_LIMITS.perProject);
}

/**
 * What a run says about its send, each time something about it changes.
 * `attempts` is the run's own count when it keeps one; without it, a write
 * that starts again after a failure counts one more try.
 */
export type TransmissionWrite = {
  id: string;
  channel: TransmissionChannel;
  provider: AiProviderId;
  scope: TransmissionScope;
  items: readonly KnowledgeItemRef[];
  status: TransmissionStatus;
  chars: number;
  submitted?: boolean;
  error?: string;
  detail?: string;
  /** Sent, but what came after (its reply) failed: why. */
  replyError?: string;
  attempts?: number;
  /** When the run started (a new record's createdAt). */
  startedAt?: number;
  request?: string;
  files?: readonly string[];
  chatUrl?: string;
  chatTitle?: string;
  reply?: { title: string; itemId?: string };
};

/**
 * The store with one transmission written: added when new, otherwise brought
 * up to what its run now says. Unchanged (the same object) when nothing about
 * it changed, its project is gone, or the write is malformed.
 *
 * A send the app showed as sent stays sent: a later failure of the same run
 * (its reply not read, not saved) is kept as `replyError`, never as a failed
 * send. Items only ever add up, so the conversations it carried keep it.
 */
export function writeContextTransmission(store: WorkspaceStore, workspaceId: string, write: TransmissionWrite, now: number): WorkspaceStore {
  if (!TRANSMISSION_ID.test(write.id)) return store;
  let changed = false;
  const workspaces = store.workspaces.map((workspace) => {
    if (workspace.id !== workspaceId) return workspace;
    const list = workspace.contextTransmissions ?? [];
    const index = list.findIndex((entry) => entry.id === write.id);
    const before = index === -1 ? undefined : list[index];
    const merged = mergeWrite(before, write, now);
    const next = merged ? readContextTransmission(merged) : undefined;
    if (!next) return workspace;
    if (before && same(before, next)) return workspace;
    changed = true;
    const copy = [...list];
    if (index === -1) copy.push(next);
    else copy[index] = next;
    return { ...workspace, contextTransmissions: bounded(copy), updatedAt: now };
  });
  return changed ? { ...store, workspaces } : store;
}

function mergeWrite(before: ContextTransmission | undefined, write: TransmissionWrite, now: number): ContextTransmission | undefined {
  const itemKeys = new Set<string>();
  const items = [...(before?.items ?? []), ...write.items].filter((ref) => {
    const key = refKey(ref);
    if (itemKeys.has(key)) return false;
    itemKeys.add(key);
    return true;
  });
  if (items.length === 0) return undefined;
  const wasSent = before?.status === "sent";
  // Sent stays sent; what went wrong after it is the reply's problem, not the send's.
  const status: TransmissionStatus = wasSent ? "sent" : write.status;
  const restarted = before !== undefined && SETTLED_STATUSES.has(before.status) && before.status !== "sent" && write.status === "pending";
  const attempts = write.attempts ?? (before ? before.attempts + (restarted ? 1 : 0) : 1);
  const record: ContextTransmission = {
    id: write.id,
    channel: write.channel,
    provider: write.provider,
    scope: write.scope,
    items,
    status,
    createdAt: before?.createdAt ?? write.startedAt ?? now,
    updatedAt: now,
    attempts: Math.max(attempts, before?.attempts ?? 1),
    chars: write.chars || before?.chars || 0,
  };
  if (write.submitted || before?.submitted) record.submitted = true;
  if (status === "sent") {
    record.sentAt = before?.sentAt ?? now;
    const replyError = write.status === "sent" ? write.replyError : (write.error ?? before?.replyError);
    if (replyError) record.replyError = replyError;
  } else if (write.error && status !== "pending" && status !== "copied") {
    record.error = write.error;
    if (write.detail) record.detail = write.detail;
  }
  const request = write.request ?? before?.request;
  if (request) record.request = request;
  const files = write.files ?? before?.files;
  if (files && files.length > 0) record.files = [...files];
  const chatUrl = write.chatUrl ?? before?.chatUrl;
  if (chatUrl) record.chatUrl = chatUrl;
  const chatTitle = write.chatTitle ?? before?.chatTitle;
  if (chatTitle) record.chatTitle = chatTitle;
  const reply = write.reply ?? before?.reply;
  if (reply) record.reply = reply;
  return record;
}

function same(a: ContextTransmission, b: ContextTransmission): boolean {
  const { updatedAt: _a, ...left } = a;
  const { updatedAt: _b, ...right } = b;
  void _a;
  void _b;
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The store without the sends none of whose items the project still has — so
 * an item removed for good doesn't leave its text behind in a send that was
 * only about it. A send that also carried an item still there is kept: it is
 * that item's history too. Returns the ids removed, for their text to go.
 */
export function pruneOrphanedTransmissions(store: WorkspaceStore, workspaceId: string, now: number): { store: WorkspaceStore; removed: string[] } {
  const workspace = store.workspaces.find((entry) => entry.id === workspaceId);
  if (!workspace?.contextTransmissions?.length) return { store, removed: [] };
  const present = new Set([...workspace.tabs.map((tab) => refKey({ kind: "source", tabId: tab.id })), ...(workspace.notes ?? []).map((note) => refKey({ kind: "note", noteId: note.id }))]);
  const removed = workspace.contextTransmissions.filter((record) => !record.items.some((item) => present.has(refKey(item)))).map((record) => record.id);
  if (removed.length === 0) return { store, removed };
  const gone = new Set(removed);
  const workspaces = store.workspaces.map((entry) => {
    if (entry.id !== workspaceId) return entry;
    const kept = (entry.contextTransmissions ?? []).filter((record) => !gone.has(record.id));
    const { contextTransmissions: _old, ...rest } = entry;
    void _old;
    return kept.length > 0 ? { ...rest, contextTransmissions: kept, updatedAt: now } : { ...rest, updatedAt: now };
  });
  return { store: { ...store, workspaces }, removed };
}

/** The project's transmissions that carried this item. */
export function transmissionsOfItem(workspace: { contextTransmissions?: ContextTransmission[] }, ref: KnowledgeItemRef): ContextTransmission[] {
  const key = refKey(ref);
  return (workspace.contextTransmissions ?? []).filter((record) => record.items.some((item) => refKey(item) === key));
}

/** What goes in the content store for a transmission: the message that went, as its text. */
export function transmissionContent(text: string, now: number): ResourceContent {
  return { kind: "note", text, extractedAt: now };
}
