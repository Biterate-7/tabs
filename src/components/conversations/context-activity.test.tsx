import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ContextActivity } from "./context-activity"
import { extensionContent } from "@/lib/ai-extensions/store"
import { transmissionContent } from "@/lib/context-activity/store"
import { putContent, resetContentStoreForTests } from "@/lib/resources/content-store"
import type { AiExtension } from "@/lib/ai-extensions/types"
import type { ContextTransmission } from "@/lib/context-activity/types"
import type { KnowledgeItemRef } from "@/lib/memory/items"
import type { Workspace } from "@/lib/workspace/types"

/**
 * The Context Activity section as a person reads it under a conversation:
 * each send with where it went and when, what was shared (the exact text, on
 * request), what became of it — and only the sends that carried this one.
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
    send("op_00000000000000000000000000000001", "chatgpt", NOW + 30 * 60_000, { items: [CHAT, OTHER], request: "Turn this into a plan" }),
    send("ctx_000000000000000000000002", "gemini", NOW + 90 * 60_000, { channel: "transfer", status: "failed", error: "sign-in-required", sentAt: undefined }),
    send("op_00000000000000000000000000000003", "chatgpt", NOW + 120 * 60_000, { items: [OTHER] }),
  ],
} as unknown as Workspace

beforeEach(async () => {
  resetContentStoreForTests()
  await putContent("w1", "op_00000000000000000000000000000001", transmissionContent("## Pricing model\n\n**You:** Should we charge per seat?\n\n**ChatGPT:** Per seat, with a floor.", NOW))
  await putContent("w1", claude.id, extensionContent({ context: "c", prompt: "The conversation, then: Challenge the pricing" }, NOW))
})

function renderSection(props: Partial<Parameters<typeof ContextActivity>[0]> = {}) {
  const onOpenUrl = vi.fn()
  const onOpenExtension = vi.fn()
  render(<ContextActivity workspace={workspace} item={CHAT} noun="conversation" onOpenUrl={onOpenUrl} onOpenExtension={onOpenExtension} {...props} />)
  return { section: screen.getByRole("region", { name: "Context Activity" }), onOpenUrl, onOpenExtension }
}

const entries = (section: HTMLElement) => [...section.querySelectorAll<HTMLElement>("[data-activity]")]

describe("Context Activity", () => {
  it("lists this conversation's sends to Claude, ChatGPT and Gemini, newest first — never another conversation's", () => {
    const { section } = renderSection()
    expect(within(section).getByRole("heading").textContent).toBe("Context Activity · 3")
    expect(entries(section).map((entry) => entry.querySelector("[data-activity-destination]")?.textContent)).toEqual(["Gemini", "ChatGPT", "Claude"])
    expect(section.querySelector('[data-activity="op_00000000000000000000000000000003"]')).toBeNull()
    // When it went, at a glance, as a machine-readable moment too.
    const chatgpt = entries(section)[1]!
    expect(chatgpt.querySelector("time")?.getAttribute("dateTime")).toBe(new Date(NOW + 30 * 60_000).toISOString())
    expect(chatgpt.querySelector("[data-activity-shared]")?.textContent).toBe("Shared: Selected items · 2 · 4,210 characters")
    expect(within(chatgpt).getByText("“Turn this into a plan”")).toBeTruthy()
  })

  it("says a failed send wasn't sent, and why — with no destination to open", () => {
    const { section } = renderSection()
    const gemini = entries(section)[0]!
    expect(gemini.querySelector("[data-activity-status]")?.getAttribute("data-activity-status")).toBe("failed")
    expect(within(gemini).getByText("Not sent")).toBeTruthy()
    expect(gemini.querySelector("[data-activity-problem]")?.textContent).toMatch(/Gemini wants you to sign in/)
    expect(gemini.querySelector("[data-activity-destination-link]")).toBeNull()
  })

  it("shows exactly what was shared, formatted, with the other items that went along", async () => {
    const user = userEvent.setup()
    const { section } = renderSection()
    const chatgpt = entries(section)[1]!
    await user.click(within(chatgpt).getByRole("button", { name: "View shared context" }))
    const shared = await within(chatgpt).findByRole("region", { name: "Context shared with ChatGPT" })
    await waitFor(() => expect(shared.querySelector("[data-activity-text]")).toBeTruthy())
    expect(shared.querySelector("strong")?.textContent).toBe("You:")
    expect(shared.textContent).toContain("Per seat, with a floor.")
    expect(shared.textContent).toContain("Also carried: Hiring plan")
    await user.click(within(chatgpt).getByRole("button", { name: "Hide shared context" }))
    expect(within(chatgpt).queryByRole("region")).toBeNull()
  })

  it("says plainly when the text that went is no longer on this device", async () => {
    const user = userEvent.setup()
    const { section } = renderSection()
    const gemini = entries(section)[0]!
    await user.click(within(gemini).getByRole("button", { name: "View shared context" }))
    expect(await within(gemini).findByText("The text that was sent isn't on this device.")).toBeTruthy()
  })

  it("opens the chat it went to, and the reply it brought back", async () => {
    const user = userEvent.setup()
    const { section, onOpenUrl, onOpenExtension } = renderSection()
    const extension = entries(section)[2]!
    expect(within(extension).getByText("Sent · reply saved")).toBeTruthy()
    await user.click(within(extension).getByRole("button", { name: "Open in Claude" }))
    expect(onOpenUrl).toHaveBeenCalledWith(claude.chatUrl)
    await user.click(within(extension).getByRole("button", { name: /Open reply · Claude Extension 01/ }))
    expect(onOpenExtension).toHaveBeenCalledWith({ id: claude.id, parent: CHAT })
  })

  it("shows the newest three, and every send on request", async () => {
    const user = userEvent.setup()
    const more = { ...workspace, contextTransmissions: [...workspace.contextTransmissions!, send("op_00000000000000000000000000000009", "claude", NOW - 86_400_000)] } as Workspace
    const { section } = renderSection({ workspace: more })
    expect(entries(section)).toHaveLength(3)
    await user.click(within(section).getByRole("button", { name: "Show all 4" }))
    expect(entries(section).map((entry) => entry.getAttribute("data-activity"))).toEqual(["ctx_000000000000000000000002", "op_00000000000000000000000000000001", claude.id, "op_00000000000000000000000000000009"])
  })

  it("has a quiet empty state for a conversation never sent anywhere", () => {
    const { section } = renderSection({ item: { kind: "note", noteId: "n-never" } })
    expect(section.querySelector("[data-context-activity-empty]")?.textContent).toMatch(/Nothing from this conversation has been sent to another AI yet/)
    expect(entries(section)).toHaveLength(0)
  })
})
