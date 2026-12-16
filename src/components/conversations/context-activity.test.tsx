import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ContextActivityLink, ContextActivityNavProvider } from "./context-activity"
import { ContextActivityPage } from "./context-activity-page"
import { MemoryActionsProvider } from "@/components/memory/memory-actions"
import { extensionContent } from "@/lib/ai-extensions/store"
import { transmissionContent } from "@/lib/context-activity/store"
import { putContent, resetContentStoreForTests } from "@/lib/resources/content-store"
import type { AiExtension } from "@/lib/ai-extensions/types"
import type { ContextTransmission } from "@/lib/context-activity/types"
import type { KnowledgeItemRef } from "@/lib/memory/items"
import type { Workspace } from "@/lib/workspace/types"

/**
 * Context Activity as a person reads it: a page of its own for one saved
 * item — each send compact in a list (where, when, what became of it, what
 * went), one send open in full beside it (the exact text, the reply, what to
 * do next) — and, where the item is shown, one line that leads there.
 */

const NOW = new Date(2026, 11, 13, 22, 42).getTime()
const CHAT: KnowledgeItemRef = { kind: "source", tabId: "t-chat" }
const OTHER: KnowledgeItemRef = { kind: "source", tabId: "t-other" }

function send(id: string, provider: ContextTransmission["provider"], at: number, change: Partial<ContextTransmission> = {}): ContextTransmission {
  return { id, channel: "browser", provider, scope: "selection", items: [CHAT], status: "sent", createdAt: at, updatedAt: at, sentAt: at, attempts: 1, chars: 4210, ...change }
}

const claude: AiExtension = {
  id: "aix_0123456789abcdef01234567",
  parent: { ref: CHAT, identity: "chatgpt:chat:1", title: "Pricing model" },
  provider: "claude",
  instruction: "Challenge the pricing",
  focus: { kind: "conversation" },
  sources: [CHAT],
  stage: "completed",
  submitted: true,
  submittedAt: NOW,
  completedAt: NOW + 60_000,
  createdAt: NOW,
  updatedAt: NOW + 60_000,
  attempts: 1,
  contextChars: 900,
  promptChars: 1200,
  promptHash: "0123456789abcdef",
  responseChars: 40,
  responseHash: "fedcba9876543210",
  chatUrl: "https://claude.ai/chat/0123abcd-4567-89ab-cdef-0123456789ab",
}

const GEMINI_FAILED = "ctx_000000000000000000000002"
const CHATGPT_SENT = "op_00000000000000000000000000000001"

const workspace = {
  id: "w1",
  name: "Startup",
  tabs: [
    { id: "t-chat", url: "https://chatgpt.com/c/1", title: "Pricing model" },
    { id: "t-other", url: "https://chatgpt.com/c/2", title: "Hiring plan" },
  ],
  createdAt: 0,
  updatedAt: 0,
  aiExtensions: [claude],
  contextTransmissions: [
    send(CHATGPT_SENT, "chatgpt", NOW + 30 * 60_000, { items: [CHAT, OTHER], request: "Turn this into a plan" }),
    send(GEMINI_FAILED, "gemini", NOW + 90 * 60_000, { channel: "transfer", status: "failed", error: "sign-in-required", sentAt: undefined }),
    send("op_00000000000000000000000000000003", "chatgpt", NOW + 120 * 60_000, { items: [OTHER] }),
  ],
} as unknown as Workspace

beforeEach(async () => {
  resetContentStoreForTests()
  await putContent("w1", CHATGPT_SENT, transmissionContent("## Pricing model\n\n**You:** Should we charge per seat?\n\n**ChatGPT:** Per seat, with a floor.", NOW))
  await putContent("w1", claude.id, extensionContent({ context: "c", prompt: "The conversation, then: Challenge the pricing", response: "Charge per **outcome** instead." }, NOW))
})

function renderPage(props: Partial<Parameters<typeof ContextActivityPage>[0]> = {}) {
  const handlers = { onBack: vi.fn(), onOpenUrl: vi.fn(), onOpenItem: vi.fn(), onOpenExtension: vi.fn() }
  const reuse = vi.fn()
  render(
    <MemoryActionsProvider value={{ currentWorkspaceId: "w1", reuse }}>
      <ContextActivityPage workspace={workspace} item={CHAT} noun="conversation" backLabel="Pricing model" now={NOW + 3 * 3_600_000} {...handlers} {...props} />
    </MemoryActionsProvider>
  )
  return { ...handlers, reuse, list: () => screen.getByRole("list", { name: "Sends" }) }
}

const rows = () => [...document.querySelectorAll<HTMLElement>("[data-activity]")]
const detail = () => document.querySelector<HTMLElement>("[data-activity-detail]")!

