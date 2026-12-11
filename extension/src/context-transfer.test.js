import { describe, expect, it } from "vitest";
import { createHandoffRunner } from "./ai-handoff.js";
import { CONTEXT_TRANSFER_KEY, CONTEXT_TRANSFER_STAGES, CONTEXT_TRANSFER_TIMING, createContextTransferRunner, promptIsInConversation } from "./context-transfer.js";

const ID = "ctx_0123456789abcdef01234567";
const PROMPT = "# Continuing my project “Atlas”\n\nTreat this message as the continuation of an existing project.\n\n## 7. Outstanding tasks\n> Wire the billing webhook\n\n## 11. Immediate next steps\n1. State your understanding.";
const NEW_CHAT = "https://gemini.google.com/app";
const CHAT = "https://gemini.google.com/app/0a1b2c3d4e5f6789";

/**
 * A fake Chrome: one Gemini tab, a transfer runner whose outcome is scripted, a
 * page whose reads are a queue (the last entry repeats), a virtual clock.
 */
function world({ transfer = { ok: true, state: "submitted", tabId: 7 }, reads = [], signals = [{ ok: true, responding: false }], tab = { id: 7, url: NEW_CHAT, status: "complete", windowId: 1 }, afterSend = CHAT, replies = false } = {}) {
  const state = { store: {}, transfers: [], steps: [], created: [], activated: [], clock: 1_000_000, tab: tab && { ...tab }, logs: [], permissionCancels: [] };
  const next = (queue) => (queue.length > 1 ? queue.shift() : queue[0]);
  const deps = {
    transfers: {
      run: async (request, { report, shouldStop }) => {
        state.transfers.push(request);
        for (const stage of ["opening-provider", "waiting-for-provider", "locating-input", "inserting"]) {
          report(stage, stage === "opening-provider" ? {} : { tabId: 7 });
          await Promise.resolve();
          if (state.cancelAt === stage && typeof state.onCancelPoint === "function") await state.onCancelPoint();
          if (shouldStop()) return { opId: request.opId, ok: false, error: "cancelled", tabId: 7, cleared: stage === "inserting" };
        }
        report("submitting", { tabId: 7 });
        const result = typeof transfer === "function" ? transfer(state) : { opId: request.opId, ...transfer };
        if (result.ok && result.state === "submitted" && state.tab) state.tab.url = afterSend;
        return result;
      },
    },
    step: async (tabId, name, args) => {
      state.steps.push(name);
      if (name === "signals") return next(signals);
      if (name === "submit") {
        const answer = state.submitAnswer ?? { ok: true };
        if (answer.ok && state.tab) state.tab.url = afterSend;
        return answer;
      }
      if (name === "probe") return state.probeAnswer ?? { ok: true, empty: true, ours: false };
      if (name === "clear") return { ok: true, cleared: args?.text === PROMPT };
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
      update: async (id) => {
        state.activated.push(id);
        return {};
      },
    },
    windows: { update: async () => ({}) },
    waitForTab: async () => "complete",
    cancelPermission: (id) => state.permissionCancels.push(id),
    store: {
      get: async (key) => state.store[key],
      set: async (key, value) => {
        state.store[key] = JSON.parse(JSON.stringify(value));
      },
    },
    now: () => state.clock,
    sleep: async (ms) => {
      state.clock += ms;
      // A real turn of the event loop, as in Chrome: a run polling while another waits never starves the rest.
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    log: (stage, fields) => state.logs.push([stage, fields]),
    keepAlive: () => () => {},
  };
  if (replies) {
    // The real reply reader (ai-handoff.js) over the same fake Chrome, as background.js wires it.
    const handoffs = createHandoffRunner(deps);
    deps.replies = { watch: (request) => handoffs.adopt(request), status: (id) => handoffs.status({ handoffId: id }) };
  }
  const runner = createContextTransferRunner(deps);
  const settle = async () => {
    for (let index = 0; index < 40000; index++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!runner.isActive(ID)) return runner.status({ transferId: ID });
    }
    throw new Error("never settled");
  };
  return { state, runner, settle, start: (extra = {}) => runner.start({ transferId: ID, provider: "gemini", text: PROMPT, ...extra }) };
}

