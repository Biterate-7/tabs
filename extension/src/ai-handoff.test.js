import { describe, expect, it } from "vitest";
import { HANDOFF_KEY, HANDOFF_TIMING, createHandoffRunner, replyAfterPrompt } from "./ai-handoff.js";

const ID = "aix_0123456789abcdef01234567";
const PROMPT = "## Context from my Hubble project: Startup\n\nQuoted conversation about invoicing.\n\n**What I want to do now:** Explore the technical architecture";
const CHAT = "https://claude.ai/chat/0123abcd-4567-89ab-cdef-0123456789ab";

/**
 * A fake Chrome: one tab, a transfer that sends (or not), a page whose reads are
 * scripted, a virtual clock. `reads` and `signals` are queues; the last entry repeats.
 */
function world({ transfer = { ok: true, state: "submitted", tabId: 7 }, reads = [], signals = [{ ok: true, responding: false }], tab = { id: 7, url: CHAT, status: "complete" } } = {}) {
  const state = { store: {}, transfers: 0, steps: [], created: [], clock: 1_000_000, tab: { ...tab }, logs: [] };
  const next = (queue) => (queue.length > 1 ? queue.shift() : queue[0]);
  const deps = {
    transfers: {
      run: async (request, { report }) => {
        state.transfers += 1;
        state.lastTransfer = request;
        report("opening-provider");
        report("inserting");
        report("submitting");
        return typeof transfer === "function" ? transfer(state) : { opId: request.opId, ...transfer };
      },
    },
    step: async (tabId, name) => {
      state.steps.push(name);
      if (name === "signals") return next(signals);
      if (name === "submit") return state.submitAnswer ?? { ok: true };
      return { ok: false, reason: "unsupported" };
    },
    read: async () => {
      const read = next(reads);
      return typeof read === "function" ? read(state) : read;
    },
    tabs: {
      get: async (id) => {
        if (!state.tab || state.tab.id !== id) throw new Error("No tab with id");
        return { ...state.tab };
      },
      query: async () => (state.tab ? [{ ...state.tab }] : []),
      create: async (props) => {
        state.created.push(props);
        state.tab = { id: 9, url: props.url, status: "complete" };
        return { ...state.tab };
      },
      update: async () => ({}),
    },
    windows: { update: async () => ({}) },
    waitForTab: async () => "complete",
    store: {
      get: async (key) => state.store[key],
      set: async (key, value) => {
        state.store[key] = JSON.parse(JSON.stringify(value));
      },
    },
    now: () => state.clock,
    sleep: async (ms) => {
      state.clock += ms;
      await Promise.resolve();
    },
    log: (stage, fields) => state.logs.push([stage, fields]),
    keepAlive: () => () => {},
  };
  const runner = createHandoffRunner(deps);
  const settle = async () => {
    for (let index = 0; index < 2000; index++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!runner.isActive(ID)) return runner.status({ handoffId: ID });
    }
    throw new Error("never settled");
  };
  return { state, runner, settle, start: (extra = {}) => runner.start({ handoffId: ID, provider: "claude", text: PROMPT, ...extra }) };
}

const read = (reply, extra = {}) => ({ ok: true, provider: "claude", url: CHAT, title: "Architecture", turns: [{ role: "user", text: PROMPT }, ...(reply === undefined ? [] : [{ role: "assistant", text: reply }])], truncated: false, strategy: "rows", ...extra });

describe("finding the reply", () => {
  it("is every reply after Hubble's own prompt, and nothing when the prompt isn't there", () => {
    const turns = [
      { role: "user", text: "Something earlier" },
      { role: "assistant", text: "Earlier answer" },
      { role: "user", text: PROMPT.replace(/\n/g, " ") },
      { role: "assistant", text: "Part one" },
      { role: "assistant", text: "Part two" },
    ];
    expect(replyAfterPrompt(turns, PROMPT)).toBe("Part one\n\nPart two");
    expect(replyAfterPrompt(turns.slice(0, 2), PROMPT)).toBeUndefined();
    expect(replyAfterPrompt(turns.slice(0, 3), PROMPT)).toBe("");
  });
});