describe("the Context Activity page", () => {
  it("is a page of its own: back to where it came from, a title, what it holds, and how many sends", async () => {
    const user = userEvent.setup()
    const { onBack } = renderPage()
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Context Activity")
    expect(document.querySelector("[data-activity-count]")?.textContent).toBe("3 sends · 1 not sent")
    expect(screen.getByText(/What Hubble has shared from/).textContent).toContain("“Pricing model”")
    await user.click(screen.getByRole("button", { name: "Back to Pricing model" }))
    expect(onBack).toHaveBeenCalled()
  })

  it("lists this conversation's sends, newest first, compactly — never another conversation's, never the text that went", () => {
    renderPage()
    expect(rows().map((row) => row.querySelector("[data-activity-destination]")?.textContent)).toEqual(["Gemini", "ChatGPT", "Claude"])
    expect(document.querySelector('[data-activity="op_00000000000000000000000000000003"]')).toBeNull()
    const chatgpt = rows()[1]!
    expect(chatgpt.querySelector("time")?.getAttribute("dateTime")).toBe(new Date(NOW + 30 * 60_000).toISOString())
    expect(chatgpt.querySelector("time")?.getAttribute("title")).toMatch(/^Sent /)
    expect(chatgpt.querySelector("[data-activity-shared]")?.textContent).toBe("Selected items · 2 · 4,210 characters")
    expect(chatgpt.querySelector("[data-activity-status]")?.textContent).toBe("Sent")
    // However much went, a row holds a summary only.
    expect(chatgpt.textContent).not.toContain("Per seat")
  })

  it("tells a failed send from a sent one by words and shape, not colour alone — and says why", () => {
    renderPage()
    const [gemini, chatgpt] = rows()
    expect(gemini!.getAttribute("data-activity-outcome")).toBe("not-sent")
    expect(chatgpt!.getAttribute("data-activity-outcome")).toBe("sent")
    expect(within(gemini!).getByText("Not sent")).toBeTruthy()
    expect(gemini!.querySelector("time")?.getAttribute("title")).toMatch(/^Started /)
    expect(gemini!.querySelector("[data-activity-problem]")?.textContent).toMatch(/Gemini wants you to sign in/)
    // Different marks: an alert for the failure, a check for the send.
    expect(gemini!.querySelector("[data-activity-status] svg")?.getAttribute("class")).not.toBe(chatgpt!.querySelector("[data-activity-status] svg")?.getAttribute("class"))
  })

  it("opens the newest send beside the list, and another on a click — with nowhere to open for one that never went", async () => {
    const user = userEvent.setup()
    renderPage()
    expect(detail().getAttribute("data-activity-detail")).toBe(GEMINI_FAILED)
    expect(rows()[0]!.getAttribute("aria-current")).toBe("true")
    expect(detail().querySelector("[data-activity-destination-link]")).toBeNull()
    expect(within(detail()).getByRole("note").textContent).toMatch(/Gemini wants you to sign in/)
    await user.click(rows()[1]!)
    expect(detail().getAttribute("data-activity-detail")).toBe(CHATGPT_SENT)
    expect(rows()[1]!.getAttribute("aria-current")).toBe("true")
  })

  it("shows exactly what was shared, formatted, in a box of its own — with what went along and what was asked", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(rows()[1]!)
    const shared = await within(detail()).findByRole("region", { name: "Context shared with ChatGPT" })
    expect(shared.hasAttribute("data-activity-text")).toBe(true)
    expect(shared.className).toMatch(/overflow-y-auto/)
    expect(shared.querySelector("strong")?.textContent).toBe("You:")
    expect(shared.textContent).toContain("Per seat, with a floor.")
    const facts = detail().querySelector("[data-activity-facts]")!
    expect(facts.textContent).toContain("Also carriedHiring plan")
    expect(facts.textContent).toContain("Asked“Turn this into a plan”")
    expect(facts.textContent).toContain("ViaUse in AI, through Hubble for Chrome")
  })

  it("says plainly when the text that went is no longer on this device", async () => {
    renderPage()
    expect(await within(detail()).findByText("The text that was sent isn't on this device.")).toBeTruthy()
  })

  it("opens the chat it went to, shows the reply it brought back, and opens that reply", async () => {
    const user = userEvent.setup()
    const { onOpenUrl, onOpenExtension } = renderPage()
    await user.click(rows()[2]!)
    expect(within(detail()).getAllByText("Sent · reply saved").length).toBeGreaterThan(0)
    await user.click(within(detail()).getByRole("button", { name: "Open in Claude" }))
    expect(onOpenUrl).toHaveBeenCalledWith(claude.chatUrl)
    const reply = await within(detail()).findByRole("region", { name: "Reply from Claude" })
    await waitFor(() => expect(reply.querySelector("strong")?.textContent).toBe("outcome"))
    await user.click(within(detail()).getByRole("button", { name: /Open reply · Claude Extension 01/ }))
    expect(onOpenExtension).toHaveBeenCalledWith({ id: claude.id, parent: CHAT })
  })

  it("finds a Continue in <app> reply kept as a conversation of the project, and opens it", async () => {
    const user = userEvent.setup()
    const chat = "https://gemini.google.com/app/abc123"
    const withReply = {
      ...workspace,
      tabs: [...workspace.tabs, { id: "t-reply", url: chat, title: "Plan from Gemini", resource: { kind: "conversation", status: "ready" } }],
      contextTransmissions: [send("ctx_000000000000000000000009", "gemini", NOW + 150 * 60_000, { channel: "transfer", chatUrl: chat, reply: { title: "Plan from Gemini" } })],
    } as unknown as Workspace
    await putContent("w1", "t-reply", { kind: "conversation", text: "", turns: [{ role: "user", text: "Hubble sent Gemini…" }, { role: "assistant", text: "Here is the plan." }], extractedAt: NOW })
    const { onOpenItem } = renderPage({ workspace: withReply })
    expect(await within(detail()).findByText("Here is the plan.")).toBeTruthy()
    await user.click(within(detail()).getByRole("button", { name: "Open reply" }))
    expect(onOpenItem).toHaveBeenCalledWith({ kind: "source", tabId: "t-reply" })
  })

  it("goes back to the conversation it came from, and offers it to an AI again with what that send carried", async () => {
    const user = userEvent.setup()
    const { onOpenItem, reuse } = renderPage()
    await user.click(rows()[1]!)
    await user.click(within(detail()).getByRole("button", { name: "Pricing model" }))
    expect(onOpenItem).toHaveBeenCalledWith(CHAT)
    await user.click(within(detail()).getByRole("button", { name: "Use in AI" }))
    expect(reuse).toHaveBeenCalledWith({ workspaceId: "w1", refs: [CHAT, OTHER], provider: "chatgpt" })
  })

  it("filters to the sends that went, or didn't, and to one app — and turns the order around", async () => {
    const user = userEvent.setup()
    renderPage()
    const ids = () => rows().map((row) => row.getAttribute("data-activity"))
    await user.click(within(screen.getByRole("group", { name: "Status" })).getByRole("button", { name: /Not sent/ }))
    expect(ids()).toEqual([GEMINI_FAILED])
    await user.click(within(screen.getByRole("group", { name: "Status" })).getByRole("button", { name: /Sent/ }))
    expect(ids()).toEqual([CHATGPT_SENT, claude.id])
    await user.click(within(screen.getByRole("group", { name: "AI app" })).getByRole("button", { name: "Claude" }))
    expect(ids()).toEqual([claude.id])
    await user.click(within(screen.getByRole("group", { name: "AI app" })).getByRole("button", { name: "Any app" }))
    await user.click(within(screen.getByRole("group", { name: "Status" })).getByRole("button", { name: /All/ }))
    await user.click(screen.getByRole("button", { name: "Order" }))
    await user.click(await screen.findByRole("menuitemradio", { name: "Oldest first" }))
    expect(ids()).toEqual([claude.id, CHATGPT_SENT, GEMINI_FAILED])
  })

  it("moves through the sends with the arrow keys", async () => {
    const user = userEvent.setup()
    renderPage()
    rows()[0]!.focus()
    await user.keyboard("{ArrowDown}")
    expect(detail().getAttribute("data-activity-detail")).toBe(CHATGPT_SENT)
    expect(document.activeElement).toBe(rows()[1])
    await user.keyboard("{ArrowDown}{ArrowDown}")
    expect(detail().getAttribute("data-activity-detail")).toBe(claude.id)
    await user.keyboard("{ArrowUp}")
    expect(detail().getAttribute("data-activity-detail")).toBe(CHATGPT_SENT)
  })

  it("has a quiet empty state for a conversation never sent anywhere, with the way to send it", async () => {
    const user = userEvent.setup()
    const { reuse } = renderPage({ item: { kind: "note", noteId: "n-never" }, backLabel: "Notes" })
    expect(document.querySelector("[data-context-activity-empty]")?.textContent).toMatch(/Nothing from this conversation has been sent to another AI yet/)
    expect(rows()).toHaveLength(0)
    await user.click(screen.getByRole("button", { name: "Use in AI" }))
    expect(reuse).toHaveBeenCalledWith({ workspaceId: "w1", refs: [{ kind: "note", noteId: "n-never" }] })
  })
})

