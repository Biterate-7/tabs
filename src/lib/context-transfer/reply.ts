import { AI_PROVIDERS } from "@/lib/providers/registry";
import type { ConversationInput } from "@/lib/conversations/types";
import type { ContextTransferRun, TransferReply } from "./runner";

/**
 * The AI app's answer to a Continue in <app>, as the conversation Hubble keeps
 * in the project — through the app's one conversation save
 * (lib/conversations/save.ts, app-shell's saveConversations), the same as a
 * chat saved from Chrome. Its address is the chat's own, so saving the same
 * chat later from Chrome updates this item rather than adding a second.
 *
 * The person's turn is a short line saying what was sent, not the carried
 * prompt: that prompt is the project itself, and Hubble never reads its own
 * context back in as something the person said.
 */
export function replyConversationInput(run: Pick<ContextTransferRun, "provider" | "summary" | "startedAt" | "completedAt" | "kind" | "request">, reply: TransferReply, projectName: string): ConversationInput {
  const app = AI_PROVIDERS[run.provider].name;
  const counts = run.summary;
  const carried = counts ? ` (${[plural(counts.decisions, "decision"), plural(counts.tasks, "open task"), plural(counts.questions, "open question")].join(", ")})` : "";
  const sent =
    run.kind === "selection"
      ? `${run.request ? `${run.request}\n\n` : ""}(Hubble sent ${app} ${counts ? plural(counts.quoted, "item") : "items"} chosen from “${projectName}” with this.)`
      : `Hubble sent ${app} the context of “${projectName}”${carried} to continue the project.`;
  const title = reply.chatTitle?.trim() || `${projectName} — continued in ${app}`;
  const at = run.completedAt ?? Date.now();
  return {
    provider: run.provider,
    title: title.slice(0, 300),
    ...(reply.chatUrl ? { url: reply.chatUrl } : {}),
    turns: [
      { role: "user", text: sent, at: run.startedAt },
      { role: "assistant", text: reply.text, at },
    ],
    method: "page",
    createdAt: run.startedAt,
    updatedAt: at,
  };
}

function plural(count: number, word: string) {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}
