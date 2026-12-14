"use client"

import { useSyncExternalStore } from "react"
import { sendBrowserCommand } from "@/lib/browser/bridge"
import { recordContextTransmission, transferWriteOf } from "@/lib/context-activity/recorder"
import { createContextTransferRunner } from "@/lib/context-transfer/runner"
import { desktopExtensionLink } from "@/lib/platform/desktop"
import { isDesktop } from "@/lib/platform/detect"
import type { BrowserActionName } from "@/lib/browser/protocol"
import type { ContextTransferRun, ContextTransferRunner, KeepReply } from "@/lib/context-transfer/runner"

/**
 * The app's one context-transfer runner (lib/context-transfer/runner) — so a
 * "Continue in Gemini" goes on when the person leaves the project page, and
 * the project page shows it again on return.
 *
 * In Hubble Desktop it talks straight over the paired link, whose own reasons
 * ("not-paired", "extension-unreachable", "timed-out") reach the run as they
 * are; elsewhere (the app on a dev server, in Chrome with Hubble for Chrome)
 * through the page bridge.
 */

let shared: ContextTransferRunner | null = null

/**
 * Who keeps the AI app's reply in the project: the app shell, which owns the
 * project store and its one conversation save. Set while the shell is mounted.
 */
let replyKeeper: KeepReply | null = null

export function setContextTransferReplyKeeper(keeper: KeepReply | null) {
  replyKeeper = keeper
}

export function contextTransferRunner(): ContextTransferRunner {
  shared ??= createContextTransferRunner({
    command: async (action, args, options) => {
      if (isDesktop()) return desktopExtensionLink.command(action, args, { timeoutMs: options.timeoutMs, wake: !options.background })
      const answer = await sendBrowserCommand(action as BrowserActionName, args, { timeoutMs: options.timeoutMs, background: options.background })
      return answer.ok ? { ok: true, result: answer.result } : { ok: false, error: answer.error }
    },
    keepReply: (run, reply) => (replyKeeper ? replyKeeper(run, reply) : Promise.resolve({ ok: false as const, error: "reply-not-saved", detail: "Hubble's project store isn't open" })),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // One line per event, keyed by the run's id — the same id Hubble for Chrome logs as `transferId` (its service
    // worker console) and the link logs as `handoffId`, so one transfer can be followed across all three.
    log: (event, data) => console.info(`[Hubble] ${event}`, data),
    // Each change to a run whose message exists is kept as the project's Context Activity (lib/context-activity).
    record: (run, sent) => recordContextTransmission(run.workspaceId, transferWriteOf(run, sent), sent.text),
  })
  return shared
}

/** The newest transfer of a project, re-rendered as it changes. */
export function useLatestContextTransfer(workspaceId: string): ContextTransferRun | undefined {
  const runner = contextTransferRunner()
  return useSyncExternalStore(
    runner.subscribe,
    () => runner.latest(workspaceId),
    () => undefined
  )
}

/** One transfer, re-rendered as it changes (undefined when there is none, or it was dismissed). */
export function useContextTransfer(id: string | null): ContextTransferRun | undefined {
  const runner = contextTransferRunner()
  return useSyncExternalStore(
    runner.subscribe,
    () => (id ? runner.get(id) : undefined),
    () => undefined
  )
}
