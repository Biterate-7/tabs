import { packageTransfer } from "@/lib/ai-transfer/package";
import { cleanBody } from "@/lib/conversations/clean";
import { contentHash } from "@/lib/conversations/hash";
import { AI_EXTENSION_LIMITS } from "./types";
import type { KnowledgeItemRef } from "@/lib/memory/items";
import type { AiProviderId } from "@/lib/providers/registry";
import type { ResourceContent } from "@/lib/resources/types";
import type { Workspace } from "@/lib/workspace/types";
import type { AiExtensionFocus } from "./types";

/**
 * The prompt an extension sends: the parent conversation (and anything else
 * chosen) written up by Use in AI's own packaging (lib/ai-transfer/package →
 * lib/memory/bundle), closed by what the person wants done — the chosen
 * decision, task, finding or message quoted first, then their instruction.
 *
 * The bundle picks the passages the request mentions, so carrying one
 * decision over brings the part of the conversation that decision came from.
 *
 * `context` is the prompt without its closing request: what was carried over,
 * kept on its own so the extension's page can show it apart from the ask.
 *
 * Pure.
 */

const REQUEST_MARK = "**What I want to do now:**";

const FOCUS_INTRO: Record<Exclude<AiExtensionFocus["kind"], "conversation">, string> = {
  decision: "this decision from the conversation",
  task: "this task from the conversation",
  knowledge: "this finding from the conversation",
  question: "this open question from the conversation",
  message: "this message from the conversation",
};

/** A short default instruction per focus, used when the person wrote none. */
export function defaultInstruction(focus: AiExtensionFocus): string {
  switch (focus.kind) {
    case "decision":
      return "Review this decision: what are the strongest alternatives and risks, and what would you do next?";
    case "task":
      return "Help me get this done: break it into concrete steps and point out anything I'm missing.";
    case "knowledge":
      return "Go deeper on this: explain it, check it, and add what matters that isn't said here.";
    case "question":
      return "Help me answer this open question, with your reasoning.";
    case "message":
      return "Continue from this message: build on it and take the work further.";
    case "conversation":
      return "Continue this work: summarise where it stands, then take it further with your own analysis and next steps.";
  }
}

/** What the person asks, as the bundle's closing request: the focus quoted, then their words. */
export function requestOf(focus: AiExtensionFocus, instruction: string): string {
  const ask = instruction.trim() || defaultInstruction(focus);
  if (focus.kind === "conversation" || !focus.text) return ask.slice(0, AI_EXTENSION_LIMITS.instruction);
  const quoted = cleanBody(focus.text, 600).replace(/\s+/g, " ");
  return `Focus on ${FOCUS_INTRO[focus.kind]}: “${quoted}”. ${ask}`.slice(0, AI_EXTENSION_LIMITS.instruction);
}

export type ExtensionPrompt = {
  prompt: string;
  context: string;
  request: string;
  limit: number;
  overLimit: boolean;
  /** Items whose text went with it. */
  sources: KnowledgeItemRef[];
  promptHash: string;
};

export function buildExtensionPrompt(input: {
  workspace: Pick<Workspace, "id" | "name" | "brief" | "tabs" | "notes">;
  parent: KnowledgeItemRef;
  /** Further items of the same project to bring along. */
  extra?: readonly KnowledgeItemRef[];
  contents: ReadonlyMap<string, ResourceContent>;
  provider: AiProviderId;
  focus: AiExtensionFocus;
  instruction: string;
  /** The bundle's room for quoted text (lib/memory/bundle). */
  budget?: number;
}): ExtensionPrompt {
  const request = requestOf(input.focus, input.instruction);
  const refs = [input.parent, ...(input.extra ?? [])].slice(0, AI_EXTENSION_LIMITS.sources);
  const plan = packageTransfer({
    workspace: input.workspace,
    refs,
    contents: input.contents,
    provider: input.provider,
    instructions: request,
    includeBrief: true,
    budget: input.budget ?? 12_000,
    attachOriginals: false,
  });
  const sources = plan.items.filter((item) => item.strategy !== "unavailable").map((item) => item.ref);
  return { ...extensionPromptOf({ text: plan.text, request, limit: plan.limit, sources }), overLimit: plan.overLimit };
}

/**
 * An extension's prompt from text already written — Use in AI's own message
 * (lib/ai-transfer/package), as the person left it in the dialog, edits and
 * all. What is sent is exactly `text`; `context` is it without its closing
 * request, when it has the request's mark.
 */
export function extensionPromptOf(input: { text: string; request: string; limit: number; sources: readonly KnowledgeItemRef[] }): ExtensionPrompt {
  const at = input.text.lastIndexOf(REQUEST_MARK);
  const context = (at === -1 ? input.text : input.text.slice(0, at)).trimEnd();
  return {
    prompt: input.text,
    context,
    request: input.request,
    limit: input.limit,
    overLimit: input.text.length > input.limit,
    sources: input.sources.slice(0, AI_EXTENSION_LIMITS.sources),
    promptHash: contentHash({ text: input.text }),
  };
}
