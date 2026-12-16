# Use in AI

Choose resources in a Hubble project, choose ChatGPT, Claude, Gemini or
Perplexity, add instructions if you like, and Hubble for Chrome opens a new
chat there with the message (and uploaded files' originals) in place — ready
for you to review and send, or sent for you when you chose that for this one
transfer. Without the extension, and in Hubble Desktop, the same button copies
the message and opens the app.

```
Hubble page                         Hubble for Chrome                       AI app tab
───────────                         ─────────────────                       ──────────
ReuseDialog ─ packageTransfer       content script (relay only)
  │ load originals (getFile)          │
  │ sendTransfer ───────────────────► background: only from Hubble's tab
  │   HUBBLE_AI_TRANSFER                │ createTransferRunner
  │                                     │  1 optional host permission ──► permissions/grant.html
  │                                     │  2 a new-chat tab: reuse or open
  │ ◄── HUBBLE_AI_TRANSFER_PROGRESS ─── │  3 wait for load
  │                                     │  4 hubbleTransferStep ──────────► probe → attach → insert → (submit)
  │ ◄── HUBBLE_AI_TRANSFER_RESULT ───── │  5 result, as far as it was seen
```

## Code

| Piece | Where |
|---|---|
| What each item becomes (attach / text / link / unavailable), the message, the all-text alternative, limits | `src/lib/ai-transfer/package.ts` (uses `lib/memory/bundle.ts`, which now names attached files instead of quoting them) |
| Wire format, validation, words for every state and error | `src/lib/ai-transfer/protocol.ts` |
| Page transport (hello, transfer, progress) | `src/lib/ai-transfer/client.ts` |
| One run, from preparing to a result; retries reuse the operation id | `src/hooks/use-ai-transfer.ts` |
| The dialog ("Use in AI", opened from every "Use in AI" action) | `src/components/memory/reuse-dialog.tsx` |
| Provider facts: new-chat address, limits, what is claimed and how it was checked | `src/lib/providers/registry.ts` (`transfer`, `newChatPaths`, `capabilities.insert/attachFiles/autoSubmit`, `liveCheck`) |
| The runner: request check, permission, tab choice, steps, op records | `extension/src/ai-transfer.js` |
| The per-app adapters, injected one step at a time | `extension/src/ai-transfer-page.js` |
| Wiring, sender check, permission window | `extension/background/background.js`, `extension/permissions/grant.*` |
| Relay | `extension/content/content-script.js` |

## Rules it keeps

- **Only what was chosen, only when asked.** Nothing leaves Hubble before the
  person clicks; one project per transfer; nothing is logged but counts and
  states (never message text, file bytes or addresses).
- **Prepare is the default.** Send automatically is chosen per transfer and
  never remembered. The runner presses send only for `mode: "send"`, only on
  a box that still holds Hubble's message, and says *sent* only once the box
  has emptied.
- **Never into the wrong place.** Only a tab on the app's new-chat page is
  reused, and only with an empty box. A box holding the person's draft is
  never touched: a borrowed tab gives way to a new one; a new tab that comes up
  with a draft stops the transfer (`composer-has-draft`).
- **Files go as files where they can, and are never claimed otherwise.** An
  uploaded file's original (from the device's `files` store) is attached first;
  the message then names it instead of quoting it. If the app doesn't show it
  as attached (or asks for a sign-in), the all-text version is typed instead
  and the dialog names each file that didn't attach and why. Links stay links:
  the message says when Hubble has only the address, and the dialog flags
  addresses the AI app can't open (localhost, a private network).
- **Limits are said, not applied silently.** Each app has a message size
  Hubble keeps to (`AI_PROVIDERS[…].transfer.messageChars`: ChatGPT and Claude
  60,000 characters, Gemini 30,000, Perplexity 15,000 — Hubble's own bounds,
  not vendor figures). Over it, the dialog offers a shorter length, fewer
  items, the context as one Markdown file, or copying.
- **Safe to repeat.** Every transfer has an `opId`; its record lives in
  `chrome.storage.session`. A finished one answers again with the same result
  (no second message, no second send); a running one says so; a failed one
  is retried in the same tab when that is still a new chat.
