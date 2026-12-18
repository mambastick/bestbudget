import "server-only"
import { and, asc, eq, inArray } from "drizzle-orm"
import { z } from "zod"
import { getDb } from "@/db"
import { categories, categoryBudgets, financialAccounts, goals, recurringRules, transactions } from "@/db/schema"
import type { ProposalItem } from "@/domain/ai/types"
import { AppError } from "@/server/errors"
import type { Permission } from "@/domain/permissions"
import type { HouseholdCtx } from "@/server/context"
import { conflict, notFound } from "@/server/errors"
import { todayIn } from "@/lib/dates"
import { CURRENCY_CODES } from "@/lib/currencies"
import { budgetInput, setBudget } from "@/server/services/budgets"
import { accountInput, categoryInput, createAccount, createCategory, setCategoryArchived, updateCategory } from "@/server/services/catalog"
import {
  goalAutomationInput,
  automateGoal,
  createGoal,
  goalInput,
  previewGoalAutomation,
  updateGoal,
  newAutomatedGoalInput,
  previewNewGoalAutomation,
  createAutomatedGoal,
} from "@/server/services/goals"
import { categoryRuleInput, saveCategoryRule } from "@/server/services/imports"
import { createRules, ruleInput, ruleUpdateInput, stopRule, updateRule } from "@/server/services/recurring"
import { namedBudgetInput, namedRuleInput, createNamedRule, setNamedBudget, plannedCategorySnapshot } from "@/server/services/budget-plan"
import { loanEditChangesInput, loanUpdateInput, previewLoanEdit, updateLoan } from "@/server/services/loans"
import { createTransaction, isoDate, normalizeOperation, transactionInput, updateTransaction } from "@/server/services/transactions"

export type Snapshot = Record<string, unknown> | null
export interface ProposalHandler {
  schema: z.ZodType
  permission: Permission
  operation(input: unknown, before: Snapshot): "create" | "update"
  snapshot(ctx: HouseholdCtx, input: unknown, lock?: boolean): Promise<Snapshot>
  after(ctx: HouseholdCtx, input: unknown, before: Snapshot): Record<string, unknown>
  apply(ctx: HouseholdCtx, input: unknown, before: Snapshot, dependencies: ProposalItem[]): Promise<{ href: string; entityId?: string }>
}
export const proposalHandlers = new Map<string, ProposalHandler>()
export function registerProposal<T>(
  type: string,
  schema: z.ZodType<T>,
  handler: {
    permission: Permission
    operation?: "create" | ((input: NoInfer<T>, before: Snapshot) => "create" | "update")
    snapshot?(ctx: HouseholdCtx, input: NoInfer<T>, lock: boolean): Promise<Snapshot>
    after?(ctx: HouseholdCtx, input: NoInfer<T>, before: Snapshot): Record<string, unknown>
    apply(
      ctx: HouseholdCtx,
      input: NoInfer<T>,
      before: Snapshot,
      dependencies: ProposalItem[],
    ): Promise<{ href: string; entityId?: string }>
  },
) {
  if (proposalHandlers.has(type)) throw new Error("DuplicateProposalType")
  proposalHandlers.set(type, {
    schema,
    permission: handler.permission,
    operation: (input, before) =>
      typeof handler.operation === "function" ? handler.operation(schema.parse(input), before) : (handler.operation ?? "update"),
    snapshot: (ctx, input, lock = false) => handler.snapshot?.(ctx, schema.parse(input), lock) ?? Promise.resolve(null),
    after: (ctx, input, before) => handler.after?.(ctx, schema.parse(input), before) ?? (schema.parse(input) as Record<string, unknown>),
    apply: (ctx, input, before, dependencies) => handler.apply(ctx, schema.parse(input), before, dependencies),
  })
}
const idInput = z.object({ id: z.uuid() })
const automationInput = goalAutomationInput
const goalChangeInput = goalInput.safeExtend({ id: z.uuid(), version: z.number().int().positive() })

