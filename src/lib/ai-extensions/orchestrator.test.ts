import { describe, expect, it } from "vitest";
import { createAiExtensionRunner, RUNNER_TIMING } from "./orchestrator";
import { addAiExtension, extensionContent, extensionText, findAiExtension } from "./store";
import type { HandoffCommand } from "./orchestrator";
import type { ExtensionPrompt } from "./prompt";
import type { ResourceContent } from "@/lib/resources/types";
import type { WorkspaceStore } from "@/lib/workspace/types";
import type { AiExtension } from "./types";

const PROMPT: ExtensionPrompt = { prompt: "## Context\n\nquoted\n\n**What I want to do now:** Explore", context: "## Context\n\nquoted", request: "Explore", limit: 60_000, overLimit: false, sources: [{ kind: "source", tabId: "t1" }], promptHash: "0123456789abcdef" };
const CHAT = "https://claude.ai/chat/0123456789abcdef";

type Answer = Record<string, unknown> | { error: string };

/**
 * A world with one project, a fake content store, a virtual clock and a scripted
 * Hubble for Chrome: `start` and `status` answer from the queues given (the
 * last answer repeats).
 */
function world(script: { start?: Answer[]; status?: Answer[]; failPut?: (call: number) => boolean } = {}) {
  let store: WorkspaceStore = { version: 1, currentId: "ws", workspaces: [{ id: "ws", name: "P", tabs: [], createdAt: 0, updatedAt: 0 }] };
  const contents = new Map<string, ResourceContent>();
  const calls: { action: string; args: Record<string, unknown>; background: boolean }[] = [];
  const stages: string[] = [];
  let clock = 1_000_000;
  let puts = 0;
  const reply = (queue: Answer[] | undefined, id: unknown) => {
    const next = queue && queue.length > 1 ? queue.shift()! : queue?.[0];
    if (!next) return { ok: false as const, error: "desktop-unreachable" };
    if ("error" in next && typeof next.error === "string" && Object.keys(next).length === 1) return { ok: false as const, error: next.error };
    return { ok: true as const, result: { handoffId: id, known: true, ...next } };
  };
  const command: HandoffCommand = async (action, args, options) => {
    calls.push({ action, args, background: options.background });
    return reply(action === "start_ai_handoff" ? script.start : script.status, args.handoffId);
  };
  const runner = createAiExtensionRunner({
    command,
    getStore: () => store,
    update: (change) => {
      const next = change(store);
      if (next !== store) {
        store = next;
        const stage = next.workspaces[0]!.aiExtensions?.[0]?.stage;
        if (stage && stages[stages.length - 1] !== stage) stages.push(stage);
      }
    },
    putContent: async (_ws, id, content) => {
      puts += 1;
      if (script.failPut?.(puts)) throw new Error("disk full");
      contents.set(id, content);
    },
    getContent: async (_ws, id) => contents.get(id),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      await Promise.resolve();
    },
  });
  const settled = async () => {
    for (let index = 0; index < 400; index++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const extension = store.workspaces[0]!.aiExtensions?.[0];
      if (extension && ["completed", "failed", "interrupted"].includes(extension.stage) && !runner.isRunning(extension.id)) return extension;
    }
    throw new Error(`never settled: ${JSON.stringify(store.workspaces[0]!.aiExtensions?.[0])}`);
  };
  return {
    runner,
    calls,
    stages,
    contents,
    get store() {
      return store;
    },
    set store(next: WorkspaceStore) {
      store = next;
    },
    settled,
    create: () => runner.create({ workspaceId: "ws", parent: { ref: { kind: "source", tabId: "t1" }, identity: "chatgpt:chat:x", title: "Parent" }, provider: "claude", instruction: "Explore", focus: { kind: "conversation" }, prompt: PROMPT }),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("a run, from preparing to completed", () => {
  it("writes the extension and its prompt first, follows Chrome, and completes only once the reply is on the device", async () => {
    const w = world({
      start: [{ stage: "starting" }],
      status: [
        { stage: "opening-provider" },
        { stage: "inserting" },
        { stage: "waiting-for-reply", submitted: true, chatUrl: CHAT },
        { stage: "generating", submitted: true, chatUrl: CHAT, progressChars: 40 },
        { stage: "done", submitted: true, chatUrl: CHAT, chatTitle: "Architecture", reply: { text: "Use a modular monolith." } },
      ],
    });
    const created = await w.create();
    expect(created.ok).toBe(true);
    const done = await w.settled();
    expect(done).toMatchObject({ stage: "completed", submitted: true, chatUrl: CHAT, chatTitle: "Architecture", responseChars: 23, attempts: 1 });
    expect(w.stages).toEqual(["preparing", "connecting", "transferring", "executing", "retrieving", "processing", "saving", "completed"]);
    expect(extensionText(w.contents.get(done.id))).toEqual({ context: PROMPT.context, prompt: PROMPT.prompt, response: "Use a modular monolith." });
    expect(w.calls[0]).toMatchObject({ action: "start_ai_handoff", args: { handoffId: done.id, provider: "claude", text: PROMPT.prompt }, background: false });
    expect(w.calls[0]!.args.resumeUrl).toBeUndefined();
    expect(w.calls.slice(1).every((call) => call.action === "get_ai_handoff" && call.background)).toBe(true);
  });

  it("never completes when the reply couldn't be written, and a retry only reads the reply again", async () => {
    const w = world({ start: [{ stage: "starting" }], status: [{ stage: "done", submitted: true, chatUrl: CHAT, reply: { text: "Reply" } }], failPut: (call) => call === 2 });
    await w.create();
    const failed = await w.settled();
    expect(failed).toMatchObject({ stage: "failed", error: "save-failed", submitted: true });
    expect(failed.responseHash).toBeUndefined();
    expect(w.runner.retry("ws", failed.id)).toBe(true);
    const retried = await w.settled();
    expect(retried).toMatchObject({ stage: "completed", attempts: 2 });
    const second = w.calls.filter((call) => call.action === "start_ai_handoff")[1]!;
    expect(second.args).toMatchObject({ handoffId: failed.id, resumeUrl: CHAT });
    expect(w.store.workspaces[0]!.aiExtensions).toHaveLength(1);
  });
});

describe("what goes wrong", () => {
  it("says why Chrome stopped, and a retry before sending is the same extension with the same id", async () => {
    const w = world({ start: [{ stage: "starting" }], status: [{ stage: "failed", error: "sign-in-required" }] });
    await w.create();
    const failed = await w.settled();
    expect(failed).toMatchObject({ stage: "failed", error: "sign-in-required" });
    expect(failed.submitted).toBeUndefined();
    w.runner.retry("ws", failed.id);
    await w.settled();
    const starts = w.calls.filter((call) => call.action === "start_ai_handoff");
    expect(starts).toHaveLength(2);
    expect(starts[1]!.args.handoffId).toBe(failed.id);
    expect(starts[1]!.args.resumeUrl).toBeUndefined();
    expect(findAiExtension(w.store, "ws", failed.id)?.attempts).toBe(2);
  });

  it("an extension too old to know the command, or none at all", async () => {
    const old = world({ start: [{ error: 'Unknown or disallowed browser action "start_ai_handoff".' }] });
    await old.create();
    expect(await old.settled()).toMatchObject({ stage: "failed", error: "extension-outdated" });
    const none = world({ start: [{ error: "desktop-unreachable" }] });
    await none.create();
    expect(await none.settled()).toMatchObject({ stage: "failed", error: "extension-unavailable" });
  });

  it("a Chrome that stops answering mid-run is said to be cut off", async () => {
    const w = world({ start: [{ stage: "starting" }], status: [{ stage: "generating", submitted: true, chatUrl: CHAT }, { error: "desktop-unreachable" }] });
    await w.create();
    const cut = await w.settled();
    expect(cut).toMatchObject({ stage: "interrupted", error: "extension-unavailable", submitted: true });
    expect(w.calls.length).toBeGreaterThan(RUNNER_TIMING.quietMs / RUNNER_TIMING.pollMs - 5);
  });

  it("a reply Chrome hands over twice is kept once", async () => {
    const w = world({ start: [{ stage: "done", submitted: true, reply: { text: "Same" } }], status: [{ stage: "done", submitted: true, reply: { text: "Same" } }] });
    await w.create();
    const done = await w.settled();
    expect(done.stage).toBe("completed");
    expect(w.runner.retry("ws", done.id)).toBe(false);
  });
});

describe("after Hubble restarts", () => {
  function leftRunning(overrides: Partial<AiExtension>): AiExtension {
    return {
      id: "aix_0123456789abcdef01234567",
      parent: { ref: { kind: "source", tabId: "t1" }, identity: "chatgpt:chat:x", title: "Parent" },
      provider: "gemini",
      instruction: "",
      focus: { kind: "conversation" },
      sources: [{ kind: "source", tabId: "t1" }],
      stage: "executing",
      createdAt: 1,
      updatedAt: 1,
      attempts: 1,
      contextChars: 1,
      promptChars: 1,
      promptHash: "0123456789abcdef",
      ...overrides,
    };
  }

  it("reads the reply of a run that was sent, without waking Chrome and without sending again", async () => {
    const w = world({ start: [{ stage: "waiting-for-reply", submitted: true }], status: [{ stage: "done", submitted: true, reply: { text: "Back" } }] });
    const extension = leftRunning({ submitted: true, chatUrl: "https://gemini.google.com/app/abcdef123456" });
    w.store = addAiExtension(w.store, "ws", extension, 1);
    w.contents.set(extension.id, extensionContent({ context: "c", prompt: "p" }, 1));
    w.runner.resume();
    expect(await w.settled()).toMatchObject({ stage: "completed" });
    expect(w.calls[0]).toMatchObject({ action: "start_ai_handoff", background: true, args: { resumeUrl: "https://gemini.google.com/app/abcdef123456" } });
  });

  it("leaves a run that may have been mid-send to the person, interrupted", async () => {
    const w = world({ status: [{ known: false }] });
    const extension = leftRunning({ stage: "transferring" });
    w.store = addAiExtension(w.store, "ws", extension, 1);
    w.runner.resume();
    expect(await w.settled()).toMatchObject({ stage: "interrupted", error: "interrupted" });
    expect(w.calls.map((call) => call.action)).toEqual(["get_ai_handoff"]);
  });
});

describe("diagnostics: every failure says where", () => {
  it("Chrome's failure keeps Chrome's step and trace beside Hubble's own", async () => {
    const trace = [
      { at: 1_000_100, stage: "starting" },
      { at: 1_000_200, stage: "inserting" },
      { at: 1_000_300, stage: "failed", error: "not-inserted" },
    ];
    const w = world({ start: [{ stage: "starting" }], status: [{ stage: "failed", error: "not-inserted", failedStage: "inserting", detail: "insert: editor refused", trace }] });
    await w.create();
    const extension = await w.settled();
    expect(extension).toMatchObject({ stage: "failed", error: "not-submitted", failedAt: "chrome:inserting", detail: "insert: editor refused" });
    const sides = extension.trace!.map((entry) => `${entry.side}:${entry.stage}`);
    expect(sides).toEqual(expect.arrayContaining(["hubble:preparing", "hubble:connecting", "chrome:starting", "chrome:inserting", "chrome:failed", "hubble:failed"]));
    expect(extension.trace!.map((entry) => entry.at)).toEqual([...extension.trace!.map((entry) => entry.at)].sort((a, b) => a - b));
  });

  it("a start Chrome never collected fails at Hubble's hand-over, with the link's own reason", async () => {
    const w = world({ start: [{ error: "extension-unreachable" }] });
    await w.create();
    const extension = await w.settled();
    expect(extension).toMatchObject({ stage: "failed", error: "extension-unavailable", failedAt: "hubble:connecting" });
    expect(extension.detail).toMatch(/never collected/);
  });

  it("an unexpected error is never left as a bare 'failed': it carries Chrome's code and step", async () => {
    const w = world({ start: [{ stage: "starting" }], status: [{ stage: "failed", error: "weird-thing", failedStage: "waiting-for-provider" }] });
    await w.create();
    const extension = await w.settled();
    expect(extension).toMatchObject({ error: "failed", failedAt: "chrome:waiting-for-provider", detail: "Chrome said: weird-thing" });
  });
});
