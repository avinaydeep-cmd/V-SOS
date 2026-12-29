ALTER TYPE "RefundStatus" ADD VALUE 'FAILED';

ALTER TABLE "refunds"
ADD COLUMN "requested_at" TIMESTAMP(3),
ADD COLUMN "requested_by_user_id" UUID,
ADD COLUMN "request_note" TEXT,
ADD COLUMN "reviewed_at" TIMESTAMP(3),
ADD COLUMN "reviewed_by_user_id" UUID,
ADD COLUMN "review_note" TEXT,
ADD COLUMN "failure_reason" TEXT;

CREATE INDEX "refunds_rider_id_requested_at_created_at_idx"
ON "refunds"("rider_id", "requested_at", "created_at");
CREATE INDEX "refunds_status_created_at_idx"
ON "refunds"("status", "created_at");

ALTER TABLE "refunds"
ADD CONSTRAINT "refunds_requested_by_user_id_fkey"
FOREIGN KEY ("requested_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
ADD CONSTRAINT "refunds_reviewed_by_user_id_fkey"
FOREIGN KEY ("reviewed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

UPDATE "refunds" SET "status" = 'NONE' WHERE "status" = 'INITIATED';
UPDATE "sos_refunds" SET "status" = 'NONE' WHERE "status" = 'INITIATED';
