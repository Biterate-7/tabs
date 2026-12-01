"use client"

import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react"
import type { ReactNode } from "react"
import { sendBrowserCommand } from "@/lib/browser/bridge"
import { desktopExtensionLink } from "@/lib/platform/desktop"
import { isDesktop } from "@/lib/platform/detect"
import { createAiExtensionRunner } from "@/lib/ai-extensions/orchestrator"
import { deleteContent, getContent, putContent } from "@/lib/resources/content-store"
import type { AiExtensionRunner, LiveRun } from "@/lib/ai-extensions/orchestrator"
import type { WorkspaceStore } from "@/lib/workspace/types"

/**
 * AI Extensions' runner (lib/ai-extensions/orchestrator), one for the app,
 * owned by AppShell — so a run started from a conversation's page goes on
 * when the person goes elsewhere, and runs left unfinished when Hubble closed
 * are picked up once the store is loaded.
 *
 * The runner talks to Hubble for Chrome through the browser bridge (over the
 * paired link in Hubble Desktop) and changes the store only through `update`,
 * which AppShell applies to its latest committed store.
 */

const RunnerContext = createContext<AiExtensionRunner | null>(null)

type StoreAccess = {
  getStore: () => WorkspaceStore | null
  update: (change: (store: WorkspaceStore) => WorkspaceStore) => void
}

/** The app's one store access (one AppShell): set by the provider after each render, read by the runner as it works. */
const access: StoreAccess = { getStore: () => null, update: () => {} }

/** The runner, wired to the content store and the browser bridge; `access` is read each time it is used. */
function createRunner(access: StoreAccess): AiExtensionRunner {
  return createAiExtensionRunner({
    // In Hubble Desktop, straight over the paired link: its own reasons ("not-paired", "extension-unreachable" — Chrome
    // never collected it —, "timed-out", "busy") reach the record as they are, instead of the bridge's one "unreachable".
    command: (action, args, options) =>
      isDesktop()
        ? desktopExtensionLink.command(action, args, { timeoutMs: options.timeoutMs, wake: !options.background })
        : sendBrowserCommand(action, args, { timeoutMs: options.timeoutMs, background: options.background }),
    getStore: () => access.getStore(),
    update: (change) => access.update(change),
    putContent: (workspaceId, id, content) => putContent(workspaceId, id, content),
    getContent: (workspaceId, id) => getContent(workspaceId, id),
    deleteContent: (workspaceId, id) => deleteContent(workspaceId, [id]),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // One line per event, keyed by the extension's id — the same id Hubble for Chrome logs as `handoffId`
    // (its service worker console), so one run can be followed across both. Ids, stages and codes only.
    log: (event, data) => console.info(`[Hubble] ${event}`, data),
  })
}

export function AiExtensionsProvider({
  getStore,
  update,
  ready,
  children,
}: {
  getStore: () => WorkspaceStore | null
  update: (change: (store: WorkspaceStore) => WorkspaceStore) => void
  /** The store is loaded: unfinished runs can be picked up. */
  ready: boolean
  children: ReactNode
}) {
  const [runner] = useState(() => createRunner(access))
  // The latest callbacks, for the runner to use when it works (never during render).
  useEffect(() => {
    access.getStore = getStore
    access.update = update
  })
  const resumed = useRef(false)
  useEffect(() => {
    if (!ready || resumed.current) return
    resumed.current = true
    runner.resume()
  }, [ready, runner])
  return <RunnerContext.Provider value={runner}>{children}</RunnerContext.Provider>
}

/** The app's runner; null outside AppShell (tests, the website's pages). */
export function useAiExtensionRunner(): AiExtensionRunner | null {
  return useContext(RunnerContext)
}

const NOTHING = () => () => {}

/** One run's live state (Chrome's step, the reply's length so far), re-rendered as it changes. */
export function useLiveRun(id: string | undefined): LiveRun | undefined {
  const runner = useAiExtensionRunner()
  return useSyncExternalStore(
    runner ? runner.subscribe : NOTHING,
    () => (runner && id ? runner.live(id) : undefined),
    () => undefined
  )
}
