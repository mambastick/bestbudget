import { useTranslations } from "next-intl"

export interface OperationAuthor {
  id: string
  name: string
}

const authorColors = [
  "#0284c7", "#c2410c", "#15803d", "#7c3aed", "#0f766e",
  "#be185d", "#a16207", "#4f46e5", "#64748b", "#a21caf",
] as const

function colorForAuthor(id: string) {
  let hash = 2166136261
  for (const char of id) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619)
  return authorColors[(hash >>> 0) % authorColors.length]!
}

export function AuthorBadge({ author, label = false }: { author: OperationAuthor | null | undefined; label?: boolean }) {
  const t = useTranslations("transactions")
  if (!author) return null
  const description = t("operationAuthor", { name: author.name })
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 align-middle text-xs text-foreground" title={description}>
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: colorForAuthor(author.id) }} />
      <span className="truncate">{label ? description : author.name}</span>
    </span>
  )
}
