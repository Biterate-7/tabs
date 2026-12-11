// Continue in <AI app>, in the extension: Hubble Desktop hands over a whole
// project's context-transfer prompt, and Hubble for Chrome carries it into a
// new chat, sends it, confirms the AI app received it, and brings the app's
// reply back for Hubble to keep in the project. Watching the reply is
// ai-handoff.js's (`adopt`): one reply reader, never a second send.
//
//   Hubble Desktop ── start_context_transfer  { transferId, provider, text } ──► start (answers at once)
//                  ── get_context_transfer    { transferId } ─────────────────► where it is
//                  ── cancel_context_transfer { transferId } ─────────────────► stop before sending, if still possible
//
// All three travel as browser commands over the paired link (desktop-link.js,
// src-tauri/src/extension_link.rs); browser-commands.js validates them first.
// The mirror on Hubble's side is src/lib/context-transfer/wire.ts.
//
// ## The stages
//
//   initializing → [waiting-for-permission] → opening-provider →
//   waiting-for-provider → locating-input → inserting-context →
//   sending-message → verifying-send → waiting-for-reply → reading-reply →
//   completed                                            (or failed / cancelled)
//
// "completed" carries the reply. A run that failed after verifying-send was
// sent (`verified`): a retry only reads the reply again.
//
// The steps up to sending are the transfer runner's (ai-transfer.js), which
// owns the tab choice, the message box checks and the send button; its page
// steps live in ai-transfer-page.js, with each app's selectors kept as data
// there. This module adds what a hand-off of the whole project needs on top:
//
//   - verifying-send: the message is said to have arrived only once the
//     conversation on the page (read with ai-pages.js readConversationFromPage,
//     the same reader Save to Hubble uses) shows a turn of the person's that
//     holds Hubble's message. An emptied message box is not enough.
//   - cancel: looked at between steps; text already typed is taken back out of
//     the box (only when it is exactly Hubble's). Once send was pressed the run
//     can't be cancelled — a sent message can't be unsent, and Hubble says so.
//   - retry without a second message: the transfer's id is the transfer
//     runner's opId, and this module's record remembers `submitted`. A retry of
//     a run that was sent only verifies again; one whose send didn't take
//     presses send on the text already typed; only one that never typed runs
//     from the start.
//
// Waits are polls with deadlines, never fixed sleeps. Nothing here logs or
// keeps the prompt or the page's text: stages, counts and reason codes only.
//
// Pure apart from what `deps` provides, so tests drive it with fakes.

import { aiProviderOf, checkPageRead, conversationIdentityOf } from "./ai-pages.js";
import { replyAfterPrompt } from "./ai-handoff.js";
import { TRANSFER_PROVIDERS, isNewChatTab, probeOf } from "./ai-transfer.js";

export const CONTEXT_TRANSFER_ACTIONS = Object.freeze({ start: "start_context_transfer", status: "get_context_transfer", cancel: "cancel_context_transfer" });

export const CONTEXT_TRANSFER_STAGES = Object.freeze([
  "initializing",
  "waiting-for-permission",
  "opening-provider",
  "waiting-for-provider",
  "locating-input",
  "inserting-context",
  "sending-message",
  "verifying-send",
  "waiting-for-reply",
  "reading-reply",
  "completed",
  "failed",
  "cancelled",
]);

export const CONTEXT_TRANSFER_KEY = "hubble_context_transfers";
// Few: a finished run keeps its reply (up to ai-handoff's HANDOFF_REPLY_CHARS) until Hubble has it, in chrome.storage.session's 10 MB.
const KEPT = 8;
export const CONTEXT_TRANSFER_TRACE_KEPT = 40;

export const CONTEXT_TRANSFER_TIMING = {
  /** The sent message showing in the conversation. Apps add the person's turn at once; a slow page gets this long. */
  verifyMs: 30000,
  /** One read: how long the reader may wait for the page to settle. */
  readWaitMs: 4000,
  /** Between two reads. */
  pollMs: 750,
  /** A reopened chat's tab reaching "complete" (verifying again after a retry). */
  tabLoadMs: 30000,
  /** The send button becoming enabled, when a retry presses send on text already typed. */
  submitMs: 45000,
};

