-- CreateEnum
CREATE TYPE "rule_suggestion_source" AS ENUM ('history', 'command');

-- CreateEnum
CREATE TYPE "remember_request_status" AS ENUM ('queued', 'running', 'done', 'skipped', 'failed');

-- AlterTable
ALTER TABLE "rule_suggestions" ADD COLUMN     "source" "rule_suggestion_source" NOT NULL DEFAULT 'history';

-- CreateTable
CREATE TABLE "remember_requests" (
    "id" UUID NOT NULL,
    "repository_id" UUID NOT NULL,
    "number" INTEGER NOT NULL,
    "comment_id" TEXT NOT NULL,
    "thread_id" TEXT,
    "file" TEXT,
    "actor" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "status" "remember_request_status" NOT NULL DEFAULT 'queued',
    "outcome" TEXT,
    "reason" TEXT,
    "suggestion_id" UUID,
    "reply_id" TEXT,
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_at" TIMESTAMPTZ,
    "finished_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "remember_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "remember_requests_repository_id_number_created_at_idx" ON "remember_requests"("repository_id", "number", "created_at");

-- CreateIndex
CREATE INDEX "remember_requests_status_created_at_idx" ON "remember_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "remember_requests_suggestion_id_idx" ON "remember_requests"("suggestion_id");

-- CreateIndex
CREATE UNIQUE INDEX "remember_requests_repository_id_comment_id_key" ON "remember_requests"("repository_id", "comment_id");

-- AddForeignKey
ALTER TABLE "remember_requests" ADD CONSTRAINT "remember_requests_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "remember_requests" ADD CONSTRAINT "remember_requests_suggestion_id_fkey" FOREIGN KEY ("suggestion_id") REFERENCES "rule_suggestions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

