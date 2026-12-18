import "server-only"
import { and, eq, isNotNull, inArray, gte } from "drizzle-orm"
import { getDb } from "@/db"
import { categories, loans, recurringRules, transactions, users } from "@/db/schema"
import { occurrencesBetween } from "@/domain/recurrence"
import type { RuleInput } from "./recurring"
import { ruleInput } from "./recurring"
import { effectiveDate, type FlowItem } from "@/domain/forecast"
import { addDays, addMonths, diffDays, endOfMonth, maxDate, monthKey, startOfMonth, todayIn, type IsoDate } from "@/lib/dates"
import { balanceValuation } from "@/lib/fx-display"
import { assertCan, type HouseholdCtx } from "../context"
import { applyMovement, loadFinance, pastValuationDates, type FinanceData } from "./finance-data"
import { ensureMaterialized, virtualOccurrences, type VirtualOccurrence } from "./recurring"
import { ensureLoansMaterialized, virtualLoanPayments } from "./loans"
import { listInRange, loanDisplayCondition, transactionListQuery, type TransactionRow } from "./transactions"

/** Account balances are valued at the latest known rate, including archived accounts. */
export async function actualBalance(ctx: HouseholdCtx) {
  assertCan(ctx, "finance.read")
  return (await loadFinance(ctx)).balance
}

