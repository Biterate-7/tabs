import { describe, expect, it } from "vitest";
import * as extension from "../../../extension/src/context-transfer.js";
import { DAY, NOW, storageChoiceChat, syncBugChat } from "@/lib/conversations/intelligence/__fixtures__/conversations";
import { buildConversationIndex } from "@/lib/conversations/intelligence/corpus";
import { extractConversation } from "@/lib/conversations/intelligence/extract";
import { DEFAULT_INTELLIGENCE_SETTINGS } from "@/lib/conversations/intelligence/settings";
import { AI_PROVIDERS } from "@/lib/providers/registry";
import { buildContextTransferPrompt, CONTINUATION_INSTRUCTION } from "./prompt";
import { ANALYSIS_WAIT, pendingAnalysis, prepareProject } from "./collect";
import { createContextTransferRunner, TRANSFER_RUNNER_TIMING } from "./runner";
import { CHROME_TRANSFER_STAGES, CONTEXT_TRANSFER_ACTIONS, readChromeTransferStatus } from "./wire";
import { canRetryTransfer, errorWords, stageWords, VISIBLE_STEPS } from "./words";
import { replyConversationInput } from "./reply";
import type { ProjectNote } from "@/lib/notes/notes";
import type { ResourceContent, TabResource } from "@/lib/resources/types";
import type { Tab } from "@/lib/tabs/types";
import type { Workspace } from "@/lib/workspace/types";
import type { KeepReply, Prepare, TransferCommand } from "./runner";
import type { ContextTransferPrompt } from "./prompt";

/**
 * "Continue in Gemini", Hubble's half: the prompt carries this project's own
 * decisions and open work — never an AI's suggestion, never another
 * project's — under the continuation instruction, within Gemini's bound; the
 * runner reports every stage, says "completed" only for a message Chrome saw
 * in the conversation, and never sends twice.
 */

// ── The prompt ─────────────────────────────────────────────────────────────

function source(id: string, url: string, title: string, resource: Partial<TabResource>): Tab {
  return {
    id,
    url,
    normalizedUrl: url,
    domain: new URL(url).hostname,
    title,
    createdAt: NOW - 3 * DAY,
    resource: { kind: "webpage", origin: "manual", status: "ready", addedAt: NOW - 3 * DAY, updatedAt: NOW - 3 * DAY, content: { chars: 100, extractedAt: NOW - 3 * DAY }, ...resource },
  } as Tab;
}

const chat = source("storage-choice", "https://claude.ai/chat/0b6f6d3e-1111-2222-3333-444455556666", "Storage adapter for IndexedDB and SQLite", {
  kind: "conversation",
  origin: "extension",
  meta: { provider: "claude" },
  content: { chars: 400, turns: 5, extractedAt: NOW - 2 * DAY },
  updatedAt: NOW - 2 * DAY,
});
const guide = source("tauri-sql", "https://docs.example.com/tauri-sql?api_key=sk-live-abcdefghijklmnop1234", "Tauri SQL plugin", {});
const note: ProjectNote = { id: "n1", kind: "note", title: "Adapter notes", origin: "manual", createdAt: NOW - DAY, updatedAt: NOW - DAY, contentHash: "n1".padEnd(16, "0"), chars: 60 };

const workspace: Workspace = {
  id: "w3",
  name: "Hubble desktop",
  tabs: [chat, guide],
  notes: [note],
  brief: { description: "Move Hubble's conversation storage to a storage adapter.", focus: "the SQLite backend", updatedAt: NOW - DAY },
  createdAt: 0,
  updatedAt: 0,
} as Workspace;

const records = [storageChoiceChat({ workspaceId: "w3", updatedAt: NOW - 2 * DAY }), syncBugChat({ workspaceId: "w1", updatedAt: NOW - DAY })];
const index = buildConversationIndex({ records, extractions: new Map(records.map((record) => [record.id, extractConversation(record)])), settings: DEFAULT_INTELLIGENCE_SETTINGS, now: NOW });

