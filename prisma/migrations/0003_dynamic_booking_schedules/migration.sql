ALTER TABLE "garage_capacity"
ADD COLUMN "slot_interval_mins" INTEGER NOT NULL DEFAULT 90;

ALTER TABLE "showroom_capacity"
ADD COLUMN "slot_interval_mins" INTEGER NOT NULL DEFAULT 90;
