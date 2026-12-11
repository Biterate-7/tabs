import { aiProviderName } from "@/lib/providers/registry";
import type { AiProviderId } from "@/lib/providers/registry";
import type { ContextTransferRun, ContextTransferStage } from "./runner";

/**
 * What a context transfer says on screen: each stage while it runs, and each
 * reason it stopped — the exact stage and what to do next, never "something
 * went wrong" alone.
 */

/** The steps the person sees, in order (the trace keeps the finer ones). */
export const VISIBLE_STEPS: readonly { stage: ContextTransferStage; label: (app: string) => string }[] = [
  { stage: "collecting-context", label: () => "Gathering the project" },
  { stage: "generating-prompt", label: () => "Writing the context" },
  { stage: "opening-provider", label: (app) => `Opening ${app}` },
  { stage: "locating-input", label: (app) => `Finding ${app}'s message box` },
  { stage: "inserting-context", label: () => "Putting the context in" },
  { stage: "sending-message", label: () => "Sending" },
  { stage: "verifying-send", label: (app) => `Checking ${app} received it` },
  { stage: "waiting-for-reply", label: (app) => `${app}'s reply` },
  { stage: "saving-reply", label: () => "Saved to the project" },
];

const ORDER: readonly ContextTransferStage[] = [
  "initializing",
  "collecting-context",
  "generating-prompt",
  "connecting",
  "waiting-for-permission",
  "opening-provider",
  "waiting-for-provider",
  "locating-input",
  "inserting-context",
  "sending-message",
  "verifying-send",
  "waiting-for-reply",
  "reading-reply",
  "saving-reply",
  "completed",
];

/** How far along a stage is, 0..1, for the progress bar. */
export function progressOf(stage: ContextTransferStage): number {
  const at = ORDER.indexOf(stage);
  return at === -1 ? 0 : at / (ORDER.length - 1);
}

/** Which visible step a stage belongs to (an index of VISIBLE_STEPS). */
export function stepIndexOf(stage: ContextTransferStage): number {
  switch (stage) {
    case "initializing":
    case "collecting-context":
      return 0;
    case "generating-prompt":
      return 1;
    case "connecting":
    case "waiting-for-permission":
    case "opening-provider":
    case "waiting-for-provider":
      return 2;
    case "locating-input":
      return 3;
    case "inserting-context":
      return 4;
    case "sending-message":
      return 5;
    case "verifying-send":
      return 6;
    case "waiting-for-reply":
    case "reading-reply":
      return 7;
    case "saving-reply":
      return 8;
    default:
      return VISIBLE_STEPS.length;
  }
}

/** The status line while it runs. */
/** A run's own words: a completed one says whether the reply came back (an older Hubble for Chrome doesn't bring it). */
export function stageWords(stage: ContextTransferStage, provider: AiProviderId, run?: { saved?: unknown }): string {
  const app = aiProviderName(provider);
  switch (stage) {
    case "initializing":
    case "collecting-context":
      return "Gathering the project's conversations, notes and sources…";
    case "generating-prompt":
      return `Writing the context for ${app}…`;
    case "connecting":
      return "Handing it to Hubble for Chrome…";
    case "waiting-for-permission":
      return `Chrome is asking you to let Hubble for Chrome use ${app} — switch to Chrome and choose Allow.`;
    case "opening-provider":
      return `Opening ${app} in Chrome…`;
    case "waiting-for-provider":
      return `Waiting for ${app} to load…`;
    case "locating-input":
      return `Finding ${app}'s message box…`;
    case "inserting-context":
      return `Putting the context into ${app}…`;
    case "sending-message":
      return `Sending it in ${app}…`;
    case "verifying-send":
      return `Checking that ${app} received it…`;
    case "waiting-for-reply":
      return `Sent. Waiting for ${app} to answer…`;
    case "reading-reply":
      return `${app} is answering…`;
    case "saving-reply":
      return `Saving ${app}'s reply to this project…`;
    case "completed":
      return run?.saved ? `${app} answered. Its reply is saved in this project — carry on there or here.` : `Sent. ${app} has your project's context — carry on there.`;
    case "cancelled":
      return "Cancelled. Nothing was sent.";
    case "failed":
      return "Not transferred.";
  }
}