const contents = new Map<string, ResourceContent>([
  [chat.id, { kind: "conversation", extractedAt: NOW - 2 * DAY, turns: [{ role: "user", text: "Should I use SQLite or keep IndexedDB?" }, { role: "assistant", text: "A storage adapter with two backends." }] }],
  [guide.id, { kind: "webpage", extractedAt: NOW - 3 * DAY, text: "The SQL plugin gives Tauri apps a SQLite connection." }],
  [note.id, { kind: "note", extractedAt: NOW - DAY, text: "The adapter exposes put, get and delete." }],
]);

describe("the context-transfer prompt", () => {
  const prompt = buildContextTransferPrompt({ workspace, contents, index, provider: "gemini", now: NOW });

  it("opens with the project's name, then the continuation instruction word for word", () => {
    const [heading, blank, instruction] = prompt.text.split("\n");
    expect(heading).toBe("# Continuing my project “Hubble desktop”");
    expect(blank).toBe("");
    expect(instruction).toBe(CONTINUATION_INSTRUCTION);
    expect(CONTINUATION_INSTRUCTION).toBe(
      "Treat this message as the continuation of an existing project. Preserve the decisions, constraints, terminology, and technical context described here. Do not restart the project or unnecessarily reconsider settled decisions. First establish your understanding of the current state, then continue from the outstanding tasks. Ask questions only when essential information is missing."
    );
  });

  it("has every section, in order", () => {
    const headings = prompt.text.split("\n").filter((line) => line.startsWith("## "));
    expect(headings).toEqual([
      "## 1. Project",
      "## 2. Objective",
      "## 3. Background and current approach",
      "## 4. Decisions and constraints",
      "## 5. Work completed",
      "## 6. Current state",
      "## 7. Outstanding tasks",
      "## 8. Open questions, known bugs and blockers",
      "## 9. References and files",
      "## 10. Background material",
      "## 11. Immediate next steps",
    ]);
  });

  it("lists the person's own decision and task, and continues from the task", () => {
    expect(prompt.text).toContain("We decided to use a storage adapter with IndexedDB on the web and SQLite in Tauri.");
    expect(prompt.text).toContain("> I need to write the adapter interface and migrate the content store.");
    expect(prompt.text).toMatch(/2\. Then continue with the first outstanding task: “I need to write the adapter interface/);
    expect(prompt.counts.decisions).toBeGreaterThan(0);
    expect(prompt.counts.tasks).toBeGreaterThan(0);
    expect(prompt.text).toContain("Move Hubble's conversation storage to a storage adapter. Right now I'm focused on: the SQLite backend");
  });

  it("never lists an AI's suggestion as a decision or task", () => {
    const decisions = prompt.text.slice(prompt.text.indexOf("## 4."), prompt.text.indexOf("## 5."));
    const tasks = prompt.text.slice(prompt.text.indexOf("## 7."), prompt.text.indexOf("## 8."));
    expect(decisions).not.toContain("You should keep IndexedDB");
    expect(tasks).not.toContain("expose put, get and delete");
  });

  it("carries only this project: another project's conversation never reaches it", () => {
    expect(prompt.text).not.toContain("Safari");
    expect(prompt.text).not.toContain("IndexedDB writes lost after reload");
  });

  it("quotes the saved material and keeps links free of secrets", () => {
    expect(prompt.text).toContain("The SQL plugin gives Tauri apps a SQLite connection.");
    expect(prompt.text).toContain("The adapter exposes put, get and delete.");
    expect(prompt.text).toContain("docs.example.com/tauri-sql");
    expect(prompt.text).not.toContain("sk-live-abcdefghijklmnop1234");
    expect(prompt.counts).toMatchObject({ conversations: 1, sources: 1, notes: 1 });
  });

  it("fits Gemini's message bound, shrinking what it quotes rather than going over", () => {
    expect(prompt.limit).toBe(AI_PROVIDERS.gemini.transfer.messageChars);
    expect(prompt.overLimit).toBe(false);
    const long = new Map(contents);
    long.set(guide.id, { kind: "webpage", extractedAt: NOW, text: "The SQL plugin gives Tauri apps a SQLite connection. ".repeat(2_000) });
    const tight = buildContextTransferPrompt({ workspace, contents: long, index, provider: "gemini", now: NOW, limit: 6_000 });
    expect(tight.text.length).toBeLessThanOrEqual(6_000);
    expect(tight.overLimit).toBe(false);
    expect(tight.text.startsWith("# Continuing my project")).toBe(true);
    expect(tight.text).toContain("## 11. Immediate next steps");
  });

  it("without analysis, still writes every section and asks for the objective when none is written", () => {
    const bare = buildContextTransferPrompt({ workspace: { ...workspace, brief: undefined }, contents, provider: "gemini", now: NOW });
    expect(bare.text).toContain(CONTINUATION_INSTRUCTION);
    expect(bare.text).toContain("I haven't written the objective down.");
    expect(bare.text.split("\n").filter((line) => line.startsWith("## ")).length).toBe(11);
  });

  it("is deterministic", () => {
    expect(buildContextTransferPrompt({ workspace, contents, index, provider: "gemini", now: NOW }).promptHash).toBe(prompt.promptHash);
  });
});

