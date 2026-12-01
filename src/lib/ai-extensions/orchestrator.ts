import { cleanBody } from "@/lib/conversations/clean";
import { HANDOFF_ACTIONS, handoffErrorOf, readHandoffStatus, replyHash, stageOfHandoff, transportErrorOf } from "./handoff";
import { addAiExtension, extensionContent, extensionText, findAiExtension, isTerminal, newAiExtensionId, removeAiExtensions, updateAiExtension } from "./store";
import { AI_EXTENSION_LIMITS } from "./types";
import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { AiProviderId } from "@/lib/providers/registry";
import type { ResourceContent } from "@/lib/resources/types";
import type { WorkspaceStore } from "@/lib/workspace/types";
import type { HandoffReply, HandoffStage, HandoffStatus } from "./handoff";
import type { AiExtensionPatch } from "./store";
import type { AiExtension, AiExtensionError, AiExtensionFocus, AiExtensionStage } from "./types";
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

  function patch(workspaceId: string, id: string, change: AiExtensionPatch) {
    deps.update((store) => updateAiExtension(store, workspaceId, id, change, deps.now()));
    const stage = change.stage;
    if (stage) live.set(id, { ...live.get(id), stage });
    notify();
  }

  function fail(workspaceId: string, id: string, error: AiExtensionError, detail?: string, stage: AiExtensionStage = "failed") {
    patch(workspaceId, id, { stage, error, ...(detail ? { detail: detail.slice(0, AI_EXTENSION_LIMITS.detail) } : { detail: undefined }) });
    live.delete(id);
    log("ai-extension-failed", { error });
    notify();
  }

  /** The reply in: re-read, bounded, written to this device — and only then completed. */
  async function finish(workspaceId: string, id: string, reply: HandoffReply, status: HandoffStatus) {
    patch(workspaceId, id, { stage: "processing" });
    const text = cleanBody(reply.text, AI_EXTENSION_LIMITS.responseChars);
    if (!text) return fail(workspaceId, id, "reply-unreadable");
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
    } catch {
      return fail(workspaceId, id, "save-failed");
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
    log("ai-extension-completed", { chars: text.length });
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
    if (status.stage === "failed") {
      if (Object.keys(change).length > 0) patch(workspaceId, id, change);
      fail(workspaceId, id, status.known ? handoffErrorOf(status.error) : "interrupted", status.detail);
      return true;
    }
    if (status.stage === "done" && status.reply) {
      if (Object.keys(change).length > 0) patch(workspaceId, id, change);
      live.set(id, { stage: "retrieving", handoff: "done", ...(status.reply ? { progressChars: status.reply.text.length } : {}) });
      patch(workspaceId, id, { stage: "retrieving" });
      await finish(workspaceId, id, status.reply, status);
      return true;
    }
    const stage = stageOfHandoff(status.stage);
    if (stage !== extension.stage) change.stage = stage;
    if (Object.keys(change).length > 0) patch(workspaceId, id, change);
    live.set(id, { stage, handoff: status.stage, ...(status.progressChars !== undefined ? { progressChars: status.progressChars } : {}) });
    notify();
    return false;
  }

  /** Follows a run Chrome has, until it is over or Chrome stops answering. */
  async function follow(workspaceId: string, id: string, provider: AiProviderId, first?: HandoffStatus) {
    let status = first;
    let lastHeard = deps.now();
    for (;;) {
      if (status) {
        if (await take(workspaceId, id, status)) return;
        lastHeard = deps.now();
      } else if (deps.now() - lastHeard > RUNNER_TIMING.quietMs) {
        return fail(workspaceId, id, "extension-unavailable", "Chrome stopped answering", "interrupted");
      }
      await deps.sleep(RUNNER_TIMING.pollMs);
      const answer = await deps.command(HANDOFF_ACTIONS.status, { handoffId: id }, { timeoutMs: RUNNER_TIMING.pollTimeoutMs, background: true });
      if (!answer.ok) {
        if (transportErrorOf(answer.error) === "extension-outdated") return fail(workspaceId, id, "extension-outdated");
        status = undefined;
        continue;
      }
      status = readHandoffStatus(answer.result, id, provider);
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
      if (!text) return fail(workspaceId, id, "failed", "Its prompt is no longer on this device");
      patch(workspaceId, id, { stage: "connecting" });
      // A prompt Chrome said it sent is only read again, in its chat — never sent twice.
      const resumeUrl = extension.submitted && extension.chatUrl ? { resumeUrl: extension.chatUrl } : {};
      const answer = await deps.command(
        HANDOFF_ACTIONS.start,
        { handoffId: id, provider: extension.provider, text: text.prompt, ...resumeUrl },
        { timeoutMs: options.background ? RUNNER_TIMING.resumeTimeoutMs : RUNNER_TIMING.startTimeoutMs, background: options.background === true }
      );
      if (!answer.ok) return fail(workspaceId, id, transportErrorOf(answer.error), undefined, options.background ? "interrupted" : "failed");
      const status = readHandoffStatus(answer.result, id, extension.provider);
      if (!status) return fail(workspaceId, id, "failed", "Hubble for Chrome's answer wasn't understood");
      await follow(workspaceId, id, extension.provider, status);
    } catch (error) {
      log("ai-extension-error", { detail: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
      fail(workspaceId, id, "failed");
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
      };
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
      } catch {
        fail(input.workspaceId, id, "save-failed");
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
                else fail(workspace.id, extension.id, "interrupted", undefined, "interrupted");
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
