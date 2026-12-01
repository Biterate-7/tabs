import { cleanBody } from "@/lib/conversations/clean";
import { HANDOFF_ACTIONS, handoffErrorOf, readHandoffStatus, replyHash, stageOfHandoff, transportDetailOf, transportErrorOf } from "./handoff";
import { addAiExtension, extensionContent, extensionText, findAiExtension, isTerminal, newAiExtensionId, removeAiExtensions, updateAiExtension } from "./store";
import { AI_EXTENSION_LIMITS } from "./types";
import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { AiProviderId } from "@/lib/providers/registry";
import type { ResourceContent } from "@/lib/resources/types";
import type { WorkspaceStore } from "@/lib/workspace/types";
import type { HandoffReply, HandoffStage, HandoffStatus } from "./handoff";
import type { AiExtensionPatch } from "./store";
import type { AiExtension, AiExtensionError, AiExtensionFocus, AiExtensionStage, AiExtensionTraceEntry } from "./types";
import type { ExtensionPrompt } from "./prompt";

/**
 * Runs AI Extensions, in Hubble Desktop: one per "Use in AI" from a saved
 * conversation, from preparing to completed.
 *
 *   preparing     the record and its text (context + prompt) written first,
 *                 so whatever happens next, the extension and what it sent exist
 *   connecting    start_ai_handoff to Hubble for Chrome (handoff.ts)
 *   transferring  …which opens the app, types the prompt and sends it
 *   executing     the app writes its reply; Hubble asks where it is
 *   retrieving    Chrome read the finished reply and handed it over
 *   processing    the reply re-read and bounded here
 *   saving        written to this device's content store
 *   completed     only then. Analysis (lib/conversations/intelligence) picks
 *                 the child record up on its own, like any saved conversation
 *
 * A failed or interrupted run is tried again as the same extension (its id is
 * the handoff's): a prompt Chrome said it sent is never sent again — only its
 * reply is read. Runs left unfinished when Hubble closed are picked up on the
 * next start (`resume`).
 *
 * The person's store is only ever changed through `deps.update`, against the
 * latest committed store; nothing here holds a copy of it.
 */

export type HandoffCommand = (
  action: (typeof HANDOFF_ACTIONS)[keyof typeof HANDOFF_ACTIONS],
  args: Record<string, unknown>,
  options: { timeoutMs: number; background: boolean }
) => Promise<{ ok: true; result: unknown } | { ok: false; error: string }>;

export type RunnerDeps = {
  command: HandoffCommand;
  getStore: () => WorkspaceStore | null;
  /** Commits `change(latest store)`. */
  update: (change: (store: WorkspaceStore) => WorkspaceStore) => void;
  putContent: (workspaceId: string, id: string, content: ResourceContent) => Promise<unknown>;
  getContent: (workspaceId: string, id: string) => Promise<ResourceContent | undefined>;
  deleteContent?: (workspaceId: string, id: string) => Promise<unknown>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log?: (event: string, data: Record<string, unknown>) => void;
};

export const RUNNER_TIMING = {
  /** Between two "where is it?" questions. */
  pollMs: 1500,
  startTimeoutMs: 20000,
  pollTimeoutMs: 15000,
  /** No answer from Chrome this long: the run is said to be cut off (a retry picks it up). */
  quietMs: 3 * 60 * 1000,
  /** On start-up, how long Hubble waits for a Chrome that hasn't come by yet before calling a run interrupted. */
  resumeTimeoutMs: 65000,
} as const;

/** What the screen shows of a run beyond its stored stage: Chrome's own step and the reply's length so far. */
export type LiveRun = { stage: AiExtensionStage; handoff?: HandoffStage; progressChars?: number };

export type CreateInput = {
  workspaceId: string;
  parent: { ref: KnowledgeItemRef; identity: string; title: string };
  provider: AiProviderId;
  instruction: string;
  focus: AiExtensionFocus;
  prompt: ExtensionPrompt;
};

export type AiExtensionRunner = ReturnType<typeof createAiExtensionRunner>;