// ── The wire ───────────────────────────────────────────────────────────────

const ID = "ctx_0123456789abcdef01234567";

describe("the wire to Hubble for Chrome", () => {
  it("names the same actions and stages as the extension", () => {
    expect(CONTEXT_TRANSFER_ACTIONS).toEqual(extension.CONTEXT_TRANSFER_ACTIONS);
    expect([...CHROME_TRANSFER_STAGES]).toEqual([...extension.CONTEXT_TRANSFER_STAGES]);
  });

  it("never takes 'completed' without a message seen in the conversation", () => {
    expect(readChromeTransferStatus({ transferId: ID, known: true, stage: "completed", submitted: true, verified: false }, ID, "gemini")).toMatchObject({ stage: "failed", error: "send-not-verified", submitted: true });
    expect(readChromeTransferStatus({ transferId: ID, known: true, stage: "completed", submitted: true, verified: true }, ID, "gemini")).toMatchObject({ stage: "completed", verified: true });
  });

  it("drops answers for another run, unknown stages and foreign chat links", () => {
    expect(readChromeTransferStatus({ transferId: "ctx_other00000000", known: true, stage: "completed" }, ID, "gemini")).toBeUndefined();
    expect(readChromeTransferStatus({ transferId: ID, known: true, stage: "teleporting" }, ID, "gemini")).toBeUndefined();
    expect(readChromeTransferStatus({ transferId: ID, known: false }, ID, "gemini")).toMatchObject({ stage: "failed", error: "unknown-transfer" });
    const status = readChromeTransferStatus({ transferId: ID, known: true, stage: "verifying-send", chatUrl: "https://evil.example/app/1" }, ID, "gemini");
    expect(status?.chatUrl).toBeUndefined();
    expect(readChromeTransferStatus({ transferId: ID, known: true, stage: "verifying-send", chatUrl: "https://gemini.google.com/app/abc123def456" }, ID, "gemini")?.chatUrl).toBe("https://gemini.google.com/app/abc123def456");
  });
});

// ── The runner ─────────────────────────────────────────────────────────────

type Answer = Awaited<ReturnType<TransferCommand>>;

/** A fake Chrome: each get answers the next scripted status; the clock moves with every sleep. */
type Scripted = Record<string, unknown> | ((calls: { action: string }[]) => Record<string, unknown> | undefined);

