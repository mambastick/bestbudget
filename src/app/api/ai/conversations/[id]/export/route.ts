import { z } from "zod"
import { requireAi } from "@/server/ai/access"
import { conversationMessages } from "@/server/ai/conversations"
import { AppError } from "@/server/errors"
import { actionHousehold } from "@/server/session"

export const dynamic = "force-dynamic"

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const headers = { "Cache-Control": "private, no-store" }
  try {
    const ctx = await actionHousehold()
    const id = z.uuid().safeParse((await params).id)
    if (!id.success) return new Response(null, { status: 404, headers })
    await requireAi(ctx)
    const messages = await conversationMessages(ctx, id.data)
    const lines = messages.flatMap(({ role, parts }) => {
      const content = parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n")
      return content.trim() ? [JSON.stringify({ role, content })] : []
    })
    return new Response(lines.length ? lines.join("\n") + "\n" : "", {
      headers: {
        ...headers,
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Content-Disposition": `attachment; filename="bestbudget-chat-${id.data}.jsonl"`,
      },
    })
  } catch (error) {
    const status = error instanceof AppError
      ? { unauthorized: 401, forbidden: 403, not_found: 404, bad_request: 400, conflict: 409 }[error.code]
      : 500
    return new Response(null, { status, headers })
  }
}
