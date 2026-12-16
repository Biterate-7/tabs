import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createContextTransferRunner } from "@/lib/context-transfer/runner";
import { CONTEXT_TRANSFER_ACTIONS } from "@/lib/context-transfer/wire";
import { loadWorkspaceStore, saveWorkspaceStore } from "@/lib/workspace/persistence";
import { activityOutcome, contextActivityOf, filterActivity, NO_ACTIVITY_FILTER, replyItemOf, statusWords, summarizeActivity } from "./activity";
import type { ContextActivityEntry } from "./activity";
import { recordContextTransmission, resetContextActivityRecorder, setContextActivityAccess, transferStatusOf, transferWriteOf } from "./recorder";
import { pruneOrphanedTransmissions, readContextTransmissions, writeContextTransmission } from "./store";
import { TRANSMISSION_LIMITS } from "./types";
import type { AiExtension } from "@/lib/ai-extensions/types";
import type { ContextTransferRun, Prepare, TransferCommand } from "@/lib/context-transfer/runner";
import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { ResourceContent } from "@/lib/resources/types";
import type { WorkspaceStore } from "@/lib/workspace/types";
import type { TransmissionWrite } from "./store";

/**
 * Context Activity's rules: one record per send however often its run calls
 * back, never "sent" without the app showing it, a send stays sent when only
 * its reply failed, and each item sees only the sends that carried it.
 */

const NOW = new Date(2026, 11, 13, 22, 42).getTime();
const CHAT: KnowledgeItemRef = { kind: "source", tabId: "t-chat" };
const OTHER: KnowledgeItemRef = { kind: "source", tabId: "t-other" };
const NOTE: KnowledgeItemRef = { kind: "note", noteId: "n-1" };
const ID = "ctx_0123456789abcdef01234567";
const OP = "op_0123456789abcdef0123456789abcdef";

function store(extra: Partial<WorkspaceStore["workspaces"][number]> = {}): WorkspaceStore {
  return { version: 1, currentId: "w1", workspaces: [{ id: "w1", name: "Startup", tabs: [], createdAt: 0, updatedAt: 0, ...extra }] };
}

function write(change: Partial<TransmissionWrite> = {}): TransmissionWrite {
  return { id: ID, channel: "transfer", provider: "gemini", scope: "selection", items: [CHAT], status: "pending", chars: 1200, ...change };
}

const none = () => false;
const named = (extension: AiExtension) => `${extension.provider} ext`;

describe("writing a send", () => {
  it("adds one record, and brings the same record up to date on every later call — never a second", () => {
    let next = writeContextTransmission(store(), "w1", write(), NOW);
    next = writeContextTransmission(next, "w1", write({ status: "pending" }), NOW + 1);
    next = writeContextTransmission(next, "w1", write({ status: "sent", chatUrl: "https://gemini.google.com/app/abc123def456" }), NOW + 2);
    next = writeContextTransmission(next, "w1", write({ status: "sent", chatUrl: "https://gemini.google.com/app/abc123def456" }), NOW + 3);
    const list = next.workspaces[0]!.contextTransmissions!;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: ID, status: "sent", sentAt: NOW + 2, createdAt: NOW, chatUrl: "https://gemini.google.com/app/abc123def456", attempts: 1 });
  });

  it("returns the same store when nothing changed, its project is gone, or the id isn't a run's", () => {
    const first = writeContextTransmission(store(), "w1", write(), NOW);
    expect(writeContextTransmission(first, "w1", write(), NOW + 5)).toBe(first);
    expect(writeContextTransmission(first, "gone", write(), NOW)).toBe(first);
    expect(writeContextTransmission(first, "w1", write({ id: "not-a-run" }), NOW)).toBe(first);
  });

  it("never records a failure as a send, and counts a try again after one", () => {
    let next = writeContextTransmission(store(), "w1", write({ channel: "browser", id: OP }), NOW);
    next = writeContextTransmission(next, "w1", write({ channel: "browser", id: OP, status: "failed", error: "sign-in-required" }), NOW + 1);
    expect(next.workspaces[0]!.contextTransmissions![0]).toMatchObject({ status: "failed", error: "sign-in-required", attempts: 1 });
    expect(next.workspaces[0]!.contextTransmissions![0]!.sentAt).toBeUndefined();
    next = writeContextTransmission(next, "w1", write({ channel: "browser", id: OP, status: "pending" }), NOW + 2);
    next = writeContextTransmission(next, "w1", write({ channel: "browser", id: OP, status: "sent" }), NOW + 3);
    const record = next.workspaces[0]!.contextTransmissions![0]!;
    expect(record).toMatchObject({ status: "sent", attempts: 2, sentAt: NOW + 3 });
    expect(record.error).toBeUndefined();
  });

  it("keeps a sent message sent when what failed afterwards was its reply", () => {
    let next = writeContextTransmission(store(), "w1", write({ status: "sent" }), NOW);
    next = writeContextTransmission(next, "w1", write({ status: "failed", error: "reply-timeout" }), NOW + 1);
    expect(next.workspaces[0]!.contextTransmissions![0]).toMatchObject({ status: "sent", replyError: "reply-timeout" });
  });

  it("keeps every item a send carried, even when a later call names fewer", () => {
    let next = writeContextTransmission(store(), "w1", write({ items: [CHAT, NOTE] }), NOW);
    next = writeContextTransmission(next, "w1", write({ items: [CHAT], status: "sent" }), NOW + 1);
    expect(next.workspaces[0]!.contextTransmissions![0]!.items).toEqual([CHAT, NOTE]);
  });

  it("keeps the newest sends when a project is full", () => {
    let next = store();
    for (let i = 0; i < TRANSMISSION_LIMITS.perProject + 3; i++) next = writeContextTransmission(next, "w1", write({ id: `ctx_${i.toString(16).padStart(24, "0")}`, startedAt: NOW + i }), NOW + i);
    const list = next.workspaces[0]!.contextTransmissions!;
    expect(list).toHaveLength(TRANSMISSION_LIMITS.perProject);
    expect(list.some((record) => record.id === `ctx_${"0".repeat(24)}`)).toBe(false);
  });
});

