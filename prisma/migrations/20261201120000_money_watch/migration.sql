
-- AlterTable
ALTER TABLE "return_requests" ADD COLUMN     "manual_refund_paid_at" TIMESTAMP(3),
ADD COLUMN     "manual_refund_paid_by" TEXT,
ADD COLUMN     "manual_refund_ref" TEXT;

-- CreateTable
CREATE TABLE "ops_alerts" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject_id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),

    CONSTRAINT "ops_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ops_alerts_subject_id_reason_idx" ON "ops_alerts"("subject_id", "reason");

-- CreateIndex
CREATE INDEX "ops_alerts_resolved_at_created_at_idx" ON "ops_alerts"("resolved_at", "created_at");

