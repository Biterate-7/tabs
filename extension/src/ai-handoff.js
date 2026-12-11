// Use in AI from Hubble Desktop, in the extension: carry one prompt into an AI
// app, send it, wait for the app to finish answering, and hand the reply back.
//
//   Hubble Desktop ── start_ai_handoff { handoffId, provider, text, resumeUrl? } ──► this runner (answers at once)
//                 ── get_ai_handoff   { handoffId } ─────────────────────────────► where it is, and the reply once done
//
// Both travel as browser commands over the paired link (desktop-link.js,
// src-tauri/src/extension_link.rs); browser-commands.js validates them first.
// The mirror on Hubble's side is src/lib/ai-extensions/handoff.ts.
//
// ## The run
//
//   1. the transfer (ai-transfer.js) with mode "send": permission, a new-chat
//      tab, the prompt typed and read back, the app's own send button pressed,
//      sent only once the box emptied. Its opId is the handoff id, so a retry
//      never types or sends a second time.
//   2. the reply, watched in that tab: the conversation is read
//      (ai-pages.js readConversationFromPage) again and again. It is done only
//      when the app shows no Stop button, the reply after Hubble's own prompt
//      reads the same twice in a row, and the app shows no error. Waits are
//      polls with deadlines, never fixed sleeps.
//   3. what went wrong, as a reason: the tab closed or moved to another chat,
//      a sign-in page, the app's error or limit banner, a reply stopped before
//      the end, no reply at all, or a reply that never finished in time.
//
// ## Safe to repeat, and to lose
//
// Each run's record lives in chrome.storage.session (it outlives the worker
// going idle). A run already sent is never sent again: asking for it resumes
// the watch in its tab, or — when Chrome restarted and only Hubble remembers
// that it was sent (`resumeUrl`) — in that chat's tab, opened again if need
// be. Nothing here logs a prompt, a reply or an address: stages and counts.
//
// Pure apart from what `deps` provides, so tests drive it with fakes.

import { aiProviderOf, checkPageRead, conversationIdentityOf } from "./ai-pages.js";
import { TRANSFER_PROVIDERS, isNewChatTab, probeOf } from "./ai-transfer.js";

export const HANDOFF_KEY = "hubble_ai_handoffs";
// Few, because a running one keeps its prompt (to find it in the chat after the worker restarts) and a finished one its
// reply, and chrome.storage.session holds 10 MB. The prompt is dropped once the run ends.
const HANDOFFS_KEPT = 8;
/** Stage changes kept per run (a retry adds to the same run's trace). */
export const HANDOFF_TRACE_KEPT = 40;

export const HANDOFF_TIMING = {
  /** A reply that hasn't started this long after sending isn't coming. */
  replyStartMs: 120000,
  /** The longest Hubble waits for a reply to finish (long reasoning replies take minutes). */
  replyMs: 20 * 60 * 1000,
  /** One read: how long the reader may wait for the page to settle. */
  readWaitMs: 10000,
  /** Between two reads. */
  pollMs: 1000,
  /** A reopened chat's tab reaching "complete". */
  tabLoadMs: 30000,
};

/** The longest reply handed back (Hubble keeps up to its storage bound). */
export const HANDOFF_REPLY_CHARS = 400000;

const ID = /^[A-Za-z0-9_-]{8,64}$/;

// Text compared by its letters and digits only: rich editors drop the breaks between paragraphs, and some apps draw a
// question's Markdown (Perplexity, 2026-11-30: a "## heading" shows without its #), so marks and spacing never decide.
const fold = (text) => String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

// A short reply that is only the app saying it failed — never kept as an answer.
const ERROR_REPLY = /^(?:i seem to be (?:encountering|having) (?:an error|trouble)|something went wrong|an error (?:occurred|has occurred)|there was an error generating a response|sorry,? (?:something went wrong|i (?:ran into|encountered) an error)|network error)[.!]?(?:\s+[^.?!]{0,80}\btry\b[^.?!]{0,60}[.?!]?)?\s*$/i;

const TRANSFER_ERRORS = new Set(["permission-denied", "permission-timeout", "sign-in-required", "provider-check", "composer-has-draft", "no-composer", "not-inserted", "provider-not-loaded", "unexpected-page", "tab-closed"]);

/**
 * The reply in a read conversation: every assistant turn after the last user
 * turn that holds Hubble's prompt (found by its start and its end). Undefined
 * when the prompt isn't there (another chat is on screen).
 */