const ID = /^[A-Za-z0-9_-]{8,64}$/;
const SIGN_IN_PATH = /^\/(?:login|log-in|signin|sign-in|signup|auth)(?:\/|$)/i;
const SIGN_IN_HOST = /(?:^|\.)accounts\.google\.com$|^auth0?\.openai\.com$|^login\.|^appleid\.apple\.com$/i;

// The transfer runner's states, as this module's stages.
const FROM_TRANSFER = {
  "waiting-for-permission": "waiting-for-permission",
  "opening-provider": "opening-provider",
  "waiting-for-provider": "waiting-for-provider",
  "locating-input": "locating-input",
  attaching: "inserting-context",
  inserting: "inserting-context",
  submitting: "sending-message",
};

// The transfer runner's failures Hubble names as they are; anything else is said as "failed" with the code as detail.
const TRANSFER_ERRORS = new Set(["permission-denied", "permission-timeout", "sign-in-required", "provider-check", "composer-has-draft", "no-composer", "not-inserted", "provider-not-loaded", "unexpected-page", "tab-closed", "already-running"]);

/** Whether the sent message is in the read conversation: a turn of the person's holding it (its start, and its end where shown). */
export function promptIsInConversation(turns, prompt) {
  return Array.isArray(turns) && replyAfterPrompt(turns, prompt) !== undefined;
}

/**
 * The runner. `deps`:
 *   transfers.run(request, { senderTab, report, shouldStop })   ai-transfer.js
 *   step(tabId, name, args)                                     ai-transfer-page.js steps ("submit", "signals")
 *   read(tabId, waitMs)                                         readConversationFromPage's raw answer
 *   tabs.{get, query, create, update}, windows.update, waitForTab(tabId, ms)
 *   cancelPermission(transferId)                                answers a waiting permission window "no"
 *   replies.watch({ handoffId, provider, text, tabId, chatUrl }) ai-handoff.js adopt: reads the reply, never sends
 *   replies.status(id)                                          ai-handoff.js status
 *   store.get(key) / store.set(key, value)                      chrome.storage.session
 *   now(), sleep(ms), log(stage, fields), keepAlive() → stop
 */
