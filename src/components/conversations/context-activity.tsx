"use client"

import { createContext, useContext, useMemo, useState, useSyncExternalStore } from "react"
import { Ban, Check, ChevronRight, CircleAlert, Clipboard, Loader2, Send } from "lucide-react"
import { ProviderMark } from "@/components/memory/provider-mark"
import { extensionsOfParent } from "@/lib/ai-extensions/store"
import { activityMoment, contextActivityOf, statusWords, summarizeActivity } from "@/lib/context-activity/activity"
import { runningTransmissions, subscribeTransmissions } from "@/lib/context-activity/recorder"
import { aiProviderName } from "@/lib/providers/registry"
import { formatRelativeTime } from "@/lib/time-format"
import { cn } from "@/lib/utils"
import type { AiExtension } from "@/lib/ai-extensions/types"
import type { ContextActivityEntry } from "@/lib/context-activity/activity"
import type { KnowledgeItemRef } from "@/lib/memory/items"
import type { Workspace } from "@/lib/workspace/types"

/**
 * Context Activity: where a saved item's context has been sent — each send
 * to another AI app, with when, what went, and what became of it.
 *
 * It is a destination of its own (./context-activity-page.tsx), opened from
 * the item it belongs to: a conversation's page, or a source's or note's
 * details. Those show only `ContextActivityLink` — a one-line summary that
 * navigates there — so no send's context is ever laid out inside them.
 *
 * The app shell owns the navigation (ContextActivityNavProvider): it shows
 * the page in place of the view it was opened from, keeps that view mounted
 * underneath, and returns to it as it was.
 */

/** Where Context Activity was opened from, and how to get back there. */
export type ContextActivityTarget = {
  workspaceId: string
  item: KnowledgeItemRef
  /** What the item is called in the page's words: "conversation", "source", "note". */
  noun: string
  /** The back button's words: the item's or view's name. */
  backLabel: string
  /** Back reopens the item's details (it was opened from its dialog). */
  reopen?: boolean
}

export type ContextActivityNav = { open: (target: ContextActivityTarget) => void }

const ContextActivityNavContext = createContext<ContextActivityNav | null>(null)

export const ContextActivityNavProvider = ContextActivityNavContext.Provider

/** Null where nothing can show the page (a test, the landing demo): the summary is then shown, not linked. */
export function useContextActivityNav(): ContextActivityNav | null {
  return useContext(ContextActivityNavContext)
}

/** "Claude Extension 02": the app, and its place among its conversation's extensions. */
export function extensionNameIn(workspace: Workspace) {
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

/** Every send that carried `item`, newest first, kept current as sends start and settle. */
export function useContextActivity(workspace: Workspace, item: KnowledgeItemRef, noun: string): ContextActivityEntry[] {
  const running = useRunningSends()
  return useMemo(() => contextActivityOf(workspace, item, { noun, running, extensionName: extensionNameIn(workspace) }), [workspace, item, noun, running])
}

const PROBLEM_STATUSES = new Set<ContextActivityEntry["status"]>(["failed", "interrupted", "unconfirmed"])

/**
 * A send's status as a shape, so sent and not-sent read apart without colour:
 * a check, an alert, a spinner, a clipboard, a stop.
 */
export function StatusMark({ entry, className }: { entry: ContextActivityEntry; className?: string }) {
  const size = cn("size-3 shrink-0", className)
  if (entry.status === "pending" || entry.awaitingReply) return <Loader2 aria-hidden className={cn(size, "animate-spin")} />
  if (entry.status === "sent") return <Check aria-hidden className={size} />
  if (entry.status === "copied" || entry.status === "prepared") return <Clipboard aria-hidden className={size} />
  if (entry.status === "cancelled") return <Ban aria-hidden className={size} />
  return <CircleAlert aria-hidden className={size} />
}

/** A send that went wrong (failed, unfinished, unconfirmed) — not one the person stopped or handed over. */
export function isProblem(entry: Pick<ContextActivityEntry, "status">): boolean {
  return PROBLEM_STATUSES.has(entry.status)
}

/** The tone a status is written in: ink for sent, warning for a problem, quiet otherwise. */
export function statusTone(entry: ContextActivityEntry): string {
  if (entry.status === "sent") return "text-foreground"
  if (isProblem(entry)) return "text-warning"
  return "text-muted-foreground"
}

/** The status mark and its words, as one inline label. */
export function StatusLabel({ entry, className }: { entry: ContextActivityEntry; className?: string }) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1 text-meta", statusTone(entry), className)} data-activity-status={entry.status}>
      <StatusMark entry={entry} />
      <span className="truncate">{statusWords(entry)}</span>
    </span>
  )
}

/**
 * The way into an item's Context Activity: how many sends, the latest, and
 * the apps they went to — on one line, whatever the sends carried.
 */
export function ContextActivityLink({
  workspace,
  item,
  noun = "item",
  backLabel,
  reopen = false,
  onNavigate,
  className,
}: {
  workspace: Workspace
  item: KnowledgeItemRef
  noun?: string
  /** What the page's back button says: this item's name. */
  backLabel: string
  /** Back reopens this item's details: it is shown inside them. */
  reopen?: boolean
  /** Called before the page opens: a dialog closes itself here. */
  onNavigate?: () => void
  className?: string
}) {
  const nav = useContextActivityNav()
  const entries = useContextActivity(workspace, item, noun)
  const summary = summarizeActivity(entries)
  // Relative words need a clock; the moment this summary was first drawn is close enough for "2 hr ago".
  const [now] = useState(() => Date.now())
  const latest = summary.latest
  const detail = latest
    ? [
        `${summary.total} send${summary.total === 1 ? "" : "s"}`,
        `latest to ${aiProviderName(latest.provider)} ${formatRelativeTime(activityMoment(latest), now) ?? ""}`.trim(),
        summary.notSent > 0 ? `${summary.notSent} not sent` : undefined,
      ]
        .filter(Boolean)
        .join(" · ")
    : `Nothing from this ${noun} has been sent to another AI yet`

  const body = (
    <>
      <span className="grid size-7 shrink-0 place-items-center rounded-xs border border-subtle bg-card text-muted-foreground">
        <Send aria-hidden className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-body-sm text-foreground">Context Activity</span>
        <span className="block truncate text-meta text-tertiary" data-context-activity-summary>
          {detail}
        </span>
      </span>
      {summary.providers.length > 0 && (
        <span className="flex shrink-0 -space-x-1" aria-hidden>
          {summary.providers.slice(0, 4).map((provider) => (
            <span key={provider} className="grid size-5 place-items-center rounded-full border border-subtle bg-card">
              <ProviderMark provider={provider} size={11} />
            </span>
          ))}
        </span>
      )}
    </>
  )

  const frame = "flex w-full min-w-0 items-center gap-3 rounded-md border border-subtle px-3 py-2 text-left"
  if (!nav) {
    return (
      <div className={cn(frame, className)} data-context-activity-link={summary.total}>
        {body}
      </div>
    )
  }
  return (
    <button
      type="button"
      className={cn(frame, "group outline-none transition-[background-color] duration-(--duration-fast) ease-(--ease-color) hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/60", className)}
      onClick={() => {
        onNavigate?.()
        nav.open({ workspaceId: workspace.id, item, noun, backLabel, ...(reopen ? { reopen } : {}) })
      }}
      data-context-activity-link={summary.total}
    >
      {body}
      <ChevronRight aria-hidden className="size-4 shrink-0 text-tertiary transition-transform group-hover:translate-x-0.5" />
    </button>
  )
}
