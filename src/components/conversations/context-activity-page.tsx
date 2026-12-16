"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent, ReactNode } from "react"
import { ArrowLeft, ChevronDown, CircleAlert, Copy, ExternalLink, Loader2, MessageSquareReply, MessageSquareShare } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { PageHeader } from "@/components/ui/page-header"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { RichText } from "@/components/rich-text/rich-text"
import { ProviderMark } from "@/components/memory/provider-mark"
import { useMemoryActions } from "@/components/memory/memory-actions"
import { isProblem, StatusLabel, StatusMark, statusTone, useContextActivity } from "./context-activity"
import { extensionText } from "@/lib/ai-extensions/store"
import { activityMoment, activityOutcome, activityVerb, CHANNEL_WORDS, filterActivity, NO_ACTIVITY_FILTER, replyItemOf, statusWords, summarizeActivity } from "@/lib/context-activity/activity"
import { findKnowledgeItem, refKey } from "@/lib/memory/items"
import { aiProviderName } from "@/lib/providers/registry"
import { getContent } from "@/lib/resources/content-store"
import { formatFullTimestamp, formatTimestamp } from "@/lib/time-format"
import { cn } from "@/lib/utils"
import type { ActivityFilter, ContextActivityEntry } from "@/lib/context-activity/activity"
import type { KnowledgeItemRef } from "@/lib/memory/items"
import type { ResourceContent } from "@/lib/resources/types"
import type { Workspace } from "@/lib/workspace/types"

/**
 * Context Activity, as a page: every send of one saved item's context to
 * another AI app, and one send at a time in full.
 *
 *     ← Pricing model / Context Activity
 *     Context Activity  4 sends
 *     What Hubble has shared from “Pricing model” with other AI apps…
 *     [All 4] [Sent 3] [Not sent 1]   [Any app] [◆] [◇]       Newest first ▾
 *     ┌ sends ─────────────────┐┌ the chosen send ───────────────────────┐
 *     │ ◆ Gemini     Today 14:05││ ◆ Gemini                [Open in Gemini]│
 *     │   ✓ Sent · reply saved  ││   ✓ Sent · reply saved · 13 Dec, 14:05  │
 *     │   Whole conversation …  ││   Status / Via / Shared / From / …      │
 *     │ ◇ ChatGPT    Yesterday  ││   Shared context  ┌ scrolls on its own ┐│
 *     │   ! Not sent            ││   Reply           └────────────────────┘│
 *     └─────────────────────────┘└─────────────────────────────────────────┘
 *
 * The list stays compact however much each send carried: the text that went,
 * and the reply that came back, are read only for the send that is open, in
 * boxes that scroll on their own. Below `lg` the list and the send take the
 * screen in turn.
 */
