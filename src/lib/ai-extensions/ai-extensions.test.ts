import { describe, expect, it } from "vitest";
import { conversationRecordsOf } from "@/lib/conversations/intelligence/canonical";
import { buildConversationIndex, buildCorpus } from "@/lib/conversations/intelligence/corpus";
import { answerQuery, parseQuery } from "@/lib/conversations/intelligence/retrieve";
import { extractConversation } from "@/lib/conversations/intelligence/extract";
import { DEFAULT_INTELLIGENCE_SETTINGS } from "@/lib/conversations/intelligence/settings";
import { HANDOFF_STAGES, handoffErrorOf, readHandoffStatus, stageOfHandoff, transportErrorOf } from "./handoff";
import { buildExtensionPrompt, requestOf } from "./prompt";
import { extensionRecordId, extensionRecordsOf } from "./records";
import {
  addAiExtension,
  extensionContent,
  extensionIdsOfParents,
  extensionText,
  extensionsOfParent,
  newAiExtensionId,
  readAiExtension,
  readAiExtensions,
  removeAiExtensions,
  updateAiExtension,
} from "./store";
import type { ConversationExtraction } from "@/lib/conversations/intelligence/types";
import type { ResourceContent } from "@/lib/resources/types";
import type { Tab } from "@/lib/tabs/types";
import type { Workspace, WorkspaceStore } from "@/lib/workspace/types";
import type { AiExtension } from "./types";

const NOW = 1_780_000_000_000;
const PARENT_TAB = "tab-parent";

function conversationTab(): Tab {
  return {
    id: PARENT_TAB,
    url: "https://chatgpt.com/c/0123456789abcdef",
    title: "Building a SaaS product",
    domain: "chatgpt.com",
    createdAt: NOW - 10_000,
    updatedAt: NOW - 10_000,
    resource: { kind: "conversation", origin: "extension", status: "ready", addedAt: NOW - 10_000, updatedAt: NOW - 10_000, meta: { provider: "chatgpt", conversationId: "0123456789abcdef", turnCount: 2, contentHash: "0123456789abcdef", capture: "page" }, content: { chars: 200, extractedAt: NOW - 10_000, turns: 2 } },
  } as Tab;
}

function workspace(extensions?: AiExtension[]): Workspace {
  return { id: "ws1", name: "Startup", tabs: [conversationTab()], createdAt: NOW - 20_000, updatedAt: NOW - 20_000, ...(extensions ? { aiExtensions: extensions } : {}) };
}

function store(extensions?: AiExtension[]): WorkspaceStore {
  return { version: 1, currentId: "ws1", workspaces: [workspace(extensions)] };
}

function extension(overrides: Partial<AiExtension> = {}): AiExtension {
  return {
    id: "aix_0123456789abcdef01234567",
    parent: { ref: { kind: "source", tabId: PARENT_TAB }, identity: "chatgpt:chat:0123456789abcdef", title: "Building a SaaS product" },
    provider: "claude",
    instruction: "Explore the technical architecture",
    focus: { kind: "conversation" },
    sources: [{ kind: "source", tabId: PARENT_TAB }],
    stage: "preparing",
    createdAt: NOW,
    updatedAt: NOW,
    attempts: 1,
    contextChars: 100,
    promptChars: 140,
    promptHash: "0123456789abcdef",
    ...overrides,
  };
}

const PARENT_CONTENT: ResourceContent = {
  kind: "conversation",
  extractedAt: NOW - 10_000,
  turns: [
    { role: "user", text: "I want to build a SaaS product for invoicing small agencies. Where do I start?" },
    { role: "assistant", text: "Start with the billing workflow. We decided to use Stripe for payments and Postgres for storage." },
  ],
};

