"use client"

import { useMemo, useState } from "react"
import { Loader2, Send } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { RichText } from "@/components/rich-text/rich-text"
import { ProviderMark } from "@/components/memory/provider-mark"
import { useProjectContents } from "@/hooks/use-project-contents"
import { useAiExtensionRunner } from "@/hooks/use-ai-extensions"
import { buildExtensionPrompt, defaultInstruction } from "@/lib/ai-extensions/prompt"
import { FOCUS_LABEL } from "@/lib/ai-extensions/words"
import { AI_PROVIDER_IDS, AI_PROVIDERS, isAiProviderId } from "@/lib/providers/registry"
import { cn } from "@/lib/utils"
import type { AiExtensionFocus } from "@/lib/ai-extensions/types"
import type { ConversationRecord } from "@/lib/conversations/intelligence/types"
import type { AiProviderId } from "@/lib/providers/registry"
import type { Workspace } from "@/lib/workspace/types"

/** The AI app last chosen for an extension: a per-device convenience (Use in AI's own key). */
const PROVIDER_KEY = "hubble.useInAi.provider"

function rememberedProvider(exclude?: AiProviderId): AiProviderId {
  let value: string | null = null
  try {
    value = window.localStorage.getItem(PROVIDER_KEY)
  } catch {
    value = null
  }
  const remembered = isAiProviderId(value) ? value : "claude"
  // Carrying a conversation on in the app it came from is rarely the point: start on another.
  return remembered === exclude ? (AI_PROVIDER_IDS.find((id) => id !== exclude) ?? remembered) : remembered
}

/**
 * Use in AI, from a saved conversation: the conversation (or one decision,
 * task, finding or message of it) carried into another AI app as an AI
 * Extension — Hubble for Chrome opens the app, sends the prompt, waits for
 * the reply and brings it back under this conversation.
 *
 * What is sent is shown before it goes, exactly. Nothing is sent until the
 * person presses Send.
 */
export function ExtendInAiDialog({
  open,
  onOpenChange,
  record,
  workspace,
  focus,
  onStarted,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  record: ConversationRecord
  workspace: Workspace
  focus: AiExtensionFocus
  /** The new extension exists (its run goes on). */
  onStarted: (extensionId: string) => void
}) {
  const runner = useAiExtensionRunner()
  const [provider, setProviderState] = useState<AiProviderId>(() => rememberedProvider(record.provider))
  const [instruction, setInstruction] = useState("")
  const [showPrompt, setShowPrompt] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const contents = useProjectContents(useMemo(() => (open ? [workspace] : []), [open, workspace]))
  const projectContents = contents.get(workspace.id)
  const app = AI_PROVIDERS[provider].name

  const prompt = useMemo(
    () => (projectContents ? buildExtensionPrompt({ workspace, parent: record.ref, contents: projectContents, provider, focus, instruction }) : undefined),
    [projectContents, workspace, record.ref, provider, focus, instruction]
  )

  function setProvider(next: AiProviderId) {
    setProviderState(next)
    try {
      window.localStorage.setItem(PROVIDER_KEY, next)
    } catch {
      // Chosen again next time.
    }
  }

  async function send() {
    if (!runner || !prompt || prompt.overLimit || busy) return
    setBusy(true)
    setProblem(null)
    const created = await runner.create({
      workspaceId: workspace.id,
      parent: { ref: record.ref, identity: record.identity, title: record.title },
      provider,
      instruction,
      focus,
      prompt,
    })
    setBusy(false)
    if (!created.ok) {
      setProblem("Hubble couldn't keep this extension on this device. Nothing was sent.")
      return
    }
    setInstruction("")
    onStarted(created.id)
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl" data-extend-dialog>
        <DialogHeader>
          <DialogTitle>Use in AI</DialogTitle>
          <DialogDescription>
            Hubble for Chrome opens {app}, sends this, waits for the reply and keeps it here as an AI Extension of “{record.title}”.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div role="radiogroup" aria-label="AI app" className="flex flex-wrap gap-1">
            {AI_PROVIDER_IDS.map((id) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={provider === id}
                disabled={busy}
                onClick={() => setProvider(id)}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-md border px-2 text-body-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-60",
                  provider === id ? "border-foreground/40 bg-surface-selected text-foreground" : "border-subtle text-muted-foreground hover:bg-surface-hover"
                )}
              >
                <ProviderMark provider={id} size={13} /> {AI_PROVIDERS[id].name}
              </button>
            ))}
          </div>

          <div className="rounded-md border border-subtle px-3 py-2" data-extend-focus={focus.kind}>
            <p className="text-meta text-tertiary">{FOCUS_LABEL[focus.kind]}{focus.kind === "conversation" ? "" : " from this conversation"}</p>
            <p className="mt-0.5 line-clamp-3 text-body-sm text-foreground">{focus.text ?? record.title}</p>
          </div>

          <label className="flex flex-col gap-1 text-meta text-muted-foreground">
            What should {app} do?
            <Textarea
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
              placeholder={defaultInstruction(focus)}
              maxLength={2000}
              className="min-h-20 text-body-sm"
              aria-label={`What should ${app} do?`}
            />
          </label>

          <div className="flex items-center justify-between gap-2 text-meta text-tertiary">
            <span data-prompt-size>{prompt ? `${prompt.prompt.length.toLocaleString()} characters, from ${prompt.sources.length} item${prompt.sources.length === 1 ? "" : "s"}` : "Loading the conversation…"}</span>
            <Button type="button" size="xs" variant="ghost" aria-expanded={showPrompt} onClick={() => setShowPrompt((value) => !value)} disabled={!prompt}>
              {showPrompt ? "Hide what is sent" : "Show what is sent"}
            </Button>
          </div>
          {showPrompt && prompt && (
            <div role="region" aria-label={`Prompt for ${app}`} tabIndex={0} className="max-h-[40dvh] overflow-y-auto rounded-md border border-border bg-background px-2.5 py-2 outline-none focus-visible:border-ring">
              <RichText source={prompt.prompt} variant="message" />
            </div>
          )}
          {prompt?.overLimit && (
            <p className="text-meta text-warning" role="note">
              That&apos;s more than Hubble puts into {app} at once ({prompt.limit.toLocaleString()} characters). Shorten the instruction or choose one decision or message instead.
            </p>
          )}
          {!runner && <p className="text-meta text-warning">Use in AI with replies brought back runs in Hubble Desktop.</p>}
          {problem && (
            <p className="text-meta text-destructive" role="alert">
              {problem}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void send()} disabled={!runner || !prompt || prompt.overLimit || busy} data-extend-send>
            {busy ? <Loader2 className="animate-spin" /> : <Send />} Send to {app}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