- **Bounded.** Tab load 30 s, message box 15 s, each attach method 8 s,
  insert read-back 5 s, send button 45 s, send confirmation 10 s, permission
  window 2 min. The service worker is kept awake while a transfer runs.

## Permissions

The manifest lists the four apps' origins under `optional_host_permissions`
only. The first transfer to an app opens a small window
(`permissions/grant.html`) that says what the access is for; Chrome's own
prompt follows the person's click on **Allow**. Nothing is requested at
install, and access can be removed in Chrome's extension settings. Saving a
conversation and the popup's Insert keep using `activeTab` as before.

Only Hubble's own page can start a transfer: the background accepts
`HUBBLE_AI_TRANSFER` only from the top frame of a tab on the Hubble origin,
re-checks every field, and accepts a permission answer only from its own
window.

## What works where (2026-10-19)

| | ChatGPT | Claude | Gemini | Perplexity |
|---|---|---|---|---|
| New chat opened or reused, message inserted and read back | **live, signed out** (plain box) · fixture (ProseMirror) | fixture only — signed out, claude.ai goes to sign-in (reported as *sign-in required*) | **live, signed out** (Quill) | **live, signed out** (Lexical, line breaks kept) |
| Existing draft left alone, new tab used | **live** | fixture | **live** | fixture |
| Original file attached | fixture; live signed out the app asked to log in → reported, text version typed | fixture | fixture; live signed out not shown → reported, text version typed | fixture; live signed out the app asked to sign in → reported, text version typed |
| Send automatically | **live, signed out** | fixture | **live, signed out** | **live, signed out** |

"Live, signed out" is Hubble's automated QA in Chrome against the real site
without an account; it is recorded per capability as `liveCheck` in the
registry and shown in Settings → AI apps. Nothing was tried in a signed-in
account. Attaching files has not been seen to succeed on any live app yet,
because every app tried requires a sign-in to upload.

## Website, extension, desktop

- **Website + Hubble for Chrome 0.8.0**: the full transfer.
- **Website without the extension** (or an older one, told apart by the
  hello): *Copy & open <app>* — the all-text message on the clipboard, the app
  in a new tab, and buttons to save uploaded files' originals to attach by
  hand.