async function project(ctx: HouseholdCtx, data: FinanceData, from: IsoDate, to: IsoDate, today: IsoDate, proposed: { id?: string; rule: RuleInput }[] = []) {
  const regular = to >= today ? await virtualOccurrences(ctx, today, to, today) : [] as VirtualOccurrence[]
  const loanParts = to >= today ? await virtualLoanPayments(ctx, today, to) : []
  const loanVirtual = loanParts
  const replacements = new Set(proposed.flatMap((item) => item.id ? [item.id] : []))
  const occupied = replacements.size ? await getDb().select({ ruleId: transactions.recurringRuleId, date: transactions.occurrenceDate }).from(transactions)
    .where(and(eq(transactions.householdId, ctx.householdId), eq(transactions.status, "posted"), inArray(transactions.recurringRuleId, [...replacements]), gte(transactions.occurrenceDate, today))) : []
  const occupiedSlots = new Set(occupied.map((row) => `${row.ruleId}:${row.date}`))
  const additional: VirtualOccurrence[] = proposed.flatMap((item, index) => {
    const rule = ruleInput.parse(item.rule)
    return occurrencesBetween({ ...rule, dayOfMonth: rule.dayOfMonth ?? null, endDate: rule.endDate ?? null }, maxDate(today, rule.startDate), to)
      .filter((date) => !item.id || !occupiedSlots.has(`${item.id}:${date}`))
      .map((date) => ({ ...rule, date, ruleId: `preview-${index}`, categoryId: rule.categoryId ?? null, toAccountId: rule.toAccountId ?? null, toAmount: rule.toAmount ?? null }))
  })
  const virtual = [...regular.filter((row) => !replacements.has(row.ruleId)), ...loanVirtual, ...additional]
  const planned = [...data.rows.filter((r) => r.status === "planned" && r.date <= to), ...virtual.map((v) => ({ ...v, status: "planned" as const }))]
  const plannedItems: FlowItem[] = planned.map((r) => ({ date: r.date, type: r.type === "transfer" && data.accountMap.get(r.toAccountId ?? "")?.kind === "loan" ? "expense" : r.type, status: "planned", amount: data.value(r) }))
  const movements = [
    ...data.rows.filter((r) => r.status === "posted" && r.date <= to),
    ...planned.map((r) => ({ ...r, date: effectiveDate({ date: r.date, status: "planned" }, today) })),
  ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const balances = new Map(data.accounts.map((a) => [a.id, a.openingBalance]))
  let index = 0
  const days = []
  for (let date = from; date <= to; date = addDays(date, 1)) {
    let income = 0
    let expense = 0
    while (index < movements.length && movements[index]!.date <= date) {
      const row = movements[index++]!
      applyMovement(balances, row)
      if (row.date !== date) continue
      if (row.type === "income") income += data.value(row)
      if (row.type === "expense") expense += data.value(row)
    }
    const balance = data.accounts.filter((a) => a.kind !== "loan").reduce((sum, a) => sum + data.convert(balances.get(a.id)!, a.currency, date), 0)
    days.push({ date, income, expense, balance })
  }
  return { days, plannedItems, virtual }
}

export async function projection(ctx: HouseholdCtx, from: IsoDate, to: IsoDate, today: IsoDate, locale = "ru") {
  assertCan(ctx, "finance.read")
  const data = await loadFinance(ctx, pastValuationDates(from, to, today), locale)
  const result = await project(ctx, data, from, to, today)
  return { ...result, warnings: [...data.fx.warnings] }
}

export interface UpcomingItem {
  key: string
  id: string | null
  ruleId: string | null
  loanId?: string | null
  loanPrincipal?: number
  loanInterest?: number
  date: IsoDate
  type: "income" | "expense" | "transfer"
  amount: number
  currency: string
  title: string
  categoryIcon: string | null
  categoryColor: string | null
  overdue: boolean
}

function totals(data: FinanceData, from: string, to: string, status = "posted") {
  let income = 0
  let expense = 0
  let count = 0
  for (const r of data.rows) {
    if (r.status !== status || r.date < from || r.date > to || r.type === "transfer") continue
    const amount = data.value(r)
    if (r.type === "income") income += amount
    else expense += amount
    count += r.count
  }
  return { income, expense, net: income - expense, count }
}

function monthlyTotals(data: FinanceData, from: string, to: string) {
  const result = []
  for (let m = startOfMonth(from); m <= to; m = addMonths(m, 1)) {
    result.push({ month: monthKey(m), ...totals(data, maxDate(m, from), endOfMonth(m) < to ? endOfMonth(m) : to) })
  }
  return result
}

async function categoryTotals(ctx: HouseholdCtx, data: FinanceData, from: string, to: string) {
  const cats = await getDb().select().from(categories).where(eq(categories.householdId, ctx.householdId))
  const sums = new Map<string, number>()
  for (const r of data.rows) {
    if (r.status !== "posted" || r.type !== "expense" || !r.categoryId || r.date < from || r.date > to) continue
    sums.set(r.categoryId, (sums.get(r.categoryId) ?? 0) + data.value(r))
  }
  return cats.filter((c) => sums.has(c.id)).map((c) => ({ categoryId: c.id, name: c.name, color: c.color, icon: c.icon, total: sums.get(c.id)! })).sort((a, b) => b.total - a.total)
}

export async function getDashboard(ctx: HouseholdCtx, month: IsoDate, locale = "ru") {
  assertCan(ctx, "finance.read")
  const today = todayIn(ctx.timezone)
  await ensureMaterialized(ctx.householdId, today)
  await ensureLoansMaterialized(ctx, today)
  const monthStart = startOfMonth(month)
  const monthEnd = endOfMonth(month)
  const data = await loadFinance(ctx, pastValuationDates(monthStart, monthEnd, today), locale)
  const obligationsUntil = maxDate(monthEnd, endOfMonth(today))
  const [monthProjection, forecast, byCategory, upcomingRows, upcomingVirtual, cats, obligations] = await Promise.all([
    project(ctx, data, monthStart, monthEnd, today),
    project(ctx, data, today, addDays(today, 90), today),
    categoryTotals(ctx, data, monthStart, monthEnd),
    listInRange(ctx, today, addDays(today, 31), { overdueBefore: today }),
    virtualOccurrences(ctx, today, addDays(today, 31), today),
    getDb().select().from(categories).where(eq(categories.householdId, ctx.householdId)),
    project(ctx, data, today, obligationsUntil, today),
  ])
  const actual = totals(data, monthStart, monthEnd)
  const planned = totals(data, monthStart, monthEnd, "planned")
  for (const v of monthProjection.virtual) {
    if (v.date < monthStart || v.date > monthEnd) continue
    if (v.type === "income") planned.income += data.value(v)
    if (v.type === "expense") planned.expense += data.value(v)
  }
  const plannedObligations = obligations.plannedItems.filter((r) => r.type === "expense").reduce((s, r) => s + r.amount, 0)
  const catMap = new Map(cats.map((c) => [c.id, c]))
  const upcoming: UpcomingItem[] = [
    ...upcomingRows.filter((r) => r.status === "planned").map((r) => ({
      key: r.id, id: r.id, loanId: r.loanId, ruleId: r.recurringRuleId, date: r.date, type: r.type, amount: r.amount, currency: r.currency,
      loanPrincipal: r.loanPrincipal, loanInterest: r.loanInterest,
      title: r.title, categoryIcon: r.categoryIcon, categoryColor: r.categoryColor, overdue: r.date < today,
    })),
    ...upcomingVirtual.map((v) => ({
      key: `${v.ruleId}:${v.date}`, id: null, ruleId: v.ruleId, date: v.date, type: v.type, amount: v.amount,
      currency: data.accountMap.get(v.accountId)!.currency, title: v.title,
      categoryIcon: catMap.get(v.categoryId ?? "")?.icon ?? null, categoryColor: catMap.get(v.categoryId ?? "")?.color ?? null, overdue: false,
    })),
  ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)).slice(0, 10)
  const [nextLoanPayment] = await transactionListQuery(and(eq(transactions.householdId, ctx.householdId), eq(transactions.status, "planned"), isNotNull(transactions.loanId), loanDisplayCondition)).orderBy(transactions.date).limit(1)
  const foreign = data.accounts.filter((a) => a.currency !== ctx.currency)
  const valuation = balanceValuation(data.rates, foreign.map((a) => a.currency), ctx.currency, today, locale)
  return {
    nextLoanPayment,
    netAssets: data.netAssets, debt: data.debt,
    today, monthStart, balance: data.balance, monthIncome: actual.income, monthExpense: actual.expense,
    plannedIncome: planned.income, plannedExpense: planned.expense,
    forecastEndOfMonth: monthProjection.days.at(-1)?.balance ?? data.balance,
    availableAfterObligations: data.balance - plannedObligations, obligationsUntil,
    monthDays: monthProjection.days, trend: monthlyTotals(data, addMonths(monthStart, -5), monthEnd), byCategory,
    forecast: forecast.days, upcoming, warnings: [...data.fx.warnings], valuationNote: valuation.note, staleRateNotes: valuation.stale,
  }
}