describe("records on the project", () => {
  it("re-reads stored extensions field by field and drops what isn't one", () => {
    const good = extension({ stage: "completed", completedAt: NOW + 5, responseChars: 10, responseHash: "fedcba9876543210", chatUrl: "https://claude.ai/chat/abcdef0123456789" });
    const read = readAiExtensions([good, { ...good }, { id: "nope" }, null, { ...good, id: "aix_ffffffffffffffffffffffff", provider: "bard" }]);
    expect(read).toHaveLength(1);
    expect(read[0]).toEqual(good);
  });

  it("never believes a completion without a reply, and keeps chat addresses only on the app's own host", () => {
    expect(readAiExtension(extension({ stage: "completed" }))).toMatchObject({ stage: "failed", error: "save-failed" });
    expect(readAiExtension(extension({ chatUrl: "https://evil.example/chat/1" }))?.chatUrl).toBeUndefined();
    expect(readAiExtension(extension({ chatUrl: "javascript:alert(1)" }))?.chatUrl).toBeUndefined();
    // An error belongs to a failed run only.
    expect(readAiExtension(extension({ stage: "executing", error: "tab-closed" }))?.error).toBeUndefined();
  });

  it("adds, changes and removes one extension; numbering follows creation", () => {
    let next = addAiExtension(store(), "ws1", extension(), NOW);
    next = addAiExtension(next, "ws1", extension({ id: "aix_111111111111111111111111", provider: "gemini", createdAt: NOW + 1 }), NOW);
    expect(addAiExtension(next, "ws1", extension(), NOW)).toBe(next);
    expect(addAiExtension(next, "gone", extension({ id: "aix_222222222222222222222222" }), NOW)).toBe(next);
    next = updateAiExtension(next, "ws1", extension().id, { stage: "failed", error: "tab-closed" }, NOW + 2);
    next = updateAiExtension(next, "ws1", extension().id, { stage: "connecting" }, NOW + 3);
    const list = extensionsOfParent(next.workspaces[0]!, { kind: "source", tabId: PARENT_TAB });
    expect(list.map((entry) => entry.provider)).toEqual(["claude", "gemini"]);
    expect(list[0]).toMatchObject({ stage: "connecting", updatedAt: NOW + 3 });
    expect(list[0]!.error).toBeUndefined();
    expect(extensionIdsOfParents(next.workspaces[0]!, [{ kind: "source", tabId: PARENT_TAB }])).toHaveLength(2);
    const removed = removeAiExtensions(next, "ws1", [extension().id], NOW + 4);
    expect(removed.workspaces[0]!.aiExtensions!.map((entry) => entry.provider)).toEqual(["gemini"]);
    expect(removeAiExtensions(removed, "ws1", ["aix_111111111111111111111111"], NOW).workspaces[0]!.aiExtensions).toBeUndefined();
  });

  it("keeps context, prompt and reply in one content entry", () => {
    const content = extensionContent({ context: "ctx", prompt: "ctx + ask", response: "answer" }, NOW);
    expect(extensionText(content)).toEqual({ context: "ctx", prompt: "ctx + ask", response: "answer" });
    expect(extensionText(extensionContent({ context: "ctx", prompt: "p" }, NOW))).toEqual({ context: "ctx", prompt: "p" });
    expect(newAiExtensionId()).toMatch(/^aix_[0-9a-f]{24}$/);
  });
});

describe("the prompt", () => {
  it("is the conversation as Use in AI packages it, closed by the focus and the instruction", () => {
    const built = buildExtensionPrompt({
      workspace: workspace(),
      parent: { kind: "source", tabId: PARENT_TAB },
      contents: new Map([[PARENT_TAB, PARENT_CONTENT]]),
      provider: "claude",
      focus: { kind: "decision", text: "Use Stripe for payments" },
      instruction: "What are the risks?",
    });
    expect(built.prompt).toContain("Building a SaaS product");
    expect(built.prompt).toContain("Stripe for payments");
    expect(built.prompt.trimEnd().endsWith("What are the risks?")).toBe(true);
    expect(built.context.length).toBeLessThan(built.prompt.length);
    expect(built.context).not.toContain("What I want to do now");
    expect(built.sources).toEqual([{ kind: "source", tabId: PARENT_TAB }]);
    expect(built.overLimit).toBe(false);
    expect(requestOf({ kind: "conversation" }, "")).toMatch(/Continue this work/);
  });
});

