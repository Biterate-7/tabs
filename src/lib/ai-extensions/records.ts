import { cleanLine } from "@/lib/conversations/clean";
import { refKey } from "@/lib/memory/items";
import { extensionText } from "./store";
import { requestOf } from "./prompt";
import type { ConversationMessage, ConversationRecord } from "@/lib/conversations/intelligence/types";
import type { ResourceContent } from "@/lib/resources/types";
import type { Workspace } from "@/lib/workspace/types";
import type { AiExtension } from "./types";

/**
 * Completed AI Extensions as records of Hubble's conversation intelligence
 * (lib/conversations/intelligence), so what another AI app answered is
 * extracted, related and found like every saved conversation — as a child of
 * its parent:
 *
 *   id          `<project>:n:<extension id>` (its text is keyed by that id)
 *   identity    `extension:<extension id>`
 *   messages    the person's ask (focus + instruction, never the context it
 *               carried — that is the parent's, already analysed) and the reply
 *   extension   { id, parentId, parentIdentity }: the corpus links it to its
 *               parent as the same problem, the lists keep it out of the
 *               conversations and show it inside its parent
 *
 * Only completed extensions with their reply on this device become records.
 */

/** The record id a project's extension has. */
export function extensionRecordId(workspaceId: string, extensionId: string): string {
  return `${workspaceId}:${refKey({ kind: "note", noteId: extensionId })}`;
}

/** The record id of an extension's parent. */
export function parentRecordId(workspaceId: string, extension: Pick<AiExtension, "parent">): string {
  return `${workspaceId}:${refKey(extension.parent.ref)}`;
}

export function extensionRecordsOf(
  workspace: Pick<Workspace, "id" | "tabs" | "notes" | "aiExtensions">,
  contents: ReadonlyMap<string, ResourceContent> | undefined,
  /** canonical.ts `messagesOf`, passed in (canonical imports this module). */
  messagesOf: (recordId: string, turns: { role: "user" | "assistant"; text: string; at?: number }[]) => ConversationMessage[]
): ConversationRecord[] {
  const out: ConversationRecord[] = [];
  if (!workspace.aiExtensions?.length) return out;
  // A parent removed (and maybe about to be undone) takes its extensions out of analysis with it.
  const present = new Set([...workspace.tabs.map((tab) => refKey({ kind: "source", tabId: tab.id })), ...(workspace.notes ?? []).map((note) => refKey({ kind: "note", noteId: note.id }))]);
  for (const extension of workspace.aiExtensions) {
    if (extension.stage !== "completed" || extension.completedAt === undefined || !present.has(refKey(extension.parent.ref))) continue;
    const text = extensionText(contents?.get(extension.id));
    if (!text?.response) continue;
    const id = extensionRecordId(workspace.id, extension.id);
    const ask = requestOf(extension.focus, extension.instruction);
    // The ask as its title (titles feed topics): never the app's name or the word "extension", which would read as a topic.
    const title = cleanLine(extension.instruction || ask, 160);
    out.push({
      id,
      identity: `extension:${extension.id}`,
      workspaceId: workspace.id,
      ref: { kind: "note", noteId: extension.id },
      provider: extension.provider,
      title,
      ...(extension.chatUrl ? { url: extension.chatUrl } : {}),
      createdAt: extension.createdAt,
      updatedAt: extension.completedAt,
      syncedAt: extension.completedAt,
      ingestion: "ready",
      ...(extension.responseHash ? { contentHash: extension.responseHash } : {}),
      capture: "page",
      messages: messagesOf(id, [
        { role: "user", text: ask, at: extension.submittedAt ?? extension.createdAt },
        { role: "assistant", text: text.response, at: extension.completedAt },
      ]),
      ...(extension.truncated ? { truncated: true } : {}),
      extension: { id: extension.id, parentId: parentRecordId(workspace.id, extension), parentIdentity: extension.parent.identity },
    });
  }
  return out;
}
