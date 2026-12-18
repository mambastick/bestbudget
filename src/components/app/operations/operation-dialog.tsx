"use client"

import { useTranslations, useLocale } from "next-intl"
import { Plus, Repeat, Trash2 } from "lucide-react"
import { useEffect, useState } from "react"
import { quoteConversionAction } from "@/app/actions/exchange-rates"
import { formatExchangeRate, formatQuotedRate, formatRateSource } from "@/lib/fx-display"
import type { ExchangeRate } from "@/lib/exchange-rates"
import type { CatalogAccount, CatalogCategory } from "./catalog-context"
import { createRulesAction, createTransactionAction, updateRuleAction, updateTransactionAction } from "@/app/actions/finance"
import { CategoryForm } from "@/components/app/category-form"
import { can } from "@/domain/permissions"
import { TransactionDeleteDialog } from "./transaction-delete-dialog"
import { CategoryIcon } from "@/components/app/category-icon"
import { DateField } from "@/components/app/date-field"
import { MoneyInput } from "@/components/app/money-input"
import { Segmented } from "@/components/app/segmented"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { AuthorBadge } from "@/components/app/author-badge"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useAction } from "@/hooks/use-action"
import { describeSchedule } from "@/domain/recurrence"
import { formatDateFull, type IsoDate } from "@/lib/dates"
import { minorToInput, parseMoney } from "@/lib/money"
import { useCatalog } from "./catalog-context"
import { FREQUENCIES, type OperationRow, type OperationType, type RuleRow } from "./types"

export type OperationDialogMode =
  | { kind: "create"; type?: OperationType; date?: IsoDate }
  | { kind: "transaction"; row: OperationRow; rule: RuleRow | null }
  | { kind: "rule"; rule: RuleRow }

type Frequency = (typeof FREQUENCIES)[number]

interface FormState {
  type: OperationType
  amount: string
  toAmount: string | null
  categoryId: string | null
  accountId: string | null
  toAccountId: string | null
  date: IsoDate
  title: string
  description: string
  posted: boolean
  repeat: boolean
  frequency: Frequency
  interval: string
  dayOfMonth: string
  extra: { dayOfMonth: string; amount: string }[]
  endDate: IsoDate | null
  scope: "one" | "future"
}

function initialState(mode: OperationDialogMode, today: IsoDate, defaultAccount: string | null, accounts: CatalogAccount[], locale: string): FormState {
  const base: FormState = {
    type: "expense",
    amount: "",
    toAmount: null,
    categoryId: null,
    accountId: defaultAccount,
    toAccountId: null,
    date: today,
    title: "",
    description: "",
    posted: true,
    repeat: false,
    frequency: "monthly",
    interval: "1",
    dayOfMonth: String(Number(today.slice(8, 10))),
    extra: [],
    endDate: null,
    scope: "one",
  }
  if (mode.kind === "create") {
    const date = mode.date ?? today
    return { ...base, type: mode.type ?? "expense", date, posted: date <= today, dayOfMonth: String(Number(date.slice(8, 10))) }
  }
  if (mode.kind === "transaction") {
    const r = mode.row
    return {
      ...base,
      type: r.type,
      amount: minorToInput(r.amount, accounts.find((a) => a.id === r.accountId)!.currency, locale),
      toAmount: r.toAmount ? minorToInput(r.toAmount, accounts.find((a) => a.id === r.toAccountId)!.currency, locale) : null,
      categoryId: r.categoryId,
      accountId: r.accountId,
      toAccountId: r.toAccountId,
      date: r.date,
      title: r.title,
      description: r.description ?? "",
      posted: r.status === "posted",
    }
  }
  const rule = mode.rule
  return {
    ...base,
    type: rule.type,
    amount: minorToInput(rule.amount, accounts.find((a) => a.id === rule.accountId)!.currency, locale),
    toAmount: rule.toAmount ? minorToInput(rule.toAmount, accounts.find((a) => a.id === rule.toAccountId)!.currency, locale) : null,
    categoryId: rule.categoryId,
    accountId: rule.accountId,
    toAccountId: rule.toAccountId,
    date: rule.startDate,
    title: rule.title,
    description: rule.description ?? "",
    posted: false,
    repeat: true,
    frequency: rule.frequency === "once" ? "monthly" : rule.frequency,
    interval: String(rule.interval),
    dayOfMonth: String(rule.dayOfMonth ?? Number(rule.startDate.slice(8, 10))),
    endDate: rule.endDate,
  }
}

