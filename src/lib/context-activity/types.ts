import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { AiProviderId } from "@/lib/providers/registry";

/**
 * Context Activity: every time context leaves Hubble for another AI app, a
 * record of where it went, when, what went and what became of it — kept with
 * the project, and shown under each saved item it carried.
 *
 *   Workspace.contextTransmissions[]   one per send, keyed by the run's own id
 *   content store (keyed by that id)   the exact text that went
 *
 * Three ways context leaves Hubble write here, each from inside its own run:
 *
 *   "transfer"  lib/context-transfer — Continue in <app>, and Use in AI with
 *               no saved conversation chosen, through Hubble for Chrome from
 *               Hubble Desktop. The run's id (`ctx_…`) is the record's.
 *   "browser"   lib/ai-transfer — Use in AI in Chrome with Hubble for Chrome.
 *               The operation's id (`op_…`) is the record's, so a retry of the
 *               same message is the same record.
 *   "copy"      Copy & open: the message copied and the app opened. Hubble
 *               can't see whether it was pasted, and never says it was sent.
 *
 * AI Extensions (lib/ai-extensions) are already one persisted record per send
 * from a saved conversation, with their text in the content store, so they are
 * read as activity where they are (./activity.ts) — never copied here.
 *
 * ## What a status claims
 *
 *   pending      on its way; nothing confirmed yet
 *   sent         the AI app showed the message as sent (Hubble for Chrome saw
 *                it in the conversation, or saw the message box empty after
 *                send) — never on Hubble's word alone
 *   unconfirmed  send was pressed, but the message wasn't seen arrive
 *   prepared     put into the app's message box for the person to send
 *   copied       copied and the app opened; what happened next is unknown
 *   failed       it stopped before it was sent
 *   cancelled    the person stopped it before it was sent
 *
 * A record is device-local like a note: account sync carries neither it nor
 * its text. Every field is re-read on load (./store.ts `readContextTransmissions`).
 */

export type TransmissionChannel = "transfer" | "browser" | "copy";
export const TRANSMISSION_CHANNELS: readonly TransmissionChannel[] = ["transfer", "browser", "copy"];

export type TransmissionStatus = "pending" | "sent" | "unconfirmed" | "prepared" | "copied" | "failed" | "cancelled";
export const TRANSMISSION_STATUSES: readonly TransmissionStatus[] = ["pending", "sent", "unconfirmed", "prepared", "copied", "failed", "cancelled"];

/** Statuses after which nothing more happens to the send itself. */
export const SETTLED_STATUSES: ReadonlySet<TransmissionStatus> = new Set(["sent", "unconfirmed", "prepared", "copied", "failed", "cancelled"]);

/** What the context was drawn from: the whole project, or items the person chose. */
export type TransmissionScope = "project" | "selection";

export type ContextTransmission = {
  /** The run's own id (`ctx_…`, `op_…`, `cpy_…`): a retry or a repeated callback is this record, never a second one. */
  id: string;
  channel: TransmissionChannel;
  provider: AiProviderId;
  scope: TransmissionScope;
  /** The project's items whose content went with it (quoted, or drawn on for its decisions and tasks). */
  items: KnowledgeItemRef[];
  status: TransmissionStatus;
  /** Hubble for Chrome pressed send (the message may still be unconfirmed). */
  submitted?: boolean;
  /** Why it didn't get further, as its channel's code (said in words by ./activity.ts). */
  error?: string;
  detail?: string;
  /** Sent, but its reply couldn't be brought back: the reason, as a code. The send itself stays "sent". */
  replyError?: string;
  createdAt: number;
  updatedAt: number;
  /** When the app showed it sent. */
  sentAt?: number;
  /** Runs started, the first included. */
  attempts: number;
  /** Characters of the message that went. */
  chars: number;
  /** What the person asked for with it, in their words. */
  request?: string;
  /** Files attached as originals (names only). */
  files?: string[];
  /** The chat the app opened for it (http(s), the app's own host). */
  chatUrl?: string;
  chatTitle?: string;
  /** Where the app's reply was kept in the project. */
  reply?: { title: string; itemId?: string };
};

export const TRANSMISSION_LIMITS = {
  /** Records kept per project; the oldest go first. */
  perProject: 500,
  items: 200,
  request: 2_000,
  detail: 200,
  chatTitle: 300,
  files: 11,
  fileName: 255,
  replyTitle: 300,
} as const;
