import type { ModelMessage } from "ai"
import { describe, expect, it } from "vitest"
import { fitChatContext, messageBytes } from "./chat-context"

describe("model context for long chats", () => {
  it("keeps active tool calls and their results together while pruning older tools", () => {
    const oldQuestion: ModelMessage = { role: "user", content: "Previous question" }
    const oldAnswer: ModelMessage = { role: "assistant", content: "Previous answer" }
    const active: ModelMessage[] = [
      { role: "user", content: "Уточни итог" },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "new", toolName: "overview", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "new", toolName: "overview", output: { type: "text", value: "new result" } }] },
    ]
    const full: ModelMessage[] = [
      oldQuestion,
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "old", toolName: "overview", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "old", toolName: "overview", output: { type: "text", value: "old result".repeat(100) } }] },
      oldAnswer,
      ...active,
    ]
    const expected = [oldQuestion, oldAnswer, ...active]
    expect(fitChatContext(full, messageBytes(full))?.messages).toBe(full)
    expect(fitChatContext(full, messageBytes(expected))).toEqual({ messages: expected, bytes: messageBytes(expected) })
    expect(fitChatContext(full, messageBytes(active))).toEqual({ messages: active, bytes: messageBytes(active) })
    expect(fitChatContext(full, messageBytes(active) - 1)).toBeNull()
  })
})