export async function expenseByCategory(ctx: HouseholdCtx, from: IsoDate, to: IsoDate) {
  assertCan(ctx, "finance.read")
  return categoryTotals(ctx, await loadFinance(ctx), from, to)
}

export type CalendarItem = Pick<TransactionRow,
  "description" | "occurrenceDate" | "categoryId" | "accountId" | "toAccountId" | "id" | "type" | "status" | "amount" | "currency" | "toAmount" | "toCurrency" | "title" | "date" | "categoryIcon" | "categoryColor" | "categoryName" | "accountName" | "toAccountName" | "author" | "recurringRuleId" | "version" | "loanId" | "loanPart" | "loanPrincipal" | "loanInterest"
> & { virtual: boolean; key: string }

type ProjectedOccurrence = Awaited<ReturnType<typeof project>>["virtual"][number]

function displayVirtualPayments(rows: ProjectedOccurrence[]) {
  const out: Array<ProjectedOccurrence & { loanId: string | null; loanPart: "principal" | "interest" | null; loanPrincipal: number; loanInterest: number }> = []
  const groups = new Map<string, typeof out[number]>()
  for (const row of rows) {
    if (!("loanId" in row)) {
      out.push({ ...row, loanId: null, loanPart: null, loanPrincipal: 0, loanInterest: 0 })
      continue
    }
    const key = `${row.loanId}:${row.date}`
    const existing = groups.get(key)
    if (existing) {
      existing.amount += row.amount
      existing.loanPrincipal += row.loanPart === "principal" ? row.amount : 0
      existing.loanInterest += row.loanPart === "interest" ? row.amount : 0
    } else {
      const grouped = { ...row, loanPrincipal: row.loanPart === "principal" ? row.amount : 0, loanInterest: row.loanPart === "interest" ? row.amount : 0 }
      groups.set(key, grouped)
      out.push(grouped)
    }
  }
  return out
}

