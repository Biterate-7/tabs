import { isProviderChatUrl } from "@/lib/ai-extensions/store";
import type { AiProviderId } from "@/lib/providers/registry";

/**
 * The wire between Hubble Desktop and Hubble for Chrome for one context
 * transfer ("Continue in <AI app>") — three browser commands over the paired
 * link (src/lib/platform/desktop.ts → src-tauri/src/extension_link.rs →
 * extension/src/context-transfer.js):
 *
 *   start_context_transfer  { transferId, provider, text } → ChromeTransferStatus
 *       Starts the run and answers at once. The same id again never sends
 *       twice: a run that was sent is only verified (and its reply read)
 *       again; a completed one brings its chat to the front.
 *       "completed" carries the AI app's reply, for Hubble to keep in the project.
 *   get_context_transfer    { transferId } → ChromeTransferStatus
 *   cancel_context_transfer { transferId } → ChromeTransferStatus & { accepted, reason? }
 *
 * Everything Chrome answers is re-read here before Hubble acts on it. Mirrors
 * CONTEXT_TRANSFER_* in extension/src/context-transfer.js (wire.test.ts holds
 * them to the same names).
 */

export const CONTEXT_TRANSFER_ACTIONS = { start: "start_context_transfer", status: "get_context_transfer", cancel: "cancel_context_transfer" } as const;

/** Where Chrome is in the run. */
export type ChromeTransferStage =
  | "initializing"
  | "waiting-for-permission"
  | "opening-provider"
  | "waiting-for-provider"
  | "locating-input"
  | "inserting-context"
  | "sending-message"
  | "verifying-send"
  | "waiting-for-reply"
  | "reading-reply"
  | "completed"
  | "failed"
  | "cancelled";

export const CHROME_TRANSFER_STAGES: readonly ChromeTransferStage[] = [
  "initializing",
  "waiting-for-permission",
  "opening-provider",
  "waiting-for-provider",
  "locating-input",
  "inserting-context",
  "sending-message",
  "verifying-send",
  "waiting-for-reply",
  "reading-reply",
  "completed",
  "failed",
  "cancelled",
];

/** The longest reply Hubble takes (Chrome's own bound: ai-handoff.js HANDOFF_REPLY_CHARS). */
export const TRANSFER_REPLY_CHARS = 400_000;

export type ChromeTransferReply = { text: string; partial: boolean; truncated: boolean };

export type ChromeTransferStatus = {
  transferId: string;
  /** Chrome has a record of this run (false: it never heard of it, or forgot it — Chrome restarted). */
  known: boolean;
  stage: ChromeTransferStage;
  /** Send was pressed and the message box emptied: nothing may send it again. */
  submitted: boolean;
  /** The message was seen in the app's conversation. Only then is the run completed. */
  verified: boolean;
  /** Chrome's reason code (see ./words.ts). */
  error?: string;
  failedStage?: ChromeTransferStage;
  detail?: string;
  /** A cancelled run's typed text was taken back out of the box. */
  cleared?: boolean;
  cancelRequested?: boolean;
  chatUrl?: string;
  /** The chat's title as the app shows it. */
  chatTitle?: string;
  /** Characters of the reply so far, while it is written. */
  progressChars?: number;
  /** The app's answer: on a completed run only. */
  reply?: ChromeTransferReply;
  trace?: { at: number; stage: string; error?: string }[];
  /** cancel_context_transfer only: whether the run will stop, and why not. */
  accepted?: boolean;
  reason?: string;
};

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const CODE = /^[a-z][a-z-]{1,40}$/;
export const TRANSFER_DETAIL_CHARS = 200;
export const TRANSFER_TRACE_KEPT = 40;

/** Chrome's answer to any of the three, re-read; `undefined` when it is not one for `transferId`. */
export function readChromeTransferStatus(raw: unknown, transferId: string, provider: AiProviderId): ChromeTransferStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  if (source.transferId !== transferId || !ID.test(transferId)) return undefined;
  const known = source.known === true;
  const stage = CHROME_TRANSFER_STAGES.includes(source.stage as ChromeTransferStage) ? (source.stage as ChromeTransferStage) : known ? undefined : "failed";
  if (!stage) return undefined;
  const status: ChromeTransferStatus = { transferId, known, stage, submitted: source.submitted === true, verified: source.verified === true };
  if (typeof source.error === "string" && CODE.test(source.error)) status.error = source.error;
  if (typeof source.detail === "string") {
    const detail = source.detail.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, TRANSFER_DETAIL_CHARS);
    if (detail) status.detail = detail;
  }
  if (stage === "failed" && CHROME_TRANSFER_STAGES.includes(source.failedStage as ChromeTransferStage) && !["failed", "completed", "cancelled"].includes(source.failedStage as string)) status.failedStage = source.failedStage as ChromeTransferStage;
  if (source.cleared === true) status.cleared = true;
  if (source.cancelRequested === true) status.cancelRequested = true;
  if (isProviderChatUrl(provider, source.chatUrl)) status.chatUrl = source.chatUrl;
  if (typeof source.chatTitle === "string") {
    const title = source.chatTitle.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300);
    if (title) status.chatTitle = title;
  }
  if (typeof source.progressChars === "number" && Number.isInteger(source.progressChars) && source.progressChars >= 0) status.progressChars = source.progressChars;
  if (stage === "completed" && source.reply && typeof source.reply === "object" && !Array.isArray(source.reply)) {
    const reply = source.reply as Record<string, unknown>;
    const text = typeof reply.text === "string" ? reply.text.replace(/\u0000/g, "").trim() : "";
    if (text) status.reply = { text: text.slice(0, TRANSFER_REPLY_CHARS), partial: reply.partial === true, truncated: reply.truncated === true || text.length > TRANSFER_REPLY_CHARS };
  }
  if (Array.isArray(source.trace)) {
    const trace = source.trace
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .filter((entry) => typeof entry.at === "number" && Number.isFinite(entry.at) && typeof entry.stage === "string" && CODE.test(entry.stage))
      .map((entry) => ({ at: entry.at as number, stage: entry.stage as string, ...(typeof entry.error === "string" && CODE.test(entry.error) ? { error: entry.error } : {}) }))
      .slice(-TRANSFER_TRACE_KEPT);
    if (trace.length > 0) status.trace = trace;
  }
  if (typeof source.accepted === "boolean") status.accepted = source.accepted;
  if (typeof source.reason === "string" && CODE.test(source.reason)) status.reason = source.reason;
  // "Completed" is said only for a message seen in the conversation.
  if (stage === "completed" && !status.verified) return { ...status, stage: "failed", error: "send-not-verified" };
  if (stage === "failed" && !status.error) status.error = known ? "failed" : "unknown-transfer";
  return status;
}