describe("an item removed for good", () => {
  it("takes the sends that carried only it, and keeps those that are also another item's history", () => {
    const tab = (id: string) => ({ id, url: `https://chatgpt.com/c/${id}`, title: id }) as WorkspaceStore["workspaces"][number]["tabs"][number];
    let next = store({ tabs: [tab("t-other")] });
    next = writeContextTransmission(next, "w1", write({ id: "ctx_000000000000000000000001", items: [CHAT] }), NOW);
    next = writeContextTransmission(next, "w1", write({ id: "ctx_000000000000000000000002", items: [CHAT, OTHER] }), NOW);
    const pruned = pruneOrphanedTransmissions(next, "w1", NOW + 1);
    expect(pruned.removed).toEqual(["ctx_000000000000000000000001"]);
    expect(pruned.store.workspaces[0]!.contextTransmissions!.map((record) => record.id)).toEqual(["ctx_000000000000000000000002"]);
    expect(pruneOrphanedTransmissions(pruned.store, "w1", NOW + 2).store).toBe(pruned.store);
  });
});

describe("reading sends back", () => {
  it("drops what isn't a send, a foreign chat address, and a copy that claims to be sent", () => {
    const list = readContextTransmissions([
      { id: ID, channel: "transfer", provider: "gemini", scope: "project", items: [CHAT], status: "sent", createdAt: NOW, chars: 10, chatUrl: "https://evil.example/app/1" },
      { id: "cpy_0123456789abcdef01234567", channel: "copy", provider: "claude", scope: "selection", items: [CHAT], status: "sent", createdAt: NOW },
      { id: OP, channel: "browser", provider: "nobody", scope: "selection", items: [CHAT], status: "sent", createdAt: NOW },
      { id: "ctx_ffffffffffffffffffffffff", channel: "transfer", provider: "claude", scope: "selection", items: [], status: "sent", createdAt: NOW },
      "junk",
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]!.chatUrl).toBeUndefined();
  });

  it("survives a restart: the project store saved and loaded again keeps every send", () => {
    window.localStorage.clear();
    const saved = writeContextTransmission(store({ tabs: [] }), "w1", write({ status: "sent", request: "Compare the options" }), NOW);
    expect(saveWorkspaceStore(saved)).toBe(true);
    const loaded = loadWorkspaceStore();
    expect(loaded?.workspaces[0]?.contextTransmissions).toEqual(saved.workspaces[0]!.contextTransmissions);
    window.localStorage.clear();
  });
});