function rig(script: { start?: Answer; statuses?: Scripted[]; cancel?: Answer; getFails?: string; keepReply?: KeepReply } = {}) {
  let clock = NOW;
  const calls: { action: string; args: Record<string, unknown>; background: boolean }[] = [];
  const statuses = [...(script.statuses ?? [])];
  let last: Record<string, unknown> | undefined;
  const command: TransferCommand = async (action, args, options) => {
    calls.push({ action, args, background: options.background });
    if (action === CONTEXT_TRANSFER_ACTIONS.start) return script.start ?? { ok: true, result: { transferId: ID, known: true, stage: "initializing", submitted: false, verified: false } };
    if (action === CONTEXT_TRANSFER_ACTIONS.cancel) return script.cancel ?? { ok: true, result: { transferId: ID, known: true, stage: "locating-input", accepted: true } };
    if (script.getFails) return { ok: false, error: script.getFails };
    const next = statuses[0];
    if (typeof next === "function") {
      const answer = next(calls);
      if (answer) last = answer;
      else statuses.shift();
      if (!answer) last = (statuses.shift() as Record<string, unknown> | undefined) ?? last;
    } else last = (statuses.shift() as Record<string, unknown> | undefined) ?? last;
    return { ok: true, result: { transferId: ID, known: true, submitted: false, verified: false, ...last } };
  };
  const logs: { event: string; data: Record<string, unknown> }[] = [];
  const runner = createContextTransferRunner({ command, ...(script.keepReply ? { keepReply: script.keepReply } : {}), now: () => clock, sleep: (ms) => new Promise<void>((resolve) => setTimeout(() => ((clock += ms), resolve()), 0)), newId: () => ID, log: (event, data) => logs.push({ event, data }) });
  const seen: string[] = [];
  runner.subscribe(() => {
    const stage = runner.get(ID)?.stage;
    if (stage && seen.at(-1) !== stage) seen.push(stage);
  });
  return { runner, calls, seen, logs, push: (status: Scripted) => statuses.push(status) };
}

const PROMPT_TEXT = `# Continuing my project “Hubble desktop”\n\n${CONTINUATION_INSTRUCTION}\n\nline one\nline two`;

function prepared(text = PROMPT_TEXT, extra: Partial<ContextTransferPrompt> = {}): Prepare {
  return async ({ stage }) => {
    stage("collecting-context");
    stage("generating-prompt");
    return { ok: true, prompt: { text, limit: 30_000, overLimit: false, counts: { decisions: 1, constraints: 0, tasks: 1, done: 0, questions: 0, conversations: 1, sources: 1, notes: 1, quoted: 3, named: 0 }, sources: [], promptHash: "h", ...extra } };
  };
}

async function settle(runner: ReturnType<typeof rig>["runner"]) {
  for (let i = 0; i < 3000 && !["completed", "failed", "cancelled"].includes(runner.get(ID)?.stage ?? ""); i++) await new Promise((resolve) => setTimeout(resolve, 0));
  return runner.get(ID)!;
}

const sent = { submitted: true };

