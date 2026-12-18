import "server-only"
import { pruneMessages, type ModelMessage } from "ai"

export function messageBytes(messages: ModelMessage[]) {
  return Buffer.byteLength(JSON.stringify(messages))
}

/** Edit the model input only. Saved messages and the current turn's tool protocol stay intact. */
export function fitChatContext(messages: ModelMessage[], maxBytes: number) {
  const bytes = messageBytes(messages)
  if (bytes <= maxBytes) return { messages, bytes }

  const currentTurn = messages.findLastIndex((message) => message.role === "user")
  if (currentTurn < 0) return null
  const active = messages.slice(currentTurn)
  let retainedBytes = messageBytes(active)
  if (retainedBytes > maxBytes) return null

  // Historical tool payloads can often be dropped before dropping any conversation text.
  const history = pruneMessages({
    messages: messages.slice(0, currentTurn),
    reasoning: "all",
    toolCalls: "all",
  })
  let start = history.length
  let fittedBytes = retainedBytes
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!
    // The original array already has its brackets. Each added item contributes one comma.
    retainedBytes += Buffer.byteLength(JSON.stringify(message)) + 1
    if (retainedBytes > maxBytes) break
    if (message.role === "user") {
      start = i
      fittedBytes = retainedBytes
    }
  }
  return { messages: [...history.slice(start), ...active], bytes: fittedBytes }
}
