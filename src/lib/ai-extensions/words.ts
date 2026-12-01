import { aiProviderName } from "@/lib/providers/registry";
import type { AiProviderId } from "@/lib/providers/registry";
import type { AiExtension, AiExtensionError, AiExtensionFocusKind, AiExtensionStage } from "./types";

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
      return "Something went wrong.";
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
