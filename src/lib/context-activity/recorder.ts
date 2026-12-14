import { transmissionContent, writeContextTransmission } from "./store";
import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { ContextTransferRun } from "@/lib/context-transfer/runner";
import type { ResourceContent } from "@/lib/resources/types";
import type { WorkspaceStore } from "@/lib/workspace/types";
import type { TransmissionStatus } from "./types";
import type { TransmissionWrite } from "./store";

/**
 * Where a send's runs write their Context Activity: the app's one project
 * store (AppShell sets it while mounted) and the content store for the text
 * that went. Outside AppShell (the website's pages, most tests) nothing is
 * set and recording is a no-op — a send never depends on its record.
 *
 * Also keeps which sends are still running in this window, so a record left
 * "pending" by a Hubble that closed mid-send reads as unfinished rather than
 * as still going.
 */

export type ContextActivityAccess = {
  update: (change: (store: WorkspaceStore) => WorkspaceStore) => void;
  putContent: (workspaceId: string, id: string, content: ResourceContent) => Promise<unknown>;
  /** Makes the store durable now (Hubble Desktop's crash-safe copy); called once a send settles. */
  flush?: () => Promise<unknown>;
  now?: () => number;
};

let access: ContextActivityAccess | null = null;
const running = new Set<string>();
/** The text this window last put in the content store for each send (a send that fell back to all-text is kept again). */
const kept = new Map<string, string>();
const listeners = new Set<() => void>();

export function setContextActivityAccess(next: ContextActivityAccess | null) {
  access = next;
}

function notify() {
  for (const listener of listeners) listener();
}

/**
 * Writes one send's record (and, the first time, the text that went). Called
 * by each channel from inside its own run, as the run changes.
 */
export function recordContextTransmission(workspaceId: string, write: TransmissionWrite, text?: string) {
  const target = access;
  if (!target) return;
  const now = (target.now ?? Date.now)();
  if (text !== undefined && kept.get(write.id) !== text) {
    kept.set(write.id, text);
    void target.putContent(workspaceId, write.id, transmissionContent(text, now)).catch(() => {
      // Not kept: the record still says where it went and when; its text reads as unavailable.
      kept.delete(write.id);
    });
  }
  target.update((store) => writeContextTransmission(store, workspaceId, write, now));
  const wasRunning = running.has(write.id);
  if (write.status === "pending") running.add(write.id);
  else running.delete(write.id);
  if (wasRunning !== running.has(write.id)) notify();
  if (write.status !== "pending" && (wasRunning || write.channel === "copy") && target.flush) void target.flush().catch(() => undefined);
}

/** The sends this window is running, as one stable string (a useSyncExternalStore snapshot). */
export function runningTransmissions(): string {
  return [...running].sort().join(",");
}

/** Whether this window is still running the send (a pending record that isn't is one Hubble didn't finish). */
export function isTransmissionRunning(id: string): boolean {
  return running.has(id);
}

export function subscribeTransmissions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** For tests. */
export function resetContextActivityRecorder() {
  access = null;
  running.clear();
  kept.clear();
  notify();
}

/**
 * What a context-transfer run says about its send. Sent only once Hubble for
 * Chrome saw the message in the conversation (`verified`); pressed but never
 * seen is unconfirmed. A run that failed after it was seen is still a send —
 * its reply is what failed.
 */
export function transferStatusOf(run: Pick<ContextTransferRun, "stage" | "submitted" | "verified">): TransmissionStatus {
  if (run.verified || run.stage === "completed") return "sent";
  if (run.stage === "failed") return run.submitted ? "unconfirmed" : "failed";
  if (run.stage === "cancelled") return run.submitted ? "unconfirmed" : "cancelled";
  return "pending";
}

export function transferWriteOf(run: ContextTransferRun, sent: { text: string; items: readonly KnowledgeItemRef[] }): TransmissionWrite {
  const status = transferStatusOf(run);
  const failed = run.stage === "failed";
  return {
    id: run.id,
    channel: "transfer",
    provider: run.provider,
    scope: run.kind ?? "project",
    items: sent.items,
    status,
    chars: sent.text.length,
    attempts: run.attempts,
    startedAt: run.startedAt,
    ...(run.submitted ? { submitted: true } : {}),
    ...(failed && status !== "sent" && run.error ? { error: run.error } : {}),
    ...(failed && status !== "sent" && run.detail ? { detail: run.detail } : {}),
    ...(run.stage === "cancelled" && status === "unconfirmed" ? { error: "already-sent" } : {}),
    ...(failed && status === "sent" && run.error ? { replyError: run.error } : {}),
    ...(run.request ? { request: run.request } : {}),
    ...(run.chatUrl ? { chatUrl: run.chatUrl } : {}),
    ...(run.saved ? { reply: { title: run.saved.title, ...(run.saved.itemId ? { itemId: run.saved.itemId } : {}) } } : {}),
  };
}
