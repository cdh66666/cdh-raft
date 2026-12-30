CREATE TABLE "execution_grants" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "server_id" uuid NOT NULL REFERENCES "servers"("id") ON DELETE CASCADE,
  "agent_id" uuid NOT NULL,
  "agent_label" text NOT NULL,
  "project" text NOT NULL,
  "actions" text[] NOT NULL,
  "version" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "approve_before" timestamptz NOT NULL,
  "approved_at" timestamptz,
  "approved_by" uuid,
  "revoked_at" timestamptz,
  "revoked_by" uuid
);
--> statement-breakpoint
CREATE INDEX "idx_execution_grants_server_created" ON "execution_grants" ("server_id", "created_at");
--> statement-breakpoint
CREATE TABLE "execution_grant_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "grant_id" uuid NOT NULL REFERENCES "execution_grants"("id") ON DELETE CASCADE,
  "action" text NOT NULL,
  "release" text NOT NULL,
  "state" text NOT NULL DEFAULT 'queued',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "started_at" timestamptz,
  "finished_at" timestamptz,
  "result_code" integer,
  CONSTRAINT "execution_grant_jobs_state_check" CHECK ("state" IN ('queued','running','succeeded','failed','stopped','uncertain')),
  CONSTRAINT "execution_grant_jobs_action_check" CHECK ("action" IN ('release.check','isolation.smoke'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_execution_grant_job_identity" ON "execution_grant_jobs" ("grant_id", "action", "release");
--> statement-breakpoint
CREATE INDEX "idx_execution_grant_job_next" ON "execution_grant_jobs" ("state", "created_at");
