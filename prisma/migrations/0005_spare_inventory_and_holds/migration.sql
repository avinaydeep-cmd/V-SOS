CREATE TYPE "SparePartOrderStatus" AS ENUM ('HOLD_REQUESTED', 'CONFIRMED', 'DECLINED', 'FULFILLED');

ALTER TABLE "spare_parts"
ADD COLUMN "garage_branch_id" UUID,
ADD COLUMN "showroom_branch_id" UUID,
ADD COLUMN "stock_quantity" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "spare_parts"
ALTER COLUMN "is_active" SET DEFAULT true;

ALTER TABLE "spare_parts"
ADD CONSTRAINT "spare_parts_garage_branch_id_fkey"
FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "spare_parts_showroom_branch_id_fkey"
FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "spare_parts_is_active_stock_quantity_garage_branch_id_showroom_branch_id_idx"
ON "spare_parts"("is_active", "stock_quantity", "garage_branch_id", "showroom_branch_id");

CREATE TABLE "spare_part_checkouts" (
    "id" UUID NOT NULL,
    "rider_user_id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "spare_part_checkouts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "spare_part_orders" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "checkout_id" UUID NOT NULL,
    "seller_profile_id" UUID NOT NULL,
    "garage_branch_id" UUID,
    "showroom_branch_id" UUID,
    "status" "SparePartOrderStatus" NOT NULL DEFAULT 'HOLD_REQUESTED',
    "total_inr" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "spare_part_orders_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "spare_part_orders_single_branch_check"
      CHECK (("garage_branch_id" IS NOT NULL)::integer + ("showroom_branch_id" IS NOT NULL)::integer = 1)
);

CREATE TABLE "spare_part_order_items" (
    "id" UUID NOT NULL,
    "order_id" UUID NOT NULL,
    "spare_part_id" UUID NOT NULL,
    "part_name" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "unit_price_inr" INTEGER NOT NULL,
    CONSTRAINT "spare_part_order_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "spare_part_order_items_quantity_check" CHECK ("quantity" > 0),
    CONSTRAINT "spare_part_order_items_unit_price_check" CHECK ("unit_price_inr" > 0)
);

CREATE UNIQUE INDEX "spare_part_checkouts_idempotency_key_key"
ON "spare_part_checkouts"("idempotency_key");
CREATE INDEX "spare_part_checkouts_rider_user_id_created_at_idx"
ON "spare_part_checkouts"("rider_user_id", "created_at");
CREATE UNIQUE INDEX "spare_part_orders_code_key"
ON "spare_part_orders"("code");
CREATE INDEX "spare_part_orders_garage_branch_id_status_idx"
ON "spare_part_orders"("garage_branch_id", "status");
CREATE INDEX "spare_part_orders_showroom_branch_id_status_idx"
ON "spare_part_orders"("showroom_branch_id", "status");
CREATE UNIQUE INDEX "spare_part_order_items_order_id_spare_part_id_key"
ON "spare_part_order_items"("order_id", "spare_part_id");

ALTER TABLE "spare_part_checkouts"
ADD CONSTRAINT "spare_part_checkouts_rider_user_id_fkey"
FOREIGN KEY ("rider_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "spare_part_orders"
ADD CONSTRAINT "spare_part_orders_checkout_id_fkey"
FOREIGN KEY ("checkout_id") REFERENCES "spare_part_checkouts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "spare_part_orders_seller_profile_id_fkey"
FOREIGN KEY ("seller_profile_id") REFERENCES "seller_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
ADD CONSTRAINT "spare_part_orders_garage_branch_id_fkey"
FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE,
ADD CONSTRAINT "spare_part_orders_showroom_branch_id_fkey"
FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "spare_part_order_items"
ADD CONSTRAINT "spare_part_order_items_order_id_fkey"
FOREIGN KEY ("order_id") REFERENCES "spare_part_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "spare_part_order_items_spare_part_id_fkey"
FOREIGN KEY ("spare_part_id") REFERENCES "spare_parts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
