CREATE TYPE "public"."fx_rate_lock_period" AS ENUM('daily', 'weekly');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fx_rate_locks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"period_type" "fx_rate_lock_period" NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"rate" numeric(10, 6) NOT NULL,
	"closed_by_admin_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "fx_rate_locks" ADD CONSTRAINT "fx_rate_locks_closed_by_admin_id_admin_users_id_fk" FOREIGN KEY ("closed_by_admin_id") REFERENCES "public"."admin_users"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "fx_rate_locks_period_idx" ON "fx_rate_locks" USING btree ("period_type","period_start");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fx_rate_locks_range_idx" ON "fx_rate_locks" USING btree ("period_start","period_end");