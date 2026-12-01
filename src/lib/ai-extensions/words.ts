import { aiProviderName } from "@/lib/providers/registry";
import type { AiProviderId } from "@/lib/providers/registry";
import type { AiExtension, AiExtensionError, AiExtensionFocusKind, AiExtensionStage } from "./types";
import type { HandoffStage } from "./handoff";

/** Each lifecycle stage in a few words, for the status line. */
export function stageWords(stage: AiExtensionStage, provider: AiProviderId): string {
  const app = aiProviderName(provider);
  switch (stage) {
    case "preparing":
      return "Preparing context";
    case "connecting":
      return `Connecting to ${app}`;
    case "transferring":
      return "Transferring prompt";
    case "executing":
      return `${app} is working on it`;
    case "retrieving":
      return "Retrieving response";
    case "processing":
      return "Processing knowledge";
    case "saving":
      return "Saving extension";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "interrupted":
      return "Interrupted";
  }
}

/**
 * Chrome's own step while a run is under way, for the status line — the one
 * thing Hubble's stages can't say on their own: that Chrome is waiting for the
 * person (its permission window), or which part of sending it is on.
 */
export function handoffStepWords(step: HandoffStage | undefined, provider: AiProviderId): string | undefined {
  const app = aiProviderName(provider);
  switch (step) {
    case "waiting-for-permission":
      return `Chrome is asking you to let Hubble for Chrome use ${app} — switch to Chrome and choose Allow`;
    case "opening-provider":
      return `Opening ${app} in Chrome`;
    case "waiting-for-provider":
      return `Waiting for ${app} to load`;
    case "inserting":
      return "Typing the prompt";
    case "submitting":
      return "Sending the prompt";
    case "waiting-for-reply":
      return `Sent — waiting for ${app} to answer`;
    case "generating":
      return `${app} is writing`;
    case "reading":
      return `Reading ${app}'s reply`;
    default:
      return undefined;
  }
}

const STEP_NAMES: Record<string, string> = {
  "hubble:preparing": "Hubble Desktop, preparing the prompt",
  "hubble:connecting": "Hubble Desktop, handing the prompt to Hubble for Chrome",
  "hubble:transferring": "Hubble Desktop, waiting for Chrome to send the prompt",
  "hubble:executing": "Hubble Desktop, waiting for the reply",
  "hubble:retrieving": "Hubble Desktop, taking the reply from Chrome",
  "hubble:processing": "Hubble Desktop, reading the reply",
  "hubble:saving": "Hubble Desktop, saving the reply on this device",
  "chrome:starting": "Hubble for Chrome, starting",
  "chrome:waiting-for-permission": "Hubble for Chrome, waiting for you to allow access",
  "chrome:opening-provider": "Hubble for Chrome, opening the AI app",
  "chrome:waiting-for-provider": "Hubble for Chrome, waiting for the AI app to load",
  "chrome:attaching": "Hubble for Chrome, attaching files",
  "chrome:inserting": "Hubble for Chrome, typing the prompt",
  "chrome:submitting": "Hubble for Chrome, pressing send",
  "chrome:waiting-for-reply": "Hubble for Chrome, waiting for the reply to start",
  "chrome:generating": "Hubble for Chrome, watching the reply being written",
  "chrome:reading": "Hubble for Chrome, reading the finished reply",
  "chrome:unknown-handoff": "Hubble for Chrome, which had no record of this run",
};

/** Where a run failed (`AiExtension.failedAt`), in words: the side and the step. */
export function failedAtWords(failedAt: string | undefined): string | undefined {
  if (!failedAt) return undefined;
  return STEP_NAMES[failedAt] ?? failedAt.replace(":", " · ");
}

/** The steps shown as a progress list, in order. */
export const LIFECYCLE: readonly AiExtensionStage[] = ["preparing", "connecting", "transferring", "executing", "retrieving", "processing", "saving", "completed"];

/** Why it didn't complete, in words — and what to do about it where there is something. */
export function errorWords(error: AiExtensionError | undefined, provider: AiProviderId): string {
  const app = aiProviderName(provider);
  switch (error) {
    case "extension-unavailable":
      return "Hubble couldn't reach Hubble for Chrome. Open Chrome and check it is connected to Hubble Desktop.";
    case "extension-outdated":
      return "Hubble for Chrome needs an update to carry conversations into AI apps and bring the reply back.";
    case "not-supported":
      return `Hubble can't run this in ${app} yet.`;
    case "permission-denied":
      return `Chrome didn't allow Hubble for Chrome to use ${app}. Try again and choose Allow.`;
    case "sign-in-required":
      return `${app} asked you to sign in. Sign in in Chrome, then try again.`;
    case "provider-check":
      return `${app} is showing a human check. Finish it in Chrome, then try again.`;
    case "composer-has-draft":
      return `${app}'s message box already held your own draft, so Hubble left it alone.`;
    case "not-submitted":
      return `The prompt couldn't be sent in ${app}.`;
    case "provider-error":
      return `${app} showed an error instead of a reply.`;
    case "rate-limited":
      return `${app} said you've reached its usage limit.`;
    case "stopped":
      return `The reply was stopped before ${app} finished it.`;
    case "no-reply":
      return `${app} didn't start a reply.`;
    case "reply-timeout":
      return `${app} was still not finished when Hubble stopped waiting.`;
    case "reply-unreadable":
      return `Hubble couldn't read ${app}'s reply from the page.`;
    case "tab-closed":
      return `The ${app} tab was closed before the reply was read.`;
    case "navigated-away":
      return `The ${app} tab moved to another page before the reply was read.`;
    case "save-failed":
      return "The reply couldn't be saved on this device.";
    case "interrupted":
      return "Hubble or Chrome closed while this was running.";
    case "failed":
    case undefined:
      // Never on its own: the detail and the step it failed at (failedAtWords) are shown with it.
      return "It stopped unexpectedly.";
  }
}

/** Whether trying again can help (the same extension; a prompt already sent is only read again). */
export function canRetry(extension: Pick<AiExtension, "stage" | "error">): boolean {
  return (extension.stage === "failed" || extension.stage === "interrupted") && extension.error !== "not-supported";
}

export const FOCUS_LABEL: Record<AiExtensionFocusKind, string> = {
  conversation: "The whole conversation",
  decision: "A decision",
  task: "A task",
  knowledge: "A finding",
  question: "An open question",
  message: "A message",
};
