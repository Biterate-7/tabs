import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { AppShell } from "./app-shell"
import { dismissOnboarding } from "@/lib/onboarding"
import { ingestResources } from "@/lib/resources/ingest"
import { saveWorkspaceStore } from "@/lib/workspace/persistence"
import type { ContextTransmission } from "@/lib/context-activity/types"
import type { WorkspaceStore } from "@/lib/workspace/types"

vi.mock("@/lib/browser/history", () => ({ fetchBrowserHistory: vi.fn() }))

/**
 * Context Activity as a destination of the app: opened from a conversation's
 * details in its project, shown as a page in place of the project (the rail
 * stays), and Back returns to the project exactly as it was left — its
 * filter, and the details it was opened from, open again.
 */

const NOW = Date.now() - 3_600_000

function seeded(): WorkspaceStore {
  let store: WorkspaceStore = { version: 1, currentId: "w", workspaces: [{ id: "w", name: "History IA", tabs: [], sections: [], createdAt: 1, updatedAt: 1 }] }
  store = ingestResources(store, "w", [{ url: "https://chatgpt.com/c/abc-12345678", title: "Causes of the crisis" }, { url: "https://a.example/one", title: "An article" }], "extension", NOW)!.store
  const workspace = store.workspaces[0]!
  const chat = workspace.tabs.find((tab) => tab.title === "Causes of the crisis")!
  const send = (id: string, provider: ContextTransmission["provider"], at: number, change: Partial<ContextTransmission> = {}): ContextTransmission => ({
    id,
    channel: "browser",
    provider,
    scope: "selection",
    items: [{ kind: "source", tabId: chat.id }],
    status: "sent",
    createdAt: at,
    updatedAt: at,
    sentAt: at,
    attempts: 1,
    chars: 8144,
    ...change,
  })
  workspace.contextTransmissions = [
    send("op_00000000000000000000000000000001", "gemini", NOW),
    send("op_00000000000000000000000000000002", "claude", NOW + 60_000, { status: "failed", error: "not-signed-in", sentAt: undefined }),
  ]
  return store
}

beforeEach(() => {
  window.localStorage.clear()
  dismissOnboarding()
  toast.dismiss()
  saveWorkspaceStore(seeded())
})

afterEach(() => {
  window.localStorage.clear()
})

describe("Context Activity in the app", () => {
  it("opens as a page from a conversation's details, and Back returns to the project as it was — details open again", { timeout: 30_000 }, async () => {
    const user = userEvent.setup()
    render(<AppShell />)
    const rail = await screen.findByRole("navigation", { name: "Projects" })
    await user.click(await within(rail).findByRole("button", { name: "Open History IA" }))

    // State on the project that Back must keep: a filter.
    await user.click(await screen.findByRole("button", { name: /^AI conversations/ }))
    const card = document.querySelector<HTMLElement>("[data-source-card]")!
    await user.click(within(card).getByRole("button", { name: "Causes of the crisis" }))
    const dialog = await screen.findByRole("dialog")
    const link = within(dialog).getByRole("button", { name: /Context Activity/ })
    expect(link.textContent).toMatch(/2 sends · latest to Claude .* · 1 not sent/)

    // A page of its own: the dialog closes, the project is hidden (not gone), the rail stays.
    await user.click(link)
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.getByRole("heading", { level: 1, name: "Context Activity" })).toBeTruthy()
    expect(document.querySelector("[data-covered-view]")).toBeTruthy()
    expect(screen.queryByRole("heading", { level: 1, name: "History IA" })).toBeNull()
    expect(screen.getByRole("navigation", { name: "Projects" })).toBeTruthy()
    const sends = screen.getByRole("list", { name: "Sends" })
    expect([...sends.querySelectorAll("[data-activity-destination]")].map((node) => node.textContent)).toEqual(["Claude", "Gemini"])
    expect(document.querySelector("[data-activity-detail]")?.getAttribute("data-activity-detail")).toBe("op_00000000000000000000000000000002")

    // Back: the same project, the same filter, the conversation's details open again.
    await user.click(screen.getByRole("button", { name: "Back to Causes of the crisis" }))
    expect(document.querySelector("[data-context-activity-page]")).toBeNull()
    const again = await screen.findByRole("dialog")
    expect(within(again).getByText("Causes of the crisis")).toBeTruthy()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(screen.getByRole("heading", { level: 1, name: "History IA" })).toBeTruthy()
    expect(screen.getByRole("button", { name: /^AI conversations/ }).getAttribute("aria-pressed")).toBe("true")
    expect(screen.getByRole("list", { name: "Knowledge in History IA" }).textContent).not.toContain("An article")
  })

  it("is left like any page: going elsewhere from the rail closes it", { timeout: 30_000 }, async () => {
    const user = userEvent.setup()
    render(<AppShell />)
    const rail = await screen.findByRole("navigation", { name: "Projects" })
    await user.click(await within(rail).findByRole("button", { name: "Open History IA" }))
    const card = (await screen.findAllByRole("button", { name: "Causes of the crisis" }))[0]!
    await user.click(card)
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /Context Activity/ }))
    expect(await screen.findByRole("heading", { level: 1, name: "Context Activity" })).toBeTruthy()
    await user.click(within(rail).getByRole("button", { name: "Open History IA" }))
    await waitFor(() => expect(document.querySelector("[data-context-activity-page]")).toBeNull())
    expect(screen.getByRole("heading", { level: 1, name: "History IA" })).toBeTruthy()
    expect(document.querySelector("[data-covered-view]")).toBeNull()
  })
})