describe("the wire from Chrome", () => {
  const ID = "aix_0123456789abcdef01234567";
  it("re-reads every answer and believes a reply only when there is one", () => {
    expect(readHandoffStatus({ handoffId: "other", known: true, stage: "done" }, ID, "claude")).toBeUndefined();
    expect(readHandoffStatus({ handoffId: ID, known: true, stage: "made-up" }, ID, "claude")).toBeUndefined();
    expect(readHandoffStatus({ handoffId: ID, known: true, stage: "done", reply: { text: "  " } }, ID, "claude")).toMatchObject({ stage: "failed", error: "reply-unreadable" });
    expect(readHandoffStatus({ handoffId: ID, known: false }, ID, "claude")).toMatchObject({ stage: "failed", error: "unknown-handoff", known: false });
    const status = readHandoffStatus({ handoffId: ID, known: true, stage: "done", submitted: true, chatUrl: "https://claude.ai/chat/abc12345", reply: { text: "Answer", partial: true }, detail: "a\u0000b" }, ID, "claude");
    expect(status).toMatchObject({ stage: "done", submitted: true, chatUrl: "https://claude.ai/chat/abc12345", reply: { text: "Answer", partial: true, truncated: false }, detail: "a b" });
    expect(readHandoffStatus({ handoffId: ID, known: true, stage: "generating", chatUrl: "https://chatgpt.com/c/123456789" }, ID, "claude")?.chatUrl).toBeUndefined();
  });

  it("maps Chrome's steps and reasons onto Hubble's lifecycle and errors", () => {
    expect(HANDOFF_STAGES.map(stageOfHandoff)).toEqual(["connecting", "connecting", "connecting", "connecting", "transferring", "transferring", "transferring", "executing", "executing", "retrieving", "retrieving", "failed"]);
    expect(handoffErrorOf("permission-timeout")).toBe("permission-denied");
    expect(handoffErrorOf("not-inserted")).toBe("not-submitted");
    expect(handoffErrorOf("unknown-handoff")).toBe("interrupted");
    expect(handoffErrorOf("whatever")).toBe("failed");
    expect(transportErrorOf('Unknown or disallowed browser action "start_ai_handoff".')).toBe("extension-outdated");
    expect(transportErrorOf("desktop-unreachable")).toBe("extension-unavailable");
    expect(transportErrorOf("Timed out waiting for the browser extension to respond.")).toBe("extension-unavailable");
  });
});

describe("in Hubble's intelligence", () => {
  const completed = extension({ stage: "completed", completedAt: NOW + 60_000, submittedAt: NOW + 1_000, responseChars: 120, responseHash: "fedcba9876543210" });
  const reply = "I recommend a modular monolith on Postgres with Stripe Billing. We should use a job queue for invoice generation. Next step: write the invoice schema.";
  const contents = new Map<string, ResourceContent>([
    [PARENT_TAB, PARENT_CONTENT],
    [completed.id, extensionContent({ context: "the whole parent conversation", prompt: "context… What I want to do now: Explore", response: reply }, NOW)],
  ]);

  it("is a child record of its conversation: its ask and its reply, never the context it carried", () => {
    const records = conversationRecordsOf([workspace([completed, extension({ id: "aix_999999999999999999999999" })])], new Map([["ws1", contents]]));
    expect(records).toHaveLength(2);
    const child = records.find((record) => record.extension)!;
    expect(child.id).toBe(extensionRecordId("ws1", completed.id));
    expect(child.extension).toEqual({ id: completed.id, parentId: `ws1:s:${PARENT_TAB}`, parentIdentity: completed.parent.identity });
    expect(child.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(child.messages[0]!.text).toBe("Explore the technical architecture");
    expect(child.messages[1]!.text).toBe(reply);
    expect(child.messages.some((message) => message.text.includes("whole parent conversation"))).toBe(false);
  });

  it("leaves analysis with its parent: no parent, no record", () => {
    const orphan = { ...workspace([completed]), tabs: [] };
    expect(extensionRecordsOf(orphan, contents, () => [])).toEqual([]);
  });

  it("joins its parent's thread as the same problem, and is related to nothing twice", () => {
    const records = conversationRecordsOf([workspace([completed])], new Map([["ws1", contents]]));
    const extractions = new Map<string, ConversationExtraction>(records.map((record) => [record.id, extractConversation(record)]));
    const corpus = buildCorpus({ records, extractions, settings: DEFAULT_INTELLIGENCE_SETTINGS });
    const links = corpus.relations.filter((relation) => relation.extension);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ a: `ws1:s:${PARENT_TAB}`, b: extensionRecordId("ws1", completed.id), level: "same-problem" });
    expect(corpus.relations.filter((relation) => [relation.a, relation.b].sort().join() === [links[0]!.a, links[0]!.b].sort().join())).toHaveLength(1);
    expect(corpus.threads.some((thread) => thread.recordIds.includes(links[0]!.a) && thread.recordIds.includes(links[0]!.b))).toBe(true);
  });
});