describe("the context-transfer runner", () => {
  it("walks every stage and completes only once Chrome saw the message", async () => {
    const { runner, calls, seen } = rig({
      statuses: [
        { stage: "opening-provider" },
        { stage: "waiting-for-provider" },
        { stage: "locating-input" },
        { stage: "inserting-context" },
        { stage: "sending-message" },
        { stage: "verifying-send", ...sent },
        { stage: "completed", ...sent, verified: true, chatUrl: "https://gemini.google.com/app/abc123def456" },
      ],
    });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    const run = await settle(runner);
    expect(seen).toEqual(["initializing", "collecting-context", "generating-prompt", "connecting", "opening-provider", "waiting-for-provider", "locating-input", "inserting-context", "sending-message", "verifying-send", "completed"]);
    expect(run).toMatchObject({ stage: "completed", submitted: true, verified: true, chatUrl: "https://gemini.google.com/app/abc123def456" });
    // The whole prompt, newlines and all, goes in one start.
    const start = calls.filter((call) => call.action === CONTEXT_TRANSFER_ACTIONS.start);
    expect(start).toHaveLength(1);
    expect(start[0]).toMatchObject({ args: { transferId: ID, provider: "gemini", text: PROMPT_TEXT }, background: false });
    expect(stageWords("completed", "gemini")).toContain("Sent.");
  });

  it("says where it stopped, and why, when Chrome reports a failure", async () => {
    const { runner } = rig({ statuses: [{ stage: "locating-input" }, { stage: "failed", error: "no-composer", failedStage: "locating-input", detail: "no message box after 20s" }] });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    const run = await settle(runner);
    expect(run).toMatchObject({ stage: "failed", error: "no-composer", failedAt: "chrome:locating-input", detail: "no message box after 20s", submitted: false });
    expect(errorWords(run.error, "gemini", run)).toContain("Gemini's message box");
    expect(canRetryTransfer(run)).toBe(true);
  });

  it("fails without contacting Chrome when there is nothing to carry or it's too long", async () => {
    const empty = rig();
    empty.runner.start({ workspaceId: "w3", provider: "gemini", prepare: async ({ stage }) => (stage("collecting-context"), { ok: false, error: "nothing-to-transfer" }) });
    expect(await settle(empty.runner)).toMatchObject({ stage: "failed", error: "nothing-to-transfer", failedAt: "hubble:collecting-context" });
    expect(empty.calls).toEqual([]);

    const long = rig();
    long.runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared("x".repeat(40), { overLimit: true, limit: 30 }) });
    expect(await settle(long.runner)).toMatchObject({ stage: "failed", error: "over-limit", failedAt: "hubble:generating-prompt" });
    expect(long.calls).toEqual([]);
    expect(canRetryTransfer(long.runner.get(ID)!)).toBe(false);
  });

  it("says Hubble for Chrome isn't there when the link refuses the start", async () => {
    const { runner } = rig({ start: { ok: false, error: "extension-unreachable" } });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    expect(await settle(runner)).toMatchObject({ stage: "failed", error: "extension-unavailable", failedAt: "hubble:connecting" });
  });

  it("says Hubble for Chrome needs updating when it doesn't know the action", async () => {
    const { runner } = rig({ start: { ok: false, error: "unknown-action" } });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    const run = await settle(runner);
    expect(run.error).toBe("extension-outdated");
    expect(canRetryTransfer(run)).toBe(false);
  });

  it("gives up when Chrome stops answering", async () => {
    const { runner } = rig({ getFails: "timed-out" });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    const run = await settle(runner);
    expect(run).toMatchObject({ stage: "failed", error: "extension-unavailable" });
    expect(run.detail).toContain(`${TRANSFER_RUNNER_TIMING.quietMs / 60000} min`);
  });

  it("cancels on its own before Chrome has it", async () => {
    const { runner, calls } = rig();
    let release!: () => void;
    runner.start({
      workspaceId: "w3",
      provider: "gemini",
      prepare: async ({ stage, cancelled }) => {
        stage("collecting-context");
        await new Promise<void>((resolve) => (release = resolve));
        expect(cancelled()).toBe(true);
        return prepared()({ stage, cancelled });
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runner.cancel(ID)).toBe(true);
    release();
    expect(await settle(runner)).toMatchObject({ stage: "cancelled" });
    expect(calls).toEqual([]);
  });

  it("tells Chrome to cancel once it has the run, and reports the typed text taken back out", async () => {
    const { runner, calls } = rig({ statuses: [(calls) => (calls.some((call) => call.action === CONTEXT_TRANSFER_ACTIONS.cancel) ? undefined : { stage: "locating-input" }), { stage: "cancelled", cleared: true }] });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    for (let i = 0; i < 50 && runner.get(ID)?.stage !== "locating-input"; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runner.cancel(ID)).toBe(true);
    const run = await settle(runner);
    expect(run).toMatchObject({ stage: "cancelled", cleared: true });
    expect(calls.some((call) => call.action === CONTEXT_TRANSFER_ACTIONS.cancel && call.args.transferId === ID)).toBe(true);
  });

  it("refuses to cancel a message already sent", async () => {
    let refused = false;
    const { runner, calls } = rig({ statuses: [() => (refused ? undefined : { stage: "verifying-send", ...sent }), { stage: "completed", ...sent, verified: true }] });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    for (let i = 0; i < 50 && runner.get(ID)?.stage !== "verifying-send"; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runner.cancel(ID)).toBe(false);
    expect(runner.get(ID)?.cancelRefused).toBe(true);
    refused = true;
    expect(await settle(runner)).toMatchObject({ stage: "completed" });
    expect(calls.some((call) => call.action === CONTEXT_TRANSFER_ACTIONS.cancel)).toBe(false);
  });

  it("tries again as the same run, with the same id and text — Chrome decides it only checks", async () => {
    const { runner, calls, push } = rig({ statuses: [{ stage: "failed", ...sent, error: "send-not-verified", failedStage: "verifying-send" }] });
    let prepares = 0;
    const prepare: Prepare = async (control) => {
      prepares++;
      return prepared()(control);
    };
    runner.start({ workspaceId: "w3", provider: "gemini", prepare });
    const failed = await settle(runner);
    expect(failed).toMatchObject({ stage: "failed", error: "send-not-verified", submitted: true });
    expect(errorWords(failed.error, "gemini", failed)).toContain("never sends a second time");

    push({ stage: "completed", ...sent, verified: true });
    expect(runner.retry(ID)).toBe(true);
    const done = await settle(runner);
    expect(done).toMatchObject({ stage: "completed", attempts: 2 });
    const starts = calls.filter((call) => call.action === CONTEXT_TRANSFER_ACTIONS.start);
    expect(starts.map((call) => call.args)).toEqual([
      { transferId: ID, provider: "gemini", text: PROMPT_TEXT },
      { transferId: ID, provider: "gemini", text: PROMPT_TEXT },
    ]);
    // The prompt was written once; the retry reuses it.
    expect(prepares).toBe(1);
    expect(runner.retry(ID)).toBe(false);
  });

  it("logs ids and codes, never the prompt", async () => {
    const { runner, logs } = rig({ statuses: [{ stage: "completed", ...sent, verified: true }] });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    await settle(runner);
    expect(JSON.stringify(logs)).not.toContain("line one");
    expect(logs.map((entry) => entry.event)).toEqual(expect.arrayContaining(["context-transfer-created", "context-transfer-prompt", "context-transfer-completed"]));
  });
});

