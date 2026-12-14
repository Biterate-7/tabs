"use client"

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { Check, ChevronDown, CircleAlert, Clipboard, ExternalLink, Loader2, MessageSquareReply } from "lucide-react"
import { Button } from "@/components/ui/button"
import { RichText } from "@/components/rich-text/rich-text"
import { ProviderMark } from "@/components/memory/provider-mark"
import { extensionsOfParent, extensionText } from "@/lib/ai-extensions/store"
import { contextActivityOf, STATUS_LABEL } from "@/lib/context-activity/activity"
import { runningTransmissions, subscribeTransmissions } from "@/lib/context-activity/recorder"
import { findKnowledgeItem, refKey } from "@/lib/memory/items"
import { aiProviderName } from "@/lib/providers/registry"
import { getContent } from "@/lib/resources/content-store"
import { formatFullTimestamp } from "@/lib/time-format"
import { cn } from "@/lib/utils"
import type { AiExtension } from "@/lib/ai-extensions/types"
import type { ContextActivityEntry } from "@/lib/context-activity/activity"
import type { KnowledgeItemRef } from "@/lib/memory/items"
import type { Workspace } from "@/lib/workspace/types"

/** Entries shown before "Show all". */
const FIRST = 3

/** "Claude Extension 02": the app, and its place among its conversation's extensions. */
function extensionNameIn(workspace: Workspace) {
  return (extension: AiExtension) => {
    const number = extensionsOfParent(workspace, extension.parent.ref).findIndex((entry) => entry.id === extension.id) + 1
    return `${aiProviderName(extension.provider)} Extension ${String(Math.max(number, 1)).padStart(2, "0")}`
  }
}

/** Re-rendered when this window starts or settles a send (a pending record it isn't running reads as unfinished). */
function useRunningSends(): (id: string) => boolean {
  const snapshot = useSyncExternalStore(subscribeTransmissions, runningTransmissions, () => "")
  return useMemo(() => {
    const ids = new Set(snapshot ? snapshot.split(",") : [])
    return (id: string) => ids.has(id)
  }, [snapshot])
}

/**
 * Context Activity: where this item's context has been sent — each send to
 * another AI app, newest first, with when, what went (expandable to the exact
 * text), what became of it, and the chat it went to when the app said so.
 */
export function ContextActivity({
  workspace,
  item,
  noun = "item",
  onOpenUrl,
  onOpenExtension,
  className,
}: {
  workspace: Workspace
  item: KnowledgeItemRef
  /** What the item is called in the empty state and in "This conversation". */
  noun?: string
  onOpenUrl: (url: string) => void
  /** Opens an AI Extension of a conversation (where its reply is). Without it, the reply is named, not linked. */
  onOpenExtension?: (extension: { id: string; parent: KnowledgeItemRef }) => void
  className?: string
}) {
  const running = useRunningSends()
  const entries = useMemo(() => contextActivityOf(workspace, item, { noun, running, extensionName: extensionNameIn(workspace) }), [workspace, item, noun, running])
  const [showAll, setShowAll] = useState(false)
  const shown = showAll ? entries : entries.slice(0, FIRST)

  return (
    <section aria-label="Context Activity" className={cn("flex flex-col gap-1.5", className)} data-context-activity>
      <h3 className="border-b border-subtle pb-2 text-eyebrow text-tertiary">Context Activity{entries.length > 0 ? ` · ${entries.length}` : ""}</h3>
      {entries.length === 0 ? (
        <p className="px-2 py-1 text-body-sm text-tertiary" data-context-activity-empty>
          Nothing from this {noun} has been sent to another AI yet. When you use it in ChatGPT, Claude or Gemini, each send is listed here.
        </p>
      ) : (
        <ol className="flex flex-col divide-y divide-[var(--border-subtle,var(--border))]">
          {shown.map((entry) => (
            <ActivityEntry key={entry.id} entry={entry} workspace={workspace} item={item} onOpenUrl={onOpenUrl} {...(onOpenExtension ? { onOpenExtension } : {})} />
          ))}
        </ol>
      )}
      {entries.length > FIRST && (
        <Button type="button" size="xs" variant="ghost" className="w-fit text-tertiary" onClick={() => setShowAll((value) => !value)}>
          {showAll ? "Show fewer" : `Show all ${entries.length}`}
        </Button>
      )}
    </section>
  )
}

function StatusBadge({ entry }: { entry: ContextActivityEntry }) {
  const label = entry.status === "sent" && entry.awaitingReply ? "Sent · waiting for reply" : entry.status === "sent" && entry.reply ? "Sent · reply saved" : STATUS_LABEL[entry.status]
  const icon =
    entry.status === "pending" || entry.awaitingReply ? (
      <Loader2 aria-hidden className="size-3 animate-spin" />
    ) : entry.status === "sent" ? (
      <Check aria-hidden className="size-3" />
    ) : entry.status === "copied" ? (
      <Clipboard aria-hidden className="size-3" />
    ) : entry.status === "failed" || entry.status === "interrupted" || entry.status === "unconfirmed" ? (
      <CircleAlert aria-hidden className="size-3" />
    ) : null
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-meta",
        entry.status === "sent" ? "text-foreground" : entry.status === "failed" || entry.status === "interrupted" || entry.status === "unconfirmed" ? "text-warning" : "text-muted-foreground"
      )}
      data-activity-status={entry.status}
    >
      {icon}
      {label}
    </span>
  )
}