async function owned(
  ctx: HouseholdCtx,
  table: typeof categories | typeof goals | typeof recurringRules | typeof transactions,
  id: string,
  lock: boolean,
) {
  const query = getDb()
    .select()
    .from(table)
    .where(and(eq(table.householdId, ctx.householdId), eq(table.id, id)))
  const [row] = await (lock ? query.for("update") : query)
  if (!row) throw notFound()
  return JSON.parse(JSON.stringify(row)) as Record<string, unknown>
}
/** Capture referenced accounts/categories as well as the edited entity; their currencies and labels can change independently. */
async function referenceSnapshot(ctx: HouseholdCtx, values: Record<string, unknown>[], lock: boolean) {
  const accountIds = [
    ...new Set(values.flatMap((value) => [value.accountId, value.toAccountId]).filter((id): id is string => typeof id === "string")),
  ].sort()
  const categoryIds = [...new Set(values.map((value) => value.categoryId).filter((id): id is string => typeof id === "string"))].sort()
  const accountQuery = getDb()
    .select()
    .from(financialAccounts)
    .where(and(eq(financialAccounts.householdId, ctx.householdId), inArray(financialAccounts.id, accountIds)))
    .orderBy(asc(financialAccounts.id))
  const categoryQuery = getDb()
    .select()
    .from(categories)
    .where(and(eq(categories.householdId, ctx.householdId), inArray(categories.id, categoryIds)))
    .orderBy(asc(categories.id))
  const accounts = accountIds.length ? await (lock ? accountQuery.for("update") : accountQuery) : []
  const cats = categoryIds.length ? await (lock ? categoryQuery.for("update") : categoryQuery) : []
  if (accounts.length !== accountIds.length || cats.length !== categoryIds.length) throw notFound()
  return JSON.parse(JSON.stringify({ accounts, categories: cats })) as Record<string, unknown>
}
const versioned = (table: Parameters<typeof owned>[1]) => async (ctx: HouseholdCtx, input: { id: string }, lock: boolean) => {
  const before = await owned(ctx, table, input.id, lock)
  const data = input as Record<string, unknown>
  return {
    ...before,
    ...(table === categories ? { archived: Boolean(before.archivedAt) } : {}),
    references: await referenceSnapshot(
      ctx,
      [before, data, typeof data.rule === "object" && data.rule ? (data.rule as Record<string, unknown>) : {}],
      lock,
    ),
  }
}
const referenced = async (ctx: HouseholdCtx, input: Record<string, unknown>, lock: boolean) => ({
  references: await referenceSnapshot(ctx, [input], lock),
})
registerProposal("budget.set", budgetInput, {
  operation: (input, before) => (before?.amount == null && input.amount !== null ? "create" : "update"),
  permission: "catalog.manage",
  async snapshot(ctx, input, lock) {
    const category = await owned(ctx, categories, input.categoryId, lock)
    const query = getDb()
      .select()
      .from(categoryBudgets)
      .where(and(eq(categoryBudgets.householdId, ctx.householdId), eq(categoryBudgets.categoryId, input.categoryId)))
    const [row] = await (lock ? query.for("update") : query)
    return row
      ? { id: row.id, version: row.version, categoryId: row.categoryId, amount: row.amount, categorySnapshot: category }
      : { categorySnapshot: category, categoryId: input.categoryId, amount: null }
  },
  apply: async (ctx, input) => {
    await setBudget(ctx, input)
    return { href: "/budgets", entityId: input.categoryId }
  },
})
registerProposal("category.create", categoryInput, {
  operation: "create",
  permission: "catalog.manage",
  apply: async (ctx, input) => ({ href: "/settings?tab=categories", entityId: (await createCategory(ctx, input)).id }),
})
registerProposal("category.rename", categoryInput.omit({ kind: true }).extend(idInput.shape), {
  permission: "catalog.manage",
  snapshot: versioned(categories),
  apply: async (ctx, input) => {
    await updateCategory(ctx, input.id, input)
    return { href: "/settings?tab=categories", entityId: input.id }
  },
})
const categoryEditFields = categoryInput.omit({ kind: true })
registerProposal("category.update", idInput.extend({ changes: categoryEditFields.partial() }), {
  permission: "catalog.manage",
  snapshot: versioned(categories),
  after: (_ctx, input) => input.changes,
  apply: async (ctx, input, before) => {
    await updateCategory(ctx, input.id, categoryEditFields.parse({ ...before, ...input.changes }))
    return { href: "/settings?tab=categories", entityId: input.id }
  },
})
registerProposal("category.archive", idInput, {
  permission: "catalog.manage",
  snapshot: versioned(categories),
  after: (_ctx, _input, before) => ({ name: before?.name, archived: true }),
  apply: async (ctx, input) => {
    await setCategoryArchived(ctx, input.id, true)
    return { href: "/settings?tab=categories", entityId: input.id }
  },
})
registerProposal("account.create", accountInput, {
  operation: "create",
  permission: "catalog.manage",
  apply: async (ctx, input) => ({ href: "/accounts", entityId: (await createAccount(ctx, input)).id }),
})
registerProposal("recurring.create", ruleInput, {
  operation: "create",
  permission: "finance.write",
  snapshot: referenced,
  apply: async (ctx, input) => ({
    href: "/transactions?tab=rules",
    entityId: (await createRules(ctx, { rule: input }, undefined, ctx.locale))[0]!.id,
  }),
})
registerProposal("recurring.update", ruleUpdateInput.extend(idInput.shape), {
  permission: "finance.write",
  snapshot: versioned(recurringRules),
  after: (_ctx, input) => input.rule,
  apply: async (ctx, input) => {
    await updateRule(ctx, input.id, input, ctx.locale)
    return { href: "/transactions?tab=rules", entityId: input.id }
  },
})
registerProposal("recurring.pause", idInput.extend({ endDate: isoDate }), {
  permission: "finance.write",
  snapshot: versioned(recurringRules),
  after: (_ctx, input, before) => ({ title: before?.title, endDate: input.endDate }),
  apply: async (ctx, input) => {
    await stopRule(ctx, input.id, input.endDate)
    return { href: "/transactions?tab=rules", entityId: input.id }
  },
})
registerProposal("goal.create", goalInput, {
  operation: "create",
  permission: "finance.write",
  snapshot: referenced,
  apply: async (ctx, input) => {
    const goal = await createGoal(ctx, input)
    return { href: `/goals/${goal.id}`, entityId: goal.id }
  },
})
registerProposal("goal.update", goalChangeInput, {
  permission: "finance.write",
  snapshot: versioned(goals),
  apply: async (ctx, input) => {
    await updateGoal(ctx, input.id, input)
    return { href: `/goals/${input.id}`, entityId: input.id }
  },
})
registerProposal("goal.automate", automationInput.extend(idInput.shape), {
  operation: "create",
  permission: "finance.write",
  snapshot: async (ctx, input, lock) => {
    const goal = await owned(ctx, goals, input.id, lock)
    const preview = await previewGoalAutomation(ctx, input.id, input)
    return {
      ...goal,
      references: await referenceSnapshot(ctx, [goal, input], lock),
      automationPreview: {
        amount: preview.amount,
        toAmount: preview.toAmount,
        startDate: preview.startDate,
        endDate: preview.g.targetDate,
        accountId: input.accountId,
        toAccountId: preview.g.accountId,
        day: input.day,
        currency: preview.currency,
      },
    }
  },
  after: (_ctx, _input, before) => before!.automationPreview as Record<string, unknown>,
  apply: async (ctx, input, before) => {
    const preview = await previewGoalAutomation(ctx, input.id, input)
    const expected = before!.automationPreview as Record<string, unknown>
    if (preview.amount !== expected.amount || preview.toAmount !== expected.toAmount || preview.startDate !== expected.startDate)
      throw conflict()
    await automateGoal(ctx, input.id, input)
    return { href: `/goals/${input.id}`, entityId: input.id }
  },
})
const loanEditProposalInput = idInput.extend({ changes: loanEditChangesInput })
registerProposal("loan.update", loanEditProposalInput, {
  permission: "loans.manage",
  async snapshot(ctx, input, lock) {
    const edit = await previewLoanEdit(ctx, input.id, input.changes, lock)
    return {
      ...edit.current,
      id: input.id,
      version: edit.version,
      currency: edit.currency,
      update: edit.input,
      preview: { ...edit.preview, currency: edit.currency },
      references: await referenceSnapshot(ctx, [
        { accountId: edit.liabilityAccountId },
        { accountId: edit.current.paymentAccountId },
        { accountId: edit.input.paymentAccountId },
      ], lock),
    }
  },
  after: (_ctx, _input, before) => before!.preview as Record<string, unknown>,
  apply: async (ctx, input, before) => {
    const version = z.number().int().positive().parse(before?.version)
    await updateLoan(ctx, input.id, version, loanUpdateInput.parse(before?.update))
    return { href: `/loans/${input.id}`, entityId: input.id }
  },
})
export const operationProposalInput = transactionInput.extend({
  title: z.string().trim().min(1).max(120),
  currency: z.enum(CURRENCY_CODES),
})
registerProposal("transaction.create", operationProposalInput, {
  operation: "create",
  permission: "finance.write",
  async snapshot(ctx, input, lock) {
    const references = await referenceSnapshot(ctx, [input], lock)
    const { accounts, categories: referencedCategories } = z.object({
      accounts: z.array(z.object({ id: z.uuid(), currency: z.string() })),
      categories: z.array(z.object({ archivedAt: z.string().nullable() })),
    }).parse(references)
    if (accounts.find((account) => account.id === input.accountId)?.currency !== input.currency)
      throw new AppError("ai.operationCurrency")
    if (referencedCategories.some((category) => category.archivedAt)) throw notFound("category.notFound")
    const operation = await normalizeOperation(getDb(), ctx, input, { locale: ctx.locale })
    return { references, preview: { ...operation, date: input.date, status: input.status, currency: input.currency } }
  },
  after: (_ctx, _input, before) => before!.preview as Record<string, unknown>,
  apply: async (ctx, input) => {
    const row = await createTransaction(ctx, input, getDb(), ctx.locale)
    return { href: `/transactions?from=${row.date}&to=${row.date}&status=${row.status}`, entityId: row.id }
  },
})
registerProposal("transaction.recategorize", idInput.extend({ categoryId: z.uuid() }), {
  permission: "finance.write",
  snapshot: versioned(transactions),
  after: (_ctx, input, before) => ({ title: before?.title, date: before?.date, amount: before?.amount, categoryId: input.categoryId }),
  apply: async (ctx, input, before) => {
    const parsed = z
      .object({
        type: z.enum(["income", "expense"]),
        status: z.enum(["planned", "posted"]),
        amount: z.number(),
        toAmount: z.number().nullable(),
        title: z.string(),
        description: z.string().nullable(),
        date: isoDate,
        version: z.number(),
        accountId: z.uuid(),
        toAccountId: z.uuid().nullable(),
      })
      .parse(before)
    await updateTransaction(ctx, input.id, { ...parsed, categoryId: input.categoryId }, undefined, ctx.locale)
    return { href: "/transactions", entityId: input.id }
  },
})
registerProposal("import.rule", categoryRuleInput, {
  operation: "create",
  permission: "finance.write",
  snapshot: referenced,
  apply: async (ctx, input) => ({ href: "/transactions/import", entityId: await saveCategoryRule(ctx, input) }),
})