// ── Collecting: waiting for this project's analysis ────────────────────────

describe("collecting the project", () => {
  const extracted = new Map(records.map((entry) => [entry.id, extractConversation(entry)]));
  const done = { records, extractions: extracted, failed: new Map(), running: false };
  const pending = { records, extractions: new Map(), failed: new Map(), running: true };

  it("waits for a conversation still being analysed, so its decisions and tasks are carried", async () => {
    let clock = NOW;
    let analysis: typeof done | typeof pending = { ...pending, processNow: () => void (nudged = true) } as typeof pending;
    let nudged = false;
    const stages: string[] = [];
    const prepare = prepareProject({
      latest: () => ({ workspace, analysis }),
      provider: "gemini",
      loadContents: async () => contents,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
        if (clock - NOW >= 2_000) analysis = done;
      },
    });
    const result = await prepare({ stage: (stage) => stages.push(stage), cancelled: () => false });
    expect(nudged).toBe(true);
    expect(stages).toEqual(["collecting-context", "generating-prompt"]);
    expect(result.ok && result.prompt.counts.decisions).toBeGreaterThan(0);
    expect(clock - NOW).toBeLessThan(ANALYSIS_WAIT.maxMs);
  });

  it("writes the prompt with what is ready once the wait runs out — never a failure", async () => {
    let clock = NOW;
    const prepare = prepareProject({ latest: () => ({ workspace, analysis: pending }), provider: "gemini", loadContents: async () => contents, now: () => clock, sleep: async (ms) => void (clock += ms) });
    const result = await prepare({ stage: () => {}, cancelled: () => false });
    expect(result.ok).toBe(true);
    expect(result.ok && result.prompt.text).toContain(CONTINUATION_INSTRUCTION);
    expect(clock - NOW).toBeGreaterThanOrEqual(ANALYSIS_WAIT.maxMs);
  });

  it("doesn't wait when this project's conversations are analysed (another project's pending ones don't count)", async () => {
    expect(pendingAnalysis(workspace, done)).toBe(0);
    expect(pendingAnalysis(workspace, pending)).toBeGreaterThan(0);
    expect(pendingAnalysis({ ...workspace, id: "elsewhere", tabs: [] }, pending)).toBe(0);
  });
});

