import { errorWords as extensionErrorWords, FOCUS_LABEL } from "@/lib/ai-extensions/words";
import { errorWords as transferErrorWords, TRANSFER_ERRORS } from "@/lib/ai-transfer/protocol";
import { errorWords as contextTransferErrorWords } from "@/lib/context-transfer/words";
import { refKey } from "@/lib/memory/items";
import { aiProviderName } from "@/lib/providers/registry";
import { sameResource } from "@/lib/resources/url";
import type { AiExtension } from "@/lib/ai-extensions/types";
import type { TransferError } from "@/lib/ai-transfer/protocol";
import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { AiProviderId } from "@/lib/providers/registry";
import type { Workspace } from "@/lib/workspace/types";
import type { ContextTransmission, TransmissionChannel, TransmissionStatus } from "./types";

/**
 * One saved item's Context Activity: every send that carried it, newest
 * first — its AI Extensions (lib/ai-extensions, already one record per send)
 * and its context transmissions (./store), read as one list. Pure.
 */

/** A send's status as shown. "interrupted": left pending by a Hubble that closed before it settled. */
export type ActivityStatus = TransmissionStatus | "interrupted";

export type ActivitySource = "conversation" | "focus" | "selection" | "project";

export type ContextActivityEntry = {
  /** The send's id (`aix_…`, `ctx_…`, `op_…`, `cpy_…`): also where its text is in the content store. */
  id: string;
  kind: "extension" | TransmissionChannel;
  provider: AiProviderId;
  /** When it started. */
  at: number;
  /** When the app showed it sent. */
  sentAt?: number;
  status: ActivityStatus;
  /** Sent, and its reply is still on its way. */
  awaitingReply?: boolean;
  source: ActivitySource;
  /** What went, in words: "Whole conversation", "Selected items · 3", "Project context". */
  shared: string;
  /** The project's items it carried (this one included). */
  items: KnowledgeItemRef[];
  chars: number;
  request?: string;
  files?: string[];
  /** Why it didn't go, or what went wrong after it went — one sentence. */
  problem?: string;
  chatUrl?: string;
  chatTitle?: string;
  /** Where the app's reply was kept: an AI Extension of the conversation, or a conversation of the project. */
  reply?: { title: string; extensionId?: string; itemId?: string };
  attempts: number;
  /** Which part of the content-store entry is the text that went. */
  payload: "prompt" | "text";
};

export const STATUS_LABEL: Record<ActivityStatus, string> = {
  pending: "Sending",
  sent: "Sent",
  unconfirmed: "Not confirmed",
  prepared: "Placed, not sent",
  copied: "Copied",
  failed: "Not sent",
  cancelled: "Cancelled",
  interrupted: "Didn't finish",
};

/** The first sentence of a longer explanation: a log line says why, not what to do next. */
function firstSentence(words: string): string {
  const match = /^.*?[.!?](?=\s|$)/.exec(words);
  return match ? match[0] : words;
}

function itemWord(count: number, noun: string): string {
  return count === 1 ? `This ${noun}` : `Selected items · ${count}`;
}

/** An AI Extension as a send: sent once Hubble for Chrome saw the app take it, whatever happened to its reply. */
export function extensionEntry(extension: AiExtension, viewer: KnowledgeItemRef, extensionName: string): ContextActivityEntry {
  const terminal = extension.stage === "completed" || extension.stage === "failed" || extension.stage === "interrupted";
  const sent = extension.submitted === true || extension.stage === "completed";
  const status: ActivityStatus = sent ? "sent" : terminal ? "failed" : "pending";
  const ownConversation = refKey(extension.parent.ref) === refKey(viewer);
  const others = extension.sources.filter((ref) => refKey(ref) !== refKey(extension.parent.ref)).length;
  const shared = ownConversation
    ? `${extension.focus.kind === "conversation" ? "Whole conversation" : `${FOCUS_LABEL[extension.focus.kind]} from this conversation`}${others > 0 ? ` · with ${others} other item${others === 1 ? "" : "s"}` : ""}`
    : `With “${extension.parent.title}” · ${extension.sources.length} item${extension.sources.length === 1 ? "" : "s"}`;
  const failed = extension.stage === "failed" || extension.stage === "interrupted";
  return {
    id: extension.id,
    kind: "extension",
    provider: extension.provider,
    at: extension.createdAt,
    ...(sent ? { sentAt: extension.submittedAt ?? extension.completedAt ?? extension.updatedAt } : {}),
    status,
    ...(sent && !terminal ? { awaitingReply: true } : {}),
    source: ownConversation ? (extension.focus.kind === "conversation" ? "conversation" : "focus") : "selection",
    shared,
    items: extension.sources,
    chars: extension.promptChars,
    ...(extension.instruction ? { request: extension.instruction } : {}),
    ...(failed ? { problem: sent ? `Sent — but the reply didn't come back: ${lowerFirst(firstSentence(extensionErrorWords(extension.error, extension.provider)))}` : firstSentence(extensionErrorWords(extension.error, extension.provider)) } : {}),
    ...(extension.chatUrl ? { chatUrl: extension.chatUrl } : {}),
    ...(extension.chatTitle ? { chatTitle: extension.chatTitle } : {}),
    ...(extension.stage === "completed" ? { reply: { title: extensionName, extensionId: extension.id } } : {}),
    attempts: extension.attempts,
    payload: "prompt",
  };
}

