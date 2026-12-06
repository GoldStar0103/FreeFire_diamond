ALTER TYPE "public"."vault_status" ADD VALUE 'permanent';--> statement-breakpoint
ALTER TABLE "vault_entitlements" ALTER COLUMN "expires_at" DROP NOT NULL;