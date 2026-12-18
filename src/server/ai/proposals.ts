import "server-only"
import { randomUUID } from "node:crypto"
import { and, eq, inArray } from "drizzle-orm"
import { z } from "zod"
import { getDb, withDb } from "@/db"
import { aiConversations, aiHouseholdSettings, aiProposals, householdMembers, households, aiSettings } from "@/db/schema"
import { assertCan } from "@/server/context"
import { can } from "@/domain/permissions"
import { proposalChanges } from "@/domain/ai/description"
import type { ProposalItem } from "@/domain/ai/types"
import { audit, withAiAudit } from "@/server/audit"
import type { HouseholdCtx } from "@/server/context"
import { AppError, conflict, forbidden, notFound } from "@/server/errors"
import { requireAi } from "./access"
import { getConversation } from "./conversations"
import { fingerprint } from "./config"
import { assertReviewProposalCurrent, rejectedFingerprints, reviewForProposal, reviewItemFingerprint } from "./review-state"
import { proposalExpiry, proposalHandlers } from "./proposal-registry"

export async function createProposal(
  ctx: HouseholdCtx,
  conversationId: string,
  messageId: string,
  raw: { title: string; items: { type: string; input: unknown; dependsOn?: number[] }[] },
) {
  raw = z
    .object({
      title: z.string().trim().min(1).max(120),
      items: z
        .array(
          z.object({
            type: z.string().min(1).max(100),
            input: z.unknown(),
            dependsOn: z.array(z.number().int().min(0)).max(20).optional(),
          }),
        )
        .min(1)
        .max(20),
    })
    .parse(raw)
  const { view } = await requireAi(ctx)
  const [conversation] = await getDb()
    .select()
    .from(aiConversations)
    .where(
      and(
        eq(aiConversations.id, conversationId),
        eq(aiConversations.householdId, ctx.householdId),
        eq(aiConversations.userId, ctx.userId),
      ),
    )
  if (!conversation) throw notFound()
  if (conversation.consentFingerprint !== fingerprint(view.provider) || conversation.dataLevel !== view.dataLevel)
    throw new AppError("ai.consentChanged")
  const items: ProposalItem[] = []
  let skippedUnchanged = 0
  const targets = new Set<string>()
  const itemIds = new Map<number, string>()
  for (const [index, item] of raw.items.entries()) {
    const dependencies = item.dependsOn ?? []
    if (dependencies.some((dependency) => dependency >= index || !itemIds.has(dependency))) throw new AppError("ai.invalidProposal")
    const handler = proposalHandlers.get(item.type)
    if (!handler) throw new AppError("ai.invalidProposal")
    if (item.type === "transaction.recategorize" && view.dataLevel !== "detailed") throw forbidden()
    if (["transaction.create", "loan.update"].includes(item.type) && conversation.kind !== "chat") throw forbidden()
    const input = handler.schema.parse(item.input)
    const data = input as Record<string, unknown>
    const target =
      typeof data.id === "string"
        ? `${item.type.split(".")[0]}:${data.id}`
        : item.type === "budget.set"
          ? `budget:${data.categoryId}`
          : null
    if (target && targets.has(target)) throw new AppError("ai.invalidProposal")
    if (target) targets.add(target)
    const before = await handler.snapshot(ctx, input)
    const after = handler.after(ctx, input, before)
    const operation = handler.operation(input, before)
    if (operation === "update" && !proposalChanges({ operation, before, after }).length) {
      skippedUnchanged++
      continue
    }
    let label = String(after.name ?? after.title ?? before?.name ?? before?.title ?? "")
    if (typeof after.categoryId === "string") {
      const { listCategories } = await import("@/server/services/catalog")
      label = (await listCategories(ctx, { includeArchived: true })).find((c) => c.id === after.categoryId)?.name ?? label
    }
    const accounts = z
      .array(z.object({ id: z.uuid(), currency: z.string() }))
      .parse((before?.references as Record<string, unknown> | undefined)?.accounts ?? [])
    const accountCurrency = (id: unknown) => accounts.find((account) => account.id === id)?.currency
    const currency =
      typeof after.currency === "string"
        ? after.currency
        : (accountCurrency(after.accountId ?? before?.accountId) ?? ctx.currency)
    const beforeCurrency =
      typeof before?.currency === "string" ? before.currency : (accountCurrency(before?.accountId) ?? ctx.currency)
    const allocationCurrency = accountCurrency(after.accountId ?? before?.accountId)
    const beforeAllocationCurrency = accountCurrency(before?.accountId)
    const id = randomUUID()
    itemIds.set(index, id)
    items.push({
      id,
      dependsOn: dependencies.map((dependency) => itemIds.get(dependency)!),
      type: item.type,
      operation,
      input,
      before,
      after,
      label,
      permission: handler.permission,
      householdCurrency: ctx.currency,
      householdTimezone: ctx.timezone,
      currency,
      beforeCurrency,
      toCurrency: accountCurrency(after.toAccountId ?? before?.toAccountId),
      beforeToCurrency: accountCurrency(before?.toAccountId),
      fieldCurrencies: {
        ...(allocationCurrency ? { allocatedAmount: allocationCurrency } : {}),
        ...(item.type === "goal.create_automated"
          ? { topupAmount: String((before?.automationPreview as Record<string, unknown>).currency) }
          : {}),
      },
      beforeFieldCurrencies: beforeAllocationCurrency ? { allocatedAmount: beforeAllocationCurrency } : undefined,
    })
  }
  if (conversation.kind === "review") {
    const rejected = await rejectedFingerprints(ctx)
    for (let i = items.length - 1; i >= 0; i--) {
      if (rejected.has(reviewItemFingerprint(items[i]!))) items.splice(i, 1)
    }
    if (!items.length && !skippedUnchanged)
      return {
        proposalId: null,
        status: "dismissed",
        skippedUnchanged,
        instruction:
          "The household rejected this direction of change. Do not propose it again, reword it or include it in the review.",
      }
  }
  if (!items.length)
    return {
      proposalId: null,
      status: "unchanged",
      skippedUnchanged,
      instruction:
        "All requested items already match current data. No proposal was created. Tell the user no changes are needed.",
    }
  const [proposal] = await getDb()
    .insert(aiProposals)
    .values({
      householdId: ctx.householdId,
      conversationId,
      messageId,
      title: raw.title,
      author: conversation.kind === "review" ? "ai_review" : "assistant",
      items,
      expiresAt: proposalExpiry(),
    })
    .returning()
  return {
    proposalId: proposal!.id,
    status: "pending",
    skippedUnchanged,
    instruction: skippedUnchanged ? "Unchanged items were omitted. Only describe the remaining proposed changes." : undefined,
  }
}
export async function listProposals(ctx: HouseholdCtx, conversationId: string) {
  await getConversation(ctx, conversationId)
  return getDb()
    .select()
    .from(aiProposals)
    .where(and(eq(aiProposals.householdId, ctx.householdId), eq(aiProposals.conversationId, conversationId)))
}
export async function applyProposal(ctx: HouseholdCtx, proposalId: string, itemIds: string[]) {
  return applyApprovedProposal(ctx, proposalId, { itemIds: z.array(z.uuid()).min(1).max(20).parse(itemIds) })
}

