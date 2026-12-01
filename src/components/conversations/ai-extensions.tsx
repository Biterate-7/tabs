"use client"

import { useMemo, useState } from "react"
import { ArrowLeft, Check, ChevronRight, ClipboardCopy, ExternalLink, Loader2, RotateCcw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { RichText } from "@/components/rich-text/rich-text"
import { ProviderMark } from "@/components/memory/provider-mark"
import { FactRow } from "./parts"
import { useAiExtensionRunner, useLiveRun } from "@/hooks/use-ai-extensions"
import { useProjectContents } from "@/hooks/use-project-contents"
import { requestOf } from "@/lib/ai-extensions/prompt"
import { extensionRecordId } from "@/lib/ai-extensions/records"
import { extensionText } from "@/lib/ai-extensions/store"
import { canRetry, errorWords, failedAtWords, FOCUS_LABEL, handoffStepWords, LIFECYCLE, stageWords } from "@/lib/ai-extensions/words"
import { aiProviderName } from "@/lib/providers/registry"
import { formatRelativeTime } from "@/lib/time-format"
import { cn } from "@/lib/utils"
import type { AiExtension } from "@/lib/ai-extensions/types"
import type { FactCorrection, IntelligenceSettings } from "@/lib/conversations/intelligence/settings"
import type { ConversationIndex, ConversationRecord, Evidence } from "@/lib/conversations/intelligence/types"
import type { Workspace } from "@/lib/workspace/types"

/** "Claude Extension 02": the app, and its place among this conversation's extensions. */
export function extensionName(extension: Pick<AiExtension, "provider">, number: number): string {
  return `${aiProviderName(extension.provider)} Extension ${String(number).padStart(2, "0")}`
}

function StatusLine({ extension, now }: { extension: AiExtension; now: number }) {
  const live = useLiveRun(extension.id)
  const stage = live?.stage ?? extension.stage
  const working = stage !== "completed" && stage !== "failed" && stage !== "interrupted"
  // Chrome's own step says more than Hubble's stage while it runs (above all: that Chrome is waiting for the person).
  const words = (working ? handoffStepWords(live?.handoff, extension.provider) : undefined) ?? stageWords(stage, extension.provider)
  return (
    <span className={cn("flex items-center gap-1.5 text-meta", stage === "failed" || stage === "interrupted" ? "text-warning" : "text-tertiary")} data-extension-stage={stage}>
      {working && <Loader2 aria-hidden className="size-3 animate-spin" />}
      <span>
        {words}
        {working && live?.progressChars ? ` · ${live.progressChars.toLocaleString()} characters so far` : ""}
        {stage === "completed" && extension.completedAt ? ` · ${(formatRelativeTime(extension.completedAt, now) ?? "").replace(/^Just now$/, "just now")}` : ""}
      </span>
    </span>
  )
}

/**
 * The conversation's AI Extensions: each a continuation of it in another AI
 * app, listed under it on a thread line — never as conversations of their own.
 */
export function AiExtensionsSection({ extensions, now, onOpen }: { extensions: readonly AiExtension[]; now: number; onOpen: (id: string) => void }) {
  if (extensions.length === 0) return null
  return (
    <section aria-label="AI Extensions" className="flex flex-col gap-1" data-ai-extensions>
      <h3 className="text-eyebrow text-tertiary">AI Extensions · {extensions.length}</h3>
      <ol className="ml-2 flex flex-col border-l border-subtle">
        {extensions.map((extension, index) => (
          <li key={extension.id} className="relative pl-3 before:absolute before:top-4 before:left-0 before:h-px before:w-2 before:bg-[var(--border)]">
            <button
              type="button"
              onClick={() => onOpen(extension.id)}
              className="group flex w-full min-w-0 items-start gap-2.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/60"
              data-extension={extension.id}
            >
              <span className="mt-0.5 shrink-0">
                <ProviderMark provider={extension.provider} size={14} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-body-sm text-foreground">{extensionName(extension, index + 1)}</span>
                <span className="block truncate text-body-sm text-muted-foreground">“{extension.instruction || requestOf(extension.focus, "")}”</span>
                <StatusLine extension={extension} now={now} />
              </span>
              <ChevronRight aria-hidden className="mt-1 size-3.5 shrink-0 text-tertiary opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" />
            </button>
          </li>
        ))}
      </ol>
    </section>
  )
}

function Lifecycle({ extension }: { extension: AiExtension }) {
  const live = useLiveRun(extension.id)
  const stage = live?.stage ?? extension.stage
  const failed = stage === "failed" || stage === "interrupted"
  // Where a failed run stopped: the step after the last one it is known to have passed.
  const reached = failed ? (extension.submitted ? LIFECYCLE.indexOf("executing") : LIFECYCLE.indexOf("connecting")) : LIFECYCLE.indexOf(stage)
  return (
    <ol className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-meta" aria-label="Progress">
      {LIFECYCLE.map((step, index) => {
        const done = !failed && (index < reached || stage === "completed")
        const now = index === reached && stage !== "completed"
        return (
          <li key={step} className={cn("flex items-center gap-1.5", done ? "text-muted-foreground" : now ? (failed ? "text-warning" : "text-foreground") : "text-disabled")} aria-current={now ? "step" : undefined}>
            {index > 0 && <span aria-hidden className="text-disabled">·</span>}
            {stageWords(step, extension.provider)}
          </li>
        )
      })}
    </ol>
  )
}

/** "12:04:31.208": a trace entry's time, to the millisecond (the steps of one send are often under a second apart). */
function clock(at: number): string {
  const date = new Date(at)
  const pad = (value: number, size = 2) => String(value).padStart(size, "0")
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

/** The run's trace as plain text: what "Copy diagnostics" puts on the clipboard. Ids, stages and codes — never the prompt or reply. */
export function diagnosticsText(extension: AiExtension): string {
  return [
    `Hubble AI Extension diagnostics`,
    `handoff id: ${extension.id}`,
    `app: ${extension.provider}`,
    `stage: ${extension.stage}${extension.error ? ` (${extension.error})` : ""}`,
    ...(extension.failedAt ? [`failed at: ${extension.failedAt}`] : []),
    ...(extension.detail ? [`detail: ${extension.detail}`] : []),
    `sent: ${extension.submitted ? "yes" : "no"} · tries: ${extension.attempts} · prompt: ${extension.promptChars} chars${extension.responseChars !== undefined ? ` · reply: ${extension.responseChars} chars` : ""}`,
    `trace:`,
    ...(extension.trace ?? []).map((entry) => `  ${new Date(entry.at).toISOString()} ${entry.side.padEnd(6)} ${entry.stage}${entry.error ? ` (${entry.error})` : ""}`),
  ].join("\n")
}

/** Each step of the run on both sides, with the handoff id that both Hubble Desktop and Hubble for Chrome log it under. */
function Diagnostics({ extension }: { extension: AiExtension }) {
  const [open, setOpen] = useState(extension.stage === "failed" || extension.stage === "interrupted")
  const [copied, setCopied] = useState(false)
  const trace = extension.trace ?? []
  return (
    <section aria-label="Diagnostics" className="flex flex-col gap-1.5" data-extension-diagnostics>
      <div className="flex items-center justify-between gap-2">
        <Button type="button" size="xs" variant="ghost" className="w-fit text-tertiary" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? "Hide diagnostics" : "Diagnostics"}
        </Button>
        {open && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() =>
              void navigator.clipboard
                ?.writeText(diagnosticsText(extension))
                .then(() => setCopied(true))
                .catch(() => setCopied(false))
            }
          >
            {copied ? <Check /> : <ClipboardCopy />} {copied ? "Copied" : "Copy diagnostics"}
          </Button>
        )}
      </div>
      {open && (
        <div className="rounded-md border border-subtle px-3 py-2 text-meta text-muted-foreground">
          <p>
            Handoff <span className="font-mono text-foreground" data-handoff-id>{extension.id}</span>
            {extension.failedAt ? <> · stopped at <span className="text-foreground">{failedAtWords(extension.failedAt)}</span></> : null}
          </p>
          {trace.length === 0 ? (
            <p className="mt-1">No steps recorded for this run.</p>
          ) : (
            <ol className="mt-1 flex flex-col gap-0.5 font-mono" aria-label="Steps">
              {trace.map((entry, index) => (
                <li key={`${entry.at}-${index}`} data-trace-side={entry.side}>
                  {clock(entry.at)} · {entry.side === "hubble" ? "Hubble" : "Chrome"} · {entry.stage}
                  {entry.error ? <span className="text-warning"> ({entry.error})</span> : null}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  )
}

const KNOWLEDGE_GROUPS = [
  { kind: "decision", title: "Decisions and recommendations" },
  { kind: "knowledge", title: "Findings" },
  { kind: "task", title: "Tasks" },
  { kind: "question", title: "Open questions" },
] as const

/**
 * One AI Extension: what was carried over, what was asked, what came back,
 * what Hubble understood from it — and that it belongs to its conversation.
 */
export function AiExtensionDetail({
  extension,
  number,
  parent,
  workspace,
  index,
  settings,
  now,
  onBack,
  onOpenUrl,
  onCorrect,
  onShowMessage,
}: {
  extension: AiExtension
  number: number
  parent: ConversationRecord
  workspace: Workspace
  index: ConversationIndex
  settings: IntelligenceSettings
  now: number
  onBack: () => void
  onOpenUrl: (url: string) => void
  onCorrect: (factId: string, correction: Omit<FactCorrection, "at">) => void
  onShowMessage?: (evidence: Evidence) => void
}) {
  const runner = useAiExtensionRunner()
  const [showContext, setShowContext] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const contents = useProjectContents(useMemo(() => [workspace], [workspace]))
  const text = extensionText(contents.get(workspace.id)?.get(extension.id))
  const app = aiProviderName(extension.provider)
  const recordId = extensionRecordId(workspace.id, extension.id)
  const record = index.records.find((entry) => entry.id === recordId)
  const processing = index.processing.get(recordId)
  const facts = index.facts.filter((fact) => fact.recordId === recordId)
  const entities = (index.extractions.get(recordId)?.entities ?? []).filter((entity) => entity.kind !== "resource").slice(0, 12)
  const failed = extension.stage === "failed" || extension.stage === "interrupted"

  return (
    <div className="flex flex-col gap-5 animate-enter" data-extension-detail={extension.id}>
      <div className="flex flex-col gap-2">
        <Button type="button" variant="ghost" size="sm" className="w-fit" onClick={onBack}>
          <ArrowLeft /> {parent.title}
        </Button>
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-1 grid size-8 shrink-0 place-items-center rounded-md border border-subtle bg-card">
            <ProviderMark provider={extension.provider} size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-h1 text-foreground">{extensionName(extension, number)}</h3>
            <p className="mt-1 text-body-sm text-muted-foreground" data-extension-relationship>
              An extension of “{parent.title}” in {app} · {FOCUS_LABEL[extension.focus.kind].toLowerCase()} · started {(formatRelativeTime(extension.createdAt, now) ?? "").replace(/^Just now$/, "just now")}
              {extension.attempts > 1 ? ` · ${extension.attempts} tries` : ""}
            </p>
          </div>
        </div>
        <Lifecycle extension={extension} />
        {failed && (
          <p className="text-body-sm text-warning" role="status" data-extension-error={extension.error}>
            {errorWords(extension.error, extension.provider)}
            {extension.detail ? ` (${extension.detail})` : ""}
            {extension.failedAt ? <span className="block text-meta text-muted-foreground" data-extension-failed-at={extension.failedAt}>Stopped at: {failedAtWords(extension.failedAt)}</span> : null}
            {extension.submitted
              ? extension.error === "provider-error" || extension.error === "rate-limited" || extension.error === "stopped"
                ? ` The prompt was sent. Regenerate the reply in ${app} (or wait for its limit to reset), then Try again — Hubble reads the reply without sending the prompt again.`
                : ` The prompt was sent; Try again reads ${app}'s reply without sending it again.`
              : ""}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {failed && canRetry(extension) && runner && (
            <Button type="button" variant="secondary" size="lg" onClick={() => runner.retry(workspace.id, extension.id)}>
              <RotateCcw /> Try again
            </Button>
          )}
          {extension.chatUrl && (
            <Button type="button" variant="secondary" size="lg" onClick={() => onOpenUrl(extension.chatUrl!)}>
              <ExternalLink /> Open in {app}
            </Button>
          )}
          {runner && !runner.isRunning(extension.id) && (extension.stage === "completed" || failed) &&
            (confirmRemove ? (
              <span className="flex items-center gap-2 text-body-sm text-muted-foreground">
                Remove this extension and what Hubble read from it?
                <Button type="button" variant="destructive" size="lg" onClick={() => void runner.remove(workspace.id, extension.id).then(onBack)}>
                  Remove
                </Button>
                <Button type="button" variant="ghost" size="lg" onClick={() => setConfirmRemove(false)}>
                  Keep
                </Button>
              </span>
            ) : (
              <Button type="button" variant="ghost" size="lg" className="text-muted-foreground" onClick={() => setConfirmRemove(true)}>
                <Trash2 /> Remove
              </Button>
            ))}
        </div>
      </div>

      <Diagnostics extension={extension} />

      <section aria-label="Prompt executed" className="flex flex-col gap-2">
        <h4 className="border-b border-subtle pb-2 text-eyebrow text-tertiary">Prompt executed</h4>
        <p className="text-body text-foreground">{requestOf(extension.focus, extension.instruction)}</p>
        <div className="flex items-center justify-between gap-2 text-meta text-tertiary">
          <span>
            {extension.promptChars.toLocaleString()} characters sent, {extension.contextChars.toLocaleString()} of them context from {extension.sources.length} item{extension.sources.length === 1 ? "" : "s"}
          </span>
          <Button type="button" size="xs" variant="ghost" aria-expanded={showContext} onClick={() => setShowContext((value) => !value)} disabled={!text}>
            {showContext ? "Hide the exact prompt" : "Show the exact prompt"}
          </Button>
        </div>
        {showContext && text && (
          <div role="region" aria-label="Original context and prompt" tabIndex={0} className="max-h-[50dvh] overflow-y-auto rounded-md border border-subtle bg-background px-2.5 py-2 outline-none focus-visible:border-ring">
            <RichText source={text.prompt} variant="message" />
          </div>
        )}
      </section>

      <section aria-label="Response" className="flex flex-col gap-2">
        <h4 className="border-b border-subtle pb-2 text-eyebrow text-tertiary">{app}&apos;s response</h4>
        {text?.response ? (
          <>
            {(extension.partial || extension.truncated) && (
              <p className="text-meta text-tertiary">{extension.truncated ? "A long reply: Hubble kept the first 100,000 characters." : "Hubble could read only part of the reply from the page."}</p>
            )}
            <div className="rounded-md border border-subtle px-3 py-2" data-extension-response>
              <RichText source={text.response} variant="message" />
            </div>
          </>
        ) : (
          <p className="text-body-sm text-tertiary">{failed ? "No response was kept." : "Waiting for the response…"}</p>
        )}
      </section>

      {extension.stage === "completed" && (
        <section aria-label="Extracted knowledge" className="flex flex-col gap-2">
          <h4 className="border-b border-subtle pb-2 text-eyebrow text-tertiary">What Hubble understood</h4>
          {!record || processing !== "analyzed" ? (
            <p className="text-body-sm text-tertiary">{processing === "excluded" ? "Left out of analysis (Settings → Conversations)." : processing === "failed" ? "Couldn't be analysed — kept and searchable as usual." : "Analysing on this device…"}</p>
          ) : (
            <>
              {entities.length > 0 && (
                <ul className="flex flex-wrap gap-1.5" aria-label="Names">
                  {entities.map((entity) => (
                    <li key={entity.id} className="rounded-sm border border-subtle px-2 py-0.5 text-body-sm text-muted-foreground">
                      {entity.name}
                    </li>
                  ))}
                </ul>
              )}
              {facts.length === 0 && <p className="text-body-sm text-tertiary">No decisions, findings or tasks stood out.</p>}
              {KNOWLEDGE_GROUPS.map((group) => {
                const list = facts.filter((fact) => fact.kind === group.kind)
                if (list.length === 0) return null
                return (
                  <div key={group.kind}>
                    <p className="px-2 text-meta text-tertiary">{group.title}</p>
                    <ul className="flex flex-col">
                      {list.map((fact) => (
                        <FactRow key={fact.id} fact={fact} record={record} {...(settings.facts[fact.id] ? { correction: settings.facts[fact.id] } : {})} onCorrect={(correction) => onCorrect(fact.id, correction)} {...(onShowMessage ? { onShowMessage } : {})} />
                      ))}
                    </ul>
                  </div>
                )
              })}
              <p className="text-meta text-tertiary">Part of this conversation&apos;s context: Hubble brings it up when you ask about this work or pick it up again.</p>
            </>
          )}
        </section>
      )}
    </div>
  )
}

/** "3 conversations + 2 AI Extensions": a thread's size, its conversations' extensions counted apart. */
export function threadSize(recordIds: readonly string[], records: ReadonlyMap<string, Pick<ConversationRecord, "extension">>): string {
  const extensions = recordIds.filter((id) => records.get(id)?.extension).length
  const conversations = recordIds.length - extensions
  return `${conversations} conversation${conversations === 1 ? "" : "s"}${extensions > 0 ? ` + ${extensions} AI Extension${extensions === 1 ? "" : "s"}` : ""}`
}