export function ContextActivityPage({
  workspace,
  item,
  noun,
  backLabel,
  now,
  onBack,
  onOpenUrl,
  onOpenItem,
  onOpenExtension,
  onOpenSidebar,
}: {
  workspace: Workspace
  item: KnowledgeItemRef
  noun: string
  backLabel: string
  now: number
  onBack: () => void
  onOpenUrl: (url: string) => void
  /** Opens a saved item of the project in its reader: the conversation, or a reply kept as one. */
  onOpenItem: (ref: KnowledgeItemRef) => void
  /** Opens an AI Extension on its own page (its reply, or where it stopped, with Try again). */
  onOpenExtension: (extension: { id: string; parent: KnowledgeItemRef }) => void
  onOpenSidebar?: () => void
}) {
  const entries = useContextActivity(workspace, item, noun)
  const summary = summarizeActivity(entries)
  const [filter, setFilter] = useState<ActivityFilter>(NO_ACTIVITY_FILTER)
  const [chosen, setChosen] = useState<string | undefined>()
  const list = useRef<HTMLOListElement>(null)
  const visible = useMemo(() => filterActivity(entries, filter), [entries, filter])
  // Below `lg`, a send opens only when chosen; at `lg` the first one is open beside the list.
  const explicit = chosen !== undefined && visible.some((entry) => entry.id === chosen)
  const open = visible.find((entry) => entry.id === chosen) ?? visible[0]
  const title = findKnowledgeItem(workspace, item)?.title ?? backLabel
  const multipleProviders = summary.providers.length > 1

  const choose = (id: string, focus = false) => {
    setChosen(id)
    if (focus) list.current?.querySelector<HTMLElement>(`[data-activity="${CSS.escape(id)}"]`)?.focus()
  }
  // Up and down (or j and k) move through the sends, as in any inbox.
  const onListKey = (event: KeyboardEvent<HTMLOListElement>) => {
    const step = event.key === "ArrowDown" || event.key === "j" ? 1 : event.key === "ArrowUp" || event.key === "k" ? -1 : 0
    if (step === 0 || visible.length === 0) return
    event.preventDefault()
    const at = open ? visible.findIndex((entry) => entry.id === open.id) : -1
    const next = visible[Math.min(visible.length - 1, Math.max(0, at + step))]
    if (next) choose(next.id, true)
  }

  return (
    <div className="flex h-dvh min-h-0 flex-col" data-context-activity-page>
      <PageHeader
        {...(onOpenSidebar ? { onOpenSidebar } : {})}
        leading={
          <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1">
            <Button type="button" variant="ghost" size="sm" className="-ml-1 min-w-0 max-w-[min(40vw,320px)]" onClick={onBack} aria-label={`Back to ${backLabel}`} data-activity-back>
              <ArrowLeft />
              <span className="truncate">{backLabel}</span>
            </Button>
            <span aria-hidden className="text-tertiary">
              /
            </span>
          </nav>
        }
        title="Context Activity"
      />

      {/* On a narrow screen an open send takes the whole page: the breadcrumb and "All sends" say where it is. */}
      <div className={cn("shrink-0 border-b border-subtle px-4 pt-5 pb-3 sm:px-6", explicit && "max-lg:hidden")}>
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="text-h1 text-foreground">Context Activity</h1>
          <span className="text-meta text-tertiary tabular-nums" data-activity-count={summary.total}>
            {summary.total === 0 ? "No sends" : `${summary.total} send${summary.total === 1 ? "" : "s"}`}
            {summary.notSent > 0 ? ` · ${summary.notSent} not sent` : ""}
          </span>
        </div>
        <p className="mt-1 max-w-3xl text-body-sm text-muted-foreground">
          What Hubble has shared from <span className="text-foreground">“{title}”</span> with other AI apps — what went, where, and what came back.
        </p>
        {summary.total > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <FilterGroup label="Status">
              {(
                [
                  ["all", "All", summary.total],
                  ["sent", "Sent", summary.sent],
                  ["not-sent", "Not sent", summary.notSent],
                ] as const
              ).map(([value, label, count]) => (
                <FilterButton key={value} pressed={filter.outcome === value} onClick={() => setFilter((current) => ({ ...current, outcome: value }))}>
                  {label} <span className="text-tertiary tabular-nums">{count}</span>
                </FilterButton>
              ))}
            </FilterGroup>
            {multipleProviders && (
              <FilterGroup label="AI app">
                <FilterButton pressed={filter.provider === "all"} onClick={() => setFilter((current) => ({ ...current, provider: "all" }))}>
                  Any app
                </FilterButton>
                {summary.providers.map((provider) => (
                  <FilterButton key={provider} pressed={filter.provider === provider} label={aiProviderName(provider)} onClick={() => setFilter((current) => ({ ...current, provider }))}>
                    <ProviderMark provider={provider} size={13} />
                  </FilterButton>
                ))}
              </FilterGroup>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button type="button" variant="ghost" size="sm" className="ml-auto" aria-label="Order">
                    {filter.order === "newest" ? "Newest first" : "Oldest first"}
                    <ChevronDown className="opacity-60" />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="min-w-40">
                <DropdownMenuRadioGroup value={filter.order} onValueChange={(value) => setFilter((current) => ({ ...current, order: value as ActivityFilter["order"] }))}>
                  <DropdownMenuRadioItem value="newest">Newest first</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="oldest">Oldest first</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>

      {summary.total === 0 ? (
        <EmptyState noun={noun} workspaceId={workspace.id} item={item} />
      ) : (
        <div className="grid min-h-0 flex-1 lg:grid-cols-[minmax(320px,400px)_minmax(0,1fr)]">
          <div className={cn("min-h-0 overflow-y-auto border-subtle lg:border-r", explicit && "max-lg:hidden")}>
            {visible.length === 0 ? (
              <p className="px-5 py-6 text-body-sm text-muted-foreground">No send matches these filters.</p>
            ) : (
              <ol ref={list} aria-label="Sends" className="flex flex-col" onKeyDown={onListKey} data-activity-list>
                {visible.map((entry) => (
                  <li key={entry.id}>
                    <ActivityRow entry={entry} now={now} current={entry.id === open?.id} onChoose={() => choose(entry.id)} />
                  </li>
                ))}
              </ol>
            )}
          </div>
          <div className={cn("min-h-0 overflow-y-auto", !explicit && "max-lg:hidden")}>
            {open && (
              <ActivityDetail
                key={open.id}
                entry={open}
                workspace={workspace}
                item={item}
                onClose={() => setChosen(undefined)}
                onOpenUrl={onOpenUrl}
                onOpenItem={onOpenItem}
                onOpenExtension={onOpenExtension}
              />
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function FilterGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-0.5 rounded-md border border-subtle p-0.5" role="group" aria-label={label}>
      {children}
    </div>
  )
}

function FilterButton({ pressed, label, onClick, children }: { pressed: boolean; label?: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      {...(label ? { "aria-label": label, title: label } : {})}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 items-center justify-center gap-1 rounded-sm px-2 text-body-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
        pressed ? "bg-surface-selected text-foreground" : "text-muted-foreground hover:text-foreground",
        label && "w-7 px-0",
        label && !pressed && "opacity-60 hover:opacity-100"
      )}
    >
      {children}
    </button>
  )
}

/** One send in the list: where, when, what became of it, what went — never the text itself. */
function ActivityRow({ entry, now, current, onChoose }: { entry: ContextActivityEntry; now: number; current: boolean; onChoose: () => void }) {
  const moment = activityMoment(entry)
  const outcome = activityOutcome(entry)
  return (
    <button
      type="button"
      onClick={onChoose}
      aria-current={current ? "true" : undefined}
      className={cn(
        "relative flex w-full min-w-0 items-start gap-3 border-b border-subtle px-4 py-2.5 text-left outline-none transition-[background-color] duration-(--duration-fast) ease-(--ease-color) hover:bg-surface-hover focus-visible:bg-surface-hover sm:px-5",
        current && "lg:bg-surface-selected lg:before:absolute lg:before:inset-y-0 lg:before:left-0 lg:before:w-0.5 lg:before:bg-foreground"
      )}
      data-activity={entry.id}
      data-activity-kind={entry.kind}
      data-activity-outcome={outcome}
    >
      <span className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-xs border border-subtle bg-card">
        <ProviderMark provider={entry.provider} size={13} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline justify-between gap-2">
          <span className="truncate text-body-sm text-foreground" data-activity-destination>
            {aiProviderName(entry.provider)}
          </span>
          <time className="shrink-0 text-meta text-tertiary tabular-nums" dateTime={new Date(moment).toISOString()} title={`${activityVerb(entry)} ${formatFullTimestamp(moment)}`}>
            {formatTimestamp(moment, now)}
          </time>
        </span>
        <StatusLabel entry={entry} />
        <span className="truncate text-meta text-tertiary" data-activity-shared>
          {entry.shared}
          {entry.chars > 0 ? ` · ${entry.chars.toLocaleString()} characters` : ""}
        </span>
        {entry.problem && outcome !== "sent" && (
          <span className={cn("line-clamp-1 text-meta", isProblem(entry) ? "text-warning" : "text-tertiary")} data-activity-problem>
            {entry.problem}
          </span>
        )}
      </span>
    </button>
  )
}

type Loaded = { status: "loading" } | { status: "missing" } | { status: "ready"; text: string }

/** Text kept in this device's content store under `id`, read when asked for. */
function useStoredText(workspaceId: string, id: string | undefined, pick: (content: ResourceContent | undefined) => string | undefined): Loaded {
  const [loaded, setLoaded] = useState<{ id: string | undefined; value: Loaded }>({ id: undefined, value: { status: "loading" } })
  const pickRef = useRef(pick)
  useEffect(() => {
    pickRef.current = pick
  })
  useEffect(() => {
    if (!id) return
    let live = true
    void getContent(workspaceId, id)
      .then((content) => {
        const text = pickRef.current(content)
        if (live) setLoaded({ id, value: text ? { status: "ready", text } : { status: "missing" } })
      })
      .catch(() => {
        if (live) setLoaded({ id, value: { status: "missing" } })
      })
    return () => {
      live = false
    }
  }, [workspaceId, id])
  if (!id) return { status: "missing" }
  return loaded.id === id ? loaded.value : { status: "loading" }
}

/** The last thing the app said in a saved conversation: the reply Hubble kept. */
function lastReply(content: ResourceContent | undefined): string | undefined {
  const turns = content?.turns ?? []
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index]!.role === "assistant" && turns[index]!.text.trim()) return turns[index]!.text
  }
  return content?.text?.trim() ? content.text : undefined
}

/** One send in full: its facts, the exact text that went, the reply that came back, and what to do next. */
function ActivityDetail({
  entry,
  workspace,
  item,
  onClose,
  onOpenUrl,
  onOpenItem,
  onOpenExtension,
}: {
  entry: ContextActivityEntry
  workspace: Workspace
  item: KnowledgeItemRef
  onClose: () => void
  onOpenUrl: (url: string) => void
  onOpenItem: (ref: KnowledgeItemRef) => void
  onOpenExtension: (extension: { id: string; parent: KnowledgeItemRef }) => void
}) {
  const memory = useMemoryActions()
  const app = aiProviderName(entry.provider)
  const moment = activityMoment(entry)
  const extension = entry.kind === "extension" ? workspace.aiExtensions?.find((candidate) => candidate.id === entry.id) : undefined
  const replyRef = replyItemOf(workspace, entry)
  const shared = useStoredText(workspace.id, entry.id, (content) => (entry.payload === "prompt" ? extensionText(content)?.prompt : content?.text))
  // An AI Extension keeps its reply with the text that went; any other reply was kept as a conversation of the project.
  const reply = useStoredText(workspace.id, extension ? (entry.reply ? entry.id : undefined) : replyRef ? (replyRef.kind === "source" ? replyRef.tabId : replyRef.noteId) : undefined, (content) =>
    extension ? extensionText(content)?.response : lastReply(content)
  )
  const self = findKnowledgeItem(workspace, item)
  const others = entry.items
    .filter((ref) => refKey(ref) !== refKey(item))
    .map((ref) => findKnowledgeItem(workspace, ref)?.title)
    .filter((title): title is string => Boolean(title))
  const parent = extension && refKey(extension.parent.ref) !== refKey(item) ? extension.parent : undefined

  const copy = (text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success("Copied the shared context"))
      .catch(() => toast.error("Couldn't copy it here."))
  }

  return (
    <article aria-label={`${app} · ${statusWords(entry)}`} className="mx-auto flex w-full max-w-[780px] flex-col gap-6 px-4 py-5 sm:px-6" data-activity-detail={entry.id}>
      <Button type="button" variant="ghost" size="sm" className="-ml-2 w-fit lg:hidden" onClick={onClose}>
        <ArrowLeft /> All sends
      </Button>

      <header className="flex flex-col gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-md border border-subtle bg-card">
            <ProviderMark provider={entry.provider} size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-h2 text-foreground">{app}</h2>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-meta text-tertiary">
              <StatusLabel entry={entry} />
              <span aria-hidden>·</span>
              <span>
                {activityVerb(entry)} <time dateTime={new Date(moment).toISOString()}>{formatFullTimestamp(moment)}</time>
              </span>
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {entry.chatUrl && (
            <Button type="button" variant="secondary" onClick={() => onOpenUrl(entry.chatUrl!)} title={entry.chatTitle ?? entry.chatUrl} data-activity-destination-link>
              <ExternalLink /> Open in {app}
            </Button>
          )}
          {extension && (
            <Button type="button" variant="secondary" onClick={() => onOpenExtension({ id: extension.id, parent: extension.parent.ref })} data-activity-open-extension>
              {entry.reply ? (
                <>
                  <MessageSquareReply /> Open reply · {entry.reply.title}
                </>
              ) : (
                "Details"
              )}
            </Button>
          )}
          {replyRef && (
            <Button type="button" variant="secondary" onClick={() => onOpenItem(replyRef)} data-activity-open-reply>
              <MessageSquareReply /> Open reply
            </Button>
          )}
          {memory && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => memory.reuse({ workspaceId: workspace.id, refs: entry.items.length > 0 ? entry.items : [item], provider: entry.provider })}
              title={`Choose what to send, starting from what this send carried, in ${app}`}
              data-activity-use-in-ai
            >
              <MessageSquareShare /> Use in AI
            </Button>
          )}
        </div>
      </header>

      {entry.problem && (
        <div role="note" className="flex items-start gap-2 rounded-md border border-subtle bg-surface px-3 py-2.5" data-activity-problem>
          <span className={cn("mt-0.5", statusTone(entry))}>
            {activityOutcome(entry) === "sent" ? <CircleAlert aria-hidden className="size-3.5" /> : <StatusMark entry={entry} className="size-3.5" />}
          </span>
          <p className="text-body-sm text-foreground">{entry.problem}</p>
        </div>
      )}

      <dl className="grid grid-cols-[minmax(84px,max-content)_minmax(0,1fr)] gap-x-6 gap-y-2 text-body-sm" data-activity-facts>
        <Fact term="Status">
          <span className={statusTone(entry)}>{statusWords(entry)}</span>
          {entry.attempts > 1 ? <span className="text-tertiary"> · {entry.attempts} tries</span> : null}
        </Fact>
        <Fact term="Started">{formatFullTimestamp(entry.at)}</Fact>
        {entry.sentAt !== undefined && <Fact term="Sent">{formatFullTimestamp(entry.sentAt)}</Fact>}
        <Fact term="Via">{CHANNEL_WORDS[entry.kind]}</Fact>
        <Fact term="Shared">
          {entry.shared}
          {entry.chars > 0 ? <span className="text-tertiary"> · {entry.chars.toLocaleString()} characters</span> : null}
        </Fact>
        <Fact term="From">
          {self ? (
            <button type="button" className="text-left text-foreground underline decoration-[var(--border-strong,var(--border))] underline-offset-4 hover:decoration-foreground" onClick={() => onOpenItem(item)} data-activity-origin>
              {self.title}
            </button>
          ) : (
            <span className="text-tertiary">No longer in this project</span>
          )}
          {parent ? <span className="text-tertiary"> · with “{parent.title}”</span> : null}
        </Fact>
        {others.length > 0 && (
          <Fact term="Also carried">
            {others.slice(0, 6).join(", ")}
            {others.length > 6 ? <span className="text-tertiary"> and {others.length - 6} more</span> : null}
          </Fact>
        )}
        {entry.request && <Fact term="Asked">“{entry.request}”</Fact>}
        {entry.files?.length ? <Fact term="Files">{entry.files.join(", ")}</Fact> : null}
        {entry.chatTitle && <Fact term="Chat">{entry.chatTitle}</Fact>}
        {entry.reply && <Fact term="Reply">Saved as “{entry.reply.title}”</Fact>}
      </dl>

      <TextSection
        label="Shared context"
        note={entry.chars > 0 ? `${entry.chars.toLocaleString()} characters` : undefined}
        loaded={shared}
        missing="The text that was sent isn't on this device."
        region={`Context shared with ${app}`}
        dataAttr="data-activity-text"
        {...(shared.status === "ready" ? { action: { label: "Copy", onClick: () => copy(shared.text) } } : {})}
      />

      {(entry.reply || entry.awaitingReply) && (
        <TextSection
          label="Reply"
          note={entry.reply ? `Saved as “${entry.reply.title}”` : "Waiting for the reply…"}
          loaded={entry.awaitingReply ? { status: "loading" } : reply}
          missing={entry.kind === "extension" ? "The reply isn't on this device." : "Hubble kept the reply in this project; open it from the project."}
          region={`Reply from ${app}`}
          dataAttr="data-activity-reply"
        />
      )}
    </article>
  )
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-tertiary">{term}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </>
  )
}