type AutomaticApproval = { messageId: string; busyUntil: Date; signal?: AbortSignal }

export function applyNewChatProposal(ctx: HouseholdCtx, proposalId: string, automatic: AutomaticApproval) {
  return applyApprovedProposal(ctx, proposalId, { automatic })
}

function automaticActionKey(item: ProposalItem) {
  if (item.type === "transaction.create") {
    const { title: _title, description: _description, ...operation } = item.after
    return fingerprint([item.type, operation])
  }
  return fingerprint([item.type, item.input])
}

async function applyApprovedProposal(
  ctx: HouseholdCtx,
  proposalId: string,
  approval: { itemIds: string[]; automatic?: never } | { automatic: AutomaticApproval; itemIds?: never },
): Promise<{ applied: number; reason?: "confirmation_required" | "already_applied" }> {
  z.uuid().parse(proposalId)
  const { automatic, itemIds } = approval
  if (itemIds && new Set(itemIds).size !== itemIds.length) throw new AppError("ai.invalidProposal")
  if (automatic?.signal?.aborted) return { applied: 0, reason: "confirmation_required" }
  await requireAi(ctx)
  return getDb().transaction(async (db) =>
    withDb(db, async () => {
      await db.select().from(households).where(eq(households.id, ctx.householdId)).for("share")
      await db.select().from(aiSettings).where(eq(aiSettings.id, 1)).for("share")
      const [membership] = await db
        .select()
        .from(householdMembers)
        .where(and(eq(householdMembers.householdId, ctx.householdId), eq(householdMembers.userId, ctx.userId)))
        .for("share")
      if (!membership) throw forbidden()
      let fresh = { ...ctx, role: membership.role }
      // Consent cannot be revoked midway through a financial transaction.
      await db.select().from(aiHouseholdSettings).where(eq(aiHouseholdSettings.householdId, ctx.householdId)).for("share")
      const { view, ctx: current } = await requireAi(fresh)
      fresh = current
      // Match dismissal lock order: recommendation before proposal.
      await reviewForProposal(fresh, proposalId, true)
      const [proposal] = await db
        .select()
        .from(aiProposals)
        .where(and(eq(aiProposals.id, proposalId), eq(aiProposals.householdId, ctx.householdId)))
        .for("update")
      if (!proposal) throw notFound()
      const conversationQuery = db
        .select()
        .from(aiConversations)
        .where(and(eq(aiConversations.id, proposal.conversationId), eq(aiConversations.householdId, ctx.householdId)))
      const [conversation] = await (automatic ? conversationQuery.for("update") : conversationQuery)
      if (!conversation || (conversation.kind !== "review" && conversation.userId !== ctx.userId)) throw notFound()
      if (automatic && (
        conversation.kind !== "chat" || !conversation.autoApply || proposal.messageId !== automatic.messageId ||
        conversation.busyUntil?.getTime() !== automatic.busyUntil.getTime() || automatic.busyUntil <= new Date()
      )) return { applied: 0, reason: "confirmation_required" }
      const ids = itemIds ?? proposal.items.filter((item) => !item.result).map((item) => item.id)
      if (conversation.kind === "review")
        await assertReviewProposalCurrent(
          fresh,
          proposalId,
          ids.every((id) => proposal.items.some((i) => i.id === id && i.result)),
        )
      if (conversation.kind === "onboarding") assertCan(fresh, "catalog.manage")
      if (conversation.consentFingerprint !== fingerprint(view.provider) || conversation.dataLevel !== view.dataLevel)
        throw new AppError("ai.consentChanged")
      if (proposal.expiresAt <= new Date()) throw new AppError("ai.expired")
      if (!["pending", "partially_applied", "applied"].includes(proposal.status)) throw new AppError("ai.proposalClosed")
      const selected = proposal.items.filter((item) => ids.includes(item.id))
      if (selected.length !== ids.length) throw new AppError("ai.invalidProposal")
      if (automatic) {
        const committed = await db.select({ items: aiProposals.items }).from(aiProposals).where(and(
          eq(aiProposals.householdId, ctx.householdId),
          eq(aiProposals.conversationId, proposal.conversationId),
          eq(aiProposals.messageId, automatic.messageId),
          eq(aiProposals.autoApplied, true),
        ))
        const keys = new Set(committed.flatMap(({ items }) => items.filter((item) => item.result).map(automaticActionKey)))
        for (const item of selected) {
          const key = automaticActionKey(item)
          if (keys.has(key)) return { applied: 0, reason: "already_applied" }
          keys.add(key)
        }
      }
      for (const item of selected) {
        if (item.dependsOn?.some((id) => !proposal.items.find((dependency) => dependency.id === id)?.result && !ids.includes(id)))
          throw new AppError("ai.invalidProposal")
        if (item.householdCurrency !== fresh.currency || item.householdTimezone !== fresh.timezone) throw conflict()
        const handler = proposalHandlers.get(item.type)
        if (!handler || !can(fresh.role, handler.permission)) throw forbidden()
        if (item.result) continue
        const now = await handler.snapshot(fresh, item.input, true)
        if (fingerprint(now) !== fingerprint(item.before)) throw conflict()
      }
      const unapplied = selected.filter((item) => !item.result)
      if (!unapplied.length) return { applied: 0 }
      if (automatic?.signal?.aborted) return { applied: 0, reason: "confirmation_required" }
      await withAiAudit(proposalId, async () => {
        for (const item of selected) {
          if (!item.result)
            item.result = await proposalHandlers.get(item.type)!.apply(
              fresh,
              item.input,
              item.before,
              proposal.items.filter((dependency) => item.dependsOn?.includes(dependency.id)),
            )
        }
        if (automatic?.signal?.aborted) throw new AppError("ai.proposalClosed")
        const status = proposal.items.every((item) => item.result) ? "applied" : "partially_applied"
        await db
          .update(aiProposals)
          .set({ items: proposal.items, status, appliedBy: ctx.userId, appliedAt: new Date(), autoApplied: Boolean(automatic) })
          .where(eq(aiProposals.id, proposalId))
        await audit(
          {
            action: "ai.proposal.apply",
            entityType: "ai_proposal",
            entityId: proposalId,
            householdId: ctx.householdId,
            actorId: ctx.userId,
            meta: { itemIds: ids, ...(automatic ? { automatic: true } : {}) },
          },
          db,
        )
      })
      return { applied: unapplied.length }
    }),
  )
}
export async function dismissProposal(ctx: HouseholdCtx, id: string) {
  const review = await reviewForProposal(ctx, z.uuid().parse(id))
  if (review) {
    const { dismissRecommendation } = await import("./reviews")
    return dismissRecommendation(ctx, review.recommendation.id)
  }
  const [proposal] = await getDb()
    .select({ id: aiProposals.id })
    .from(aiProposals)
    .innerJoin(
      aiConversations,
      and(eq(aiConversations.id, aiProposals.conversationId), eq(aiConversations.householdId, aiProposals.householdId)),
    )
    .where(
      and(
        eq(aiProposals.id, z.uuid().parse(id)),
        eq(aiProposals.householdId, ctx.householdId),
        eq(aiConversations.userId, ctx.userId),
      ),
    )
  if (!proposal) throw notFound()
  const [closed] = await getDb()
    .update(aiProposals)
    .set({ status: "dismissed" })
    .where(and(eq(aiProposals.id, id), eq(aiProposals.householdId, ctx.householdId), inArray(aiProposals.status, ["pending", "partially_applied"])))
    .returning({ id: aiProposals.id })
  if (!closed) {
    const [current] = await getDb().select({ status: aiProposals.status }).from(aiProposals)
      .where(and(eq(aiProposals.id, id), eq(aiProposals.householdId, ctx.householdId)))
    if (current?.status !== "dismissed") throw new AppError("ai.proposalClosed")
  }
}
