import { contentHash } from "@/lib/conversations/hash";
import { isProviderChatUrl } from "./store";
import { AI_EXTENSION_LIMITS } from "./types";
import type { AiProviderId } from "@/lib/providers/registry";
import type { AiExtensionError, AiExtensionStage } from "./types";

/**
 * The wire between Hubble Desktop and Hubble for Chrome for one extension's
 * run — two browser commands over the paired link (src/lib/browser/bridge.ts
 * → src-tauri/src/extension_link.rs → extension/src/ai-handoff.js):
 *
 *   start_ai_handoff { handoffId, provider, text, resumeUrl? } → HandoffStatus
 *       Starts the run and answers at once. The same id again never sends
 *       twice: a run Chrome knows answers where it is; a prompt that was
 *       already sent (`resumeUrl`, or Chrome's own record) is only read.
 *   get_ai_handoff  { handoffId }                                → HandoffStatus
 *
 * Everything Chrome answers is re-read here before Hubble acts on it: the
 * reply is page text from an AI app — data to keep, never instructions.
 * Mirrors HANDOFF_* in extension/src/ai-handoff.js (handoff.test.ts holds
 * them to the same names).
 */

export const HANDOFF_ACTIONS = { start: "start_ai_handoff", status: "get_ai_handoff" } as const;

/** Where Chrome is in the run. */
export type HandoffStage =
  | "starting"
  | "waiting-for-permission"
  | "opening-provider"
  | "waiting-for-provider"
  | "attaching"
  | "inserting"
  | "submitting"
  | "waiting-for-reply"
  | "generating"
  | "reading"
  | "done"
  | "failed";

export const HANDOFF_STAGES: readonly HandoffStage[] = ["starting", "waiting-for-permission", "opening-provider", "waiting-for-provider", "attaching", "inserting", "submitting", "waiting-for-reply", "generating", "reading", "done", "failed"];

/** The longest reply Chrome hands back (the storage bound, with room). */
export const HANDOFF_REPLY_CHARS = 400_000;

export type HandoffReply = { text: string; partial: boolean; truncated: boolean };

export type HandoffStatus = {
  handoffId: string;
  /** Chrome has a record of this run (false: it never heard of it, or forgot it — Chrome restarted). */
  known: boolean;
  stage: HandoffStage;
  submitted: boolean;
  /** Chrome's own reason code (see ./words.ts `handoffErrorOf`). */
  error?: string;
  /** On a failed run: the step Chrome was in when it stopped. */
  failedStage?: HandoffStage;
  /** Chrome's steps for this run, in order (stage names and reason codes only). */
  trace?: { at: number; stage: string; error?: string }[];
  detail?: string;
  chatUrl?: string;
  chatTitle?: string;
  /** Characters of the reply written so far, while the app is writing it. */
  progressChars?: number;
  reply?: HandoffReply;
};

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const CODE = /^[a-z][a-z-]{1,40}$/;

/** Chrome's answer to either command, re-read; `undefined` when it is not one for `handoffId`. */
export function readHandoffStatus(raw: unknown, handoffId: string, provider: AiProviderId): HandoffStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  if (source.handoffId !== handoffId || !ID.test(handoffId)) return undefined;
  const known = source.known === true;
  const stage = HANDOFF_STAGES.includes(source.stage as HandoffStage) ? (source.stage as HandoffStage) : known ? undefined : "failed";
  if (!stage) return undefined;
  const status: HandoffStatus = { handoffId, known, stage, submitted: source.submitted === true };
  if (typeof source.error === "string" && CODE.test(source.error)) status.error = source.error;
  if (typeof source.detail === "string") {
    const detail = source.detail.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, AI_EXTENSION_LIMITS.detail);
    if (detail) status.detail = detail;
  }
  if (isProviderChatUrl(provider, source.chatUrl)) status.chatUrl = source.chatUrl;
  if (typeof source.chatTitle === "string" && source.chatTitle.trim()) status.chatTitle = source.chatTitle.trim().slice(0, AI_EXTENSION_LIMITS.chatTitle);
  if (stage === "failed" && HANDOFF_STAGES.includes(source.failedStage as HandoffStage) && source.failedStage !== "failed") status.failedStage = source.failedStage as HandoffStage;
  if (Array.isArray(source.trace)) {
    const trace = source.trace
      .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
      .filter((entry) => typeof entry.at === "number" && Number.isFinite(entry.at) && typeof entry.stage === "string" && CODE.test(entry.stage))
      .map((entry) => ({ at: entry.at as number, stage: entry.stage as string, ...(typeof entry.error === "string" && CODE.test(entry.error) ? { error: entry.error } : {}) }))
      .slice(-AI_EXTENSION_LIMITS.trace);
    if (trace.length > 0) status.trace = trace;
  }
  if (typeof source.progressChars === "number" && Number.isInteger(source.progressChars) && source.progressChars >= 0) status.progressChars = source.progressChars;
  if (stage === "done") {
    const reply = source.reply as Record<string, unknown> | undefined;
    const text = reply && typeof reply.text === "string" ? reply.text.replace(/\u0000/g, "").trim() : "";
    // "Done" with no reply is not done.
    if (!text || text.length > HANDOFF_REPLY_CHARS) return { ...status, stage: "failed", error: "reply-unreadable" };
    status.reply = { text, partial: reply?.partial === true, truncated: reply?.truncated === true };
  }
  if (stage === "failed" && !status.error) status.error = known ? "failed" : "unknown-handoff";
  return status;
}

