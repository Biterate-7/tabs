import { buildCorpus, deriveIndex, isCurrent } from "@/lib/conversations/intelligence/corpus";
import { loadIntelligenceSettings } from "@/lib/conversations/intelligence/settings";
import { knowledgeItemsOf } from "@/lib/memory/items";
import { buildContextTransferPrompt } from "./prompt";
import type { ConversationExtraction, ConversationIndex, ConversationRecord } from "@/lib/conversations/intelligence/types";
import type { IntelligenceSettings } from "@/lib/conversations/intelligence/settings";
import type { AiProviderId } from "@/lib/providers/registry";
import type { ResourceContent } from "@/lib/resources/types";
import type { Workspace } from "@/lib/workspace/types";
import type { Prepare } from "./runner";

/**
 * collecting-context and generating-prompt: what the runner's `prepare`
 * does — the project's saved text read from this device, its conversations'
 * analysis taken from the app's shared intelligence processor (the same one
 * Conversations and Home read; nothing is analysed again here), and the
 * prompt written from both.
 */

/** What the shared processor holds, as far as this needs it. */
export type AnalysisSource = {
  records: readonly ConversationRecord[];
  extractions: ReadonlyMap<string, ConversationExtraction>;
  failed: ReadonlyMap<string, unknown>;
  /** The processor is working through conversations now. */
  running?: boolean;
  /** Asks it to start a run now rather than after its background delay. */
  processNow?: () => void;
};

/**
 * How long collecting-context waits for this project's own conversations to
 * be analysed: one saved moments before is otherwise carried as quoted text
 * only, without its decisions and tasks listed. Past this the prompt is
 * written with what is ready — never a failure.
 */
export const ANALYSIS_WAIT = { maxMs: 20_000, pollMs: 250 } as const;

/** This project's conversations not analysed yet (and not failed): what the wait is for. */
export function pendingAnalysis(workspace: Pick<Workspace, "id" | "tabs">, analysis: AnalysisSource | null | undefined): number {
  if (!analysis) return 0;
  const records = analysis.records.filter((record) => record.workspaceId === workspace.id);
  const pending = records.filter((record) => !analysis.failed.has(record.id) && !isCurrent(record, analysis.extractions.get(record.id))).length;
  // Saved conversations whose records aren't built yet (their text is still loading) while the processor runs.
  const unbuilt = analysis.running ? Math.max(0, workspace.tabs.filter((tab) => tab.resource?.kind === "conversation" && (tab.resource.content?.turns ?? 0) > 0).length - records.length) : 0;
  return pending + unbuilt;
}

/** Conversation intelligence's index for one project, or undefined when nothing in it is analysed. */
export function projectIndex(workspace: Pick<Workspace, "id" | "name">, analysis: AnalysisSource | null | undefined, now: number, settings: IntelligenceSettings = loadIntelligenceSettings()): ConversationIndex | undefined {
  if (!analysis) return undefined;
  const records = analysis.records.filter((record) => record.workspaceId === workspace.id);
  if (records.length === 0) return undefined;
  const { enabled, providers, excluded, unrelated, related, reviews } = settings;
  const corpus = buildCorpus({
    records,
    extractions: analysis.extractions,
    settings: { enabled, providers, excluded, unrelated, related, reviews },
    failed: new Set(analysis.failed.keys()),
    workspaceNames: new Map([[workspace.id, workspace.name]]),
  });
  return deriveIndex(corpus, settings, now);
}

/** The runner's prepare step for one project and app. `latest` is read when it runs, so edits made meanwhile count. */
export function prepareProject(input: {
  latest: () => { workspace: Pick<Workspace, "id" | "name" | "brief" | "tabs" | "notes">; analysis: AnalysisSource | null | undefined };
  provider: AiProviderId;
  loadContents: (workspaceId: string) => Promise<ReadonlyMap<string, ResourceContent>>;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Prepare {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return async ({ stage, cancelled }) => {
    stage("collecting-context");
    const first = input.latest();
    const items = knowledgeItemsOf(first.workspace);
    if (items.length === 0 && !first.workspace.brief?.description && !first.workspace.brief?.focus) return { ok: false, error: "nothing-to-transfer" };
    let contents: ReadonlyMap<string, ResourceContent>;
    try {
      contents = await input.loadContents(first.workspace.id);
    } catch (error) {
      return { ok: false, error: "context-failed", detail: error instanceof Error ? error.message.slice(0, 160) : undefined };
    }
    // This project's conversations still being analysed: wait for them, bounded, asking the processor to start now.
    if (pendingAnalysis(first.workspace, first.analysis) > 0) {
      first.analysis?.processNow?.();
      const until = input.now() + ANALYSIS_WAIT.maxMs;
      while (!cancelled() && input.now() < until) {
        const current = input.latest();
        if (pendingAnalysis(current.workspace, current.analysis) === 0) break;
        await sleep(ANALYSIS_WAIT.pollMs);
      }
    }
    const { workspace, analysis } = input.latest();
    const index = projectIndex(workspace, analysis, input.now());
    if (cancelled()) return { ok: false, error: "context-failed", detail: "cancelled" };
    stage("generating-prompt");
    const prompt = buildContextTransferPrompt({ workspace, contents, ...(index ? { index } : {}), provider: input.provider, now: input.now() });
    return { ok: true, prompt };
  };
}

/**
 * The AI apps "Continue in" offers. The automation is the same for every app
 * (extension/src/context-transfer.js with each app's adapter); an app is
 * listed once its whole path — insert, send, and the sent message seen in its
 * conversation — has been checked live.
 */
export const CONTEXT_TRANSFER_PROVIDERS: readonly AiProviderId[] = ["gemini"];
