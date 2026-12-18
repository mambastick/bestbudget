import "server-only"
import { assetTranslator } from "@/i18n/assets"
import { AppError } from "@/server/errors"
import { listAccounts } from "@/server/services/catalog"
import { operationProposalInput, proposalSchema } from "../proposal-registry"
import { createProposal } from "../proposals"
import { registerTool } from "./registry"

const groups = {
  propose_budget_changes: ["budget.set"],
  propose_recurring: ["recurring.create", "recurring.update", "recurring.pause"],
  propose_categories: ["category.create", "category.update", "category.rename", "category.archive"],
  propose_goal: ["goal.create", "goal.update", "goal.automate"],
  propose_recategorize: ["transaction.recategorize", "import.rule"],
  propose_account: ["account.create"],
  propose_loan_edit: ["loan.update"],
}

registerTool({
  name: "propose_operation",
  kind: "propose",
  conversationKinds: ["chat"],
  description: "Prepare one one-off expense, income or transfer explicitly requested by the user. Use list_accounts and list_categories to find named accounts and a matching existing category. If the source is omitted for an expense or income, use the first active non-loan account in the specified currency. For transfers specify both accounts and the received amount for different currencies; ask about any missing details. Use the amount in minor units of the specified currency, the date in the household's time zone, and planned for future or expected operations. Do not repeat a successful call.",
  inputSchema: operationProposalInput.partial({ accountId: true }),
  async execute(input, { ctx, conversationId, messageId }) {
    const accountId = input.accountId ?? (input.type !== "transfer"
      ? (await listAccounts(ctx)).find((account) => account.kind !== "loan" && account.currency === input.currency)?.id
      : undefined)
    if (!accountId) throw new AppError("ai.operationAccountRequired")
    return createProposal(ctx, conversationId, messageId, {
      title: assetTranslator("ai", ctx.locale)("operationProposal.title"),
      items: [{ type: "transaction.create", input: { ...input, accountId } }],
    })
  },
})
for (const [name, types] of Object.entries(groups)) {
  registerTool({
    name,
    kind: "propose",
    conversationKinds: name === "propose_loan_edit" ? ["chat"] : ["chat", "review"],
    detailed: name === "propose_recategorize",
    description: name === "propose_loan_edit"
      ? "Propose edits to an existing loan. Call list_loans to identify it. Pass only user-requested fields under changes, with repayment settings under changes.terms. Annual rate is a decimal string, and amounts use the loan currency's integer minor units. The program calculates the new schedule; do not invent an effective date, rate, amount or bank terms."
      : `Prepare a typed change (${types.join(", ")}). Use existing entity IDs from read tools. Use category.update for only the requested name, icon or color changes. budget.set amount=null removes a limit. All amounts are integer minor units.`,
    inputSchema: proposalSchema(types),
    execute: (input, { ctx, conversationId, messageId }) =>
      createProposal(ctx, conversationId, messageId, input as { title: string; items: { type: string; input: unknown }[] }),
  })
}
