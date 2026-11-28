-- BIKE SOS Initial Migration: PostGIS Extensions, GiST Spatial Indexes, and Database-Level Business Invariants
-- Apply with Prisma Migrate after provisioning PostgreSQL 16 + PostGIS 3.4

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Spatial GiST indexes for 0-50 km Haversine / ST_DWithin radius discovery
CREATE INDEX IF NOT EXISTS idx_garage_branches_location_gist
  ON garage_branches USING GIST (location);

CREATE INDEX IF NOT EXISTS idx_showroom_branches_location_gist
  ON showroom_branches USING GIST (location);

CREATE INDEX IF NOT EXISTS idx_rider_addresses_location_gist
  ON rider_addresses USING GIST (location);

CREATE INDEX IF NOT EXISTS idx_sos_requests_pickup_gist
  ON sos_requests USING GIST (pickup_location);

-- 2. Database-level invariant: Only ONE active SOS request per rider at a time
CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_sos_per_rider
  ON sos_requests (rider_id)
  WHERE status NOT IN ('REPAIR_COMPLETED', 'UNABLE_TO_SERVICE', 'FAILED_NO_GARAGE', 'CANCELLED');

-- 3. Database-level invariant: Prevent booking slot over-allocation under concurrency
ALTER TABLE booking_capacity
  DROP CONSTRAINT IF EXISTS chk_booking_capacity_non_negative,
  DROP CONSTRAINT IF EXISTS chk_booking_capacity_not_exceeded;

ALTER TABLE booking_capacity
  ADD CONSTRAINT chk_booking_capacity_non_negative CHECK (booked_count >= 0 AND max_capacity > 0),
  ADD CONSTRAINT chk_booking_capacity_not_exceeded CHECK (booked_count <= max_capacity);

-- 4. Database-level invariant: A subscription belongs to exactly ONE branch or extra supervisor owner
ALTER TABLE subscriptions
  DROP CONSTRAINT IF EXISTS chk_subscription_single_owner;

ALTER TABLE subscriptions
  ADD CONSTRAINT chk_subscription_single_owner CHECK (
    (CASE WHEN garage_branch_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN showroom_branch_id IS NOT NULL THEN 1 ELSE 0 END) +
    (CASE WHEN extra_supervisor_id IS NOT NULL THEN 1 ELSE 0 END) = 1
  );

-- 5. Database-level invariant: SOS rating score between 1 and 5
ALTER TABLE ratings
  DROP CONSTRAINT IF EXISTS chk_rating_score_range;

ALTER TABLE ratings
  ADD CONSTRAINT chk_rating_score_range CHECK (score >= 1 AND score <= 5);