describe("found again later", () => {
  const completed = extension({ stage: "completed", completedAt: NOW + 60_000, submittedAt: NOW + 1_000, responseChars: 150, responseHash: "fedcba9876543210" });
  const reply = "I recommend a modular monolith on Postgres. You should use a job queue for invoice generation so PDF rendering never blocks a request. Next step: write the invoice schema.";
  const contents = new Map<string, ResourceContent>([
    [PARENT_TAB, PARENT_CONTENT],
    [completed.id, extensionContent({ context: "context", prompt: "prompt", response: reply }, NOW)],
  ]);
  const records = conversationRecordsOf([workspace([completed])], new Map([["ws1", contents]]));
  const index = buildConversationIndex({ records, extractions: new Map(records.map((record) => [record.id, extractConversation(record)])), settings: DEFAULT_INTELLIGENCE_SETTINGS, now: NOW + 120_000 });
  const childId = extensionRecordId("ws1", completed.id);

  it("Ask finds what the other app suggested, attributed to it", () => {
    const answer = answerQuery(index, parseQuery("What was suggested about the invoice job queue?", NOW + 120_000));
    expect(answer.enough).toBe(true);
    const hit = answer.facts.find((entry) => entry.record.id === childId) ?? answer.conversations.find((entry) => entry.record.id === childId);
    expect(hit).toBeTruthy();
    expect(answer.summary).not.toMatch(/2 analysed conversations/);
  });

  it("the child is counted with its parent, not as a second conversation", () => {
    const answer = answerQuery(index, parseQuery("quantum chromodynamics lattice", NOW + 120_000));
    expect(answer.enough).toBe(false);
    expect(answer.summary).toMatch(/your 1 analysed conversation\b/);
    expect(index.insights.some((insight) => /2 conversations about/.test(insight.title))).toBe(false);
  });
});

describe("diagnostics on the record", () => {
  it("keeps where a run failed and its trace across a reload, drops anything malformed, and forgets the failure point once it runs again", () => {
    const raw = {
      ...extension({ stage: "failed", error: "not-submitted" }),
      failedAt: "chrome:inserting",
      trace: [
        { at: NOW + 2, side: "chrome", stage: "inserting" },
        { at: NOW + 1, side: "hubble", stage: "connecting" },
        { at: NOW + 3, side: "chrome", stage: "failed", error: "not-inserted" },
        { at: NOW + 4, side: "server", stage: "connecting" },
        { at: NOW + 5, side: "chrome", stage: "<script>" },
        { side: "hubble", stage: "saving" },
      ],
    };
    const read = readAiExtension(JSON.parse(JSON.stringify(raw)))!;
    expect(read.failedAt).toBe("chrome:inserting");
    expect(read.trace).toEqual([
      { at: NOW + 1, side: "hubble", stage: "connecting" },
      { at: NOW + 2, side: "chrome", stage: "inserting" },
      { at: NOW + 3, side: "chrome", stage: "failed", error: "not-inserted" },
    ]);
    expect(readAiExtension({ ...raw, failedAt: "evil:<b>" })!.failedAt).toBeUndefined();
    expect(readAiExtension({ ...raw, stage: "connecting", error: undefined })!.failedAt).toBeUndefined();
    const retried = updateAiExtension(store([read]), "ws1", read.id, { stage: "connecting" }, NOW + 10);
    expect(retried.workspaces[0]!.aiExtensions![0]!.failedAt).toBeUndefined();
    expect(retried.workspaces[0]!.aiExtensions![0]!.trace).toHaveLength(3);
  });

  it("reads Chrome's failed step and trace from its answer, and nothing it shouldn't", () => {
    const status = readHandoffStatus(
      { handoffId: "aix_0123456789abcdef01234567", known: true, stage: "failed", error: "no-composer", failedStage: "waiting-for-provider", trace: [{ at: 5, stage: "starting" }, { at: 6, stage: "Bad Stage" }, "x"] },
      "aix_0123456789abcdef01234567",
      "claude"
    )!;
    expect(status.failedStage).toBe("waiting-for-provider");
    expect(status.trace).toEqual([{ at: 5, stage: "starting" }]);
    expect(readHandoffStatus({ handoffId: "aix_0123456789abcdef01234567", known: true, stage: "generating", failedStage: "inserting" }, "aix_0123456789abcdef01234567", "claude")!.failedStage).toBeUndefined();
  });
});