/** A long text, read on demand: a label, then a box that scrolls on its own so the page never grows with it. */
function TextSection({
  label,
  note,
  loaded,
  missing,
  region,
  dataAttr,
  action,
}: {
  label: string
  note?: string | undefined
  loaded: Loaded
  missing: string
  region: string
  dataAttr: "data-activity-text" | "data-activity-reply"
  action?: { label: string; onClick: () => void }
}) {
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <div className="flex items-center gap-2 border-b border-subtle pb-2">
        <h3 className="text-eyebrow text-tertiary">{label}</h3>
        {note && <span className="min-w-0 truncate text-meta text-tertiary">· {note}</span>}
        {action && (
          <Button type="button" variant="ghost" size="xs" className="ml-auto" onClick={action.onClick}>
            <Copy /> {action.label}
          </Button>
        )}
      </div>
      {loaded.status === "loading" ? (
        <p className="flex items-center gap-1.5 text-meta text-tertiary">
          <Loader2 aria-hidden className="size-3 animate-spin" /> Loading…
        </p>
      ) : loaded.status === "missing" ? (
        <p className="text-meta text-tertiary">{missing}</p>
      ) : (
        <div tabIndex={0} role="region" aria-label={region} className="max-h-[min(50vh,520px)] overflow-y-auto rounded-md border border-subtle bg-background px-4 py-3 outline-none focus-visible:border-ring" {...{ [dataAttr]: "" }}>
          <RichText source={loaded.text} variant="message" />
        </div>
      )}
    </section>
  )
}

/** Nothing sent yet: what the page will hold, and the one way to fill it. */
function EmptyState({ noun, workspaceId, item }: { noun: string; workspaceId: string; item: KnowledgeItemRef }) {
  const memory = useMemoryActions()
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 pb-24 text-center" data-context-activity-empty>
      <p className="text-body text-foreground">Nothing sent yet</p>
      <p className="max-w-md text-body-sm text-muted-foreground">
        Nothing from this {noun} has been sent to another AI yet. When you use it in ChatGPT, Claude, Gemini or Perplexity, each send is listed here — what went, and what came back.
      </p>
      {memory && (
        <Button type="button" variant="secondary" size="lg" className="mt-2" onClick={() => memory.reuse({ workspaceId, refs: [item] })}>
          <MessageSquareShare /> Use in AI
        </Button>
      )}
    </div>
  )
}