- **Hubble Desktop, Hubble for Chrome paired, a saved conversation among the
  chosen items** — from any Use in AI (Home, AI, Library, Graph, a
  conversation's page): an AI Extension (below). **Send to <app>** hands the
  dialog's exact message to Hubble for Chrome, which opens the app, sends it
  once, waits for the reply and brings it back; the reply is kept under the
  first chosen saved conversation, and the dialog says which before it is
  sent.
- **Hubble Desktop otherwise** (no Hubble for Chrome paired, or nothing chosen
  that is a saved conversation to keep the reply under): copy-and-open in the
  default browser — and the dialog says which of the two is missing.

Until 2026-12-01 only a conversation's own page had the automatic handoff;
every other Use in AI in Hubble Desktop (the AI view's "Use … in ChatGPT", a
project's, the Library's, the Graph's) still only copied and opened the app,
saying "Hubble Desktop can't type into your browser". That was the reason Use
in AI "didn't run" from those places.

## Testing

```bash
npx vitest run src/lib/ai-transfer src/components/memory/use-in-ai-dialog.test.tsx src/lib/providers
npx vitest run extension/src/ai-transfer.test.js extension/src/ai-transfer-page.test.js extension/background/ai-transfer.test.js extension/content/ai-transfer-relay.test.js extension/permissions/grant.test.js
```

The adapters are tested against mocked pages shaped like each app's composer.
Apps change their markup without notice: after a layout change, run a prepare
and a send against each app by hand (signed in where you can), and update
`liveCheck` with what you saw.

## AI Extensions: Use in AI from a saved conversation, with the reply brought back

On a saved conversation's page (Conversations → a conversation) **Use in AI**
— on the whole conversation, or from the ••• menu of one decision, task,
finding or open question — carries it into ChatGPT, Claude, Gemini or
Perplexity and keeps what the app answers as an **AI Extension**: a child of
that conversation, never a conversation of its own.

```
Hubble Desktop (webview)                    Rust link            Hubble for Chrome                         AI app tab
────────────────────────                    ─────────            ─────────────────                         ──────────
ExtendInAiDialog
  buildExtensionPrompt (package → bundle)
runner.create  (orchestrator.ts)
  record (stage preparing) + text on disk
  start_ai_handoff {id, provider, text} ──► queued, collected ──► ai-handoff.js  start (answers at once)
                                                                   transfers.run  mode "send", opId = id ─► probe → insert → submit
  get_ai_handoff {id}  (every 1.5 s) ─────► …               ──► status      ◄── watch: readConversationFromPage + "signals"
  ◄── stage, chat address, progress, reply once done                          (Stop button, error/limit/stop banners)
  re-read, bound, write reply, read it back
  stage completed
conversationRecordsOf → child record → extraction, corpus (same-problem link to the parent), threads, memory, Ask
```

| Piece | Where |
|---|---|
| Record, re-read on load, store operations, content entry | `src/lib/ai-extensions/types.ts`, `store.ts` (`Workspace.aiExtensions`; text in the content store under the extension's id) |
| Prompt (the parent packaged by Use in AI, closed by the focus and the instruction) | `src/lib/ai-extensions/prompt.ts` |
| Wire to Chrome, re-reading every answer, stage and error mapping | `src/lib/ai-extensions/handoff.ts` |
| The lifecycle, retries, resuming after a restart | `src/lib/ai-extensions/orchestrator.ts`, `src/hooks/use-ai-extensions.tsx` (one runner, in AppShell) |
| Child records for analysis | `src/lib/ai-extensions/records.ts` (called from `conversationRecordsOf`); the parent link in `corpus.ts` (`Relation.extension`) |
| Words | `src/lib/ai-extensions/words.ts` |
| UI | `src/components/conversations/extend-in-ai-dialog.tsx`, `ai-extensions.tsx`, `conversation-detail.tsx` |
| Chrome's half: send, watch the reply, records | `extension/src/ai-handoff.js`; the page's `signals` step in `ai-transfer-page.js`; validators in `browser-commands.js` |
| The link | `LINK_COMMAND_ACTIONS` in `src-tauri/src/extension_link.rs` (a handoff's prompt may be up to 1 MB of arguments; other commands 64 KB) |

### The lifecycle

Preparing context → Connecting to <app> → Transferring prompt → <app> is
working on it → Retrieving response → Processing knowledge → Saving
extension → Completed, or Failed / Interrupted with the reason in words.

- **Completed only when it is true**: the reply was read whole (no Stop
  button, the same text on two reads in a row, after Hubble's own prompt, no
  error banner), handed over, written to this device, and read back.
- **Never sent twice.** The extension's id is the transfer's `opId`. Once
  Chrome says the prompt was sent, the record keeps `submitted` and the
  chat's address, and **Try again** only reads the reply — in its tab, or in
  that chat opened again. A prompt typed whose send didn't take is sent on
  retry, never typed again.
- **Restarts.** Hubble picks up unfinished runs when it starts (asking Chrome
  without waking it). One that was sent is read again; one that may have
  been mid-send is marked Interrupted for the person to retry.
- **Failures said as they are:** Hubble for Chrome not connected or too old,
  Chrome's permission refused, sign-in or a human check, the person's own
  draft in the box, the app's error or usage-limit banner, a reply stopped
  before the end, no reply, a reply still unfinished after 20 minutes, the
  tab closed or moved to another chat, the reply unreadable, the device
  refusing to save it.

### Diagnostics: one id through Hubble, the link and Chrome

The extension's id (`aix_…`) is the handoff's id everywhere:

- **Hubble Desktop** logs `[Hubble] ai-extension-<event> { id, … }` (created,
  stage, start, received, chrome, poll-failed, failed, completed) in the
  webview console.
- **The link** (debug builds) logs `[hubble-import] command-queued /
  command-finished … handoffId=aix_… error=…`.
- **Hubble for Chrome** logs `[Hubble] ai-handoff-stage { handoffId, stage,
  failedStage?, error?, detail? }` in its service worker, and keeps the run's
  trace (each stage with its time) with the run.

Every record keeps a **trace** of both sides' steps and, when it fails,
**failedAt** — the side and step it stopped in (`hubble:connecting`: Chrome
never collected the request; `chrome:waiting-for-permission`: the
permission window; `chrome:inserting`, `chrome:waiting-for-reply`, …) with a
detail from that step (the link's own reason, the page step's error). The
extension's page and the Use in AI dialog show it ("Stopped at: …"), with the
id, and **Diagnostics → Copy diagnostics** puts the whole trace on the
clipboard — ids, stage names and reason codes only, never prompt or reply
text. While a run is going, the status line shows Chrome's own step — above
all "Chrome is asking you to let Hubble for Chrome use <app> — switch to
Chrome and choose Allow", which used to read only "Connecting to <app>"
while Chrome's permission window waited (behind Hubble) for two minutes.

### Knowledge

A completed extension becomes a child record of Hubble's conversation
intelligence: its messages are the person's ask and the reply — never the
context it carried, which is the parent's and already analysed. Its facts,
names and topics are extracted like any conversation's; the corpus links it
to its parent as the same problem, so it joins the parent's thread, memory,
"Where you left off" and Ask's answers. It is not listed among conversations,
and in the graph and Related lists it appears through its parent. Removing a
conversation removes its extensions and their text.

### Tested

- Unit: `src/lib/ai-extensions/*.test.ts`, `extension/src/ai-handoff.test.js`,
  the `signals` step in `ai-transfer-page.test.js`, validators, the Rust
  link (`cargo test --lib extension_link`), and the conversation page
  (`src/components/conversations/ai-extensions-view.test.tsx`).
- End to end with real Chrome and the real extension against Hubble on the
  dev server: every app simulated at its real host name (streaming, Stop
  button, error and stop banners, a reopened chat that keeps writing), and the
  live sites signed out.

| 2026-11-30 | ChatGPT | Claude | Gemini | Perplexity |
|---|---|---|---|---|
| Simulated at the real host (send, stream, read, save, child, analysis, restart) | completed | completed | completed | completed |
| Live, signed out, headless Chrome | human check shown → reported, not touched | human check shown → reported, not touched | **completed** (a real reply about the carried conversation); once Gemini answered with only its own error line, which was then kept as a reply — now refused as the app's error (unit-tested, not re-seen live) | prompt sent and read; the anonymous quota answered "Sign up and repeat your request" → reported as sign-in required |

Failure paths checked end to end (simulated): the app's error banner, the
person pressing Stop (most apps leave no mark: the press itself is noticed),
the tab closed mid-reply then Try again (read again, not sent again, whole
reply kept), and Hubble closed mid-reply then reopened (picked up, completed,
sent once). Nothing was tried in a signed-in account.

## Continue in Gemini: a whole project carried into a new chat

On a project's page, **Continue in Gemini** writes the project up as a
context-transfer prompt, and Hubble for Chrome opens Gemini, types it, sends
it, and confirms it in Gemini's conversation. It then waits for Gemini's
answer and brings it back: Hubble saves the chat into the project as a Gemini
conversation, at the chat's own address. Nothing is copied or pasted by hand.

In Hubble Desktop, **Use in AI** with Gemini and no saved conversation chosen
runs the same transfer with the dialog's message (`kind: "selection"`), instead
of copy & open. With a saved conversation chosen it is still the AI Extensions
handoff, which keeps the reply under that conversation.

```
Hubble (project page)                          link / page bridge      Hubble for Chrome                       Gemini tab
─────────────────────                          ──────────────────      ─────────────────                       ──────────
ContinueInAiButton → contextTransferRunner (one per app)
  collecting-context  project text (content store) + this project's analysis
                      (shared intelligence processor; waits ≤20 s for its own pending conversations)
  generating-prompt   buildContextTransferPrompt  (lib/context-transfer/prompt.ts)
  connecting          start_context_transfer {transferId, provider, text} ──► context-transfer.js start
                                                                               transfers.run (opId transferId-attempt)
                                                                                 opening-provider → waiting-for-provider
                                                                                 → locating-input → inserting-context
                                                                                 → sending-message (send pressed, box emptied)
                                                                               verify: read the conversation until the
                                                                                 prompt is a user turn ─────────────────► .query-text
                                                                               waiting-for-reply → reading-reply:
                                                                                 ai-handoff.js adopt (reads, never sends)
  get_context_transfer (every 1 s) ◄── stage, submitted, verified, chat address, trace; reply when completed
  saving-reply        keepReply → app-shell saveConversations (lib/context-transfer/reply.ts builds the input)
  completed           only when the message was seen AND the reply is saved in the project
```

| Piece | Where |
|---|---|
| The prompt (instruction first, word for word; sections 1–11; the person's own decisions, tasks and questions only; within the app's message bound) | `src/lib/context-transfer/prompt.ts` |
| Collecting (content store, this project's analysis, the bounded wait) | `src/lib/context-transfer/collect.ts` |
| The run: stages, cancel, Try again as the same run, quiet timeout | `src/lib/context-transfer/runner.ts`, `src/hooks/use-context-transfer.ts` |
| The reply as a project conversation (the person's turn says what was sent, never the carried prompt) | `src/lib/context-transfer/reply.ts`; saved by `keepTransferReply` in `app-shell.tsx` |
| The wire, re-reading every answer ("completed" without `verified` becomes `send-not-verified`) | `src/lib/context-transfer/wire.ts` |
| Words for every stage and reason | `src/lib/context-transfer/words.ts` |
| UI: header button + one status strip (steps, Cancel, Try again / Check again, Show in Chrome, Diagnostics) | `src/components/project/continue-in-ai.tsx` in `project-home.tsx` |
| Chrome's half: orchestration, verification, recovery | `extension/src/context-transfer.js`; the `clear` page step in `ai-transfer-page.js`; validators in `browser-commands.js` |
| The link | `LINK_COMMAND_ACTIONS` in `src-tauri/src/extension_link.rs` (`start_context_transfer` may carry up to 1 MB) |

**Never sent twice.** Each run has one id, used by Hubble, the link and
Chrome. Try again is that same run:
- A message that was seen in the conversation only has its reply read (or saved) again.
- A message that was sent is only checked again.
- Text that was typed but not sent gets its send pressed.
- Text is typed afresh only when nothing was typed.
- A run cut off mid-send is re-checked, and send is pressed only if Hubble's own text is still in a new chat's box.

Cancel stops the run before sending. It answers Chrome's permission window
"no" and closes it, and takes typed text back out of the box. Once send was
pressed, Cancel is refused ("already sent").

**Failures say where they stopped**, as `hubble:<stage>` or `chrome:<stage>`
plus a reason code. The codes are:
- `extension-unavailable`, `extension-outdated`
- `permission-denied`, `sign-in-required`, `provider-check`, `provider-not-loaded`
- `no-composer`, `not-inserted`, `composer-has-draft`, `not-submitted`
- `send-not-verified`, `tab-closed`, `navigated-away`, `interrupted`
- after sending: `no-reply`, `reply-timeout`, `reply-unreadable`, `stopped`, `provider-error`, `rate-limited`, `reply-not-saved` — all say the message was sent

Logs carry ids and codes, never prompt text. Look for `[Hubble] context-transfer-*` in the app console and the extension's service worker.

**Adding an app:** the automation is per adapter (`ai-transfer-page.js` /
`ai-pages.js`). Add the provider to `CONTEXT_PROVIDERS` in
`browser-commands.js` and to `CONTEXT_TRANSFER_PROVIDERS` in `collect.ts`
once its whole path has been checked live: insert, send, and the sent message
read back from its conversation.

Needs Hubble for Chrome 0.15. An older one refuses the action, and Hubble
says it needs updating.

### Tested (2026-12-08)

- Unit tests:
  - `src/lib/context-transfer/context-transfer.test.ts`: prompt, wire, runner, collecting, what Try again offers
  - `extension/src/context-transfer.test.js`
  - the `clear` step in `ai-transfer-page.test.js`
  - `cargo test --lib extension_link` and `import_bridge`
- Live, signed out, headless system Chrome. The real extension (Gemini
  access pre-granted in the copy's manifest) ran against Hubble on the dev
  server (`hubble-app-dev`, page bridge) and real Gemini. The click was a real
  click on **Continue in Gemini** in a seeded project.

| Path | Result |
|---|---|
| Send | completed in ~10 s: one user turn in Gemini holding the whole 5,009-character prompt, sections 1–11, the person's decision and task. Gemini replied by picking up the outstanding task. Show in Chrome afterwards: still one message |
| Clicked as the project opened | waited ~2 s for the conversation's analysis; decision and task carried |
| Cancel while Gemini loads, then Try again | cancelled, Gemini's box empty, no message; Try again sent exactly one |
| No permission granted, Cancel during Chrome's permission window | cancelled, the window closed, nothing sent |
| Gemini tab closed right after send | `tab-closed` (sent). Check again is not offered: there is no tab and no chat address to look at, and it never re-sends |
| No extension | `extension-unavailable` after the 20 s start timeout, stopped at "Opening Gemini" |

Not done live:
- The Hubble Desktop app over the paired link. A freshly built
  `Hubble.exe` can't be run on this machine. That path is the same runner
  with `desktopExtensionLink.command`, and the Rust link tests cover it.
- A signed-in Gemini account.
- Cancel landing in the half-second between typing and sending: the `clear`
  step is unit-tested only.

## Context Activity: where a conversation's context has been sent

Every send of a project's context to another AI app is kept with the
project, and shown for each saved item it carried on a page of its own:
**Context Activity**. A conversation's page (Conversations view) and a
source's or note's details in its project show only a one-line summary
(`ContextActivityLink`: how many sends, the latest, how many weren't sent)
that opens the page.

The page is a compact list beside one open send. Each row says which app,
when, its status (a mark and words, so sent and not-sent never rest on colour
alone), what was shared and, if it went wrong, why. The open send has its
facts, the exact text that went and the reply that came back — each in a box
that scrolls on its own — and its actions: Open in <app>, Open reply, Details
(an AI Extension that didn't finish, for Try again) and Use in AI. Filters
(Sent / Not sent, by app) and order (newest or oldest first); ↑/↓ or j/k move
through the list. Below `lg` the list and the open send take the screen in
turn.

```
navigation (AppShell)
─────────────────────
ContextActivityLink ──nav.open(target)──▶ activityPage state ─▶ <ContextActivityPage>
                                          the view it came from stays mounted, hidden
                                          (ViewCoveredProvider: its shortcuts and drops pause)
Back ─▶ activityPage = null ─▶ that view as it was left, at its scroll position;
        opened from a dialog → focusItem reopens the item's details
the rail, the palette, any link (setView) ─▶ leaves the page
```

```
send path                         record                               status it can claim
─────────                         ──────                               ───────────────────
Use in AI from a conversation     Workspace.aiExtensions (as before)   sent once Chrome saw it sent
Continue in <app>, Use in AI      Workspace.contextTransmissions,      sent only once Chrome saw the
  (Desktop, no conversation)        id = the run's ctx_ id               message in the conversation
Use in AI in Chrome               contextTransmissions, id = op_ id    sent (box emptied) or prepared
Copy & open                       contextTransmissions, id = cpy_ id   copied — never sent
```

| Piece | Where |
|---|---|
| The record, its rules (one per run id, sent stays sent, items only add up), re-reading on load, pruning | `src/lib/context-activity/types.ts`, `store.ts` |
| Each run → its record; the store access AppShell sets; which sends this window is running | `src/lib/context-activity/recorder.ts` |
| One item's activity: AI Extensions + transmissions, newest first, status words, outcome, filters, where a reply was kept | `src/lib/context-activity/activity.ts` |
| The summary link, the navigation context, status marks | `src/components/conversations/context-activity.tsx` |
| The page | `src/components/conversations/context-activity-page.tsx` |
| Pushing it over a view, Back | `src/components/app-shell.tsx` (`activityPage`), `src/hooks/use-view-covered.ts` |

- **Recorded from inside each run**, never by the screen: the context-transfer
  runner's `record` dep (every change once its message exists),
  `useAiTransfer` (start, result), and the dialog's Copy & open. A retry or a
  repeated callback reuses the run's id, so it updates the one record.
- **Never claims more than the run saw.** A reply that failed after the
  message was seen keeps the send `sent`, with `replyError`. A send left
  `pending` by a Hubble that closed reads as "Didn't finish". A transfer that
  failed before anything left Hubble (nothing to carry, too long) leaves no
  record.
- **Local and private like a note.** The record is device-local (sync carries
  neither it nor its text); the text that went is in the content store under
  the record's id, swept with the record. An item removed for good takes
  the sends that carried nothing else with it.
- No destination link is shown unless the app gave the chat's address on its
  own host (signed-out Gemini gives none at verify time).