function lowerFirst(words: string): string {
  return words.charAt(0).toLowerCase() + words.slice(1);
}

function transmissionProblem(record: ContextTransmission, status: ActivityStatus): string | undefined {
  const app = aiProviderName(record.provider);
  if (status === "interrupted") return record.submitted ? `Hubble closed after send was pressed, before ${app} showed the message.` : "Hubble closed before this was sent.";
  if (status === "sent" && record.replyError) return firstSentence(contextTransferErrorWords(record.replyError, record.provider, { submitted: true }));
  if (status === "copied") return `Hubble opened ${app} with the message on your clipboard. It can't see whether you pasted it.`;
  if (status === "prepared") return record.error === "not-submitted" ? `Placed in ${app}'s message box, but its send button didn't take it${record.detail ? ` (${record.detail})` : ""}.` : `Placed in ${app}'s message box for you to send — Hubble didn't send it.`;
  if (status === "cancelled") return "You stopped it before it was sent.";
  if (status === "unconfirmed") return record.error === "already-sent" ? `Cancelled after send was pressed — ${app} may have it.` : `Send was pressed, but the message wasn't seen in ${app}. Check there before sending it again.`;
  if (status !== "failed") return undefined;
  if (record.channel === "browser" && TRANSFER_ERRORS.includes(record.error as TransferError)) return firstSentence(transferErrorWords(record.error as TransferError, record.provider));
  return firstSentence(contextTransferErrorWords(record.error, record.provider, { submitted: false }));
}

/** A context transmission as a send. A pending one this window isn't running is one Hubble didn't finish. */
export function transmissionEntry(record: ContextTransmission, noun: string, running: (id: string) => boolean): ContextActivityEntry {
  const status: ActivityStatus = record.status === "pending" && !running(record.id) ? "interrupted" : record.status;
  const problem = transmissionProblem(record, status);
  const awaitingReply = status === "sent" && record.channel === "transfer" && !record.reply && !record.replyError && running(record.id);
  return {
    id: record.id,
    kind: record.channel,
    provider: record.provider,
    at: record.createdAt,
    ...(record.sentAt !== undefined ? { sentAt: record.sentAt } : {}),
    status,
    ...(awaitingReply ? { awaitingReply: true } : {}),
    source: record.scope,
    shared: record.scope === "project" ? "Project context" : itemWord(record.items.length, noun),
    items: record.items,
    chars: record.chars,
    ...(record.request ? { request: record.request } : {}),
    ...(record.files ? { files: record.files } : {}),
    ...(problem ? { problem } : {}),
    ...(record.chatUrl ? { chatUrl: record.chatUrl } : {}),
    ...(record.chatTitle ? { chatTitle: record.chatTitle } : {}),
    ...(record.reply ? { reply: record.reply } : {}),
    attempts: record.attempts,
    payload: "text",
  };
}

/**
 * Every send that carried `ref`, newest first. `extensionName` names an AI
 * Extension the way its conversation does ("Claude Extension 02"); `running`
 * says whether this window is still running a send.
 */
export function contextActivityOf(
  workspace: Pick<Workspace, "aiExtensions" | "contextTransmissions">,
  ref: KnowledgeItemRef,
  options: { noun?: string; running: (id: string) => boolean; extensionName: (extension: AiExtension) => string }
): ContextActivityEntry[] {
  const key = refKey(ref);
  const noun = options.noun ?? "item";
  const entries: ContextActivityEntry[] = [];
  for (const extension of workspace.aiExtensions ?? []) {
    if (refKey(extension.parent.ref) === key || extension.sources.some((source) => refKey(source) === key)) entries.push(extensionEntry(extension, ref, options.extensionName(extension)));
  }
  for (const record of workspace.contextTransmissions ?? []) {
    if (record.items.some((item) => refKey(item) === key)) entries.push(transmissionEntry(record, noun, options.running));
  }
  return entries.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
}