describe("a run", () => {
  it("sends once, waits while the app writes, and hands the finished reply back", async () => {
    const w = world({ reads: [read(undefined), read("Use a mod", { responding: true }), read("Use a modular monolith."), read("Use a modular monolith.")], signals: [{ ok: true, responding: true }, { ok: true, responding: true }, { ok: true, responding: false }] });
    const first = await w.start();
    expect(first).toMatchObject({ handoffId: ID, known: true, submitted: false });
    const done = await w.settle();
    expect(done).toMatchObject({ known: true, stage: "done", submitted: true, chatUrl: CHAT, chatTitle: "Architecture", reply: { text: "Use a modular monolith.", partial: false, truncated: false } });
    expect(w.state.lastTransfer).toMatchObject({ opId: ID, provider: "claude", mode: "send", text: PROMPT, files: [] });
    // Asked again: the same answer, never a second send.
    expect(await w.start()).toMatchObject({ stage: "done" });
    expect(w.state.transfers).toBe(1);
    // Nothing kept of the prompt once it is over; logs carry counts only.
    expect(w.state.store[HANDOFF_KEY][ID].prompt).toBeUndefined();
    expect(JSON.stringify(w.state.logs)).not.toContain("monolith");
  });

  it("is not done while the reply is still changing", async () => {
    const w = world({ reads: [read("A"), read("AB"), read("ABC"), read("ABC")] });
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "done", reply: { text: "ABC" } });
  });
});

describe("what goes wrong", () => {
  it("the app's error banner, its usage limit, a stopped reply", async () => {
    for (const [signal, error] of [
      [{ ok: true, responding: false, notice: "provider-error" }, "provider-error"],
      [{ ok: true, responding: false, notice: "rate-limited" }, "rate-limited"],
      [{ ok: true, responding: false, stopped: true }, "stopped"],
      [{ ok: true, responding: false, notice: "sign-in-required" }, "sign-in-required"],
    ]) {
      const w = world({ reads: [read("Half a")], signals: [signal] });
      await w.start();
      expect(await w.settle()).toMatchObject({ stage: "failed", error, submitted: true });
    }
  });

  it("a reply that is only the app's own error message is not kept as an answer", async () => {
    const w = world({ reads: [read("I seem to be encountering an error. Can I try something else for you?")] });
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "failed", error: "provider-error" });
    // A real answer that merely mentions errors is kept.
    const ok = world({ reads: [read("Something went wrong with the billing webhook last week, so add retries and an idempotency key."), read("Something went wrong with the billing webhook last week, so add retries and an idempotency key.")] });
    await ok.start();
    expect(await ok.settle()).toMatchObject({ stage: "done" });
  });

  it("the tab closed, moved to another chat, or went to sign in", async () => {
    const closed = world({ reads: [(state) => ((state.tab = null), read(undefined))] });
    await closed.start();
    expect(await closed.settle()).toMatchObject({ stage: "failed", error: "tab-closed" });

    const moved = world({ reads: [read(undefined), (state) => ((state.tab.url = "https://claude.ai/chat/ffffffff-4567-89ab-cdef-0123456789ab"), read(undefined))] });
    await moved.start();
    expect(await moved.settle()).toMatchObject({ stage: "failed", error: "navigated-away" });

    const signIn = world({ tab: { id: 7, url: "https://claude.ai/login", status: "complete" }, reads: [read(undefined)] });
    await signIn.start();
    expect(await signIn.settle()).toMatchObject({ stage: "failed", error: "sign-in-required" });
  });

  it("no reply at all, and a reply that never finishes", async () => {
    const silent = world({ reads: [read(undefined)] });
    await silent.start();
    expect(await silent.settle()).toMatchObject({ stage: "failed", error: "no-reply" });

    const endless = world({ reads: [read("still going", { responding: true })] });
    await endless.start();
    const timedOut = await endless.settle();
    expect(timedOut).toMatchObject({ stage: "failed", error: "reply-timeout" });
    expect(endless.state.clock - 1_000_000).toBeGreaterThan(HANDOFF_TIMING.replyMs);
  });

  it("the transfer's own reasons pass through; a typed prompt whose send didn't take is sent on retry, never typed again", async () => {
    const draft = world({ transfer: { ok: false, error: "composer-has-draft", tabId: 7 } });
    await draft.start();
    expect(await draft.settle()).toMatchObject({ stage: "failed", error: "composer-has-draft", submitted: false });

    const w = world({ tab: { id: 7, url: "https://claude.ai/new", status: "complete" }, transfer: { ok: true, state: "ready-for-review", tabId: 7, submitProblem: "Claude's send button stayed off" }, reads: [read("Done."), read("Done.")] });
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "failed", error: "not-submitted", detail: "Claude's send button stayed off" });
    w.state.submitAnswer = { ok: true };
    w.state.tab.url = "https://claude.ai/new";
    await w.start();
    // After send the app moves the tab into the new chat.
    w.state.tab.url = CHAT;
    expect(await w.settle()).toMatchObject({ stage: "done", reply: { text: "Done." } });
    expect(w.state.transfers).toBe(1);
    expect(w.state.steps.filter((name) => name === "submit")).toHaveLength(1);
  });
});

