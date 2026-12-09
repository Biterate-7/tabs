import { transportDetailOf, transportErrorOf } from "@/lib/ai-extensions/handoff";
import { CONTEXT_TRANSFER_ACTIONS, readChromeTransferStatus, TRANSFER_DETAIL_CHARS, TRANSFER_TRACE_KEPT } from "./wire";
import type { AiProviderId } from "@/lib/providers/registry";
import type { ContextTransferPrompt } from "./prompt";
import type { ChromeTransferStage, ChromeTransferStatus } from "./wire";

/**
 * Runs "Continue in <AI app>" in Hubble Desktop: one project's context
 * carried into a new chat by Hubble for Chrome, sent, and confirmed there.
 *
 *   initializing        the run exists (its id is Chrome's transferId too)
 *   collecting-context  the project's saved text and analysis loaded
 *   generating-prompt   the context-transfer prompt written (./prompt.ts)
 *   connecting          start_context_transfer over the paired link
 *   …Chrome's stages    waiting-for-permission, opening-provider,
 *                       waiting-for-provider, locating-input,
 *                       inserting-context, sending-message, verifying-send
 *   completed           only once Chrome saw the message in the conversation
 *   failed / cancelled  with the stage it stopped at and the reason
 *
 * Every stage, on both sides, goes into the run's trace and the console
 * (`[Hubble] context-transfer-*`, ids and codes only — never prompt text).
 *
 * ## Never sent twice
 *
 * Try again is the same run, with the same id and the same prompt: Chrome
 * only verifies a message it already sent, presses send on text it already
 * typed, and types afresh only when nothing was typed. Cancel stops the run
 * before sending; once Chrome has pressed send it says "already-sent", and
 * Hubble says the message can't be taken back.
 *
 * Runs live in memory, for as long as Hubble is open: a transfer is a
 * moment's work, and Chrome keeps its own record for a retry after that.
 *
 * Pure apart from `deps`, so tests drive it with fakes.
 */

export type ContextTransferStage = "initializing" | "collecting-context" | "generating-prompt" | "connecting" | Exclude<ChromeTransferStage, "initializing">;

export const TERMINAL_TRANSFER_STAGES: ReadonlySet<ContextTransferStage> = new Set(["completed", "failed", "cancelled"]);

/** Stages before which nothing has reached Chrome: a cancel there needs no message to Chrome. */
const LOCAL_STAGES: ReadonlySet<ContextTransferStage> = new Set(["initializing", "collecting-context", "generating-prompt"]);

export type TransferTraceEntry = { at: number; side: "hubble" | "chrome"; stage: string; error?: string };

export type ContextTransferRun = {
  id: string;
  workspaceId: string;
  provider: AiProviderId;
  stage: ContextTransferStage;
  error?: string;
  detail?: string;
  /** The stage it stopped in: Hubble's (`hubble:collecting-context`) or Chrome's (`chrome:locating-input`). */
  failedAt?: string;
  submitted: boolean;
  verified: boolean;
  chatUrl?: string;
  /** The person asked to stop; Chrome hasn't said it stopped yet. */
  cancelRequested?: boolean;
  /** Cancel came too late: the message was already sent. */
  cancelRefused?: boolean;
  /** A cancelled run's typed text was taken back out of the box. */
  cleared?: boolean;
  attempts: number;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  /** What was carried (counts only, for the screen). */
  summary?: ContextTransferPrompt["counts"] & { chars: number };
  trace: TransferTraceEntry[];
};

export type PrepareResult = { ok: true; prompt: ContextTransferPrompt } | { ok: false; error: "nothing-to-transfer" | "context-failed"; detail?: string };

/** Builds the prompt; told which of its two stages it is in, and whether the person has cancelled meanwhile. */
export type Prepare = (control: { stage: (stage: "collecting-context" | "generating-prompt") => void; cancelled: () => boolean }) => Promise<PrepareResult>;

export type TransferCommand = (action: string, args: Record<string, unknown>, options: { timeoutMs: number; background: boolean }) => Promise<{ ok: true; result: unknown } | { ok: false; error: string }>;

export type TransferRunnerDeps = {
  command: TransferCommand;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  newId?: () => string;
  log?: (event: string, data: Record<string, unknown>) => void;
};

export const TRANSFER_RUNNER_TIMING = {
  pollMs: 1000,
  startTimeoutMs: 20000,
  pollTimeoutMs: 15000,
  /** No answer from Chrome this long: the run is said to be cut off (Try again picks it up). */
  quietMs: 3 * 60 * 1000,
} as const;