export async function getCalendarMonth(ctx: HouseholdCtx, month: IsoDate, locale = "ru") {
  assertCan(ctx, "finance.read")
  const today = todayIn(ctx.timezone)
  await ensureMaterialized(ctx.householdId, today)
  await ensureLoansMaterialized(ctx, today)
  const from = startOfMonth(month)
  const to = endOfMonth(month)
  const data = await loadFinance(ctx, pastValuationDates(from, to, today), locale)
  const [proj, rows, cats] = await Promise.all([
    project(ctx, data, from, to, today), listInRange(ctx, from, to, today >= from && today <= to ? { overdueBefore: from } : {}),
    getDb().select().from(categories).where(eq(categories.householdId, ctx.householdId)),
  ])
  const catMap = new Map(cats.map((c) => [c.id, c]))
  const virtual = displayVirtualPayments(proj.virtual).filter((v) => v.date >= from && v.date <= to)
  const ruleIds = [...new Set(virtual.flatMap((v) => !v.loanId && v.ruleId ? [v.ruleId] : []))]
  const loanIds = [...new Set(virtual.flatMap((v) => v.loanId ? [v.loanId] : []))]
  const author = { id: users.id, name: users.name }
  const [ruleAuthors, loanAuthors] = await Promise.all([
    ruleIds.length ? getDb().select({ id: recurringRules.id, author }).from(recurringRules)
      .leftJoin(users, eq(users.id, recurringRules.createdBy))
      .where(and(eq(recurringRules.householdId, ctx.householdId), inArray(recurringRules.id, ruleIds))) : [],
    loanIds.length ? getDb().select({ id: loans.id, author }).from(loans)
      .leftJoin(users, eq(users.id, loans.createdBy))
      .where(and(eq(loans.householdId, ctx.householdId), inArray(loans.id, loanIds))) : [],
  ])
  const authors = new Map([...ruleAuthors, ...loanAuthors].map((row) => [row.id, row.author]))
  const items: CalendarItem[] = [
    ...rows.map((r) => ({ ...r, virtual: false, key: r.id })),
    ...virtual.map((v) => ({
      id: "", key: `${v.loanId ?? v.ruleId}:${v.date}`, virtual: true, type: v.type, status: "planned" as const,
      loanId: v.loanId, loanPart: v.loanPart, loanPrincipal: v.loanPrincipal, loanInterest: v.loanInterest,
      amount: v.amount, currency: data.accountMap.get(v.accountId)!.currency, toAmount: v.toAmount,
      toCurrency: v.toAccountId ? data.accountMap.get(v.toAccountId)!.currency : null,
      title: v.title, date: v.date, description: null, occurrenceDate: v.date,
      categoryId: v.categoryId, accountId: v.accountId, toAccountId: v.toAccountId, categoryIcon: catMap.get(v.categoryId ?? "")?.icon ?? null,
      categoryColor: catMap.get(v.categoryId ?? "")?.color ?? null, categoryName: catMap.get(v.categoryId ?? "")?.name ?? null,
      accountName: data.accountMap.get(v.accountId)!.name, toAccountName: v.toAccountId ? data.accountMap.get(v.toAccountId)!.name : null,
      author: authors.get(v.loanId ?? v.ruleId ?? "") ?? null, recurringRuleId: v.ruleId, version: 0,
    })),
  ]
  return { today, from, to, days: proj.days, items, warnings: [...data.fx.warnings] }
}

export async function getAnalytics(ctx: HouseholdCtx, from: IsoDate, to: IsoDate, locale = "ru") {
  assertCan(ctx, "finance.read")
  const today = todayIn(ctx.timezone)
  const data = await loadFinance(ctx, pastValuationDates(from, to, today), locale)
  const length = diffDays(to, from) + 1
  const prevTo = addDays(from, -1)
  const prevFrom = addDays(prevTo, -(length - 1))
  const current = totals(data, from, to)
  const previous = totals(data, prevFrom, prevTo)
  const [categoriesTop, historical, proj] = await Promise.all([
    categoryTotals(ctx, data, from, to), project(ctx, data, from, to, "9999-12-31"),
    project(ctx, data, today, endOfMonth(addMonths(today, 3)), today),
  ])
  const series = monthlyTotals(data, from, to).map((r) => ({
    ...r, balance: historical.days.filter((d) => monthKey(d.date) === r.month).at(-1)?.balance ?? 0,
  }))
  const forecast = [0, 1, 2, 3].map((i) => {
    const end = endOfMonth(addMonths(today, i))
    return { month: monthKey(end), balance: proj.days.find((d) => d.date === end)?.balance ?? 0 }
  })
  const change = (cur: number, prev: number) => prev === 0 ? null : Math.round(((cur - prev) / prev) * 1000) / 10
  return {
    netAssets: data.netAssets, debt: data.debt,
    from, to, current, previous: { ...previous, from: prevFrom, to: prevTo },
    expenseChange: change(current.expense, previous.expense), incomeChange: change(current.income, previous.income),
    categories: categoriesTop, series, forecast, warnings: [...data.fx.warnings],
  }
}

/** Read-only forecast of proposed schedules, replacing future occurrences of edited rules. */
export async function previewRecurringProjection(ctx: HouseholdCtx, proposed: { id?: string; rule: RuleInput; categoryName?: string }[], to: IsoDate) {
  assertCan(ctx, "finance.read")
  const today = todayIn(ctx.timezone)
  const data = await loadFinance(ctx, [], ctx.locale, proposed.flatMap((item) => item.id ? [item.id] : []))
  const result = await project(ctx, data, today, to, today, proposed)
  const flows = [...data.rows.filter((row) => row.status === "planned"), ...result.virtual].map((row) => ({
    date: row.date, type: row.type === "transfer" && data.accountMap.get(row.toAccountId ?? "")?.kind === "loan" ? "expense" : row.type,
    amount: data.value(row), categoryId: row.categoryId,
    previewCategory: "ruleId" in row && typeof row.ruleId === "string" && row.ruleId.startsWith("preview-") ? proposed[Number(row.ruleId.slice(8))]?.categoryName : undefined,
    savings: row.type === "transfer" && data.accountMap.get(row.toAccountId ?? "")?.kind === "savings",
  }))
  return { days: result.days, flows, warnings: [...data.fx.warnings] }
}