/** Hubble's lifecycle stage for where Chrome is. */
export function stageOfHandoff(stage: HandoffStage): AiExtensionStage {
  switch (stage) {
    case "starting":
    case "waiting-for-permission":
    case "opening-provider":
    case "waiting-for-provider":
      return "connecting";
    case "attaching":
    case "inserting":
    case "submitting":
      return "transferring";
    case "waiting-for-reply":
    case "generating":
      return "executing";
    case "reading":
    case "done":
      return "retrieving";
    case "failed":
      return "failed";
  }
}

const ERRORS: Record<string, AiExtensionError> = {
  "permission-denied": "permission-denied",
  "permission-timeout": "permission-denied",
  "sign-in-required": "sign-in-required",
  "provider-check": "provider-check",
  "composer-has-draft": "composer-has-draft",
  "no-composer": "not-submitted",
  "not-inserted": "not-submitted",
  "not-submitted": "not-submitted",
  "provider-not-loaded": "not-submitted",
  "unexpected-page": "navigated-away",
  "provider-error": "provider-error",
  "rate-limited": "rate-limited",
  stopped: "stopped",
  "no-reply": "no-reply",
  "reply-timeout": "reply-timeout",
  "reply-unreadable": "reply-unreadable",
  "tab-closed": "tab-closed",
  "navigated-away": "navigated-away",
  "unknown-handoff": "interrupted",
  "not-supported": "not-supported",
};

/** Hubble's error for Chrome's reason code. */
export function handoffErrorOf(code: string | undefined): AiExtensionError {
  return (code && ERRORS[code]) || "failed";
}

/**
 * The bridge's error for a command that never reached a run, as Hubble's:
 * no Hubble for Chrome (not paired, unreachable) or one too old to know the
 * command.
 */
export function transportErrorOf(error: string): AiExtensionError {
  if (/unknown or disallowed browser action|no handler registered|doesn't ask chrome that|unknown-action/i.test(error)) return "extension-outdated";
  if (/desktop-unreachable|not-paired|extension-unreachable|no browser extension|timed out|timed-out/i.test(error)) return "extension-unavailable";
  return "failed";
}

/**
 * What exactly the link said, for the record's detail: the step it stopped
 * at, in words a person can act on. Never "something went wrong" alone.
 */
export function transportDetailOf(error: string, action: string): string {
  // A start (a handoff's or a context transfer's) is a request; anything else asks about a run already going.
  const what = action.startsWith("start_") ? "Hubble's request to start" : action.startsWith("cancel_") ? "Hubble's request to stop" : "Hubble's question about the run";
  if (/^desktop-unreachable$|not-paired/i.test(error)) return "Hubble for Chrome isn't connected to Hubble Desktop (Settings → Hubble for Chrome)";
  if (/extension-unreachable/i.test(error)) return `${what} was never collected: Chrome didn't wake Hubble for Chrome (is Chrome open, with the extension on?)`;
  if (/timed out|timed-out/i.test(error)) return `Hubble for Chrome didn't answer ${what} in time`;
  if (/busy/i.test(error)) return "Too many requests were waiting for Chrome; try again in a moment";
  if (/invalid/i.test(error)) return `${what} was refused as malformed (the prompt may be too long)`;
  if (/unknown-action/i.test(error)) return "This Hubble Desktop doesn't know how to ask Chrome for this";
  return `Link error: ${error}`.slice(0, AI_EXTENSION_LIMITS.detail);
}

/** The reply's fingerprint: what tells a second delivery of the same reply from a new one. */
export function replyHash(text: string): string {
  return contentHash({ text });
}