export function newContextTransferId(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return `ctx_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export type ContextTransferRunner = ReturnType<typeof createContextTransferRunner>;

export function createContextTransferRunner(deps: TransferRunnerDeps) {
  const runs = new Map<string, ContextTransferRun>();
  /** The prompt and how to make it, kept for Try again (never stored, never logged). */
  const work = new Map<string, { prepare: Prepare; text?: string }>();
  const driving = new Set<string>();
  /** Runs whose start Chrome has answered: from then on, a cancel goes to Chrome. */
  const started = new Set<string>();
  const listeners = new Set<() => void>();
  const log = deps.log ?? (() => {});
  const notify = () => {
    for (const listener of listeners) listener();
  };

  function patch(id: string, change: Partial<ContextTransferRun>, chromeTrace?: ChromeTransferStatus["trace"]) {
    const before = runs.get(id);
    if (!before) return;
    const now = deps.now();
    let trace = before.trace;
    if (chromeTrace) trace = [...trace.filter((entry) => entry.side === "hubble"), ...chromeTrace.map((entry) => ({ ...entry, side: "chrome" as const }))].sort((a, b) => a.at - b.at);
    if (change.stage && change.stage !== before.stage && (LOCAL_STAGES.has(change.stage) || change.stage === "connecting" || TERMINAL_TRANSFER_STAGES.has(change.stage))) {
      trace = [...trace, { at: now, side: "hubble" as const, stage: change.stage, ...(change.error ? { error: change.error } : {}) }];
    }
    const next: ContextTransferRun = { ...before, ...change, trace: trace.slice(-TRANSFER_TRACE_KEPT * 2), updatedAt: now };
    for (const key of Object.keys(change) as (keyof ContextTransferRun)[]) if (change[key] === undefined) delete next[key];
    runs.set(id, next);
    if (change.stage && change.stage !== before.stage) log("context-transfer-stage", { id, stage: change.stage, ...(change.error ? { error: change.error } : {}) });
    notify();
  }

  function fail(id: string, error: string, failedAt: string, detail?: string, stage: "failed" | "cancelled" = "failed") {
    patch(id, { stage, error: stage === "failed" ? error : undefined, failedAt: stage === "failed" ? failedAt : undefined, detail: detail ? detail.slice(0, TRANSFER_DETAIL_CHARS) : undefined, cancelRequested: undefined });
    log(stage === "failed" ? "context-transfer-failed" : "context-transfer-cancelled", { id, ...(stage === "failed" ? { error, failedAt } : {}), ...(detail ? { detail: detail.slice(0, TRANSFER_DETAIL_CHARS) } : {}) });
  }

  /** One answer from Chrome into the run. Resolves true when the run is over. */
  function take(id: string, status: ChromeTransferStatus): boolean {
    const run = runs.get(id);
    if (!run) return true;
    const change: Partial<ContextTransferRun> = {};
    if (status.submitted && !run.submitted) change.submitted = true;
    if (status.chatUrl && status.chatUrl !== run.chatUrl) change.chatUrl = status.chatUrl;
    const chromeTrace = status.trace && status.trace.length !== run.trace.filter((entry) => entry.side === "chrome").length ? status.trace : undefined;
    if (status.stage === "completed") {
      patch(id, { ...change, stage: "completed", verified: true, completedAt: deps.now(), error: undefined, detail: undefined, failedAt: undefined, cancelRequested: undefined }, chromeTrace);
      log("context-transfer-completed", { id, chat: Boolean(status.chatUrl ?? run.chatUrl) });
      return true;
    }
    if (status.stage === "cancelled") {
      patch(id, { ...change, cleared: status.cleared ? true : undefined }, chromeTrace);
      fail(id, "cancelled", "", undefined, "cancelled");
      return true;
    }
    if (status.stage === "failed") {
      if (Object.keys(change).length > 0 || chromeTrace) patch(id, change, chromeTrace);
      if (!status.known) {
        fail(id, "interrupted", "chrome:unknown-transfer", "Hubble for Chrome has no record of this run (Chrome restarted or the run was cleared)");
        return true;
      }
      fail(id, status.error ?? "failed", `chrome:${status.failedStage ?? (run.stage !== "connecting" ? run.stage : "initializing")}`, status.detail);
      return true;
    }
    // Chrome's first stage is its own "initializing": still connecting, as far as the person can tell.
    const stage: ContextTransferStage = status.stage === "initializing" ? "connecting" : status.stage;
    if (stage !== run.stage) change.stage = stage;
    if (Object.keys(change).length > 0 || chromeTrace) patch(id, change, chromeTrace);
    return false;
  }

  async function cancelInChrome(id: string) {
    const run = runs.get(id);
    if (!run) return;
    const answer = await deps.command(CONTEXT_TRANSFER_ACTIONS.cancel, { transferId: id }, { timeoutMs: TRANSFER_RUNNER_TIMING.pollTimeoutMs, background: true });
    if (!answer.ok) {
      log("context-transfer-cancel-failed", { id, error: answer.error });
      // The run goes on in Chrome; following it says how it ends.
      patch(id, { cancelRequested: undefined, detail: transportDetailOf(answer.error, CONTEXT_TRANSFER_ACTIONS.cancel) });
      return;
    }
    const status = readChromeTransferStatus(answer.result, id, run.provider);
    if (status?.accepted === false) {
      patch(id, { cancelRequested: undefined, cancelRefused: status.reason === "already-sent" || status.submitted ? true : undefined });
      log("context-transfer-cancel-refused", { id, reason: status.reason ?? "unknown" });
    }
  }

  /** Follows a run Chrome has, until it is over or Chrome stops answering. */
  async function follow(id: string, first: ChromeTransferStatus) {
    let status: ChromeTransferStatus | undefined = first;
    let lastHeard = deps.now();
    let problem: string | undefined;
    for (;;) {
      const run = runs.get(id);
      if (!run) return;
      if (status) {
        if (take(id, status)) return;
        lastHeard = deps.now();
        problem = undefined;
      } else if (deps.now() - lastHeard > TRANSFER_RUNNER_TIMING.quietMs) {
        const minutes = Math.round(TRANSFER_RUNNER_TIMING.quietMs / 60000);
        return fail(id, "extension-unavailable", `chrome:${run.stage}`, `Hubble for Chrome stopped answering for ${minutes} min${problem ? ` — ${problem}` : ""}`);
      }
      await deps.sleep(TRANSFER_RUNNER_TIMING.pollMs);
      const answer = await deps.command(CONTEXT_TRANSFER_ACTIONS.status, { transferId: id }, { timeoutMs: TRANSFER_RUNNER_TIMING.pollTimeoutMs, background: true });
      if (!answer.ok) {
        if (transportErrorOf(answer.error) === "extension-outdated") return fail(id, "extension-outdated", `chrome:${run.stage}`, transportDetailOf(answer.error, CONTEXT_TRANSFER_ACTIONS.status));
        problem = transportDetailOf(answer.error, CONTEXT_TRANSFER_ACTIONS.status);
        status = undefined;
        continue;
      }
      status = readChromeTransferStatus(answer.result, id, run.provider);
      if (!status) problem = "Hubble for Chrome's answer wasn't understood";
    }
  }

  async function drive(id: string) {
    if (driving.has(id)) return;
    driving.add(id);
    try {
      const run = runs.get(id);
      const job = work.get(id);
      if (!run || !job) return;
      if (job.text === undefined) {
        // collecting-context → generating-prompt, told by the prepare step as it goes.
        let prepared: PrepareResult;
        try {
          prepared = await job.prepare({
            stage: (stage) => {
              if (!runs.get(id)?.cancelRequested) patch(id, { stage });
            },
            cancelled: () => runs.get(id)?.cancelRequested === true,
          });
        } catch (error) {
          prepared = { ok: false, error: "context-failed", detail: error instanceof Error ? error.message : undefined };
        }
        if (runs.get(id)?.cancelRequested) return fail(id, "cancelled", "", undefined, "cancelled");
        if (!prepared.ok) return fail(id, prepared.error, `hubble:${runs.get(id)?.stage ?? "collecting-context"}`, prepared.detail);
        const { prompt } = prepared;
        if (!prompt.text.trim()) return fail(id, "nothing-to-transfer", "hubble:generating-prompt");
        if (prompt.overLimit) return fail(id, "over-limit", "hubble:generating-prompt", `${prompt.text.length.toLocaleString("en")} characters, over the ${prompt.limit.toLocaleString("en")} Hubble puts into one message`);
        job.text = prompt.text;
        patch(id, { summary: { ...prompt.counts, chars: prompt.text.length } });
        log("context-transfer-prompt", { id, chars: prompt.text.length, decisions: prompt.counts.decisions, tasks: prompt.counts.tasks, quoted: prompt.counts.quoted });
      }
      if (runs.get(id)?.cancelRequested) return fail(id, "cancelled", "", undefined, "cancelled");
      patch(id, { stage: "connecting", error: undefined, detail: undefined, failedAt: undefined, cancelRefused: undefined });
      const current = runs.get(id)!;
      const answer = await deps.command(CONTEXT_TRANSFER_ACTIONS.start, { transferId: id, provider: current.provider, text: job.text }, { timeoutMs: TRANSFER_RUNNER_TIMING.startTimeoutMs, background: false });
      if (!answer.ok) {
        log("context-transfer-start-failed", { id, error: answer.error });
        return fail(id, transportErrorOf(answer.error), "hubble:connecting", transportDetailOf(answer.error, CONTEXT_TRANSFER_ACTIONS.start));
      }
      const status = readChromeTransferStatus(answer.result, id, current.provider);
      if (!status) return fail(id, "failed", "hubble:connecting", "Hubble for Chrome's answer to the start wasn't understood");
      started.add(id);
      // Cancelled while the start was on its way: Chrome hears it now.
      if (runs.get(id)?.cancelRequested) void cancelInChrome(id);
      await follow(id, status);
    } catch (error) {
      const detail = error instanceof Error ? error.message : "unknown";
      log("context-transfer-error", { id, detail });
      fail(id, "failed", `hubble:${runs.get(id)?.stage ?? "initializing"}`, `Hubble: ${detail}`);
    } finally {
      driving.delete(id);
      started.delete(id);
      notify();
    }
  }

  return {
    /** Starts a transfer; resolves its id at once (the run goes on). */
    start(input: { workspaceId: string; provider: AiProviderId; prepare: Prepare }): string {
      const id = (deps.newId ?? newContextTransferId)();
      const now = deps.now();
      runs.set(id, { id, workspaceId: input.workspaceId, provider: input.provider, stage: "initializing", submitted: false, verified: false, attempts: 1, startedAt: now, updatedAt: now, trace: [{ at: now, side: "hubble", stage: "initializing" }] });
      work.set(id, { prepare: input.prepare });
      log("context-transfer-created", { id, provider: input.provider });
      notify();
      void drive(id);
      return id;
    },

    /** Tries a failed or cancelled run again — the same run: never a second message. */
    retry(id: string): boolean {
      const run = runs.get(id);
      if (!run || driving.has(id) || !TERMINAL_TRANSFER_STAGES.has(run.stage) || run.stage === "completed") return false;
      patch(id, { stage: "initializing", attempts: run.attempts + 1, error: undefined, detail: undefined, failedAt: undefined, cancelRefused: undefined, cleared: undefined });
      log("context-transfer-retry", { id, attempt: run.attempts + 1, submitted: run.submitted });
      void drive(id);
      return true;
    },

    /** Asks the run to stop before its message is sent. */
    cancel(id: string): boolean {
      const run = runs.get(id);
      if (!run || TERMINAL_TRANSFER_STAGES.has(run.stage) || run.cancelRequested) return false;
      if (run.submitted || run.stage === "sending-message" || run.stage === "verifying-send") {
        patch(id, { cancelRefused: true });
        return false;
      }
      patch(id, { cancelRequested: true });
      log("context-transfer-cancel", { id, stage: run.stage });
      // Before Chrome has it, the run stops itself at its next step; after, Chrome is told.
      if (started.has(id)) void cancelInChrome(id);
      return true;
    },

    /** A completed run's chat, brought to the front in Chrome (the same start again: Chrome only focuses it). */
    async focus(id: string): Promise<boolean> {
      const run = runs.get(id);
      const text = work.get(id)?.text;
      if (!run || run.stage !== "completed" || !text) return false;
      const answer = await deps.command(CONTEXT_TRANSFER_ACTIONS.start, { transferId: id, provider: run.provider, text }, { timeoutMs: TRANSFER_RUNNER_TIMING.startTimeoutMs, background: false });
      const status = answer.ok ? readChromeTransferStatus(answer.result, id, run.provider) : undefined;
      return status?.stage === "completed";
    },

    /** Forgets a finished run (the screen's Dismiss). */
    dismiss(id: string) {
      const run = runs.get(id);
      if (!run || !TERMINAL_TRANSFER_STAGES.has(run.stage) || driving.has(id)) return;
      runs.delete(id);
      work.delete(id);
      notify();
    },

    get(id: string): ContextTransferRun | undefined {
      return runs.get(id);
    },

    /** The newest run for a project. */
    latest(workspaceId: string): ContextTransferRun | undefined {
      let found: ContextTransferRun | undefined;
      for (const run of runs.values()) if (run.workspaceId === workspaceId && (!found || run.startedAt >= found.startedAt)) found = run;
      return found;
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