const conversation = (turns) => ({ ok: true, provider: "gemini", url: CHAT, title: "Atlas", turns, truncated: false, strategy: "rows" });
const withPrompt = (reply) => conversation([{ role: "user", text: PROMPT.replace(/\n+/g, " ") }, ...(reply ? [{ role: "assistant", text: reply }] : [])]);
const stages = (state) => state.store[CONTEXT_TRANSFER_KEY][ID].trace.map((entry) => entry.stage);

describe("the sent message, found in the conversation", () => {
  it("is a turn of the person's holding the prompt — not the assistant's, not another message", () => {
    expect(promptIsInConversation([{ role: "user", text: PROMPT }], PROMPT)).toBe(true);
    // Gemini shows a long question cut short: its start is enough when the turn is shorter than the prompt.
    expect(promptIsInConversation([{ role: "user", text: PROMPT.slice(0, 120) }], PROMPT)).toBe(true);
    expect(promptIsInConversation([{ role: "assistant", text: PROMPT }], PROMPT)).toBe(false);
    expect(promptIsInConversation([{ role: "user", text: "Something else entirely" }], PROMPT)).toBe(false);
    expect(promptIsInConversation(undefined, PROMPT)).toBe(false);
  });
});

describe("a context transfer", () => {
  it("goes through every stage in order and is completed only once Gemini's conversation shows the message", async () => {
    const w = world({ reads: [{ ok: false, reason: "no-conversation" }, withPrompt(), withPrompt("Understood.")] });
    const first = await w.start();
    expect(first).toMatchObject({ transferId: ID, known: true, stage: "initializing", submitted: false });
    const done = await w.settle();
    expect(done).toMatchObject({ stage: "completed", submitted: true, verified: true, chatUrl: CHAT });
    expect(stages(w.state)).toEqual(["initializing", "opening-provider", "waiting-for-provider", "locating-input", "inserting-context", "sending-message", "verifying-send", "completed"]);
    expect(w.state.transfers).toHaveLength(1);
    expect(w.state.transfers[0]).toMatchObject({ opId: `${ID}-1`, provider: "gemini", mode: "send", text: PROMPT, files: [] });
    // Nothing of the prompt is kept or logged.
    expect(JSON.stringify(w.state.store)).not.toContain("billing webhook");
    expect(JSON.stringify(w.state.logs)).not.toContain("billing webhook");
    for (const stage of stages(w.state)) expect(CONTEXT_TRANSFER_STAGES).toContain(stage);
  });

  it("never says completed when the message can't be seen: send-not-verified, still marked sent", async () => {
    const w = world({ reads: [conversation([{ role: "user", text: "An older question" }])] });
    await w.start();
    const done = await w.settle();
    expect(done).toMatchObject({ stage: "failed", error: "send-not-verified", failedStage: "verifying-send", submitted: true, verified: false });
    expect(done.detail).toMatch(/wasn't seen in the conversation within 30 s/);
    expect(w.state.clock - 1_000_000).toBeGreaterThanOrEqual(CONTEXT_TRANSFER_TIMING.verifyMs);
  });

  it("says the transfer runner's own reasons, at the stage they happened", async () => {
    const w = world({ transfer: { ok: false, error: "no-composer", tabId: 7, detail: "probe: no box" } });
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "failed", error: "no-composer", failedStage: "sending-message", submitted: false, detail: "probe: no box" });
  });

  it("stops on the app's sign-in or limit notice instead of waiting out the check", async () => {
    const w = world({ reads: [{ ok: false, reason: "no-conversation" }], signals: [{ ok: true, responding: false, notice: "sign-in-required" }] });
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "failed", error: "sign-in-required", submitted: true });
  });

  it("reports the tab closed after sending as such — sent, not confirmed", async () => {
    const w = world({ reads: [(state) => ((state.tab = null), { ok: false, reason: "no-conversation" })] });
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "failed", error: "tab-closed", submitted: true, verified: false });
  });

  it("a typed message whose send didn't take is sent on retry — never typed again", async () => {
    const w = world({ transfer: { ok: true, state: "ready-for-review", submitProblem: "Gemini's send button stayed off", tabId: 7 }, reads: [withPrompt()] });
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "failed", error: "not-submitted", failedStage: "sending-message", submitted: false });
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "completed", submitted: true, verified: true });
    expect(w.state.transfers).toHaveLength(1);
    expect(w.state.steps.filter((step) => step === "submit")).toHaveLength(1);
  });

  it("a sent message is only checked again on retry — completed once the page shows it, never sent twice", async () => {
    let shown = false;
    const w = world({ reads: [() => (shown ? withPrompt() : conversation([{ role: "user", text: "Older" }]))] });
    await w.start();
    expect(await w.settle()).toMatchObject({ error: "send-not-verified" });
    shown = true;
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "completed", verified: true });
    expect(w.state.transfers).toHaveLength(1);
    expect(w.state.steps).not.toContain("submit");
  });

  it("a run cut off mid-send is never sent blind: its own text still in the box is sent, an empty box only checked", async () => {
    const w = world({ transfer: () => new Promise(() => {}) });
    await w.start();
    // The worker stops while send is being pressed: the run is lost from memory.
    for (let index = 0; index < 50; index++) await new Promise((resolve) => setTimeout(resolve, 0));
    const record = w.state.store[CONTEXT_TRANSFER_KEY][ID];
    expect(record.stage).toBe("sending-message");
    const fresh = world({ reads: [withPrompt()] });
    fresh.state.store = JSON.parse(JSON.stringify(w.state.store));
    const lost = await fresh.runner.status({ transferId: ID });
    expect(lost).toMatchObject({ stage: "failed", error: "interrupted", submitted: false });
    expect(fresh.state.store[CONTEXT_TRANSFER_KEY][ID].possiblySent).toBe(true);
    fresh.state.probeAnswer = { ok: true, empty: false, ours: true };
    await fresh.start();
    expect(await fresh.settle()).toMatchObject({ stage: "completed" });
    expect(fresh.state.transfers).toHaveLength(0);
    expect(fresh.state.steps.filter((step) => step === "submit")).toHaveLength(1);

    const checked = world({ reads: [withPrompt()] });
    checked.state.store = JSON.parse(JSON.stringify(w.state.store));
    await checked.runner.status({ transferId: ID });
    checked.state.tab.url = CHAT;
    await checked.start();
    expect(await checked.settle()).toMatchObject({ stage: "completed" });
    expect(checked.state.transfers).toHaveLength(0);
    expect(checked.state.steps).not.toContain("submit");
  });

  it("asked again once completed, brings its chat to the front and sends nothing", async () => {
    const w = world({ reads: [withPrompt()] });
    await w.start();
    await w.settle();
    w.state.activated.length = 0;
    expect(await w.start()).toMatchObject({ stage: "completed" });
    expect(w.state.activated).toEqual([7]);
    expect(w.state.transfers).toHaveLength(1);
    // Its tab closed: the chat is opened again from its address.
    w.state.tab = null;
    await w.start();
    expect(w.state.created).toEqual([{ url: CHAT, active: true }]);
  });
});

