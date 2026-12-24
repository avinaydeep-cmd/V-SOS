CREATE TYPE "MarketplaceEnquiryStatus" AS ENUM ('NEW', 'CONTACTED', 'CLOSED');

CREATE TABLE "marketplace_enquiries" (
    "id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "rider_user_id" UUID NOT NULL,
    "message" TEXT NOT NULL,
    "status" "MarketplaceEnquiryStatus" NOT NULL DEFAULT 'NEW',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "marketplace_enquiries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "marketplace_enquiries_listing_id_rider_user_id_key"
ON "marketplace_enquiries"("listing_id", "rider_user_id");
CREATE INDEX "marketplace_enquiries_listing_id_status_created_at_idx"
ON "marketplace_enquiries"("listing_id", "status", "created_at");

ALTER TABLE "marketplace_enquiries"
ADD CONSTRAINT "marketplace_enquiries_listing_id_fkey"
FOREIGN KEY ("listing_id") REFERENCES "marketplace_listings"("id") ON DELETE CASCADE ON UPDATE CASCADE,
ADD CONSTRAINT "marketplace_enquiries_rider_user_id_fkey"
FOREIGN KEY ("rider_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
