"use client"

import { useEffect, useRef, useState } from "react"
import { ArrowUpRight, Check, ChevronDown, Copy, Loader2, RotateCcw, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ProviderMark } from "@/components/memory/provider-mark"
import { contextTransferRunner, useLatestContextTransfer } from "@/hooks/use-context-transfer"
import { useSharedIntelligence } from "@/hooks/use-intelligence-processor"
import { CONTEXT_TRANSFER_PROVIDERS, prepareProject } from "@/lib/context-transfer/collect"
import { TERMINAL_TRANSFER_STAGES } from "@/lib/context-transfer/runner"
import { canRetryTransfer, errorWords, failedAtWords, stageWords, stepIndexOf, VISIBLE_STEPS } from "@/lib/context-transfer/words"
import { AI_PROVIDERS } from "@/lib/providers/registry"
import { getProjectContents } from "@/lib/resources/content-store"
import { cn } from "@/lib/utils"
import type { ContextTransferRun } from "@/lib/context-transfer/runner"
import type { AiProviderId } from "@/lib/providers/registry"
import type { Workspace } from "@/lib/workspace/types"

/**
 * "Continue in Gemini": the whole project carried into a new Gemini chat by
 * Hubble for Chrome — gathered, written as a context-transfer prompt, typed,
 * sent, and confirmed in Gemini's conversation — and Gemini's reply brought
 * back and saved in the project as a conversation (app-shell's reply keeper).
 * Nothing to copy, paste or send by hand.
 *
 *     [◆ Continue in Gemini]                        (project header)
 *
 *     ┌ ◆ Checking that Gemini received it…                 [Cancel] ┐
 *     │ ● Gathering ● Writing ● Opening ● Box ● In ● Sending ○ Check │
 *     └──────────────────────────────────────────────────────────────┘
 *
 * The run belongs to the app (hooks/use-context-transfer), not this page: it
 * goes on when the person leaves, and shows again when they come back.
 */

export function useProjectTransfer(workspace: Workspace) {
  const run = useLatestContextTransfer(workspace.id)
  const intelligence = useSharedIntelligence()
  // What the prepare step reads when it runs: the project and analysis as they are then.
  const latest = useRef({ workspace, intelligence })
  useEffect(() => {
    latest.current = { workspace, intelligence }
  })
  const busy = run !== undefined && !TERMINAL_TRANSFER_STAGES.has(run.stage)
  function start(provider: AiProviderId) {
    if (busy) return
    contextTransferRunner().start({
      workspaceId: workspace.id,
      provider,
      kind: "project",
      prepare: prepareProject({
        latest: () => ({ workspace: latest.current.workspace, analysis: latest.current.intelligence }),
        provider,
        loadContents: (id) => getProjectContents(id),
        now: () => Date.now(),
      }),
    })
  }
  return { run, busy, start }
}

/** The header button. */
export function ContinueInAiButton({ busy, onStart, size = "lg" }: { busy: boolean; onStart: (provider: AiProviderId) => void; size?: "lg" | "default" }) {
  const provider = CONTEXT_TRANSFER_PROVIDERS[0]!
  const name = AI_PROVIDERS[provider].name
  return (
    <Button type="button" size={size} variant="secondary" disabled={busy} onClick={() => onStart(provider)} data-continue-in-ai={provider}>
      {busy ? <Loader2 className="animate-spin" aria-hidden /> : <ProviderMark provider={provider} size={16} />} Continue in {name}
    </Button>
  )
}