describe("the way into Context Activity", () => {
  it("sums the sends up on one line and opens the page for this item", async () => {
    const user = userEvent.setup()
    const open = vi.fn()
    const onNavigate = vi.fn()
    render(
      <ContextActivityNavProvider value={{ open }}>
        <ContextActivityLink workspace={workspace} item={CHAT} noun="conversation" backLabel="Pricing model" reopen onNavigate={onNavigate} />
      </ContextActivityNavProvider>
    )
    const link = screen.getByRole("button", { name: /Context Activity/ })
    expect(link.querySelector("[data-context-activity-summary]")?.textContent).toMatch(/^3 sends · latest to Gemini .+ · 1 not sent$/)
    await user.click(link)
    expect(onNavigate).toHaveBeenCalled()
    expect(open).toHaveBeenCalledWith({ workspaceId: "w1", item: CHAT, noun: "conversation", backLabel: "Pricing model", reopen: true })
  })

  it("says so when nothing was sent, and is only a summary where no page can be shown", () => {
    render(<ContextActivityLink workspace={workspace} item={{ kind: "note", noteId: "n-never" }} noun="note" backLabel="Note" />)
    expect(screen.queryByRole("button")).toBeNull()
    expect(document.querySelector("[data-context-activity-summary]")?.textContent).toBe("Nothing from this note has been sent to another AI yet")
  })
})