/** Why it stopped, and what to do — one or two sentences. */
export function errorWords(error: string | undefined, provider: AiProviderId, run?: Pick<ContextTransferRun, "submitted">): string {
  const app = aiProviderName(provider);
  const sent = run?.submitted === true;
  switch (error) {
    case "extension-unavailable":
      return "Hubble for Chrome isn't connected. Open Chrome with Hubble for Chrome on, and connect it in Settings → Hubble for Chrome.";
    case "extension-outdated":
      return "Hubble for Chrome needs updating to carry a project into an AI app (version 0.15 or later).";
    case "nothing-to-transfer":
      return "This project has nothing to carry over yet — save a conversation, a source or a note, or add a description.";
    case "over-limit":
      return `The context is longer than Hubble puts into ${app} at once.`;
    case "context-failed":
      return "Hubble couldn't read this project's saved text on this device.";
    case "permission-denied":
      return `Chrome didn't allow Hubble for Chrome to use ${app}. Try again and choose Allow in Chrome's window.`;
    case "sign-in-required":
      return sent ? `The message was sent, but ${app} then asked you to sign in. Sign in there to see it.` : `${app} wants you to sign in. Sign in to ${app} in Chrome, then try again.`;
    case "provider-check":
      return `${app} is showing a human check. Complete it in Chrome yourself, then try again.`;
    case "provider-not-loaded":
      return `${app} took too long to load. Check your connection, then try again.`;
    case "unexpected-page":
      return `${app} opened a page that isn't a new chat, so Hubble didn't type into it.`;
    case "no-composer":
      return `Hubble couldn't find ${app}'s message box. ${app} may have changed its page; try again, or use Copy instead.`;
    case "not-inserted":
      return `The context didn't go into ${app}'s message box whole, so nothing was sent.`;
    case "composer-has-draft":
      return `${app}'s message box already held your own words, so Hubble left it alone. Clear it or open a new chat, then try again.`;
    case "not-submitted":
      return `The context is typed in ${app}, but its send button didn't take it. Try again to press send, or send it yourself in Chrome.`;
    case "send-not-verified":
      return sent
        ? `Send was pressed, but the message didn't show in ${app}'s conversation. Look in ${app} before trying again — trying again only checks, it never sends a second time.`
        : `Hubble can't tell whether the message reached ${app}. Look in ${app}; trying again only checks, it never sends a second time.`;
    case "rate-limited":
      return sent ? `The message was sent, but ${app} says you've reached its usage limit, so it didn't answer.` : `${app} says you've reached its usage limit.`;
    case "no-reply":
      return `The message was sent, but ${app} didn't start answering. Look in ${app}; Try again only reads its answer, it never sends again.`;
    case "reply-timeout":
      return `The message was sent, but ${app}'s answer didn't finish in time. Try again reads it once it's done — nothing is sent again.`;
    case "reply-unreadable":
      return `The message was sent, but Hubble couldn't read ${app}'s answer. Try again reads it again — nothing is sent again.`;
    case "stopped":
      return `The message was sent, but the answer was stopped in ${app} before it finished.`;
    case "reply-not-saved":
      return `${app} answered, but Hubble couldn't save the reply on this device. Try again saves it — nothing is sent again.`;
    case "provider-error":
      return sent ? `The message was sent, but ${app} answered with an error. Try again reads its answer again — nothing is sent again.` : `${app} showed an error.`;
    case "tab-closed":
      return sent ? `The message was sent, but ${app}'s tab was closed before Hubble could confirm it — look for it in ${app}'s recent chats.` : `${app}'s tab was closed before the context was sent.`;
    case "navigated-away":
      return `${app}'s tab moved to another page before Hubble could confirm the message.`;
    case "interrupted":
      return "Chrome stopped this transfer before it finished. Try again — a message that was sent is only checked, never sent twice.";
    case "already-running":
      return "This transfer is already running in Chrome.";
    default:
      return "Hubble for Chrome couldn't finish the transfer.";
  }
}

/** The stage a run stopped in, as the person would say it. */
export function failedAtWords(failedAt: string | undefined, provider: AiProviderId): string | undefined {
  if (!failedAt) return undefined;
  const [, stage] = failedAt.split(":") as [string, ContextTransferStage | undefined];
  if (!stage) return undefined;
  const app = aiProviderName(provider);
  const words: Partial<Record<string, string>> = {
    initializing: "starting",
    "collecting-context": "gathering the project",
    "generating-prompt": "writing the context",
    connecting: "handing it to Hubble for Chrome",
    "waiting-for-permission": "Chrome's permission window",
    "opening-provider": `opening ${app}`,
    "waiting-for-provider": `waiting for ${app} to load`,
    "locating-input": `finding ${app}'s message box`,
    "inserting-context": "putting the context in",
    "sending-message": "sending",
    "verifying-send": `checking ${app} received it`,
    "waiting-for-reply": `waiting for ${app}'s reply`,
    "reading-reply": `reading ${app}'s reply`,
    "saving-reply": "saving the reply to the project",
    "unknown-transfer": "Chrome had no record of it",
  };
  return words[stage] ?? stage;
}

/** Whether Try again does anything useful for this error. */
export function canRetryTransfer(run: Pick<ContextTransferRun, "stage" | "error"> & Partial<Pick<ContextTransferRun, "submitted" | "chatUrl">>): boolean {
  if (run.stage === "cancelled") return true;
  if (run.stage !== "failed") return false;
  // Sent, and both the tab and the chat's address are gone: a check has nothing to look at, and sending again is never done.
  if (run.error === "tab-closed" && run.submitted && !run.chatUrl) return false;
  return !["nothing-to-transfer", "over-limit", "extension-outdated"].includes(run.error ?? "");
}