describe("a context-transfer run's status", () => {
  const run = (change: Partial<ContextTransferRun>): ContextTransferRun => ({ id: ID, workspaceId: "w1", provider: "gemini", stage: "connecting", submitted: false, verified: false, attempts: 1, startedAt: NOW, updatedAt: NOW, trace: [], ...change });

  it("is sent only once Chrome saw the message; pressed but unseen is unconfirmed", () => {
    expect(transferStatusOf(run({ stage: "sending-message" }))).toBe("pending");
    expect(transferStatusOf(run({ stage: "verifying-send", submitted: true }))).toBe("pending");
    expect(transferStatusOf(run({ stage: "failed", submitted: true }))).toBe("unconfirmed");
    expect(transferStatusOf(run({ stage: "failed" }))).toBe("failed");
    expect(transferStatusOf(run({ stage: "cancelled" }))).toBe("cancelled");
    expect(transferStatusOf(run({ stage: "waiting-for-reply", submitted: true, verified: true }))).toBe("sent");
    expect(transferStatusOf(run({ stage: "failed", submitted: true, verified: true, error: "reply-timeout" }))).toBe("sent");
  });

  it("names where the reply was kept, and a reply's failure as the reply's", () => {
    expect(transferWriteOf(run({ stage: "completed", submitted: true, verified: true, saved: { title: "Gemini · Startup", outcome: "added" } }), { text: "x", items: [CHAT] })).toMatchObject({ status: "sent", reply: { title: "Gemini · Startup" } });
    const failed = transferWriteOf(run({ stage: "failed", submitted: true, verified: true, error: "reply-not-saved" }), { text: "x", items: [CHAT] });
    expect(failed).toMatchObject({ status: "sent", replyError: "reply-not-saved" });
    expect(failed.error).toBeUndefined();
  });
});

describe("the runner records its send as it goes", () => {
  let app: WorkspaceStore;
  const contents = new Map<string, ResourceContent>();
  beforeEach(() => {
    app = store();
    contents.clear();
    setContextActivityAccess({ update: (change) => (app = change(app)), putContent: async (_w, id, content) => void contents.set(id, content), now: () => NOW });
  });
  afterEach(() => resetContextActivityRecorder());

  function chrome(statuses: Record<string, unknown>[]): TransferCommand {
    const queue = [...statuses];
    let last: Record<string, unknown> = {};
    return async (action) => {
      if (action === CONTEXT_TRANSFER_ACTIONS.start) return { ok: true, result: { transferId: ID, known: true, stage: "initializing", submitted: false, verified: false } };
      last = queue.shift() ?? last;
      return { ok: true, result: { transferId: ID, known: true, submitted: false, verified: false, ...last } };
    };
  }
  const prepare: Prepare = async ({ stage }) => {
    stage("generating-prompt");
    return { ok: true, prompt: { text: "## Decisions\n> Use Postgres", limit: 30_000, overLimit: false, counts: { decisions: 1, constraints: 0, tasks: 0, done: 0, questions: 0, conversations: 1, sources: 0, notes: 0, quoted: 1, named: 0 }, sources: [CHAT], items: [CHAT, NOTE], promptHash: "h" } };
  };
  async function finish(runner: ReturnType<typeof createContextTransferRunner>) {
    for (let i = 0; i < 3000 && !["completed", "failed", "cancelled"].includes(runner.get(ID)?.stage ?? ""); i++) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  function runnerWith(command: TransferCommand) {
    let clock = NOW;
    return createContextTransferRunner({
      command,
      now: () => clock,
      sleep: (ms) => new Promise<void>((resolve) => setTimeout(() => ((clock += ms), resolve()), 0)),
      newId: () => ID,
      record: (run, sent) => recordContextTransmission(run.workspaceId, transferWriteOf(run, sent), sent.text),
    });
  }

  it("a confirmed send: one record, sent, with the chat, under every item it drew on, and the exact text kept", async () => {
    const runner = runnerWith(chrome([{ stage: "inserting-context" }, { stage: "verifying-send", submitted: true }, { stage: "completed", submitted: true, verified: true, chatUrl: "https://gemini.google.com/app/abc123def456" }]));
    runner.start({ workspaceId: "w1", provider: "gemini", prepare, kind: "project" });
    await finish(runner);
    const list = app.workspaces[0]!.contextTransmissions!;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: ID, channel: "transfer", scope: "project", provider: "gemini", status: "sent", submitted: true, chatUrl: "https://gemini.google.com/app/abc123def456", items: [CHAT, NOTE], chars: 27 });
    expect(contents.get(ID)?.text).toBe("## Decisions\n> Use Postgres");
    const entries = contextActivityOf(app.workspaces[0]!, NOTE, { running: none, extensionName: named });
    expect(entries.map((entry) => [entry.provider, entry.status, entry.shared])).toEqual([["gemini", "sent", "Project context"]]);
  });

  it("a send Chrome couldn't make is recorded as not sent", async () => {
    const runner = runnerWith(chrome([{ stage: "locating-input" }, { stage: "failed", error: "no-composer", failedStage: "locating-input" }]));
    runner.start({ workspaceId: "w1", provider: "chatgpt", prepare, kind: "selection" });
    await finish(runner);
    const record = app.workspaces[0]!.contextTransmissions![0]!;
    expect(record).toMatchObject({ status: "failed", error: "no-composer" });
    expect(record.sentAt).toBeUndefined();
    const [entry] = contextActivityOf(app.workspaces[0]!, CHAT, { running: none, extensionName: named });
    expect(entry).toMatchObject({ status: "failed", provider: "chatgpt" });
    expect(entry!.problem).toMatch(/ChatGPT's message box/);
  });

  it("a send Hubble never got to start (nothing to carry) leaves no record", async () => {
    const runner = runnerWith(chrome([]));
    runner.start({ workspaceId: "w1", provider: "gemini", prepare: async () => ({ ok: false, error: "nothing-to-transfer" }) });
    await finish(runner);
    expect(app.workspaces[0]!.contextTransmissions).toBeUndefined();
  });
});

