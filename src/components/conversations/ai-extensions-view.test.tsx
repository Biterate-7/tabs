import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useState } from "react"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ConversationsView } from "./conversations-view"
import { AiExtensionsProvider } from "@/hooks/use-ai-extensions"
import { contentHash } from "@/lib/conversations/hash"
import { extensionContent, extensionText } from "@/lib/ai-extensions/store"
import { getContent, putContent, resetContentStoreForTests } from "@/lib/resources/content-store"
import type { AiExtension } from "@/lib/ai-extensions/types"
import type { ConversationTurn } from "@/lib/resources/types"
import type { Tab } from "@/lib/tabs/types"
import type { WorkspaceStore } from "@/lib/workspace/types"

/**
 * AI Extensions in the Conversations view, end to end inside Hubble: the
 * dialog builds the prompt, the runner hands it to (a scripted) Hubble for
 * Chrome over the browser bridge, and the reply lands under the conversation
 * — then in Hubble's analysis of it.
 */

const bridge = vi.hoisted(() => ({ answers: [] as { action: string; answer: unknown }[], calls: [] as { action: string; args: Record<string, unknown> }[] }))
vi.mock("@/lib/browser/bridge", () => ({
  sendBrowserCommand: async (action: string, args: Record<string, unknown>) => {
    bridge.calls.push({ action, args })
    const index = bridge.answers.findIndex((entry) => entry.action === action)
    const entry = index === -1 ? undefined : bridge.answers.length > 1 && bridge.answers.filter((a) => a.action === action).length > 1 ? bridge.answers.splice(index, 1)[0] : bridge.answers[index]
    if (!entry) return { id: "x", ok: false, error: "desktop-unreachable" }
    return { id: "x", ok: true, result: { handoffId: args.handoffId, known: true, ...(entry.answer as object) } }
  },
}))

const NOW = new Date(2026, 10, 30, 12, 0).getTime()
const TURNS: ConversationTurn[] = [
  { role: "user", text: "I'm building a SaaS product for agency invoicing. How should I structure the backend?" },
  { role: "assistant", text: "I'd recommend starting with a single Postgres database and a REST API. We decided to use Stripe for payments." },
]
const REPLY = "I recommend a modular monolith on Postgres. We should use a job queue for invoice generation. Next step: write the invoice schema and add webhook handling for Stripe."
const CHAT = "https://claude.ai/chat/0123abcd-4567-89ab-cdef-0123456789ab"

const TAB: Tab = {
  id: "t1",
  url: "https://chatgpt.com/c/aaaaaaaa-1111",
  normalizedUrl: "https://chatgpt.com/c/aaaaaaaa-1111",
  domain: "chatgpt.com",
  title: "Building a SaaS product",
  resource: { kind: "conversation", origin: "extension", status: "ready", addedAt: NOW - 1000, updatedAt: NOW - 1000, meta: { provider: "chatgpt", capture: "page", contentHash: contentHash({ turns: TURNS }), turnCount: 2 }, content: { chars: 300, turns: 2, extractedAt: NOW - 1000 } },
}

function completedExtension(): AiExtension {
  return {
    id: "aix_0123456789abcdef01234567",
    parent: { ref: { kind: "source", tabId: "t1" }, identity: "chatgpt:chat:aaaaaaaa-1111", title: "Building a SaaS product" },
    provider: "claude",
    instruction: "Explore the technical architecture",
    focus: { kind: "conversation" },
    sources: [{ kind: "source", tabId: "t1" }],
    stage: "completed",
    createdAt: NOW - 500,
    updatedAt: NOW - 100,
    submittedAt: NOW - 400,
    completedAt: NOW - 100,
    attempts: 1,
    contextChars: 200,
    promptChars: 260,
    promptHash: "0123456789abcdef",
    responseChars: REPLY.length,
    responseHash: contentHash({ text: REPLY }),
    chatUrl: CHAT,
    submitted: true,
  }
}

/** The store as the app commits it: `latest` is the committed value, the state re-renders. */
const app = { latest: undefined as unknown as WorkspaceStore }
let latest: WorkspaceStore
function Harness({ initial }: { initial: WorkspaceStore }) {
  const [store, setStore] = useState(() => {
    app.latest = initial
    latest = initial
    return initial
  })
  return (
    <AiExtensionsProvider
      getStore={() => app.latest}
      update={(change) => {
        const next = change(app.latest)
        app.latest = next
        latest = next
        setStore(next)
      }}
      ready
    >
      <ConversationsView workspaces={store.workspaces} now={NOW} onOpenItem={vi.fn()} onOpenUrl={vi.fn()} onRemoveItem={vi.fn()} />
    </AiExtensionsProvider>
  )
}