function ActivityEntry({
  entry,
  workspace,
  item,
  onOpenUrl,
  onOpenExtension,
}: {
  entry: ContextActivityEntry
  workspace: Workspace
  item: KnowledgeItemRef
  onOpenUrl: (url: string) => void
  onOpenExtension?: (extension: { id: string; parent: KnowledgeItemRef }) => void
}) {
  const [open, setOpen] = useState(false)
  const app = aiProviderName(entry.provider)
  const moment = entry.sentAt ?? entry.at
  const verb = entry.status === "sent" ? "Sent" : entry.status === "copied" ? "Copied" : entry.status === "prepared" ? "Placed" : "Started"
  // An AI Extension opens on its own page: its reply once there, otherwise where it stopped (with Try again).
  const extension = entry.kind === "extension" && onOpenExtension ? workspace.aiExtensions?.find((candidate) => candidate.id === entry.id) : undefined
  const others = entry.items.filter((ref) => refKey(ref) !== refKey(item))
  const panelId = `context-activity-${entry.id}`

  return (
    <li className="flex flex-col gap-1 px-2 py-2.5" data-activity={entry.id} data-activity-kind={entry.kind}>
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md border border-subtle bg-card">
          <ProviderMark provider={entry.provider} size={13} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline justify-between gap-3">
            <span className="truncate text-body-sm text-foreground" data-activity-destination>
              {app}
            </span>
            <StatusBadge entry={entry} />
          </div>
          <p className="text-meta text-muted-foreground">
            {verb} · <time dateTime={new Date(moment).toISOString()}>{formatFullTimestamp(moment)}</time>
            {entry.attempts > 1 ? ` · ${entry.attempts} tries` : ""}
          </p>
          <p className="text-meta text-tertiary" data-activity-shared>
            Shared: {entry.shared}
            {entry.chars > 0 ? ` · ${entry.chars.toLocaleString()} characters` : ""}
            {entry.files?.length ? ` · ${entry.files.length} file${entry.files.length === 1 ? "" : "s"} attached` : ""}
          </p>
          {entry.request && <p className="mt-0.5 line-clamp-2 text-body-sm text-muted-foreground">“{entry.request}”</p>}
          {entry.problem && (
            <p className={cn("mt-0.5 text-meta", entry.status === "copied" || entry.status === "prepared" || entry.status === "cancelled" ? "text-tertiary" : "text-warning")} data-activity-problem>
              {entry.problem}
            </p>
          )}
          {entry.reply && !extension && (
            <p className="mt-0.5 text-meta text-tertiary">{entry.kind === "extension" ? `Reply saved with its conversation as ${entry.reply.title}.` : `Reply saved in this project as “${entry.reply.title}”.`}</p>
          )}
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <Button type="button" size="xs" variant="ghost" className="-ml-1.5" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((value) => !value)} data-activity-toggle>
              <ChevronDown className={cn("transition-transform", open && "rotate-180")} />
              {open ? "Hide shared context" : "View shared context"}
            </Button>
            {entry.chatUrl && (
              <Button type="button" size="xs" variant="ghost" onClick={() => onOpenUrl(entry.chatUrl!)} title={entry.chatTitle ?? entry.chatUrl} data-activity-destination-link>
                <ExternalLink /> Open in {app}
              </Button>
            )}
            {extension && onOpenExtension && (
              <Button type="button" size="xs" variant="ghost" onClick={() => onOpenExtension({ id: extension.id, parent: extension.parent.ref })} data-activity-open-extension>
                {entry.reply ? (
                  <>
                    <MessageSquareReply /> Open reply · {entry.reply.title}
                  </>
                ) : (
                  "Details"
                )}
              </Button>
            )}
          </div>
          {open && <SharedContext id={panelId} entry={entry} workspace={workspace} others={others} />}
        </div>
      </div>
    </li>
  )
}

type Loaded = { status: "loading" } | { status: "missing" } | { status: "ready"; text: string }

/** The exact text that went, read back from this device's content store when asked for. */
function SharedContext({ id, entry, workspace, others }: { id: string; entry: ContextActivityEntry; workspace: Workspace; others: readonly KnowledgeItemRef[] }) {
  const [loaded, setLoaded] = useState<Loaded>({ status: "loading" })
  useEffect(() => {
    let live = true
    void getContent(workspace.id, entry.id)
      .then((content) => {
        const text = entry.payload === "prompt" ? extensionText(content)?.prompt : content?.text
        if (live) setLoaded(text ? { status: "ready", text } : { status: "missing" })
      })
      .catch(() => {
        if (live) setLoaded({ status: "missing" })
      })
    return () => {
      live = false
    }
  }, [workspace.id, entry.id, entry.payload])
  const titles = others.map((ref) => findKnowledgeItem(workspace, ref)?.title).filter((title): title is string => Boolean(title))

  return (
    <div id={id} role="region" aria-label={`Context shared with ${aiProviderName(entry.provider)}`} className="mt-1.5 flex flex-col gap-1.5" data-activity-context>
      {titles.length > 0 && (
        <p className="text-meta text-tertiary">
          Also carried: {titles.slice(0, 6).join(", ")}
          {titles.length > 6 ? ` and ${titles.length - 6} more` : ""}
        </p>
      )}
      {entry.files?.length ? <p className="text-meta text-tertiary">Files attached: {entry.files.join(", ")}</p> : null}
      {loaded.status === "loading" ? (
        <p className="flex items-center gap-1.5 text-meta text-tertiary">
          <Loader2 aria-hidden className="size-3 animate-spin" /> Loading what was sent…
        </p>
      ) : loaded.status === "missing" ? (
        <p className="text-meta text-tertiary">The text that was sent isn&apos;t on this device.</p>
      ) : (
        <div tabIndex={0} className="max-h-[50vh] overflow-y-auto rounded-md border border-subtle bg-background px-3 py-2 outline-none focus-visible:border-ring" data-activity-text>
          <RichText source={loaded.text} variant="message" />
        </div>
      )}
    </div>
  )
}
