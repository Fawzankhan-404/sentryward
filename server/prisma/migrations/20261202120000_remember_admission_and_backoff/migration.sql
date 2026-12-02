-- The per-change limit for /sentryward remember counts requests by when they
-- were admitted for drafting, not by when the forge says the comment was
-- written, so a late delivery still counts. Rows already admitted take their
-- comment time, the best record of it there is.
ALTER TABLE "remember_requests" ADD COLUMN "admitted_at" TIMESTAMPTZ,
ADD COLUMN "next_attempt_at" TIMESTAMPTZ;

UPDATE "remember_requests" SET "admitted_at" = "created_at"
WHERE "outcome" IS NULL OR "outcome" NOT IN ('turned_off', 'excluded', 'limited');

-- DropIndex
DROP INDEX "remember_requests_repository_id_number_created_at_idx";

-- CreateIndex
CREATE INDEX "remember_requests_repository_id_number_admitted_at_idx" ON "remember_requests"("repository_id", "number", "admitted_at");