describe("cancelling", () => {
  it("before sending: the run stops at its next step, takes its typed text back, and says cancelled", async () => {
    const w = world();
    w.state.cancelAt = "inserting";
    w.state.onCancelPoint = async () => {
      expect(await w.runner.cancel({ transferId: ID })).toMatchObject({ accepted: true, cancelRequested: true });
    };
    await w.start();
    const done = await w.settle();
    expect(done).toMatchObject({ stage: "cancelled", submitted: false, cleared: true });
    expect(w.state.permissionCancels).toEqual([ID]);
  });

  it("once sent: refused, with the reason", async () => {
    const w = world({ reads: [withPrompt()] });
    await w.start();
    await w.settle();
    expect(await w.runner.cancel({ transferId: ID })).toMatchObject({ accepted: false, reason: "already-sent", stage: "completed" });
  });

  it("a cancelled run tried again starts afresh, as a new attempt of the same transfer", async () => {
    const w = world({ reads: [withPrompt()] });
    w.state.cancelAt = "opening-provider";
    w.state.onCancelPoint = async () => {
      await w.runner.cancel({ transferId: ID });
    };
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "cancelled" });
    w.state.cancelAt = undefined;
    await w.start();
    expect(await w.settle()).toMatchObject({ stage: "completed" });
    expect(w.state.transfers.map((request) => request.opId)).toEqual([`${ID}-1`, `${ID}-2`]);
  });

  it("an unknown transfer can't be cancelled or followed", async () => {
    const w = world();
    expect(await w.runner.cancel({ transferId: ID })).toMatchObject({ accepted: false, reason: "unknown-transfer" });
    expect(await w.runner.status({ transferId: ID })).toMatchObject({ known: false, stage: "failed", error: "unknown-transfer" });
    expect(await w.runner.start({ transferId: "bad id", provider: "gemini", text: PROMPT })).toMatchObject({ known: false });
  });
});