describe("after a restart", () => {
  it("Hubble remembers it was sent: the chat is opened again and only read", async () => {
    const w = world({ tab: null, reads: [read("Recovered reply"), read("Recovered reply")] });
    await w.start({ resumeUrl: CHAT });
    expect(await w.settle()).toMatchObject({ stage: "done", submitted: true, reply: { text: "Recovered reply" } });
    expect(w.state.transfers).toBe(0);
    expect(w.state.created).toEqual([{ url: CHAT, active: true }]);
  });

  it("a retry long after the send reads the reply afresh, not as already timed out", async () => {
    const w = world({ reads: [read("Finished long ago"), read("Finished long ago")] });
    w.state.store[HANDOFF_KEY] = { [ID]: { provider: "claude", stage: "failed", error: "tab-closed", submitted: true, submittedAt: w.state.clock - 3 * HANDOFF_TIMING.replyMs, tabId: 7, chatUrl: CHAT, updatedAt: 1 } };
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "done", reply: { text: "Finished long ago" } });
    expect(w.state.transfers).toBe(0);
  });

  it("a run this worker lost mid-watch is picked up when Hubble asks", async () => {
    const w = world({ reads: [read("Later"), read("Later")] });
    w.state.store[HANDOFF_KEY] = { [ID]: { provider: "claude", stage: "generating", submitted: true, tabId: 7, prompt: PROMPT, chatUrl: CHAT, updatedAt: 1 } };
    expect(await w.runner.status({ handoffId: ID })).toMatchObject({ stage: "generating" });
    expect(await w.settle()).toMatchObject({ stage: "done", reply: { text: "Later" } });
  });

  it("a run Chrome never heard of is said to be unknown", async () => {
    const w = world();
    expect(await w.runner.status({ handoffId: ID })).toEqual({ handoffId: ID, known: false, stage: "failed", submitted: false, error: "unknown-handoff" });
  });
});

describe("apps that draw the question's Markdown", () => {
  it("still find Hubble's prompt when the # marks, bold and line breaks are gone", () => {
    const shown = PROMPT.replace(/^## /gm, "").replace(/\*\*/g, "").replace(/\n+/g, " ");
    expect(replyAfterPrompt([{ role: "user", text: shown }, { role: "assistant", text: "Risks: …" }], PROMPT)).toBe("Risks: …");
  });
});

describe("diagnostics", () => {
  it("a failure says the step it happened in, keeps the run's trace, and logs each step under the handoff id", async () => {
    const w = world({ transfer: { ok: false, error: "not-inserted", detail: "insert: editor refused", tabId: 7 } });
    await w.start();
    const status = await w.settle();
    expect(status).toMatchObject({ stage: "failed", error: "not-inserted", failedStage: "submitting", detail: "insert: editor refused" });
    expect(status.trace.map((entry) => entry.stage)).toEqual(["starting", "opening-provider", "inserting", "submitting", "failed"]);
    expect(status.trace.at(-1)).toMatchObject({ stage: "failed", error: "not-inserted" });
    const steps = w.state.logs.filter(([event]) => event === "ai-handoff-stage");
    expect(steps.length).toBe(5);
    expect(steps.every(([, fields]) => fields.handoffId === ID)).toBe(true);
    expect(steps.at(-1)[1]).toMatchObject({ stage: "failed", failedStage: "submitting", error: "not-inserted" });
    // Never the prompt or the reply in a log line.
    expect(JSON.stringify(w.state.logs)).not.toContain("invoicing");
  });

  it("a finished run has its trace and no failed step; a reason the transfer gives that Hubble doesn't name is passed on", async () => {
    const ok = world({ reads: [read("Done"), read("Done")] });
    await ok.start();
    const done = await ok.settle();
    expect(done.failedStage).toBeUndefined();
    expect(done.trace.map((entry) => entry.stage)).toEqual(expect.arrayContaining(["starting", "waiting-for-reply", "done"]));

    const odd = world({ transfer: { ok: false, error: "attach-failed", tabId: 7 } });
    await odd.start();
    expect(await odd.settle()).toMatchObject({ stage: "failed", error: "not-submitted", detail: "transfer: attach-failed" });
  });
});