export function proposalSchema(types: string[]) {
  const [first, ...rest] = types.map((type) => z.object({ type: z.literal(type), input: proposalHandlers.get(type)!.schema }))
  if (!first) throw new Error("EmptyProposalTypes")
  return z.object({
    title: z.string().trim().min(1).max(120),
    items: z
      .array(z.discriminatedUnion("type", [first, ...rest]))
      .min(1)
      .max(20),
  })
}
export function proposalExpiry() {
  return new Date(Date.now() + 7 * 86400_000)
}
export function defaultPauseDate(ctx: HouseholdCtx) {
  return todayIn(ctx.timezone)
}

function categoryDependency(dependencies: ProposalItem[]) {
  const dependency = dependencies.find((item) => item.type === "category.create")
  if (!dependency?.result?.entityId) throw new AppError("ai.invalidProposal")
  return dependency.result.entityId
}
registerProposal("recurring.planned", namedRuleInput, {
  operation: "create",
  permission: "finance.write",
  snapshot: async (ctx, input, lock) => ({
    ...(await referenced(ctx, input.rule, lock)),
    categorySnapshot: await plannedCategorySnapshot(ctx, input.category, lock),
  }),
  after: (_ctx, input) => ({ ...input.rule, categoryName: input.category.name }),
  apply: async (ctx, input, _before, dependencies) => ({
    href: "/calendar",
    entityId: (await createNamedRule(ctx, input, categoryDependency(dependencies))).id,
  }),
})
registerProposal("budget.planned", namedBudgetInput, {
  operation: "create",
  permission: "catalog.manage",
  snapshot: async (ctx, input, lock) => ({ categorySnapshot: await plannedCategorySnapshot(ctx, input.category, lock) }),
  after: (_ctx, input) => ({ categoryName: input.category.name, amount: input.amount }),
  apply: async (ctx, input, _before, dependencies) => {
    const id = categoryDependency(dependencies)
    await setNamedBudget(ctx, input, id)
    return { href: "/budgets", entityId: id }
  },
})

registerProposal("goal.create_automated", newAutomatedGoalInput, {
  operation: "create",
  permission: "finance.write",
  snapshot: async (ctx, input, lock) => ({
    references: await referenceSnapshot(ctx, [input.goal, input.automation], lock),
    automationPreview: await previewNewGoalAutomation(ctx, input),
  }),
  after: (_ctx, input, before) => {
    const preview = before!.automationPreview as Record<string, unknown>
    return {
      ...input.goal,
      topupAmount: preview.amount,
      toAmount: preview.toAmount,
      startDate: preview.startDate,
      endDate: preview.endDate,
      sourceAccountId: preview.accountId,
      toAccountId: preview.toAccountId,
      day: preview.day,
    }
  },
  apply: async (ctx, input, before) => {
    const goal = await createAutomatedGoal(ctx, input, before!.automationPreview as Awaited<ReturnType<typeof previewNewGoalAutomation>>)
    return { href: `/goals/${goal.id}`, entityId: goal.id }
  },
})
