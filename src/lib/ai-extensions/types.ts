import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { AiProviderId } from "@/lib/providers/registry";

/**
 * AI Extensions: a saved conversation carried into another AI app by "Use in
 * AI", and what that app answered — kept as a child of the conversation it
 * came from, never as a conversation of its own.
 *
 *   Saved conversation (a Tab.resource or a ProjectNote)
 *   └── aiExtensions[] on the same project, each naming its parent by ref
 *         record here      who it extends, which app, what was asked, where
 *                          it got to (`stage`), when, and fingerprints
 *         content store    (lib/resources/content-store, keyed by the
 *                          extension's id) the context that was sent
 *                          (`text`), the exact prompt (turn 0) and, once
 *                          retrieved, the reply (turn 1)
 *
 * The record is small and device-local like a note's (account sync carries
 * neither); every field is re-read on load (`readAiExtensions`), so a record
 * an older or newer Hubble wrote never breaks a project.
 *
 * ## The lifecycle
 *
 *   preparing → connecting → transferring → executing → retrieving →
 *   processing → saving → completed            (or failed / interrupted)
 *
 * Hubble Desktop runs it (./orchestrator.ts); Hubble for Chrome does the AI
 * app's half (extension/src/ai-handoff.js). An extension is `completed` only
 * once its reply was read whole from the app AND written to this device.
 */

export type AiExtensionStage =
  | "preparing"
  | "connecting"
  | "transferring"
  | "executing"
  | "retrieving"
  | "processing"
  | "saving"
  | "completed"
  | "failed"
  | "interrupted";

export const AI_EXTENSION_STAGES: readonly AiExtensionStage[] = ["preparing", "connecting", "transferring", "executing", "retrieving", "processing", "saving", "completed", "failed", "interrupted"];

/** Stages after which nothing more happens on its own. */
export const TERMINAL_STAGES: ReadonlySet<AiExtensionStage> = new Set(["completed", "failed", "interrupted"]);

/**
 * Why an extension didn't complete, as a code; ./words.ts says each in words.
 */
export type AiExtensionError =
  | "extension-unavailable"
  | "extension-outdated"
  | "not-supported"
  | "permission-denied"
  | "sign-in-required"
  | "provider-check"
  | "composer-has-draft"
  | "not-submitted"
  | "provider-error"
  | "rate-limited"
  | "stopped"
  | "no-reply"
  | "reply-timeout"
  | "reply-unreadable"
  | "tab-closed"
  | "navigated-away"
  | "save-failed"
  | "interrupted"
  | "failed";

export const AI_EXTENSION_ERRORS: readonly AiExtensionError[] = [
  "extension-unavailable",
  "extension-outdated",
  "not-supported",
  "permission-denied",
  "sign-in-required",
  "provider-check",
  "composer-has-draft",
  "not-submitted",
  "provider-error",
  "rate-limited",
  "stopped",
  "no-reply",
  "reply-timeout",
  "reply-unreadable",
  "tab-closed",
  "navigated-away",
  "save-failed",
  "interrupted",
  "failed",
];

/** What in the conversation the person chose to carry over. */
export type AiExtensionFocusKind = "conversation" | "decision" | "task" | "knowledge" | "question" | "message";

export const AI_EXTENSION_FOCUS_KINDS: readonly AiExtensionFocusKind[] = ["conversation", "decision", "task", "knowledge", "question", "message"];

export type AiExtensionFocus = {
  kind: AiExtensionFocusKind;
  /** The chosen fact or message, quoted (bounded). Absent for the whole conversation. */
  text?: string;
  /** The message it rests on, in the parent conversation. */
  messageIndex?: number;
  /** The fact it came from (lib/conversations/intelligence Fact.id). */
  factId?: string;
};

/**
 * One step of a run, on one side of the handoff: `hubble` (Hubble Desktop's runner,
 * lib/ai-extensions/orchestrator) or `chrome` (Hubble for Chrome, extension/src/ai-handoff.js).
 * Stage names only, and reason codes — never prompt or page text.
 */
export type AiExtensionTraceEntry = {
  at: number;
  side: "hubble" | "chrome";
  stage: string;
  error?: string;
};

export type AiExtension = {
  /** `aix_` + 24 hex: also the handoff's id in Hubble for Chrome, so a retry is the same run, never a second one. */
  id: string;
  /** The saved conversation this extends: by ref in the same project, with its identity and title when it was made. */
  parent: { ref: KnowledgeItemRef; identity: string; title: string };
  provider: AiProviderId;
  /** What the person asked the app to do, in their words (may be empty: the focus says it). */
  instruction: string;
  focus: AiExtensionFocus;
  /** Items of the project whose text went with it (the parent first). */
  sources: KnowledgeItemRef[];
  stage: AiExtensionStage;
  error?: AiExtensionError;
  /** A few words more about the error (the app's send button, an HTTP-ish reason) — never page text. */
  detail?: string;
  /**
   * Where it failed: the step it was in when it stopped — Hubble's own (`hubble:connecting`, `hubble:saving`) or
   * Chrome's (`chrome:inserting`, `chrome:waiting-for-reply`). Only on a failed or interrupted extension.
   */
  failedAt?: string;
  /** The run's steps on both sides, in order, for the person (and anyone they show it to) to see where it went. */
  trace?: AiExtensionTraceEntry[];
  /** Hubble for Chrome said the prompt was sent: a retry then only reads the reply, never sends again. */
  submitted?: boolean;
  createdAt: number;
  updatedAt: number;
  submittedAt?: number;
  completedAt?: number;
  /** Runs started, the first included. */
  attempts: number;
  contextChars: number;
  promptChars: number;
  promptHash: string;
  responseChars?: number;
  responseHash?: string;
  /** The chat the app opened for it (http(s), the app's own host). */
  chatUrl?: string;
  chatTitle?: string;
  /** The reader saw only part of the reply (a windowed page) or cut it to the storage bound. */
  partial?: boolean;
  truncated?: boolean;
};

export const AI_EXTENSION_LIMITS = {
  perProject: 500,
  instruction: 2_000,
  focusText: 1_200,
  sources: 20,
  detail: 200,
  /** Trace entries kept per extension (both sides together). */
  trace: 60,
  chatTitle: 300,
  /** The reply Hubble keeps (the content store's turn bound). */
  responseChars: 100_000,
} as const;

/** The content store entry an extension's text lives in, keyed by the extension's id. */
export type AiExtensionText = {
  context: string;
  prompt: string;
  response?: string;
};