describe("the reply, brought back", () => {
  it("waits for Gemini's answer after the message is seen, and completes with it — sent once", async () => {
    const w = world({ replies: true, reads: [withPrompt(), withPrompt("Understood. First, the billing"), withPrompt("Understood. First, the billing webhook."), withPrompt("Understood. First, the billing webhook.")] });
    await w.start();
    const done = await w.settle();
    expect(done).toMatchObject({ stage: "completed", submitted: true, verified: true, chatUrl: CHAT, reply: { text: "Understood. First, the billing webhook." } });
    const trace = stages(w.state);
    expect(trace.slice(trace.indexOf("verifying-send"))).toEqual(expect.arrayContaining(["verifying-send", "waiting-for-reply", "completed"]));
    expect(trace.indexOf("waiting-for-reply")).toBeGreaterThan(trace.indexOf("verifying-send"));
    for (const stage of trace) expect(CONTEXT_TRANSFER_STAGES).toContain(stage);
    expect(w.state.transfers).toHaveLength(1);
    expect(w.state.steps.filter((step) => step === "submit")).toHaveLength(0);
    // The prompt is gone from every record once the run is over; the reply stays until Hubble has it.
    expect(JSON.stringify(w.state.store)).not.toContain("Wire the billing webhook");
    expect(JSON.stringify(w.state.logs)).not.toContain("billing webhook");
  });

  it("says the message was sent when the reply fails, and Try again only reads again — never a second message", async () => {
    const reads = [withPrompt(), withPrompt("I seem to be encountering an error.")];
    const w = world({ replies: true, reads });
    await w.start();
    const failed = await w.settle();
    expect(failed).toMatchObject({ stage: "failed", error: "provider-error", failedStage: "waiting-for-reply", submitted: true, verified: true });
    // Gemini answered after all (the person pressed Retry there): Try again reads it, and sends nothing.
    reads.splice(0, reads.length, withPrompt("Here is the plan."));
    await w.runner.start({ transferId: ID, provider: "gemini", text: PROMPT });
    const done = await w.settle();
    expect(done).toMatchObject({ stage: "completed", reply: { text: "Here is the plan." } });
    expect(w.state.transfers).toHaveLength(1);
    expect(w.state.steps.filter((step) => step === "submit")).toHaveLength(0);
  });

  it("refuses to cancel once the reply is being waited for", async () => {
    const w = world({
      replies: true,
      reads: [withPrompt(), (state) => (state.released ? withPrompt("Done.") : new Promise((resolve) => (state.release = () => ((state.released = true), resolve(withPrompt("Done.")))))) ],
    });
    await w.start();
    for (let index = 0; index < 400 && !w.state.release; index++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(w.state.store[CONTEXT_TRANSFER_KEY][ID].stage).toBe("waiting-for-reply");
    expect(await w.runner.cancel({ transferId: ID })).toMatchObject({ accepted: false, reason: "already-sent" });
    w.state.release();
    expect(await w.settle()).toMatchObject({ stage: "completed", reply: { text: "Done." } });
  });
});