/** The run, as it goes: the steps, the status line, and what can be done now. Nothing when no transfer was started. */
export function ContinueInAiStatus({ run }: { run: ContextTransferRun | undefined }) {
  const [details, setDetails] = useState(false)
  const [copied, setCopied] = useState(false)
  if (!run) return null
  const runner = contextTransferRunner()
  const app = AI_PROVIDERS[run.provider].name
  const done = run.stage === "completed"
  const failed = run.stage === "failed"
  const cancelled = run.stage === "cancelled"
  const terminal = TERMINAL_TRANSFER_STAGES.has(run.stage)
  const at = stepIndexOf(run.stage)
  // The step a failed run stopped in (-1: not one of the visible steps); the steps after it never ran.
  const stoppedIn = failed && run.failedAt ? stepIndexOf(run.failedAt.split(":")[1] as ContextTransferRun["stage"]) : -1
  const failedStep = stoppedIn < VISIBLE_STEPS.length ? stoppedIn : -1
  const cancellable = !terminal && !run.submitted && !["sending-message", "verifying-send", "waiting-for-reply", "reading-reply", "saving-reply"].includes(run.stage)
  const where = failedAtWords(run.failedAt, run.provider)

  async function copyDiagnostics() {
    const lines = [
      `Hubble context transfer ${run!.id}`,
      `app: ${run!.provider} · stage: ${run!.stage}${run!.error ? ` · error: ${run!.error}` : ""}${run!.failedAt ? ` · at: ${run!.failedAt}` : ""}`,
      `sent: ${run!.submitted ? "yes" : "no"} · confirmed in the conversation: ${run!.verified ? "yes" : "no"} · attempts: ${run!.attempts}`,
      ...(run!.detail ? [`detail: ${run!.detail}`] : []),
      ...(run!.summary ? [`carried: ${run!.summary.chars} characters, ${run!.summary.decisions} decisions, ${run!.summary.tasks} open tasks, ${run!.summary.questions} questions, ${run!.summary.quoted} items quoted`] : []),
      ...run!.trace.map((entry) => `${new Date(entry.at).toISOString()} ${entry.side} ${entry.stage}${entry.error ? ` (${entry.error})` : ""}`),
    ]
    try {
      await navigator.clipboard.writeText(lines.join("\n"))
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <section
      aria-label={`Continue in ${app}`}
      className={cn("flex flex-col gap-2.5 rounded-lg border bg-card px-3.5 py-3 animate-enter", failed ? "border-destructive/40" : "border-subtle")}
      data-context-transfer={run.id}
      data-transfer-stage={run.stage}
      data-transfer-error={run.error}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <span className="mt-0.5 shrink-0">{done ? <Check className="size-4 text-success" aria-hidden /> : terminal ? <ProviderMark provider={run.provider} size={16} /> : <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}</span>
        <div role="status" aria-live="polite" className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cn("text-body-sm", failed ? "text-destructive" : "text-foreground")} data-transfer-words>
            {failed ? errorWords(run.error, run.provider, run) : run.cancelRefused && !terminal ? `Already sent — a sent message can't be taken back. ${stageWords(run.stage, run.provider, run)}` : stageWords(run.stage, run.provider, run)}
          </span>
          {failed && where && (
            <span className="text-meta text-tertiary" data-transfer-failed-at={run.failedAt}>
              Stopped at: {where}
              {run.detail ? ` — ${run.detail}` : ""}
            </span>
          )}
          {cancelled && <span className="text-meta text-tertiary">{run.cleared ? `Hubble took its text back out of ${app}'s message box.` : "Nothing reached the AI app."}</span>}
          {done && run.saved && (
            <span className="text-meta text-muted-foreground" data-transfer-saved={run.saved.outcome}>
              {run.saved.outcome === "unchanged" || run.saved.outcome === "kept" ? "Already in this project" : "Saved in this project"} as “{run.saved.title}”
            </span>
          )}
          {run.stage === "reading-reply" && run.replyChars !== undefined && run.replyChars > 0 && (
            <span className="text-meta text-tertiary" data-transfer-reply-progress>
              {run.replyChars.toLocaleString()} characters so far
            </span>
          )}
          {done && run.summary && (
            <span className="text-meta text-tertiary" data-transfer-summary>
              {[
                `${run.summary.chars.toLocaleString()} characters`,
                run.summary.decisions > 0 ? `${run.summary.decisions} decision${run.summary.decisions === 1 ? "" : "s"}` : "",
                run.summary.tasks > 0 ? `${run.summary.tasks} open task${run.summary.tasks === 1 ? "" : "s"}` : "",
                run.summary.questions > 0 ? `${run.summary.questions} open question${run.summary.questions === 1 ? "" : "s"}` : "",
                run.summary.quoted > 0 ? `${run.summary.quoted} item${run.summary.quoted === 1 ? "" : "s"} quoted` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {cancellable && (
            <Button type="button" size="sm" variant="ghost" onClick={() => runner.cancel(run.id)} disabled={run.cancelRequested} data-transfer-cancel>
              {run.cancelRequested ? "Cancelling…" : "Cancel"}
            </Button>
          )}
          {(failed || cancelled) && canRetryTransfer(run) && (
            <Button type="button" size="sm" variant="secondary" onClick={() => runner.retry(run.id)} data-transfer-retry>
              <RotateCcw /> {run.submitted && !run.verified ? "Check again" : "Try again"}
            </Button>
          )}
          {done && (
            <Button type="button" size="sm" variant="secondary" onClick={() => void runner.focus(run.id)} data-transfer-show>
              Show in Chrome <ArrowUpRight />
            </Button>
          )}
          {terminal && (
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Dismiss" onClick={() => runner.dismiss(run.id)}>
              <X />
            </Button>
          )}
        </div>
      </div>

      {!cancelled && (
        <ol className="grid grid-cols-9 gap-1" aria-label="Steps">
          {VISIBLE_STEPS.map((step, index) => {
            const state = done ? "done" : failed ? (failedStep === -1 ? "todo" : index < failedStep ? "done" : index === failedStep ? "failed" : "todo") : index < at ? "done" : index === at && !terminal ? "current" : "todo"
            return (
              <li key={step.stage} className="flex min-w-0 flex-col gap-1" data-step-state={state}>
                <span className={cn("h-1 rounded-full", state === "done" ? "bg-foreground/70" : state === "current" ? "animate-pulse bg-foreground/40" : state === "failed" ? "bg-destructive" : "bg-border")} />
                <span className={cn("truncate text-meta max-md:hidden", state === "todo" ? "text-tertiary" : "text-muted-foreground")}>{step.label(app)}</span>
              </li>
            )
          })}
        </ol>
      )}

      {(failed || details) && (
        <div className="flex flex-col gap-1">
          <button type="button" className="flex w-fit items-center gap-1 text-meta text-tertiary hover:text-foreground" aria-expanded={details} onClick={() => setDetails((value) => !value)}>
            <ChevronDown className={cn("size-3 transition-transform", details ? "" : "-rotate-90")} aria-hidden /> Diagnostics
          </button>
          {details && (
            <div className="flex flex-col gap-1 rounded-md bg-surface-hover px-2.5 py-2 font-mono text-meta text-muted-foreground" data-transfer-trace>
              <span>
                transfer {run.id} · attempt {run.attempts} · sent {run.submitted ? "yes" : "no"} · confirmed {run.verified ? "yes" : "no"}
              </span>
              {run.trace.map((entry, index) => (
                <span key={`${entry.at}-${index}`}>
                  {new Date(entry.at).toLocaleTimeString()} · {entry.side} · {entry.stage}
                  {entry.error ? ` (${entry.error})` : ""}
                </span>
              ))}
              <Button type="button" size="xs" variant="ghost" className="w-fit" onClick={() => void copyDiagnostics()}>
                {copied ? <Check /> : <Copy />} Copy diagnostics
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