export function replyAfterPrompt(turns, prompt) {
  const head = fold(probeOf(prompt));
  const tail = fold(String(prompt || "").slice(-200)).slice(-60);
  let at = -1;
  turns.forEach((turn, index) => {
    if (turn.role !== "user") return;
    const text = fold(turn.text);
    // The app may fold a long question (ChatGPT shows its start): its start must match, and the end where it shows.
    if (head && text.includes(head) && (text.length < tail.length * 4 || text.includes(tail) || text.length < fold(prompt).length)) at = index;
  });
  if (at === -1) return undefined;
  const replies = turns.slice(at + 1).filter((turn) => turn.role === "assistant");
  return replies.map((turn) => turn.text).join("\n\n").trim();
}

/**
 * The runner. `deps`:
 *   transfers.run(request, { senderTab, report })        ai-transfer.js
 *   step(tabId, name, args)                              ai-transfer-page.js steps ("submit", "signals")
 *   read(tabId, waitMs)                                  readConversationFromPage's raw answer
 *   tabs.{get, query, create, update}, windows.update, waitForTab(tabId, ms)
 *   store.get(key) / store.set(key, value)               chrome.storage.session
 *   now(), sleep(ms), log(stage, fields), keepAlive() → stop
 */
export function createHandoffRunner(deps) {
  /** Runs this worker is doing now, by id. */
  const active = new Map();

  async function readAll() {
    try {
      const stored = await deps.store.get(HANDOFF_KEY);
      return stored && typeof stored === "object" ? stored : {};
    } catch {
      return {};
    }
  }

  // One write at a time, so two runs updating at once never lose each other's change.
  let writing = Promise.resolve();
  function save(id, patch) {
    writing = writing.then(async () => {
      try {
        const all = await readAll();
        const before = all[id] || {};
        const next = { ...before, ...patch, updatedAt: deps.now() };
        if (patch.stage && patch.stage !== before.stage) {
          // The run's trace: each stage it reached, when, and why it stopped — what Hubble shows when a run fails, and
          // the same lines in this worker's log, under the handoff's id (the id Hubble Desktop logs too).
          const entry = { at: deps.now(), stage: patch.stage, ...(patch.error ? { error: patch.error } : {}) };
          next.trace = [...(Array.isArray(before.trace) ? before.trace : []), entry].slice(-HANDOFF_TRACE_KEPT);
          if (patch.stage === "failed") next.failedStage = patch.failedStage || (before.stage && before.stage !== "failed" ? before.stage : "starting");
          else next.failedStage = undefined;
          deps.log("ai-handoff-stage", {
            handoffId: id,
            provider: next.provider,
            stage: patch.stage,
            ...(patch.stage === "failed" ? { failedStage: next.failedStage } : {}),
            ...(patch.error ? { error: patch.error } : {}),
            ...(patch.detail ? { detail: String(patch.detail).slice(0, 200) } : {}),
          });
        }
        all[id] = next;
        const kept = Object.entries(all)
          .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
          .slice(0, HANDOFFS_KEPT);
        await deps.store.set(HANDOFF_KEY, Object.fromEntries(kept));
      } catch {
        // Not remembered: Hubble's own record (submitted, the chat's address) still stops a second send.
      }
    });
    return writing;
  }

  async function record(id) {
    await writing;
    return (await readAll())[id];
  }

  /** What Hubble is told: the stage, why it stopped, the chat, and the reply once there is one — never the prompt. */
  function view(id, entry) {
    if (!entry) return { handoffId: id, known: false, stage: "failed", submitted: false, error: "unknown-handoff" };
    return {
      handoffId: id,
      known: true,
      stage: entry.stage,
      submitted: entry.submitted === true,
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.stage === "failed" && entry.failedStage ? { failedStage: entry.failedStage } : {}),
      ...(entry.detail ? { detail: entry.detail } : {}),
      ...(Array.isArray(entry.trace) && entry.trace.length > 0 ? { trace: entry.trace } : {}),
      ...(entry.chatUrl ? { chatUrl: entry.chatUrl } : {}),
      ...(entry.chatTitle ? { chatTitle: entry.chatTitle } : {}),
      ...(Number.isInteger(entry.progressChars) ? { progressChars: entry.progressChars } : {}),
      ...(entry.stage === "done" && entry.reply ? { reply: entry.reply } : {}),
    };
  }

  async function liveTab(tabId) {
    if (!Number.isInteger(tabId)) return undefined;
    try {
      return await deps.tabs.get(tabId);
    } catch {
      return undefined;
    }
  }

  async function step(tabId, name, args) {
    try {
      const answer = await deps.step(tabId, name, args);
      return answer && typeof answer === "object" ? answer : { ok: false, reason: "page-error" };
    } catch (err) {
      const message = String((err && err.message) || "");
      if (/no tab with id|tab was closed|tab.*removed/i.test(message)) return { ok: false, reason: "tab-closed" };
      return { ok: false, reason: "page-error" };
    }
  }

  /** A tab showing the chat at `url`: one already open, else a new one (only for a chat Hubble already sent into). */
  async function tabForChat(provider, url) {
    const key = conversationIdentityOf(url)?.key;
    if (!key) return undefined;
    let tabs = [];
    try {
      tabs = await deps.tabs.query({ url: TRANSFER_PROVIDERS[provider].hosts.map((host) => `https://${host}/*`) });
    } catch {
      tabs = [];
    }
    const open = tabs.find((tab) => !tab.incognito && conversationIdentityOf(tab.url || "")?.key === key);
    if (open) return open;
    try {
      const created = await deps.tabs.create({ url, active: true });
      if (created?.status !== "complete") await deps.waitForTab(created.id, HANDOFF_TIMING.tabLoadMs);
      return created;
    } catch {
      return undefined;
    }
  }

  /**
   * Watches the reply in `tabId` until it is done or can't be. Resolves when the
   * record is final; never throws.
   */
  async function watch(id, provider, prompt, tabId, { since } = {}) {
    const entry = await record(id);
    // Waits count from the send — or, when the reply is read again later (a retry), from now.
    const started = since ?? (entry?.submittedAt || deps.now());
    let chatKey = entry?.chatUrl ? conversationIdentityOf(entry.chatUrl)?.key : undefined;
    let seenReply = false;
    // Listen for the person's Stop at once — before the first read, which may wait seconds while the app writes.
    await step(tabId, "signals", { prompt, fresh: true });
    let last;
    let same = 0;
    const fail = (error, extra = {}) => save(id, { stage: "failed", error, prompt: undefined, ...extra });
    for (;;) {
      const now = deps.now();
      if (now - started > HANDOFF_TIMING.replyMs) return fail("reply-timeout");
      const tab = await liveTab(tabId);
      if (!tab) return fail("tab-closed");
      const url = tab.url || tab.pendingUrl || "";
      if (aiProviderOf(url) !== provider) {
        let host = "";
        try {
          host = new URL(url).hostname;
        } catch {
          host = "";
        }
        return fail(/accounts\.google|auth\.openai|auth0\.openai|login\.|appleid/i.test(host) ? "sign-in-required" : "navigated-away");
      }
      let path = "";
      try {
        path = new URL(url).pathname;
      } catch {
        path = "";
      }
      if (/^\/(?:login|log-in|signin|sign-in|signup|auth)(?:\/|$)/i.test(path)) return fail("sign-in-required");
      const identity = conversationIdentityOf(url);
      if (identity) {
        if (chatKey && identity.key !== chatKey) return fail("navigated-away");
        if (!chatKey) {
          chatKey = identity.key;
          await save(id, { chatUrl: url });
        }
      } else if (chatKey || (seenReply && !isNewChatTab(provider, url))) {
        // It was in its chat, and isn't any more (a new chat, the app's home): the person moved on.
        return fail("navigated-away");
      }

      let raw;
      try {
        raw = await deps.read(tabId, HANDOFF_TIMING.readWaitMs);
      } catch {
        raw = undefined;
      }
      const signals = await step(tabId, "signals", { prompt });
      const read = checkPageRead(raw ? { ...raw, responding: false } : raw);
      const responding = raw?.responding === true || signals.responding === true;
      const reply = read.ok ? replyAfterPrompt(read.turns, prompt) : undefined;

      if (reply) {
        seenReply = true;
        if (responding) {
          same = 0;
          last = undefined;
          await save(id, { stage: "generating", progressChars: reply.length });
        } else if (signals.notice) {
          // The app's error, limit or sign-in notice where the reply should be (Perplexity signed out answers
          // "Sign up and repeat your request" in place of a reply): never kept as the reply.
          return fail(signals.notice);
        } else if (reply.length < 400 && ERROR_REPLY.test(reply.trim())) {
          // The app's own error, written as the reply (Gemini, live 2026-11-30: "I seem to be encountering an error.").
          return fail("provider-error");
        } else if (signals.stopped) {
          return fail("stopped", { progressChars: reply.length });
        } else {
          same = reply === last ? same + 1 : 1;
          last = reply;
          if (same >= 2) {
            const text = reply.slice(0, HANDOFF_REPLY_CHARS);
            await save(id, {
              stage: "done",
              prompt: undefined,
              progressChars: text.length,
              chatTitle: typeof raw?.title === "string" ? raw.title.slice(0, 300) : undefined,
              reply: { text, partial: read.partial === true, truncated: raw?.truncated === true || reply.length > HANDOFF_REPLY_CHARS },
            });
            deps.log("ai-handoff-reply", { handoffId: id, provider, chars: text.length, partial: read.partial === true });
            return undefined;
          }
          await save(id, { stage: "reading", progressChars: reply.length });
        }
      } else {
        if (signals.notice) return fail(signals.notice);
        // The chat it was sent into is on screen, yet Hubble's prompt can't be found in what was read: a reading problem.
        if (read.ok && reply === undefined && now - started > HANDOFF_TIMING.replyStartMs) return fail(chatKey ? "reply-unreadable" : "navigated-away");
        if (!responding && now - started > HANDOFF_TIMING.replyStartMs) return fail(seenReply ? "reply-unreadable" : "no-reply");
        await save(id, { stage: responding ? "generating" : "waiting-for-reply" });
      }
      await deps.sleep(HANDOFF_TIMING.pollMs);
    }
  }

  /** Runs `work` as this worker's run for `id`, kept awake, never twice at once. */
  function own(id, work) {
    if (active.has(id)) return active.get(id);
    const stop = deps.keepAlive();
    const task = (async () => {
      try {
        await work();
      } catch (err) {
        const detail = String((err && err.message) || err).slice(0, 200);
        deps.log("ai-handoff-error", { handoffId: id, detail });
        await save(id, { stage: "failed", error: "failed", detail: `Hubble for Chrome: ${detail}`.slice(0, 200) });
      } finally {
        stop();
        active.delete(id);
      }
    })();
    active.set(id, task);
    return task;
  }

  /** The run from the start: transfer (sending), then the reply. */
  async function run(id, provider, text) {
    const result = await deps.transfers.run(
      { opId: id, provider, mode: "send", text, files: [] },
      {
        senderTab: undefined,
        // Finding the message box is part of waiting for the app here: Hubble Desktops before the context transfer know no "locating-input".
        report: (state) => void save(id, { stage: state === "locating-input" ? "waiting-for-provider" : ["waiting-for-permission", "opening-provider", "waiting-for-provider", "attaching", "inserting", "submitting"].includes(state) ? state : "starting" }),
      }
    );
    const tabId = Number.isInteger(result?.tabId) ? result.tabId : undefined;
    if (!result?.ok) {
      const error = TRANSFER_ERRORS.has(result?.error) ? result.error : result?.error === "already-running" ? "failed" : "not-submitted";
      // The transfer's own reason goes along when it isn't one Hubble names (a page step's error, an attach problem).
      const detail = typeof result?.detail === "string" ? result.detail : error !== result?.error && typeof result?.error === "string" ? `transfer: ${result.error}` : undefined;
      return save(id, { stage: "failed", error, tabId, prompt: undefined, ...(detail ? { detail: detail.slice(0, 200) } : {}) });
    }
    if (result.state !== "submitted") {
      // Typed, but the app's send button didn't take it: the prompt waits in the box, and a retry presses send again.
      return save(id, { stage: "failed", error: "not-submitted", detail: typeof result.submitProblem === "string" ? result.submitProblem.slice(0, 200) : undefined, tabId, typed: true, prompt: undefined });
    }
    await save(id, { stage: "waiting-for-reply", submitted: true, submittedAt: deps.now(), tabId });
    return watch(id, provider, text, tabId);
  }

  /** A prompt typed in a tab whose send didn't take: send it now (only Hubble's own text), then the reply. */
  async function sendTyped(id, provider, text, tabId) {
    const tab = await liveTab(tabId);
    if (!tab || !isNewChatTab(provider, tab.url)) return run(id, provider, text);
    await save(id, { stage: "submitting", error: undefined, detail: undefined });
    const sent = await step(tabId, "submit", { probe: probeOf(text), waitMs: 45000 });
    if (!sent.ok) {
      if (sent.reason === "not-ours" || sent.reason === "no-composer") return run(id, provider, text);
      return save(id, { stage: "failed", error: "not-submitted", detail: sent.reason, prompt: undefined });
    }
    await save(id, { stage: "waiting-for-reply", submitted: true, submittedAt: deps.now(), tabId, typed: false });
    return watch(id, provider, text, tabId);
  }

  /** Reads the reply of a prompt already sent: in its tab, or its chat opened again. Never sends. */
  async function reread(id, provider, text, entry, resumeUrl) {
    await save(id, { stage: "waiting-for-reply", submitted: true, error: undefined, detail: undefined });
    let tab = await liveTab(entry?.tabId);
    const chatUrl = entry?.chatUrl || resumeUrl;
    if (tab && chatUrl && conversationIdentityOf(tab.url || "")?.key !== conversationIdentityOf(chatUrl)?.key) tab = undefined;
    if (!tab && chatUrl) tab = await tabForChat(provider, chatUrl);
    if (!tab) return save(id, { stage: "failed", error: "tab-closed", prompt: undefined });
    await save(id, { tabId: tab.id, ...(chatUrl ? { chatUrl } : {}) });
    return watch(id, provider, text, tab.id, { since: deps.now() });
  }

  /**
   * Starts (or continues) a run and answers at once with where it is.
   * `request`: { handoffId, provider, text, resumeUrl? } — validated by browser-commands.js.
   */
  async function start(request) {
    const { handoffId: id, provider, text, resumeUrl } = request;
    if (!ID.test(id || "") || !TRANSFER_PROVIDERS[provider]) return view(id, undefined);
    const entry = await record(id);
    if (active.has(id) || entry?.stage === "done") return view(id, entry);
    const known = entry && entry.provider === provider;
    if ((known && entry.submitted) || (resumeUrl && conversationIdentityOf(resumeUrl))) {
      // Sent before: only read. (Hubble passes resumeUrl only for a prompt it was told was sent.)
      await save(id, { provider, prompt: text });
      void own(id, () => reread(id, provider, text, known ? entry : undefined, resumeUrl));
    } else if (known && entry.typed && Number.isInteger(entry.tabId)) {
      await save(id, { prompt: text });
      void own(id, () => sendTyped(id, provider, text, entry.tabId));
    } else {
      await save(id, { provider, stage: "starting", submitted: false, error: undefined, detail: undefined, startedAt: deps.now(), prompt: text });
      void own(id, () => run(id, provider, text));
    }
    deps.log("ai-handoff-start", { handoffId: id, provider, resumed: Boolean(known), chars: String(text || "").length });
    return view(id, await record(id));
  }

  /**
   * Watches the reply to a prompt someone else already sent — the context
   * transfer (context-transfer.js), once it saw its message in the
   * conversation. Never sends: it only reads, in `tabId` or the chat at
   * `chatUrl`. Answers at once; `status` follows it like any run.
   */
  async function adopt({ handoffId: id, provider, text, tabId, chatUrl } = {}) {
    if (!ID.test(id || "") || !TRANSFER_PROVIDERS[provider] || typeof text !== "string" || !text.trim()) return view(id, undefined);
    if (active.has(id)) return view(id, await record(id));
    await save(id, { provider, prompt: text, submitted: true, submittedAt: deps.now(), tabId: Number.isInteger(tabId) ? tabId : undefined, chatUrl: chatUrl || undefined, reply: undefined, error: undefined, detail: undefined, typed: false });
    void own(id, () => reread(id, provider, text, { tabId, chatUrl }, undefined));
    deps.log("ai-handoff-adopt", { handoffId: id, provider });
    return view(id, await record(id));
  }

  /**
   * Where a run is. A run this worker lost (Chrome stopped it mid-watch) is
   * picked up again here when its prompt was sent — the reply is read, nothing is sent.
   */
  async function status({ handoffId: id }) {
    const entry = await record(id);
    if (entry && !active.has(id) && entry.submitted && !["done", "failed"].includes(entry.stage) && Number.isInteger(entry.tabId) && typeof entry.prompt === "string") {
      void own(id, () => watch(id, entry.provider, entry.prompt, entry.tabId));
    } else if (entry && !active.has(id) && !["done", "failed"].includes(entry.stage)) {
      // Cut off (the worker stopped): said as it is, so Hubble's retry picks it up.
      await save(id, { stage: "failed", error: entry.submitted ? "reply-unreadable" : "not-submitted", detail: "Chrome stopped this run", prompt: undefined });
    }
    return view(id, await record(id));
  }

  return { start, status, adopt, isActive: (id) => active.has(id) };
}