describe("an item's Context Activity", () => {
  const sent = (id: string, provider: "claude" | "chatgpt" | "gemini", at: number, items: KnowledgeItemRef[]) => ({ id, channel: "browser" as const, provider, scope: "selection" as const, items, status: "sent" as const, createdAt: at, updatedAt: at, sentAt: at, attempts: 1, chars: 100 });
  const extension: AiExtension = {
    id: "aix_0123456789abcdef01234567",
    parent: { ref: CHAT, identity: "chatgpt:chat:1", title: "Pricing" },
    provider: "claude",
    instruction: "Challenge this",
    focus: { kind: "decision", text: "Charge per seat" },
    sources: [CHAT],
    stage: "executing",
    submitted: true,
    submittedAt: NOW + 30,
    createdAt: NOW + 20,
    updatedAt: NOW + 30,
    attempts: 1,
    contextChars: 50,
    promptChars: 80,
    promptHash: "0123456789abcdef",
  };
  const workspace = {
    aiExtensions: [extension],
    contextTransmissions: [
      sent("op_00000000000000000000000000000001", "chatgpt", NOW + 10, [CHAT, OTHER]),
      sent("op_00000000000000000000000000000002", "gemini", NOW + 40, [OTHER]),
      { ...sent("ctx_000000000000000000000003", "gemini", NOW + 50, [CHAT]), channel: "transfer" as const, status: "pending" as const, sentAt: undefined },
    ],
  };

  it("lists every send that carried it, newest first — and none that didn't", () => {
    const entries = contextActivityOf(workspace, CHAT, { running: none, extensionName: named });
    expect(entries.map((entry) => entry.id)).toEqual(["ctx_000000000000000000000003", "aix_0123456789abcdef01234567", "op_00000000000000000000000000000001"]);
    expect(contextActivityOf(workspace, OTHER, { running: none, extensionName: named }).map((entry) => entry.id)).toEqual(["op_00000000000000000000000000000002", "op_00000000000000000000000000000001"]);
    expect(contextActivityOf(workspace, NOTE, { running: none, extensionName: named })).toEqual([]);
  });

  it("says what was shared from where it is seen", () => {
    const [, ext, both] = contextActivityOf(workspace, CHAT, { noun: "conversation", running: none, extensionName: named });
    expect(ext).toMatchObject({ kind: "extension", status: "sent", awaitingReply: true, shared: "A decision from this conversation", payload: "prompt", request: "Challenge this" });
    expect(both).toMatchObject({ shared: "Selected items · 2", payload: "text" });
  });

  it("reads a pending send this window isn't running as unfinished, and one it is running as sending", () => {
    expect(contextActivityOf(workspace, CHAT, { running: none, extensionName: named })[0]).toMatchObject({ status: "interrupted", problem: "Hubble closed before this was sent." });
    expect(contextActivityOf(workspace, CHAT, { running: (id) => id.startsWith("ctx_"), extensionName: named })[0]).toMatchObject({ status: "pending" });
  });

  it("calls an extension that never reached the app not sent, and one whose reply failed sent", () => {
    const never = { ...extension, stage: "failed" as const, error: "sign-in-required" as const, submitted: undefined };
    delete never.submitted;
    const [failed] = contextActivityOf({ aiExtensions: [never] }, CHAT, { running: none, extensionName: named });
    expect(failed).toMatchObject({ status: "failed" });
    const replyLost = { ...extension, stage: "failed" as const, error: "reply-timeout" as const };
    const [entry] = contextActivityOf({ aiExtensions: [replyLost] }, CHAT, { running: none, extensionName: named });
    expect(entry).toMatchObject({ status: "sent" });
    expect(entry!.problem).toMatch(/^Sent — but the reply didn't come back/);
  });
});

describe("the Context Activity page's reading of sends", () => {
  const entry = (id: string, provider: ContextActivityEntry["provider"], status: ContextActivityEntry["status"], change: Partial<ContextActivityEntry> = {}): ContextActivityEntry => ({
    id,
    kind: "browser",
    provider,
    at: NOW,
    status,
    source: "selection",
    shared: "This conversation",
    items: [CHAT],
    chars: 100,
    attempts: 1,
    payload: "text",
    ...change,
  });
  // Newest first, as contextActivityOf gives them.
  const entries = [entry("op_3", "gemini", "failed"), entry("op_2", "chatgpt", "sent", { reply: { title: "Plan" } }), entry("op_1", "gemini", "pending"), entry("op_0", "chatgpt", "copied")];

  it("counts only what the app showed as sent as sent — a copy, a pending send and a failure are not", () => {
    expect(entries.map(activityOutcome)).toEqual(["not-sent", "sent", "in-progress", "not-sent"]);
    expect(summarizeActivity(entries)).toMatchObject({ total: 4, sent: 1, notSent: 3, providers: ["gemini", "chatgpt"] });
    expect(summarizeActivity(entries).latest?.id).toBe("op_3");
    expect(summarizeActivity([])).toEqual({ total: 0, sent: 0, notSent: 0, providers: [] });
  });

  it("says a send's status in words, with its reply", () => {
    expect(entries.map(statusWords)).toEqual(["Not sent", "Sent · reply saved", "Sending", "Copied"]);
    expect(statusWords({ status: "sent", awaitingReply: true })).toBe("Sent · waiting for reply");
  });

  it("filters by outcome and app, and keeps chronological order either way", () => {
    expect(filterActivity(entries, NO_ACTIVITY_FILTER).map((e) => e.id)).toEqual(["op_3", "op_2", "op_1", "op_0"]);
    expect(filterActivity(entries, { ...NO_ACTIVITY_FILTER, outcome: "sent" }).map((e) => e.id)).toEqual(["op_2"]);
    expect(filterActivity(entries, { ...NO_ACTIVITY_FILTER, outcome: "not-sent" }).map((e) => e.id)).toEqual(["op_3", "op_1", "op_0"]);
    expect(filterActivity(entries, { ...NO_ACTIVITY_FILTER, provider: "gemini", order: "oldest" }).map((e) => e.id)).toEqual(["op_1", "op_3"]);
    // The list it was given is left as it was.
    expect(entries[0]!.id).toBe("op_3");
  });

  it("finds the conversation a reply was kept as: by its id, else by the chat it came from — never for an extension", () => {
    const chat = "https://gemini.google.com/app/abc123";
    const workspace = {
      tabs: [
        { id: "t-reply", url: chat, title: "Plan", resource: { kind: "conversation" } },
        { id: "t-page", url: "https://example.com", title: "Page", resource: { kind: "page" } },
      ],
      notes: [{ id: "n-reply", kind: "conversation", title: "Plan", sourceUrl: "https://claude.ai/chat/0123abcd-4567-89ab-cdef-0123456789ab" }],
    } as unknown as Parameters<typeof replyItemOf>[0];
    const reply = { title: "Plan" };
    expect(replyItemOf(workspace, { kind: "transfer", reply, chatUrl: chat })).toEqual({ kind: "source", tabId: "t-reply" });
    expect(replyItemOf(workspace, { kind: "transfer", reply: { title: "Plan", itemId: "n-reply" } })).toEqual({ kind: "note", noteId: "n-reply" });
    expect(replyItemOf(workspace, { kind: "transfer", reply, chatUrl: "https://claude.ai/chat/0123abcd-4567-89ab-cdef-0123456789ab" })).toEqual({ kind: "note", noteId: "n-reply" });
    expect(replyItemOf(workspace, { kind: "transfer", reply, chatUrl: "https://gemini.google.com/app/other" })).toBeUndefined();
    expect(replyItemOf(workspace, { kind: "transfer", chatUrl: chat })).toBeUndefined();
    expect(replyItemOf(workspace, { kind: "extension", reply, chatUrl: chat })).toBeUndefined();
  });
});