export function createAiExtensionRunner(deps: RunnerDeps) {
  const running = new Set<string>();
  const live = new Map<string, LiveRun>();
  const listeners = new Set<() => void>();
  const log = deps.log ?? (() => {});

  const notify = () => {
    for (const listener of listeners) listener();
  };
  const current = (workspaceId: string, id: string) => findAiExtension(deps.getStore(), workspaceId, id);

  /** The record's trace with these entries added (both sides together, in time order, bounded). */
  function traced(workspaceId: string, id: string, entries: AiExtensionTraceEntry[], chrome?: HandoffStatus["trace"]): AiExtensionTraceEntry[] | undefined {
    const existing = current(workspaceId, id)?.trace ?? [];
    // Chrome sends its whole trace each time: it replaces the Chrome entries kept so far.
    const kept = chrome ? existing.filter((entry) => entry.side === "hubble") : existing;
    const fromChrome = (chrome ?? []).map((entry) => ({ at: entry.at, side: "chrome" as const, stage: entry.stage, ...(entry.error ? { error: entry.error } : {}) }));
    if (entries.length === 0 && fromChrome.length === 0) return undefined;
    return [...kept, ...fromChrome, ...entries].sort((a, b) => a.at - b.at).slice(-AI_EXTENSION_LIMITS.trace);
  }

  function patch(workspaceId: string, id: string, change: AiExtensionPatch, chromeTrace?: HandoffStatus["trace"]) {
    const before = current(workspaceId, id);
    const stage = change.stage;
    const step: AiExtensionTraceEntry[] = stage && stage !== before?.stage ? [{ at: deps.now(), side: "hubble", stage, ...(change.error ? { error: change.error } : {}) }] : [];
    const trace = traced(workspaceId, id, step, chromeTrace);
    deps.update((store) => updateAiExtension(store, workspaceId, id, trace ? { ...change, trace } : change, deps.now()));
    if (stage) {
      live.set(id, { ...live.get(id), stage });
      if (step.length > 0) log("ai-extension-stage", { id, stage, ...(change.error ? { error: change.error } : {}) });
    }
    notify();
  }

  /**
   * Ends a run as failed (or interrupted), saying where: `failedAt` given, else Chrome's step when Hubble last heard
   * one, else Hubble's own stage.
   */
  function fail(workspaceId: string, id: string, error: AiExtensionError, detail?: string, stage: AiExtensionStage = "failed", failedAt?: string, chromeTrace?: HandoffStatus["trace"]) {
    const was = live.get(id);
    const where = failedAt ?? (was?.handoff && was.handoff !== "failed" && was.handoff !== "done" ? `chrome:${was.handoff}` : `hubble:${was?.stage ?? current(workspaceId, id)?.stage ?? "preparing"}`);
    patch(workspaceId, id, { stage, error, failedAt: where, ...(detail ? { detail: detail.slice(0, AI_EXTENSION_LIMITS.detail) } : { detail: undefined }) }, chromeTrace);
    live.delete(id);
    log("ai-extension-failed", { id, error, failedAt: where, ...(detail ? { detail: detail.slice(0, AI_EXTENSION_LIMITS.detail) } : {}) });
    notify();
  }

  /** The reply in: re-read, bounded, written to this device — and only then completed. */
  async function finish(workspaceId: string, id: string, reply: HandoffReply, status: HandoffStatus) {
    patch(workspaceId, id, { stage: "processing" });
    const text = cleanBody(reply.text, AI_EXTENSION_LIMITS.responseChars);
    if (!text) return fail(workspaceId, id, "reply-unreadable", "The reply Chrome handed over was empty once cleaned", "failed", "hubble:processing");
    const hash = replyHash(text);
    const extension = current(workspaceId, id);
    if (!extension) return;
    if (extension.stage === "completed" && extension.responseHash === hash) return; // The same reply, delivered twice.
    patch(workspaceId, id, { stage: "saving" });
    try {
      const saved = extensionText(await deps.getContent(workspaceId, id));
      if (!saved) throw new Error("prompt missing");
      await deps.putContent(workspaceId, id, extensionContent({ ...saved, response: text }, deps.now()));
      const back = extensionText(await deps.getContent(workspaceId, id));
      if (back?.response === undefined || replyHash(back.response) !== hash) throw new Error("not kept");
    } catch (error) {
      return fail(workspaceId, id, "save-failed", error instanceof Error ? error.message : undefined, "failed", "hubble:saving");
    }
    patch(workspaceId, id, {
      stage: "completed",
      completedAt: deps.now(),
      responseChars: text.length,
      responseHash: hash,
      submitted: true,
      ...(status.chatUrl ? { chatUrl: status.chatUrl } : {}),
      ...(status.chatTitle ? { chatTitle: status.chatTitle } : {}),
      partial: reply.partial ? true : undefined,
      truncated: reply.truncated || text.length < reply.text.trim().length ? true : undefined,
    });
    live.delete(id);
    log("ai-extension-completed", { id, chars: text.length });
    notify();
  }

  /** Takes one answer from Chrome into the record. Resolves true when the run is over. */
  async function take(workspaceId: string, id: string, status: HandoffStatus): Promise<boolean> {
    const extension = current(workspaceId, id);
    if (!extension) return true; // Its conversation was deleted meanwhile: nothing to keep it for.
    const change: AiExtensionPatch = {};
    if (status.submitted && !extension.submitted) {
      change.submitted = true;
      change.submittedAt = deps.now();
    }
    if (status.chatUrl && status.chatUrl !== extension.chatUrl) change.chatUrl = status.chatUrl;
    // Chrome's own trace, kept only when it says something new (it grows with each step).
    const chromeTrace = status.trace && status.trace.length !== (extension.trace ?? []).filter((entry) => entry.side === "chrome").length ? status.trace : undefined;
    if (status.stage !== live.get(id)?.handoff) log("ai-extension-chrome", { id, chrome: status.stage, ...(status.error ? { error: status.error } : {}) });
    if (status.stage === "failed") {
      if (Object.keys(change).length > 0) patch(workspaceId, id, change);
      if (!status.known) {
        fail(workspaceId, id, "interrupted", "Hubble for Chrome has no record of this run (Chrome restarted or the run was cleared)", "failed", "chrome:unknown-handoff");
        return true;
      }
      const said =
        status.detail ??
        (status.error === "permission-timeout"
          ? "Nobody answered Chrome's permission window within 2 minutes — it may be behind another window"
          : handoffErrorOf(status.error) === "failed" && status.error
            ? `Chrome said: ${status.error}`
            : undefined);
      fail(workspaceId, id, handoffErrorOf(status.error), said, "failed", `chrome:${status.failedStage ?? live.get(id)?.handoff ?? "starting"}`, status.trace);
      return true;
    }
    if (status.stage === "done" && status.reply) {
      if (Object.keys(change).length > 0 || chromeTrace) patch(workspaceId, id, change, chromeTrace);
      live.set(id, { stage: "retrieving", handoff: "done", ...(status.reply ? { progressChars: status.reply.text.length } : {}) });
      patch(workspaceId, id, { stage: "retrieving" });
      await finish(workspaceId, id, status.reply, status);
      return true;
    }
    const stage = stageOfHandoff(status.stage);
    if (stage !== extension.stage) change.stage = stage;
    if (Object.keys(change).length > 0 || chromeTrace) patch(workspaceId, id, change, chromeTrace);
    live.set(id, { stage, handoff: status.stage, ...(status.progressChars !== undefined ? { progressChars: status.progressChars } : {}) });
    notify();
    return false;
  }

  /** Follows a run Chrome has, until it is over or Chrome stops answering. */
  async function follow(workspaceId: string, id: string, provider: AiProviderId, first?: HandoffStatus) {
    let status = first;
    let lastHeard = deps.now();
    let lastProblem: string | undefined;
    let lastError: string | undefined;
    for (;;) {
      if (status) {
        if (await take(workspaceId, id, status)) return;
        lastHeard = deps.now();
        lastProblem = undefined;
        lastError = undefined;
      } else if (deps.now() - lastHeard > RUNNER_TIMING.quietMs) {
        const minutes = Math.round(RUNNER_TIMING.quietMs / 60000);
        return fail(workspaceId, id, "extension-unavailable", `Hubble for Chrome stopped answering for ${minutes} min${lastProblem ? ` — ${lastProblem}` : ""}`, "interrupted");
      }
      await deps.sleep(RUNNER_TIMING.pollMs);
      const answer = await deps.command(HANDOFF_ACTIONS.status, { handoffId: id }, { timeoutMs: RUNNER_TIMING.pollTimeoutMs, background: true });
      if (!answer.ok) {
        if (transportErrorOf(answer.error) === "extension-outdated") return fail(workspaceId, id, "extension-outdated", transportDetailOf(answer.error, HANDOFF_ACTIONS.status));
        if (answer.error !== lastError) log("ai-extension-poll-failed", { id, error: answer.error });
        lastError = answer.error;
        lastProblem = transportDetailOf(answer.error, HANDOFF_ACTIONS.status);
        status = undefined;
        continue;
      }
      status = readHandoffStatus(answer.result, id, provider);
      if (!status) {
        log("ai-extension-unreadable-answer", { id });
        lastProblem = "Hubble for Chrome's answer wasn't understood";
      }
    }
  }

  /** One run: hand the prompt over (or, once sent, only ask for the reply) and follow it. */
  async function drive(workspaceId: string, id: string, options: { background?: boolean } = {}) {
    if (running.has(id)) return;
    running.add(id);
    try {
      const extension = current(workspaceId, id);
      if (!extension) return;
      const text = extensionText(await deps.getContent(workspaceId, id).catch(() => undefined));
      if (!text) return fail(workspaceId, id, "failed", "Its prompt is no longer on this device", "failed", "hubble:preparing");
      patch(workspaceId, id, { stage: "connecting" });
      // A prompt Chrome said it sent is only read again, in its chat — never sent twice.
      const resumeUrl = extension.submitted && extension.chatUrl ? { resumeUrl: extension.chatUrl } : {};
      log("ai-extension-start", { id, provider: extension.provider, chars: text.prompt.length, resumed: Boolean(resumeUrl.resumeUrl), attempt: extension.attempts });
      const answer = await deps.command(
        HANDOFF_ACTIONS.start,
        { handoffId: id, provider: extension.provider, text: text.prompt, ...resumeUrl },
        { timeoutMs: options.background ? RUNNER_TIMING.resumeTimeoutMs : RUNNER_TIMING.startTimeoutMs, background: options.background === true }
      );
      if (!answer.ok) {
        log("ai-extension-start-failed", { id, error: answer.error });
        return fail(workspaceId, id, transportErrorOf(answer.error), transportDetailOf(answer.error, HANDOFF_ACTIONS.start), options.background ? "interrupted" : "failed", "hubble:connecting");
      }
      const status = readHandoffStatus(answer.result, id, extension.provider);
      if (!status) return fail(workspaceId, id, "failed", "Hubble for Chrome's answer to the start wasn't understood", "failed", "hubble:connecting");
      log("ai-extension-received", { id, chrome: status.stage });
      await follow(workspaceId, id, extension.provider, status);
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 200) : "unknown";
      log("ai-extension-error", { id, detail });
      fail(workspaceId, id, "failed", `Hubble: ${detail}`);
    } finally {
      running.delete(id);
      notify();
    }
  }

  return {
    /**
     * Creates the extension (record, then its text) and starts it. Resolves
     * with its id once it exists on this device; the run goes on after.
     */
    async create(input: CreateInput): Promise<{ ok: true; id: string } | { ok: false; error: AiExtensionError }> {
      const id = newAiExtensionId();
      const now = deps.now();
      const extension: AiExtension = {
        id,
        parent: input.parent,
        provider: input.provider,
        instruction: input.instruction.trim().slice(0, AI_EXTENSION_LIMITS.instruction),
        focus: input.focus,
        sources: input.prompt.sources.slice(0, AI_EXTENSION_LIMITS.sources),
        stage: "preparing",
        createdAt: now,
        updatedAt: now,
        attempts: 1,
        contextChars: input.prompt.context.length,
        promptChars: input.prompt.prompt.length,
        promptHash: input.prompt.promptHash,
        trace: [{ at: now, side: "hubble", stage: "preparing" }],
      };
      log("ai-extension-created", { id, provider: input.provider, chars: input.prompt.prompt.length });
      let added = false;
      deps.update((store) => {
        const next = addAiExtension(store, input.workspaceId, extension, now);
        added = next !== store;
        return next;
      });
      if (!added) return { ok: false, error: "save-failed" };
      live.set(id, { stage: "preparing" });
      notify();
      try {
        await deps.putContent(input.workspaceId, id, extensionContent({ context: input.prompt.context, prompt: input.prompt.prompt }, now));
      } catch (error) {
        fail(input.workspaceId, id, "save-failed", `The prompt couldn't be written on this device${error instanceof Error ? `: ${error.message}` : ""}`, "failed", "hubble:preparing");
        return { ok: true, id };
      }
      void drive(input.workspaceId, id);
      return { ok: true, id };
    },

    /** Tries a failed or interrupted extension again — the same one. */
    retry(workspaceId: string, id: string): boolean {
      const extension = current(workspaceId, id);
      if (!extension || running.has(id) || !isTerminal(extension) || extension.stage === "completed") return false;
      patch(workspaceId, id, { stage: "connecting", attempts: extension.attempts + 1 });
      void drive(workspaceId, id);
      return true;
    },

    /**
     * Picks up the runs left unfinished when Hubble last closed. Each is asked
     * about without waking Chrome; one Chrome no longer knows and that was
     * never sent is interrupted (the person retries it), one that was sent is
     * read again.
     */
    resume() {
      const store = deps.getStore();
      for (const workspace of store?.workspaces ?? []) {
        for (const extension of workspace.aiExtensions ?? []) {
          if (isTerminal(extension) || running.has(extension.id)) continue;
          if (extension.stage === "preparing" || !extension.submitted) {
            // It may have been mid-way through sending: rather than risk a second send, the person decides.
            void (async () => {
              running.add(extension.id);
              try {
                const answer = await deps.command(HANDOFF_ACTIONS.status, { handoffId: extension.id }, { timeoutMs: RUNNER_TIMING.resumeTimeoutMs, background: true });
                const status = answer.ok ? readHandoffStatus(answer.result, extension.id, extension.provider) : undefined;
                if (status?.known && extension.stage !== "preparing") await follow(workspace.id, extension.id, extension.provider, status);
                else
                  fail(
                    workspace.id,
                    extension.id,
                    "interrupted",
                    answer.ok ? "Hubble closed before Chrome said the prompt was sent, so it wasn't sent again" : `Hubble closed mid-run, and on restart: ${transportDetailOf(answer.error, HANDOFF_ACTIONS.status)}`,
                    "interrupted",
                    `hubble:${extension.stage}`
                  );
              } finally {
                running.delete(extension.id);
                notify();
              }
            })();
            continue;
          }
          void drive(workspace.id, extension.id, { background: true });
        }
      }
    },

    /** Removes a finished extension and its text. A running one is left alone (it would write itself back). */
    async remove(workspaceId: string, id: string): Promise<boolean> {
      const extension = current(workspaceId, id);
      if (!extension || running.has(id)) return false;
      deps.update((store) => removeAiExtensions(store, workspaceId, [id], deps.now()));
      live.delete(id);
      notify();
      await deps.deleteContent?.(workspaceId, id).catch(() => undefined);
      return true;
    },

    live(id: string): LiveRun | undefined {
      return live.get(id);
    },

    isRunning(id: string): boolean {
      return running.has(id);
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