/**
 * Whether a send reached the app — what the page's filter and each entry's
 * status mark turn on. Only "sent" claims the app has it; a copy or a message
 * left in the app's box is not sent.
 */
export type ActivityOutcome = "sent" | "in-progress" | "not-sent";

export function activityOutcome(entry: Pick<ContextActivityEntry, "status">): ActivityOutcome {
  if (entry.status === "sent") return "sent";
  if (entry.status === "pending") return "in-progress";
  return "not-sent";
}

/** The status in words: "Sent · reply saved", "Not sent", "Didn't finish". */
export function statusWords(entry: Pick<ContextActivityEntry, "status" | "awaitingReply" | "reply">): string {
  if (entry.status === "sent" && entry.awaitingReply) return "Sent · waiting for reply";
  if (entry.status === "sent" && entry.reply) return "Sent · reply saved";
  return STATUS_LABEL[entry.status];
}

/** What happened at the entry's moment: the app showed it sent, or Hubble only started it. */
export function activityVerb(entry: Pick<ContextActivityEntry, "status">): string {
  return entry.status === "sent" ? "Sent" : entry.status === "copied" ? "Copied" : entry.status === "prepared" ? "Placed" : "Started";
}

/** The moment an entry is listed at: when the app showed it sent, else when it started. */
export function activityMoment(entry: Pick<ContextActivityEntry, "at" | "sentAt">): number {
  return entry.sentAt ?? entry.at;
}

/** How the context left Hubble, in words. */
export const CHANNEL_WORDS: Record<ContextActivityEntry["kind"], string> = {
  extension: "AI Extension, through Hubble for Chrome",
  transfer: "Hubble Desktop, through Hubble for Chrome",
  browser: "Use in AI, through Hubble for Chrome",
  copy: "Copy & open — pasted by you",
};

export type ActivityFilter = {
  outcome: "all" | "sent" | "not-sent";
  provider: AiProviderId | "all";
  order: "newest" | "oldest";
};

export const NO_ACTIVITY_FILTER: ActivityFilter = { outcome: "all", provider: "all", order: "newest" };

/** `entries` (newest first, as contextActivityOf gives them) narrowed and ordered. "Not sent" is everything the app doesn't have. */
export function filterActivity(entries: readonly ContextActivityEntry[], filter: ActivityFilter): ContextActivityEntry[] {
  const kept = entries.filter((entry) => {
    if (filter.provider !== "all" && entry.provider !== filter.provider) return false;
    if (filter.outcome === "sent") return activityOutcome(entry) === "sent";
    if (filter.outcome === "not-sent") return activityOutcome(entry) !== "sent";
    return true;
  });
  return filter.order === "oldest" ? kept.reverse() : kept;
}

export type ActivitySummary = {
  total: number;
  sent: number;
  notSent: number;
  latest?: ContextActivityEntry;
  /** Each app sent to, the most recent first. */
  providers: AiProviderId[];
};

export function summarizeActivity(entries: readonly ContextActivityEntry[]): ActivitySummary {
  const sent = entries.filter((entry) => activityOutcome(entry) === "sent").length;
  return {
    total: entries.length,
    sent,
    notSent: entries.length - sent,
    ...(entries[0] ? { latest: entries[0] } : {}),
    providers: [...new Set(entries.map((entry) => entry.provider))],
  };
}

/**
 * The project item a send's reply was kept as (Continue in <app> saves it as a
 * conversation of the project): by the id the run recorded, else the chat it
 * was saved from. An AI Extension keeps its reply with itself, not as an item.
 */
export function replyItemOf(workspace: Pick<Workspace, "tabs" | "notes">, entry: Pick<ContextActivityEntry, "kind" | "reply" | "chatUrl">): KnowledgeItemRef | undefined {
  if (!entry.reply || entry.kind === "extension") return undefined;
  const id = entry.reply.itemId;
  if (id) {
    if (workspace.tabs.some((tab) => tab.id === id && tab.resource)) return { kind: "source", tabId: id };
    if (workspace.notes?.some((note) => note.id === id)) return { kind: "note", noteId: id };
  }
  const chat = entry.chatUrl;
  if (!chat) return undefined;
  const tab = workspace.tabs.find((candidate) => candidate.resource?.kind === "conversation" && sameResource(candidate.url, chat));
  if (tab) return { kind: "source", tabId: tab.id };
  const note = workspace.notes?.find((candidate) => candidate.kind === "conversation" && candidate.sourceUrl !== undefined && sameResource(candidate.sourceUrl, chat));
  return note ? { kind: "note", noteId: note.id } : undefined;
}