describe("what Try again offers", () => {
  it("offers no check once a sent message's tab and chat address are both gone", () => {
    expect(canRetryTransfer({ stage: "failed", error: "tab-closed", submitted: true })).toBe(false);
    expect(canRetryTransfer({ stage: "failed", error: "tab-closed", submitted: true, chatUrl: "https://gemini.google.com/app/abc123def456" })).toBe(true);
    expect(canRetryTransfer({ stage: "failed", error: "tab-closed", submitted: false })).toBe(true);
    expect(errorWords("tab-closed", "gemini", { submitted: true })).toContain("Gemini's recent chats");
  });
});

// ── The reply, brought back ────────────────────────────────────────────────

const CHAT_URL = "https://gemini.google.com/app/abc123def456";
const REPLY = { text: "Understood. The storage adapter is settled; next is the billing webhook.", partial: false, truncated: false };

describe("Gemini's reply, kept in the project", () => {
  it("waits for the reply after the message is seen, saves it, and only then completes — sent once", async () => {
    const kept: { workspaceId: string; text: string; chatUrl?: string }[] = [];
    const { runner, calls, seen } = rig({
      keepReply: async (run, reply) => {
        kept.push({ workspaceId: run.workspaceId, text: reply.text, ...(reply.chatUrl ? { chatUrl: reply.chatUrl } : {}) });
        return { ok: true, title: "Storage adapter plan", outcome: "added" };
      },
      statuses: [
        { stage: "sending-message" },
        { stage: "verifying-send", ...sent },
        { stage: "waiting-for-reply", ...sent, verified: true, chatUrl: CHAT_URL },
        { stage: "reading-reply", ...sent, verified: true, chatUrl: CHAT_URL, progressChars: 40 },
        { stage: "completed", ...sent, verified: true, chatUrl: CHAT_URL, chatTitle: "Storage adapter plan", reply: REPLY },
      ],
    });
    runner.start({ workspaceId: "w3", provider: "gemini", kind: "project", prepare: prepared() });
    const run = await settle(runner);
    expect(seen.slice(seen.indexOf("verifying-send"))).toEqual(["verifying-send", "waiting-for-reply", "reading-reply", "saving-reply", "completed"]);
    expect(run).toMatchObject({ stage: "completed", verified: true, chatUrl: CHAT_URL, saved: { title: "Storage adapter plan", outcome: "added" } });
    expect(kept).toEqual([{ workspaceId: "w3", text: REPLY.text, chatUrl: CHAT_URL }]);
    expect(calls.filter((call) => call.action === CONTEXT_TRANSFER_ACTIONS.start)).toHaveLength(1);
    expect(stageWords("completed", "gemini", run)).toContain("reply is saved");
    expect(stageWords("completed", "gemini", {})).toContain("Sent.");
    for (const step of VISIBLE_STEPS) expect(["collecting-context", "generating-prompt", "opening-provider", "locating-input", "inserting-context", "sending-message", "verifying-send", "waiting-for-reply", "saving-reply"]).toContain(step.stage);
  });

  it("can't be cancelled while the reply is awaited", async () => {
    const { runner } = rig({
      keepReply: async () => ({ ok: true, title: "t", outcome: "added" }),
      statuses: [{ stage: "waiting-for-reply", ...sent, verified: true }, (got) => (got.filter((call) => call.action === CONTEXT_TRANSFER_ACTIONS.status).length < 40 ? { stage: "waiting-for-reply", ...sent, verified: true } : undefined), { stage: "completed", ...sent, verified: true, reply: REPLY }],
    });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    for (let i = 0; i < 200 && runner.get(ID)?.stage !== "waiting-for-reply"; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runner.cancel(ID)).toBe(false);
    expect(runner.get(ID)?.cancelRefused).toBe(true);
    expect((await settle(runner)).stage).toBe("completed");
  });

  it("says the reply wasn't saved, and Try again saves it without sending again", async () => {
    let attempts = 0;
    const { runner, calls, push } = rig({
      keepReply: async () => (++attempts === 1 ? { ok: false, error: "reply-not-saved", detail: "disk full" } : { ok: true, title: "Saved chat", outcome: "added" }),
      statuses: [{ stage: "completed", ...sent, verified: true, chatUrl: CHAT_URL, reply: REPLY }],
    });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    const failed = await settle(runner);
    expect(failed).toMatchObject({ stage: "failed", error: "reply-not-saved", failedAt: "hubble:saving-reply", detail: "disk full", submitted: true, verified: true });
    expect(canRetryTransfer(failed)).toBe(true);
    expect(errorWords("reply-not-saved", "gemini", failed)).toContain("nothing is sent again");
    push({ stage: "completed", ...sent, verified: true, chatUrl: CHAT_URL, reply: REPLY });
    expect(runner.retry(ID)).toBe(true);
    const done = await settle(runner);
    expect(done).toMatchObject({ stage: "completed", saved: { title: "Saved chat" } });
    // Chrome is asked with the same id and text: its record is final, so it only answers with the reply.
    const starts = calls.filter((call) => call.action === CONTEXT_TRANSFER_ACTIONS.start);
    expect(starts).toHaveLength(2);
    expect(starts[1]!.args).toEqual(starts[0]!.args);
  });

  it("names a failed reply as sent, never as unsent", async () => {
    const { runner } = rig({ keepReply: async () => ({ ok: true, title: "t", outcome: "added" }), statuses: [{ stage: "failed", error: "reply-timeout", failedStage: "waiting-for-reply", ...sent, verified: true }] });
    runner.start({ workspaceId: "w3", provider: "gemini", prepare: prepared() });
    const run = await settle(runner);
    expect(run).toMatchObject({ stage: "failed", error: "reply-timeout", failedAt: "chrome:waiting-for-reply", submitted: true });
    expect(errorWords(run.error, "gemini", run)).toContain("The message was sent");
    expect(canRetryTransfer(run)).toBe(true);
  });

  it("is kept as a conversation at the chat's own address — the person's turn says what was sent, not the carried prompt", () => {
    const input = replyConversationInput(
      { provider: "gemini", kind: "project", startedAt: NOW, completedAt: NOW + 5000, summary: { decisions: 2, constraints: 0, tasks: 1, done: 0, questions: 0, conversations: 1, sources: 1, notes: 0, quoted: 3, named: 0, chars: 9000 } },
      { ...REPLY, chatUrl: CHAT_URL, chatTitle: "Storage adapter plan" },
      "Hubble desktop"
    );
    expect(input).toMatchObject({ provider: "gemini", title: "Storage adapter plan", url: CHAT_URL, method: "page" });
    expect(input.turns).toHaveLength(2);
    expect(input.turns[0]).toMatchObject({ role: "user" });
    expect(input.turns[0]!.text).toContain("Hubble desktop");
    expect(input.turns[0]!.text).toContain("2 decisions");
    expect(input.turns[0]!.text).not.toContain(CONTINUATION_INSTRUCTION);
    expect(input.turns[1]).toEqual({ role: "assistant", text: REPLY.text, at: NOW + 5000 });
    const chosen = replyConversationInput({ provider: "gemini", kind: "selection", request: "Compare these two adapters", startedAt: NOW }, { ...REPLY }, "Hubble desktop");
    expect(chosen.url).toBeUndefined();
    expect(chosen.title).toBe("Hubble desktop — continued in Gemini");
    expect(chosen.turns[0]!.text.startsWith("Compare these two adapters")).toBe(true);
  });

  it("takes the reply from Chrome only on a completed run, bounded", () => {
    expect(readChromeTransferStatus({ transferId: ID, known: true, stage: "reading-reply", submitted: true, verified: true, reply: REPLY }, ID, "gemini")?.reply).toBeUndefined();
    const status = readChromeTransferStatus({ transferId: ID, known: true, stage: "completed", submitted: true, verified: true, reply: { text: "  hello  ", partial: true }, chatTitle: "A\u0007title", progressChars: 5 }, ID, "gemini");
    expect(status).toMatchObject({ reply: { text: "hello", partial: true, truncated: false }, chatTitle: "A title", progressChars: 5 });
  });
});