export function createContextTransferRunner(deps) {
  /** Runs this worker is doing now, by id. */
  const active = new Map();
  /** Runs the person asked to stop. */
  const cancelling = new Set();

  async function readAll() {
    try {
      const stored = await deps.store.get(CONTEXT_TRANSFER_KEY);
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
        for (const key of Object.keys(patch)) if (patch[key] === undefined) delete next[key];
        if (patch.stage && patch.stage !== before.stage) {
          const entry = { at: deps.now(), stage: patch.stage, ...(patch.error ? { error: patch.error } : {}) };
          next.trace = [...(Array.isArray(before.trace) ? before.trace : []), entry].slice(-CONTEXT_TRANSFER_TRACE_KEPT);
          if (patch.stage === "failed") next.failedStage = patch.failedStage || (before.stage && !["failed", "cancelled", "completed"].includes(before.stage) ? before.stage : "initializing");
          else delete next.failedStage;
          deps.log("context-transfer-stage", {
            transferId: id,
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
          .slice(0, KEPT);
        await deps.store.set(CONTEXT_TRANSFER_KEY, Object.fromEntries(kept));
      } catch {
        // Not remembered: Hubble's own record (submitted) and the transfer runner's opId record still stop a second send.
      }
    });
    return writing;
  }

  async function record(id) {
    await writing;
    return (await readAll())[id];
  }

  /** What Hubble is told: stage, why it stopped, the chat — never the prompt or page text. */
  function view(id, entry) {
    if (!entry) return { transferId: id, known: false, stage: "failed", submitted: false, error: "unknown-transfer" };
    return {
      transferId: id,
      known: true,
      provider: entry.provider,
      stage: entry.stage,
      submitted: entry.submitted === true,
      verified: entry.verified === true,
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.stage === "failed" && entry.failedStage ? { failedStage: entry.failedStage } : {}),
      ...(entry.detail ? { detail: entry.detail } : {}),
      ...(entry.cleared ? { cleared: true } : {}),
      ...(cancelling.has(id) && !["completed", "failed", "cancelled"].includes(entry.stage) ? { cancelRequested: true } : {}),
      ...(Array.isArray(entry.trace) && entry.trace.length > 0 ? { trace: entry.trace } : {}),
      ...(entry.chatUrl ? { chatUrl: entry.chatUrl } : {}),
      ...(entry.chatTitle ? { chatTitle: entry.chatTitle } : {}),
      ...(Number.isInteger(entry.progressChars) ? { progressChars: entry.progressChars } : {}),
      ...(entry.stage === "completed" && entry.reply ? { reply: entry.reply } : {}),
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

  async function activate(tab) {
    try {
      await deps.tabs.update(tab.id, { active: true });
      if (Number.isInteger(tab.windowId)) await deps.windows.update(tab.windowId, { focused: true });
    } catch {
      // Bringing it forward is a courtesy; the transfer's result doesn't depend on it.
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

  /** A tab showing the chat at `url`: one already open, else a new one. */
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
      if (created?.status !== "complete") await deps.waitForTab(created.id, CONTEXT_TRANSFER_TIMING.tabLoadMs);
      return created;
    } catch {
      return undefined;
    }
  }

  /**
   * verifying-send: the sent message, found in the conversation on the page.
   * Resolves when the record is final; never throws. The record keeps
   * `submitted` whatever happens here: a retry only verifies again.
   */
  async function verify(id, provider, text, tabId) {
    await save(id, { stage: "verifying-send", error: undefined, detail: undefined });
    const deadline = deps.now() + CONTEXT_TRANSFER_TIMING.verifyMs;
    let chatUrl = (await record(id))?.chatUrl;
    let lastRead = "";
    for (;;) {
      const tab = await liveTab(tabId);
      if (!tab) return save(id, { stage: "failed", error: "tab-closed", detail: "The tab was closed after the message was sent" });
      const url = tab.url || tab.pendingUrl || "";
      if (aiProviderOf(url) !== provider) {
        let host = "";
        try {
          host = new URL(url).hostname;
        } catch {
          host = "";
        }
        return save(id, { stage: "failed", error: SIGN_IN_HOST.test(host) ? "sign-in-required" : "navigated-away" });
      }
      let path = "";
      try {
        path = new URL(url).pathname;
      } catch {
        path = "";
      }
      if (SIGN_IN_PATH.test(path)) return save(id, { stage: "failed", error: "sign-in-required" });
      const identity = conversationIdentityOf(url);
      if (identity && !identity.key.startsWith(`${provider}:share`)) {
        if (chatUrl && conversationIdentityOf(chatUrl)?.key !== identity.key) return save(id, { stage: "failed", error: "navigated-away" });
        if (!chatUrl) {
          chatUrl = url;
          await save(id, { chatUrl });
        }
      } else if (chatUrl || !isNewChatTab(provider, url)) {
        // It was in its chat and isn't any more, or it is somewhere that is neither the new chat nor a chat.
        return save(id, { stage: "failed", error: "navigated-away" });
      }

      let raw;
      try {
        raw = await deps.read(tabId, CONTEXT_TRANSFER_TIMING.readWaitMs);
      } catch {
        raw = undefined;
      }
      // The app is writing its answer by now: that doesn't make the person's turn any less there.
      const read = checkPageRead(raw && typeof raw === "object" ? { ...raw, responding: false } : raw);
      lastRead = read.ok ? `read ${read.turns.length} turn${read.turns.length === 1 ? "" : "s"}` : `read: ${read.error}`;
      if (read.ok && promptIsInConversation(read.turns, text)) {
        deps.log("context-transfer-verified", { transferId: id, provider, turns: read.turns.length, chat: Boolean(chatUrl) });
        if (!deps.replies) return save(id, { stage: "completed", verified: true, completedAt: deps.now(), ...(chatUrl ? { chatUrl } : {}) });
        await save(id, { verified: true, verifiedAt: deps.now(), ...(chatUrl ? { chatUrl } : {}) });
        return awaitReply(id, provider, text, tabId);
      }
      // The app's own notice in place of the conversation (a sign-in or usage limit on a signed-out account).
      const signals = await step(tabId, "signals", { prompt: text });
      if (signals.ok && signals.notice && signals.notice !== "provider-error") return save(id, { stage: "failed", error: signals.notice, detail: lastRead });
      if (deps.now() >= deadline) return save(id, { stage: "failed", error: "send-not-verified", detail: `The message wasn't seen in the conversation within ${Math.round(CONTEXT_TRANSFER_TIMING.verifyMs / 1000)} s (${lastRead})` });
      await deps.sleep(CONTEXT_TRANSFER_TIMING.pollMs);
    }
  }

  /**
   * waiting-for-reply → reading-reply → completed: the app's answer, read by
   * ai-handoff.js (`adopt`) in the tab the message was sent in, or its chat
   * opened again. `resume`: the reader already has this run (the worker
   * restarted while it read), so it is only followed. Never sends.
   */
  async function awaitReply(id, provider, text, tabId, { resume = false } = {}) {
    const entry = await record(id);
    await save(id, { stage: "waiting-for-reply", error: undefined, detail: undefined });
    const ask = async (first) => {
      try {
        return first ? await deps.replies.watch({ handoffId: id, provider, text, ...(Number.isInteger(tabId) ? { tabId } : {}), ...(entry?.chatUrl ? { chatUrl: entry.chatUrl } : {}) }) : await deps.replies.status(id);
      } catch {
        return undefined;
      }
    };
    let answer = await ask(!resume);
    let quiet = 0;
    for (;;) {
      const seen = answer && typeof answer === "object" ? answer : undefined;
      if (!seen) {
        // The reader didn't answer: a few misses in a row and the run says so (a retry reads again).
        if (++quiet > 5) return save(id, { stage: "failed", error: "reply-unreadable", failedStage: "waiting-for-reply", detail: "The reply reader stopped answering" });
      } else {
        quiet = 0;
        const now = await record(id);
        if (seen.chatUrl && seen.chatUrl !== now?.chatUrl) await save(id, { chatUrl: seen.chatUrl });
        if (seen.stage === "done" && seen.reply && typeof seen.reply.text === "string" && seen.reply.text.trim()) {
          await save(id, { stage: "completed", completedAt: deps.now(), reply: seen.reply, progressChars: undefined, ...(seen.chatTitle ? { chatTitle: seen.chatTitle } : {}) });
          deps.log("context-transfer-reply", { transferId: id, provider, chars: seen.reply.text.length, partial: seen.reply.partial === true });
          return undefined;
        }
        if (seen.stage === "failed" || seen.known === false || seen.stage === "done") {
          const error = seen.known === false || seen.stage === "done" ? "reply-unreadable" : seen.error || "reply-unreadable";
          return save(id, { stage: "failed", error, failedStage: "waiting-for-reply", ...(seen.detail ? { detail: String(seen.detail).slice(0, 200) } : {}) });
        }
        const stage = seen.stage === "generating" || seen.stage === "reading" ? "reading-reply" : "waiting-for-reply";
        await save(id, { stage, ...(Number.isInteger(seen.progressChars) ? { progressChars: seen.progressChars } : {}) });
      }
      await deps.sleep(CONTEXT_TRANSFER_TIMING.pollMs);
      answer = await ask(false);
    }
  }

  /**
   * The whole run: the transfer (permission → tab → box → type → send), then the check that it arrived. Each run from
   * the start is its own attempt with its own transfer opId (`<id>-<attempt>`): the transfer runner answers a finished
   * opId from its record, and only this module knows that a message typed earlier has since gone from the box.
   */
  async function run(id, provider, text) {
    const attempt = ((await record(id))?.attempts || 0) + 1;
    await save(id, { provider, stage: "initializing", submitted: false, typed: undefined, possiblySent: undefined, verified: undefined, error: undefined, detail: undefined, cleared: undefined, attempts: attempt });
    const result = await deps.transfers.run(
      { opId: `${id}-${attempt}`, provider, mode: "send", text, files: [] },
      {
        senderTab: undefined,
        report: (state, where) => {
          const stage = FROM_TRANSFER[state];
          if (stage) void save(id, { stage, ...(Number.isInteger(where?.tabId) ? { tabId: where.tabId } : {}) });
        },
        shouldStop: () => cancelling.has(id),
      }
    );
    const tabId = Number.isInteger(result?.tabId) ? result.tabId : undefined;
    if (!result?.ok) {
      if (result?.error === "cancelled") return save(id, { stage: "cancelled", tabId, cleared: result.cleared === true ? true : undefined });
      const error = TRANSFER_ERRORS.has(result?.error) ? (result.error === "permission-timeout" ? "permission-denied" : result.error) : "failed";
      const detail = typeof result?.detail === "string" ? result.detail : error !== result?.error && typeof result?.error === "string" ? `transfer: ${result.error}` : result?.error === "permission-timeout" ? "Nobody answered Chrome's permission window within 2 minutes" : undefined;
      return save(id, { stage: "failed", error, tabId, ...(detail ? { detail: detail.slice(0, 200) } : {}) });
    }
    if (result.state !== "submitted") {
      // Typed, but the app's send button didn't take it: the message waits in the box, and a retry presses send again.
      return save(id, { stage: "failed", error: "not-submitted", failedStage: "sending-message", detail: typeof result.submitProblem === "string" ? result.submitProblem.slice(0, 200) : undefined, tabId, typed: true });
    }
    // From here on the message is sent: nothing may send it again, and cancelling no longer can.
    cancelling.delete(id);
    await save(id, { submitted: true, typed: undefined, submittedAt: deps.now(), tabId });
    return verify(id, provider, text, tabId);
  }

  /** Text typed in a tab whose send didn't take: press send now (only on Hubble's own text), then verify. */
  async function sendTyped(id, provider, text, tabId) {
    const tab = await liveTab(tabId);
    if (!tab || !isNewChatTab(provider, tab.url)) return run(id, provider, text);
    if (cancelling.has(id)) {
      const cleared = await step(tabId, "clear", { text, waitMs: 2000 });
      return save(id, { stage: "cancelled", cleared: cleared.ok === true && cleared.cleared === true ? true : undefined });
    }
    await activate(tab);
    await save(id, { stage: "sending-message", error: undefined, detail: undefined });
    const sent = await step(tabId, "submit", { probe: probeOf(text), waitMs: CONTEXT_TRANSFER_TIMING.submitMs });
    if (!sent.ok) {
      // The box no longer holds Hubble's text (the person cleared it, or the page reloaded): typed again from the start.
      if (sent.reason === "not-ours" || sent.reason === "no-composer") return run(id, provider, text);
      return save(id, { stage: "failed", error: "not-submitted", failedStage: "sending-message", detail: String(sent.reason || "") });
    }
    cancelling.delete(id);
    await save(id, { submitted: true, typed: undefined, submittedAt: deps.now() });
    return verify(id, provider, text, tabId);
  }

  /**
   * A message already sent — or that may have been, when Chrome stopped the run mid-send: verify it again, in its tab
   * or its chat opened again. Never sends, except Hubble's own text still waiting in the box of a run cut off mid-send.
   */
  async function reverify(id, provider, text, entry) {
    let tab = await liveTab(entry?.tabId);
    const chatUrl = entry?.chatUrl;
    if (tab && chatUrl && conversationIdentityOf(tab.url || "")?.key !== conversationIdentityOf(chatUrl)?.key) tab = undefined;
    if (!entry?.submitted && tab && isNewChatTab(provider, tab.url)) {
      // Cut off mid-send: still in the box means the send never happened, so it is pressed now.
      const probe = await step(tab.id, "probe", { probe: probeOf(text), waitMs: 3000 });
      if (probe.ok && probe.ours) return sendTyped(id, provider, text, tab.id);
    }
    if (!tab && chatUrl) tab = await tabForChat(provider, chatUrl);
    if (!tab) return save(id, { stage: "failed", error: "tab-closed", detail: `${entry?.submitted ? "The message was sent" : "The message may have been sent"}, but its tab is closed and ${TRANSFER_PROVIDERS[provider].name} hadn't given the chat an address yet` });
    await activate(tab);
    await save(id, { tabId: tab.id });
    return verify(id, provider, text, tab.id);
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
        deps.log("context-transfer-error", { transferId: id, detail });
        await save(id, { stage: "failed", error: "failed", detail: `Hubble for Chrome: ${detail}`.slice(0, 200) });
      } finally {
        stop();
        active.delete(id);
        cancelling.delete(id);
      }
    })();
    active.set(id, task);
    return task;
  }

  /**
   * Starts (or continues) a run and answers at once with where it is.
   * `request`: { transferId, provider, text } — validated by browser-commands.js.
   * A completed run asked again brings its chat to the front ("Show in Chrome").
   */
  async function start(request) {
    const { transferId: id, provider, text } = request || {};
    if (!ID.test(id || "") || !TRANSFER_PROVIDERS[provider] || typeof text !== "string" || !text.trim()) return view(id, undefined);
    const entry = await record(id);
    if (active.has(id)) return view(id, entry);
    const known = entry && entry.provider === provider ? entry : undefined;
    if (known?.stage === "completed") {
      let tab = await liveTab(known.tabId);
      if (tab && known.chatUrl && conversationIdentityOf(tab.url || "")?.key !== conversationIdentityOf(known.chatUrl)?.key) tab = undefined;
      if (!tab && known.chatUrl) tab = await tabForChat(provider, known.chatUrl);
      if (tab) {
        await activate(tab);
        if (tab.id !== known.tabId) await save(id, { tabId: tab.id });
      }
      deps.log("context-transfer-focus", { transferId: id, found: Boolean(tab) });
      return view(id, await record(id));
    }
    cancelling.delete(id);
    if (known?.verified && deps.replies) {
      // Sent and seen in the conversation: only the reply is read again.
      void own(id, () => awaitReply(id, provider, text, known.tabId));
    } else if (known?.submitted || known?.possiblySent) {
      // Sent (or maybe sent): only ever checked again — a second message is worse than asking the person to look.
      void own(id, () => reverify(id, provider, text, known));
    } else if (known?.typed && Number.isInteger(known.tabId)) {
      void own(id, () => sendTyped(id, provider, text, known.tabId));
    } else {
      await save(id, { provider, stage: "initializing", startedAt: deps.now(), promptChars: text.length });
      void own(id, () => run(id, provider, text));
    }
    deps.log("context-transfer-start", { transferId: id, provider, resumed: Boolean(known), chars: text.length });
    return view(id, await record(id));
  }

  /** Where a run is. One this worker lost (Chrome stopped it mid-run) is said to be cut off, so Hubble's retry picks it up. */
  async function status({ transferId: id } = {}) {
    if (!ID.test(id || "")) return view(id, undefined);
    const entry = await record(id);
    if (entry && !active.has(id) && entry.verified && deps.replies && (entry.stage === "waiting-for-reply" || entry.stage === "reading-reply")) {
      // The worker restarted while the reply was read: the reader picks its run up again (status), and this follows it.
      void own(id, () => awaitReply(id, entry.provider, "", entry.tabId, { resume: true }));
    } else if (entry && !active.has(id) && !["completed", "failed", "cancelled"].includes(entry.stage)) {
      // Stopped while pressing send, Hubble can't know whether it went: a retry then only checks, never sends blind.
      const midSend = entry.stage === "sending-message" || entry.stage === "verifying-send";
      await save(id, { stage: "failed", error: "interrupted", detail: "Chrome stopped this run before it finished", ...(midSend && !entry.submitted ? { possiblySent: true } : {}) });
    }
    return view(id, await record(id));
  }

  /**
   * Stops a run before its message is sent. Answers at once: `accepted` when
   * the run will stop at its next step (the stage then becomes "cancelled"),
   * or why not — "already-sent" once send was pressed, "finished" when it is over.
   */
  async function cancel({ transferId: id } = {}) {
    if (!ID.test(id || "")) return { ...view(id, undefined), accepted: false, reason: "unknown-transfer" };
    const entry = await record(id);
    if (!entry) return { ...view(id, undefined), accepted: false, reason: "unknown-transfer" };
    if (["completed", "failed", "cancelled"].includes(entry.stage)) return { ...view(id, entry), accepted: false, reason: entry.submitted ? "already-sent" : "finished" };
    if (entry.submitted || ["sending-message", "verifying-send", "waiting-for-reply", "reading-reply"].includes(entry.stage)) return { ...view(id, entry), accepted: false, reason: "already-sent" };
    if (!active.has(id)) {
      await save(id, { stage: "cancelled" });
      return { ...view(id, await record(id)), accepted: true };
    }
    cancelling.add(id);
    deps.log("context-transfer-cancel", { transferId: id, stage: entry.stage });
    // A permission window waiting on the person is answered "no" now, rather than in two minutes.
    try {
      deps.cancelPermission?.(id);
    } catch {
      // The run still stops at its next step.
    }
    return { ...view(id, await record(id)), accepted: true };
  }

  return { start, status, cancel, isActive: (id) => active.has(id) };
}