export function OperationDialog({ mode, open, onOpenChange }: { mode: OperationDialogMode; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">
        {/* Remount the form for each opened operation so its state is fresh. */}
        {open ? <OperationForm key={JSON.stringify(mode)} mode={mode} onDone={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  )
}

function OperationForm({ mode, onDone }: { mode: OperationDialogMode; onDone: () => void }) {
  const t = useTranslations("transactions")
  const locale = useLocale()
  const { categories: catalogCategories, accounts, today, role } = useCatalog()
  const [createdCategories, setCreatedCategories] = useState<CatalogCategory[]>([])
  const categories = [...new Map([...createdCategories, ...catalogCategories].map((c) => [c.id, c])).values()]
  const [creatingCategory, setCreatingCategory] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const activeAccounts = accounts.filter((a) => !a.archived && a.kind !== "loan")
  const [s, setS] = useState<FormState>(() => initialState(mode, today, activeAccounts[0]?.id ?? null, accounts, locale))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const { pending, run } = useAction()
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setS((prev) => ({ ...prev, [key]: value }))

  const currency = accounts.find((a) => a.id === s.accountId)?.currency ?? "RUB"
  const toCurrency = accounts.find((a) => a.id === s.toAccountId)?.currency ?? currency
  const crossCurrency = s.type === "transfer" && currency !== toCurrency
  const parsedAmount = parseMoney(s.amount, currency)
  const quoteDate = s.posted && !s.repeat && mode.kind !== "rule" && s.scope !== "future" ? s.date : today
  const quoteKey = `${parsedAmount}:${currency}:${toCurrency}:${quoteDate}`
  const [quote, setQuote] = useState<{ key: string; amount: number | null; warnings: string[]; rates: ExchangeRate[] } | null>(null)
  useEffect(() => {
    if (!crossCurrency || !parsedAmount) return
    let active = true
    const timer = setTimeout(() => {
      void quoteConversionAction(parsedAmount, currency, toCurrency, quoteDate).then((res) => {
        if (active && res.ok) setQuote({ key: quoteKey, ...res.data })
      })
    }, 250)
    return () => { active = false; clearTimeout(timer) }
  }, [parsedAmount, currency, toCurrency, quoteDate, quoteKey, crossCurrency])
  const currentQuote = quote?.key === quoteKey ? quote : null
  const creditedInput = s.toAmount ?? (currentQuote?.amount ? minorToInput(currentQuote.amount, toCurrency, locale) : "")
  const credited = crossCurrency ? parseMoney(creditedInput, toCurrency) : null
  const effectiveRate = parsedAmount && credited ? formatExchangeRate(parsedAmount, credited, currency, toCurrency, locale) : null
  const referenceRate = currentQuote?.amount ? formatQuotedRate(currentQuote.rates, currency, toCurrency, locale) : null
  const rateSource = currentQuote ? formatRateSource(currentQuote.rates, locale) : null

  const isRule = mode.kind === "rule"
  const isOccurrence = mode.kind === "transaction" && mode.row.recurringRuleId !== null
  const editingFuture = isOccurrence && s.scope === "future"
  const showSchedule = (mode.kind === "create" && s.repeat) || isRule
  const typeLocked = isRule || isOccurrence

  const kindCategories = categories.filter((c) => s.type !== "transfer" && c.kind === s.type && (!c.archived || c.id === s.categoryId))
  const selectableAccounts = accounts.filter((a) => a.kind !== "loan" && (!a.archived || a.id === s.accountId || a.id === s.toAccountId))
  const category = categories.find((c) => c.id === s.categoryId)

  const title =
    mode.kind === "create" ? t("newTitle") : mode.kind === "rule" ? t("recurringTitle") : isOccurrence ? t("occurrenceTitle") : t("transaction")

  function changeType(type: OperationType) {
    setS((prev) => ({ ...prev, type, categoryId: null, toAccountId: null, toAmount: null }))
  }

  function changeDate(date: IsoDate | null) {
    if (!date) return
    setS((prev) => ({
      ...prev,
      date,
      // A future date usually means the operation has not happened yet.
      posted: mode.kind === "create" ? date <= today : prev.posted,
      dayOfMonth: mode.kind === "create" ? String(Number(date.slice(8, 10))) : prev.dayOfMonth,
    }))
  }

  function submit(e: React.FormEvent) {
    e.preventDefault()
    const amount = parseMoney(s.amount, currency)
    const fieldErrors: Record<string, string> = {}
    if (crossCurrency && !credited) fieldErrors.toAmount = t("enterCredited")
    if (!amount) fieldErrors.amount = t("enterAmount")
    if (s.type !== "transfer" && !s.categoryId) fieldErrors.categoryId = t("selectCategory")
    if (!s.accountId) fieldErrors.accountId = t("selectAccount")
    if (s.type === "transfer" && !s.toAccountId) fieldErrors.toAccountId = t("selectDestination")
    const extra = s.extra.map((x) => ({ dayOfMonth: Number(x.dayOfMonth), amount: parseMoney(x.amount, currency) ?? 0 }))
    if (showSchedule && extra.some((x) => !x.amount || !(x.dayOfMonth >= 1 && x.dayOfMonth <= 31))) fieldErrors.extra = t("checkExtra")
    setErrors(fieldErrors)
    if (Object.keys(fieldErrors).length > 0 || !amount || !s.accountId) return

    const fields = {
      type: s.type,
      amount,
      toAmount: crossCurrency ? credited : null,
      title: s.title.trim(),
      description: s.description.trim() || null,
      categoryId: s.type === "transfer" ? null : s.categoryId,
      accountId: s.accountId,
      toAccountId: s.type === "transfer" ? s.toAccountId : null,
    }
    const schedule = {
      frequency: s.frequency,
      interval: Math.max(1, Number(s.interval) || 1),
      dayOfMonth: s.frequency === "monthly" || s.frequency === "yearly" ? Number(s.dayOfMonth) || null : null,
      startDate: s.date,
      endDate: s.endDate,
    }
    const onError = (_: string, fe?: Record<string, string>) => fe && setErrors(fe)

    if (mode.kind === "create" && s.repeat) {
      run(() => createRulesAction({ rule: { ...fields, ...schedule }, extra: s.frequency === "monthly" ? extra : [] }), {
        success: t("recurringCreated"),
        onSuccess: onDone,
        onError,
      })
    } else if (mode.kind === "create") {
      run(() => createTransactionAction({ ...fields, date: s.date, status: s.posted ? "posted" : "planned" }), {
        success: t("created"),
        onSuccess: onDone,
        onError,
      })
    } else if (mode.kind === "rule") {
      run(() => updateRuleAction(mode.rule.id, { rule: { ...fields, ...schedule }, version: mode.rule.version }), {
        success: t("scheduleUpdated"),
        onSuccess: onDone,
        onError,
      })
    } else if (editingFuture && mode.rule) {
      const r = mode.rule
      run(
        () =>
          updateRuleAction(r.id, {
            rule: { ...fields, frequency: r.frequency, interval: r.interval, dayOfMonth: r.dayOfMonth, startDate: r.startDate, endDate: r.endDate },
            version: r.version,
            effectiveFrom: mode.row.occurrenceDate ?? mode.row.date,
          }),
        { success: t("futureUpdated"), onSuccess: onDone, onError },
      )
    } else if (mode.kind === "transaction") {
      run(
        () => updateTransactionAction(mode.row.id, { ...fields, date: s.date, status: s.posted ? "posted" : "planned", version: mode.row.version }),
        { success: t("saved"), onSuccess: onDone, onError },
      )
    }
  }

  return (
    <>
      <form onSubmit={submit} className="grid grid-cols-1 gap-4">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {isRule ? (
            <DialogDescription>{t("ruleEditHint")}</DialogDescription>
          ) : isOccurrence && mode.kind === "transaction" ? (
            <DialogDescription>
              {t("scheduledDate", { date: formatDateFull(mode.row.occurrenceDate ?? mode.row.date, locale) })}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        {mode.kind === "transaction" && mode.row.author ? <div><AuthorBadge author={mode.row.author} label /></div> : null}

        {isOccurrence ? (
          <Segmented
            value={s.scope}
            onChange={(v) => set("scope", v)}
            size="sm"
            options={[
              { value: "one", label: t("onlyThis") },
              { value: "future", label: t("thisAndFuture") },
            ]}
          />
        ) : null}

        <div className="grid grid-cols-1 gap-2">
          <Segmented
            disabled={typeLocked}
            aria-label={t("operationType")}
            value={s.type}
            onChange={changeType}
            options={[
              { value: "expense", label: t("expense") },
              { value: "income", label: t("income") },
              { value: "transfer", label: t("transfer") },
            ]}
          />
          {typeLocked ? <p className="text-xs text-muted-foreground">{t("recurringTypeHint")}</p> : null}
        </div>

        <Field>
          <FieldLabel htmlFor="op-amount">{t("amount")}</FieldLabel>
          <MoneyInput
            currency={currency}
            id="op-amount"
            autoFocus={mode.kind === "create"}
            value={s.amount}
            onChange={(v) => setS((prev) => ({ ...prev, amount: v, toAmount: null }))}
            aria-invalid={Boolean(errors.amount)}
            className="[&_input]:h-11 [&_input]:text-lg"
          />
          {errors.amount ? <p className="text-sm text-destructive">{errors.amount}</p> : null}
        </Field>

        {s.type !== "transfer" ? (
          <Field>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <FieldLabel htmlFor="op-category">{t("category")}</FieldLabel>
              {can(role, "catalog.manage") ? (
                <Button type="button" variant="ghost" size="sm" onClick={() => setCreatingCategory(true)}>
                  <Plus data-icon="inline-start" /> {t("newCategory")}
                </Button>
              ) : null}
            </div>
            <Select
              value={s.categoryId}
              onValueChange={(v) => set("categoryId", v as string | null)}
              items={kindCategories.map((c) => ({ value: c.id, label: c.name }))}
            >
              <SelectTrigger id="op-category" className="w-full" aria-invalid={Boolean(errors.categoryId)}>
                <SelectValue placeholder={t("selectCategory")}>
                  {category ? (
                    <span className="flex items-center gap-2">
                      <CategoryIcon icon={category.icon} color={category.color} className="size-5 rounded-md [&_svg]:size-3" />
                      {category.name}
                    </span>
                  ) : null}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {kindCategories.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    <CategoryIcon icon={c.icon} color={c.color} className="size-5 rounded-md [&_svg]:size-3" />
                    {c.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errors.categoryId ? <p className="text-sm text-destructive">{errors.categoryId}</p> : null}
          </Field>
        ) : null}

        <div className={s.type === "transfer" ? "grid grid-cols-1 gap-4 sm:grid-cols-2" : "grid grid-cols-1 gap-4"}>
          <Field>
            <FieldLabel>{s.type === "transfer" ? t("sourceAccount") : t("account")}</FieldLabel>
            <AccountSelect value={s.accountId} onChange={(v) => setS((prev) => ({ ...prev, accountId: v, toAmount: null }))} accounts={selectableAccounts} invalid={Boolean(errors.accountId)} />
          </Field>
          {s.type === "transfer" ? (
            <Field>
              <FieldLabel>{t("destinationAccount")}</FieldLabel>
              <AccountSelect
                value={s.toAccountId}
                onChange={(v) => setS((prev) => ({ ...prev, toAccountId: v, toAmount: null }))}
                accounts={selectableAccounts.filter((a) => a.id !== s.accountId)}
                invalid={Boolean(errors.toAccountId)}
              />
            </Field>
          ) : null}
        </div>

        {crossCurrency ? <Field>
          <FieldLabel htmlFor="op-to-amount">{t("credited")}</FieldLabel>
          <MoneyInput id="op-to-amount" currency={toCurrency} value={creditedInput} onChange={(v) => set("toAmount", v)} aria-invalid={Boolean(errors.toAmount)} />
          {referenceRate ? <p className="text-xs text-muted-foreground">{referenceRate}{rateSource ? ` · ${rateSource}` : ""}</p> : null}
          {effectiveRate && (!referenceRate || effectiveRate !== referenceRate) ? <p className="text-xs text-muted-foreground">{t("effectiveRate", { rate: effectiveRate })}</p> : null}
          {currentQuote?.warnings.map((warning) => <p key={warning} className="text-xs text-muted-foreground">{warning}</p>)}
          {errors.toAmount ? <p className="text-sm text-destructive">{errors.toAmount}</p> : null}
        </Field> : null}

        {!editingFuture ? (
          <Field>
            <FieldLabel>{showSchedule ? t("startDate") : t("date")}</FieldLabel>
            <DateField value={s.date} onChange={changeDate} today={today} />
          </Field>
        ) : null}

        <Field>
          <FieldLabel htmlFor="op-title">{t("name")}</FieldLabel>
          <Input
            id="op-title"
            value={s.title}
            maxLength={120}
            onChange={(e) => set("title", e.target.value)}
            placeholder={category?.name ?? (s.type === "transfer" ? t("transfer") : t("nameExample"))}
          />
        </Field>

        <Field>
          <FieldLabel htmlFor="op-desc">{t("notes")}</FieldLabel>
          <Textarea id="op-desc" value={s.description} maxLength={1000} rows={2} onChange={(e) => set("description", e.target.value)} placeholder={t("optional")} />
        </Field>

        {mode.kind === "create" ? (
          <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
            <span className="flex items-center gap-2 text-sm font-medium">
              <Repeat className="size-4 text-muted-foreground" /> {t("repeat")}
            </span>
            <Switch checked={s.repeat} onCheckedChange={(v) => set("repeat", v)} />
          </label>
        ) : null}

        {showSchedule ? <ScheduleFields s={s} set={set} errors={errors} today={today} allowExtra={mode.kind === "create" && !crossCurrency} currency={currency} /> : null}

        {!showSchedule && !editingFuture ? (
          <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
            <span className="text-sm">
              <span className="font-medium">{t("alreadyPosted")}</span>
              <span className="block text-muted-foreground">
                {s.posted ? t("postedHint") : t("plannedHint")}
              </span>
            </span>
            <Switch checked={s.posted} onCheckedChange={(v) => set("posted", v)} />
          </label>
        ) : null}

        <DialogFooter>
          {mode.kind === "transaction" ? (
            <Button type="button" variant="destructive" className="mt-2 sm:mt-0 sm:mr-auto" disabled={pending} onClick={() => setConfirmDelete(true)}>
              <Trash2 data-icon="inline-start" /> {t("delete")}
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={onDone}>
            {t("cancel")}
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? t("saving") : mode.kind === "create" ? t("add") : t("save")}
          </Button>
        </DialogFooter>
      </form>
      {/* Portals bubble React events: sibling dialogs must stay outside the operation form. */}
      {mode.kind === "transaction" ? (
        <TransactionDeleteDialog row={mode.row} open={confirmDelete} onOpenChange={setConfirmDelete} onDeleted={onDone} />
      ) : null}
      <Dialog open={creatingCategory} onOpenChange={setCreatingCategory}>
        <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-md">
          {creatingCategory && s.type !== "transfer" ? (
            <CategoryForm
              editing={{ mode: "new", kind: s.type }}
              kindLocked
              onClose={() => setCreatingCategory(false)}
              onCreated={(category) => {
                setCreatedCategories((prev) => [...prev, category])
                set("categoryId", category.id)
              }}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}

function AccountSelect({
  value,
  onChange,
  accounts,
  invalid,
}: {
  value: string | null
  onChange: (value: string | null) => void
  accounts: { id: string; name: string; currency: string }[]
  invalid?: boolean
}) {
  const t = useTranslations("transactions")
  return (
    <Select value={value} onValueChange={(v) => onChange(v as string | null)} items={accounts.map((a) => ({ value: a.id, label: `${a.name} · ${a.currency}` }))}>
      <SelectTrigger className="w-full" aria-invalid={invalid}>
        <SelectValue placeholder={t("selectAccount")} />
      </SelectTrigger>
      <SelectContent>
        {accounts.map((a) => (
          <SelectItem key={a.id} value={a.id}>
            {a.name} · {a.currency}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function ScheduleFields({
  s,
  set,
  errors,
  today,
  allowExtra,
  currency,
}: {
  s: FormState
  set: <K extends keyof FormState>(key: K, value: FormState[K]) => void
  errors: Record<string, string>
  today: IsoDate
  allowExtra: boolean
  currency: string
}) {
  const t = useTranslations("transactions")
  const locale = useLocale()
  const monthly = s.frequency === "monthly"
  const dayBased = monthly || s.frequency === "yearly"
  const summary = describeSchedule({
    frequency: s.frequency,
    interval: Math.max(1, Number(s.interval) || 1),
    dayOfMonth: dayBased ? Number(s.dayOfMonth) || null : null,
    startDate: s.date,
  }, locale)
  return (
    <div className="grid grid-cols-1 gap-4 rounded-lg border bg-muted/30 p-3">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_auto]">
        <Field>
          <FieldLabel>{t("frequency")}</FieldLabel>
          <Select
            value={s.frequency}
            onValueChange={(v) => v && set("frequency", v as Frequency)}
            items={FREQUENCIES.map((value) => ({ value, label: t(`frequencies.${value}`) }))}
          >
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FREQUENCIES.map((value) => (
                <SelectItem key={value} value={value}>
                  {t(`frequencies.${value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor="op-interval">{t("every")}</FieldLabel>
          <Input
            id="op-interval"
            type="number"
            min={1}
            max={366}
            className="sm:w-20"
            value={s.interval}
            onChange={(e) => set("interval", e.target.value)}
          />
        </Field>
      </div>

      {dayBased ? (
        <Field>
          <FieldLabel htmlFor="op-day">{t("dayOfMonth")}</FieldLabel>
          <Input id="op-day" type="number" min={1} max={31} value={s.dayOfMonth} onChange={(e) => set("dayOfMonth", e.target.value)} />
          <p className="text-xs text-muted-foreground">{t("shortMonthHint")}</p>
        </Field>
      ) : null}

      {monthly && allowExtra ? (
        <div className="grid grid-cols-1 gap-2">
          {s.extra.map((x, i) => (
            <div key={i} className="grid grid-cols-[5rem_1fr_auto] items-end gap-2">
              <Field>
                <Label className="text-xs">{t("day")}</Label>
                <Input
                  type="number"
                  min={1}
                  max={31}
                  value={x.dayOfMonth}
                  onChange={(e) => set("extra", s.extra.map((y, j) => (j === i ? { ...y, dayOfMonth: e.target.value } : y)))}
                />
              </Field>
              <Field>
                <Label className="text-xs">{t("amount")}</Label>
                <MoneyInput currency={currency} value={x.amount} onChange={(v) => set("extra", s.extra.map((y, j) => (j === i ? { ...y, amount: v } : y)))} />
              </Field>
              <Button type="button" variant="ghost" size="icon" aria-label={t("removeExtra")} onClick={() => set("extra", s.extra.filter((_, j) => j !== i))}>
                <Trash2 />
              </Button>
            </div>
          ))}
          {errors.extra ? <p className="text-sm text-destructive">{errors.extra}</p> : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="justify-self-start"
            onClick={() => set("extra", [...s.extra, { dayOfMonth: "20", amount: "" }])}
          >
            <Plus /> {t("addExtra")}
          </Button>
          {s.extra.length > 0 ? (
            <p className="text-xs text-muted-foreground">{t("extraExample")}</p>
          ) : null}
        </div>
      ) : null}

      <Field>
        <FieldLabel>{t("endDate")}</FieldLabel>
        <DateField value={s.endDate} onChange={(v) => set("endDate", v)} today={today} placeholder={t("noEndDate")} quick={false} clearable />
      </Field>

      <p className="text-sm text-muted-foreground">
        {t("scheduleHint", { schedule: summary, hasEnd: s.endDate ? "yes" : "no", date: s.endDate ? formatDateFull(s.endDate, locale) : "" })}
      </p>
    </div>
  )
}