function storeWith(extensions?: AiExtension[]): WorkspaceStore {
  return { version: 1, currentId: "w1", workspaces: [{ id: "w1", name: "Startup", tabs: [TAB], createdAt: 0, updatedAt: 0, ...(extensions ? { aiExtensions: extensions } : {}) }] }
}

beforeEach(async () => {
  resetContentStoreForTests()
  window.localStorage.clear()
  bridge.answers = []
  bridge.calls = []
  await putContent("w1", "t1", { kind: "conversation", turns: TURNS, extractedAt: NOW })
})
afterEach(() => window.localStorage.clear())

async function openConversation(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Analysed/), { timeout: 8000 })
  const list = screen.getByRole("region", { name: "All conversations" })
  await user.click(within(list).getByText("Building a SaaS product"))
}

describe("AI Extensions in a conversation", () => {
  it("shows a completed extension under its conversation — never as a conversation of its own — and what Hubble understood from it", async () => {
    const extension = completedExtension()
    await putContent("w1", extension.id, extensionContent({ context: "the context", prompt: "the context\n\n**What I want to do now:** Explore the technical architecture", response: REPLY }, NOW))
    const user = userEvent.setup()
    render(<Harness initial={storeWith([extension])} />)
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Analysed 1 of 1/), { timeout: 8000 })
    const list = screen.getByRole("region", { name: "All conversations" })
    expect(within(list).getByRole("heading").textContent).toBe("All conversations · 1")
    expect(within(list).queryByText(/Claude extension/i)).toBeNull()

    await user.click(within(list).getByText("Building a SaaS product"))
    // Its send is in the conversation's Context Activity: where it went, that it was sent, and the reply it brought back.
    const section = await screen.findByRole("region", { name: "Context Activity" })
    const entry = section.querySelector(`[data-activity="${extension.id}"]`) as HTMLElement
    expect(entry.querySelector("[data-activity-destination]")?.textContent).toBe("Claude")
    expect(entry.querySelector("[data-activity-status]")?.getAttribute("data-activity-status")).toBe("sent")
    expect(within(entry).getByText("Sent · reply saved")).toBeTruthy()
    expect(within(entry).getByText("“Explore the technical architecture”")).toBeTruthy()
    expect(entry.querySelector("[data-activity-shared]")?.textContent).toMatch(/Shared: Whole conversation · 260 characters/)
    expect(entry.querySelector("[data-activity-destination-link]")).toBeTruthy()
    // Not "related": it is this conversation's own extension.
    expect(screen.getByRole("radio", { name: "Related" })).toBeTruthy()

    // The exact prompt that went, on request.
    await user.click(within(entry).getByRole("button", { name: "View shared context" }))
    await waitFor(() => expect(within(entry).getByRole("region", { name: "Context shared with Claude" }).textContent).toContain("Explore the technical architecture"))

    await user.click(within(entry).getByRole("button", { name: /Open reply · Claude Extension 01/ }))
    const detail = document.querySelector("[data-extension-detail]") as HTMLElement
    expect(within(detail).getByText(/An extension of “Building a SaaS product” in Claude/)).toBeTruthy()
    expect(detail.querySelector("[data-extension-response]")?.textContent).toContain("modular monolith on Postgres")
    await waitFor(() => expect(within(detail).getByRole("region", { name: "Extracted knowledge" }).textContent).toMatch(/job queue|invoice schema|modular monolith/i), { timeout: 8000 })
    await user.click(within(detail).getByRole("button", { name: "Show the exact prompt" }))
    expect(within(detail).getByRole("region", { name: "Original context and prompt" }).textContent).toContain("the context")
    await user.click(within(detail).getByRole("button", { name: /Building a SaaS product/ }))
    expect(screen.getByRole("region", { name: "Context Activity" })).toBeTruthy()
  }, 30000)

  it("Use in AI: sends the conversation to the chosen app through Hubble for Chrome and keeps the reply as its extension", async () => {
    bridge.answers = [
      { action: "start_ai_handoff", answer: { stage: "starting" } },
      { action: "get_ai_handoff", answer: { stage: "inserting" } },
      { action: "get_ai_handoff", answer: { stage: "generating", submitted: true, chatUrl: "https://gemini.google.com/app/abcdef123456", progressChars: 30 } },
      { action: "get_ai_handoff", answer: { stage: "done", submitted: true, chatUrl: "https://gemini.google.com/app/abcdef123456", reply: { text: REPLY } } },
    ]
    const user = userEvent.setup()
    render(<Harness initial={storeWith()} />)
    await openConversation(user)
    await user.click(screen.getByRole("button", { name: "Use in AI" }))
    const dialog = await screen.findByRole("dialog")
    await user.click(within(dialog).getByRole("radio", { name: "Gemini" }))
    await user.type(within(dialog).getByLabelText("What should Gemini do?"), "Research competing approaches")
    await waitFor(() => expect(within(dialog).getByText(/characters, from 1 item/)).toBeTruthy())
    await user.click(within(dialog).getByRole("button", { name: "Send to Gemini" }))

    await waitFor(() => expect(latest.workspaces[0]!.aiExtensions?.[0]?.stage).toBe("completed"), { timeout: 15000 })
    const saved = latest.workspaces[0]!.aiExtensions![0]!
    expect(saved).toMatchObject({ provider: "gemini", instruction: "Research competing approaches", parent: { ref: { kind: "source", tabId: "t1" } }, chatUrl: "https://gemini.google.com/app/abcdef123456" })
    const start = bridge.calls.find((call) => call.action === "start_ai_handoff")!
    expect(start.args).toMatchObject({ handoffId: saved.id, provider: "gemini" })
    expect(String(start.args.text)).toContain("Building a SaaS product")
    expect(String(start.args.text)).toContain("Research competing approaches")
    expect(extensionText(await getContent("w1", saved.id))).toMatchObject({ response: REPLY })
    // The page opened on it once it was created.
    await waitFor(() => expect(document.querySelector("[data-extension-detail]")?.textContent).toMatch(/Gemini Extension 01/))
    // Back on the conversation, the send is in its Context Activity, sent, with the chat it went to.
    await user.click(within(document.querySelector("[data-extension-detail]") as HTMLElement).getByRole("button", { name: /Building a SaaS product/ }))
    const entry = (await screen.findByRole("region", { name: "Context Activity" })).querySelector(`[data-activity="${saved.id}"]`) as HTMLElement
    expect(entry.querySelector("[data-activity-destination]")?.textContent).toBe("Gemini")
    expect(entry.querySelector("[data-activity-status]")?.getAttribute("data-activity-status")).toBe("sent")
    expect(entry.querySelector("[data-activity-destination-link]")).toBeTruthy()
  }, 40000)

  it("says why a run failed, and Try again runs the same extension", async () => {
    const failed: AiExtension = { ...completedExtension(), stage: "failed", error: "sign-in-required", submitted: undefined, completedAt: undefined, responseChars: undefined, responseHash: undefined, chatUrl: undefined }
    for (const key of ["submitted", "completedAt", "responseChars", "responseHash", "chatUrl"] as const) delete failed[key]
    await putContent("w1", failed.id, extensionContent({ context: "c", prompt: "c\n\nask" }, NOW))
    bridge.answers = [{ action: "start_ai_handoff", answer: { stage: "failed", error: "sign-in-required" } }]
    const user = userEvent.setup()
    render(<Harness initial={storeWith([failed])} />)
    await openConversation(user)
    const section = await screen.findByRole("region", { name: "Context Activity" })
    // Never sent: said as such, never as a send.
    expect(section.querySelector("[data-activity-status]")?.getAttribute("data-activity-status")).toBe("failed")
    expect(within(section).getByText("Not sent")).toBeTruthy()
    expect(section.querySelector("[data-activity-problem]")?.textContent).toMatch(/Claude asked you to sign in/)
    expect(section.querySelector("[data-activity-destination-link]")).toBeNull()
    await user.click(within(section).getByRole("button", { name: "Details" }))
    expect(screen.getByText(/Claude asked you to sign in/)).toBeTruthy()
    await user.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(bridge.calls.filter((call) => call.action === "start_ai_handoff")).toHaveLength(1))
    expect(bridge.calls[0]!.args).toMatchObject({ handoffId: failed.id, text: "c\n\nask" })
    await waitFor(() => expect(latest.workspaces[0]!.aiExtensions).toHaveLength(1))
    await waitFor(() => expect(latest.workspaces[0]!.aiExtensions![0]!.attempts).toBe(2))
  }, 30000)
})
