ALTER TABLE "ai_conversations" ADD COLUMN "auto_apply" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_proposals" ADD COLUMN "auto_applied" boolean DEFAULT false NOT NULL;