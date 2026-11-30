"use client"

import { useEffect, useMemo, useState } from "react"
import { errorMessage, logIntelligence } from "@/lib/conversations/intelligence/diagnostics"
import { getProjectContents } from "@/lib/resources/content-store"
import type { ResourceContent } from "@/lib/resources/types"
import type { Workspace } from "@/lib/workspace/types"

export type ProjectContents = ReadonlyMap<string, ReadonlyMap<string, ResourceContent>>

const EMPTY: ProjectContents = new Map()

/**
 * The stored content of some projects' items — sources' text, saved AI
 * conversations, notes — loaded from the content store (IndexedDB), only for
 * the projects named, and only when something that reads it is on screen
 * (search, the reader, the context builder).
 *
 * Reloads a project when what its items say about their content changes (a
 * source finished reading, a conversation was saved again, a note was
 * added or removed), so what is loaded never lags what the cards claim.
 */
export function useProjectContents(workspaces: readonly Pick<Workspace, "id" | "tabs" | "notes" | "aiExtensions">[]): ProjectContents {
  // What each project's tabs claim about their content: a change here is the only reason to read again.
  const key = useMemo(
    () =>
      workspaces
        .map((workspace) => {
          const sources = workspace.tabs
            .filter((tab) => tab.resource?.content)
            .map((tab) => `${tab.id}@${tab.resource!.content!.extractedAt}`)
          const notes = (workspace.notes ?? []).map((note) => `${note.id}@${note.contentHash}`)
          // An AI Extension's text is written when it starts and again when its reply is in.
          const extensions = (workspace.aiExtensions ?? []).map((extension) => `${extension.id}@${extension.responseHash ?? extension.promptHash}`)
          return `${workspace.id}:${[...sources, ...notes, ...extensions].join(",")}`
        })
        .sort()
        .join("|"),
    [workspaces]
  )
  const [loaded, setLoaded] = useState<{ key: string; contents: ProjectContents }>({ key: "", contents: EMPTY })

  useEffect(() => {
    let cancelled = false
    const ids = key
      .split("|")
      .filter(Boolean)
      .map((entry) => ({ id: entry.slice(0, entry.indexOf(":")), any: entry.length > entry.indexOf(":") + 1 }))
    void Promise.all(
      ids.map(async ({ id, any }) => {
        if (!any) return [id, new Map<string, ResourceContent>()] as const
        try {
          return [id, await getProjectContents(id)] as const
        } catch (error) {
          // Left out rather than shown as empty: a project whose text couldn't be read is "not loaded", never "has no text".
          logIntelligence({ level: "error", kind: "content", event: "project-read-failed", message: errorMessage(error), data: { workspaceId: id } })
          return undefined
        }
      })
    ).then((entries) => {
      if (!cancelled) setLoaded({ key, contents: new Map(entries.filter((entry): entry is NonNullable<typeof entry> => !!entry)) })
    })
    return () => {
      cancelled = true
    }
  }, [key])

  return loaded.contents
}
