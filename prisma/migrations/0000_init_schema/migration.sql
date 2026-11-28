-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS "postgis";

-- CreateEnum
CREATE TYPE "AuthRoleType" AS ENUM ('RIDER', 'GARAGE', 'MANAGER', 'SUPERVISOR', 'ADMIN');

-- CreateEnum
CREATE TYPE "VehicleCategory" AS ENUM ('SCOOTER', 'SPORT', 'CRUISER', 'EV');

-- CreateEnum
CREATE TYPE "VerificationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED');

-- CreateEnum
CREATE TYPE "StaffStatus" AS ENUM ('AVAILABLE', 'BUSY', 'ON_BREAK', 'OFFLINE');

-- CreateEnum
CREATE TYPE "SosStatus" AS ENUM ('SEARCHING', 'OFFERED', 'ACCEPTED', 'EN_ROUTE', 'ARRIVED', 'INSPECTING', 'REPAIR_POSSIBLE', 'REPAIR_COMPLETED', 'TOWING_REQUIRED', 'UNABLE_TO_SERVICE', 'FAILED_NO_GARAGE', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DispatchAttemptStatus" AS ENUM ('OFFERED', 'ACCEPTED', 'REJECTED', 'TIMED_OUT', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BookingStatus" AS ENUM ('PENDING', 'CONFIRMED', 'NOT_STARTED', 'INSPECTION', 'IN_PROGRESS', 'WAITING_FOR_PARTS', 'WAITING_FOR_APPROVAL', 'QUALITY_CHECK', 'READY', 'COMPLETED', 'DECLINED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "PaymentPurpose" AS ENUM ('SOS_FEE', 'SERVICE_INVOICE', 'SUBSCRIPTION');

-- CreateEnum
CREATE TYPE "PaymentStatus" AS ENUM ('CREATED', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'REFUNDED');

-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('NONE', 'INITIATED', 'APPROVED', 'PROCESSED', 'REJECTED');

-- CreateEnum
CREATE TYPE "SubscriptionOwnerType" AS ENUM ('GARAGE_BRANCH', 'SHOWROOM_BRANCH', 'EXTRA_SUPERVISOR');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('PENDING_PAYMENT', 'ACTIVE', 'EXPIRING_SOON', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BillingCadence" AS ENUM ('MONTHLY', 'YEARLY');

-- CreateEnum
CREATE TYPE "ComplaintStatus" AS ENUM ('NEW', 'OPEN', 'INVESTIGATING', 'RESOLVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ListingCondition" AS ENUM ('NEW', 'USED');

-- CreateEnum
CREATE TYPE "ListingModerationStatus" AS ENUM ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'INACTIVE');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "country_code" TEXT NOT NULL DEFAULT '+91',
    "phone" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "last_login_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_profiles" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "full_name" TEXT NOT NULL,
    "email" TEXT,
    "avatar_url" TEXT,
    "avatar_initials" TEXT NOT NULL DEFAULT 'BS',
    "language" TEXT NOT NULL DEFAULT 'en',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "roles" (
    "id" UUID NOT NULL,
    "code" "AuthRoleType" NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "permissions" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "description" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "permissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "role_permissions" (
    "id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "permission_id" UUID NOT NULL,

    CONSTRAINT "role_permissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_roles" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "garage_branch_id" UUID,
    "showroom_branch_id" UUID,
    "assigned_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_name" TEXT,
    "platform" TEXT NOT NULL DEFAULT 'web',
    "ip_address" TEXT,
    "user_agent" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refresh_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "token_family_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refresh_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "otp_verifications" (
    "id" UUID NOT NULL,
    "user_id" UUID,
    "country_code" TEXT NOT NULL DEFAULT '+91',
    "phone" TEXT NOT NULL,
    "otp_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "used_at" TIMESTAMP(3),
    "ip_address" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "otp_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL DEFAULT 'android',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "device_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rider_profiles" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "trusted_contact_phone" TEXT,
    "trusted_contact_name" TEXT,
    "push_opt_in" BOOLEAN NOT NULL DEFAULT true,
    "sms_opt_in" BOOLEAN NOT NULL DEFAULT true,
    "onboarded" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rider_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rider_addresses" (
    "id" UUID NOT NULL,
    "rider_id" UUID NOT NULL,
    "label" TEXT NOT NULL DEFAULT 'Current',
    "area" TEXT NOT NULL,
    "full_text" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "location" geography(Point, 4326),
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rider_addresses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_brands" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "logo_url" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicle_brands_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_models" (
    "id" UUID NOT NULL,
    "brand_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "category" "VehicleCategory" NOT NULL,
    "image_url" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicle_models_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicles" (
    "id" UUID NOT NULL,
    "rider_id" UUID NOT NULL,
    "brand_id" UUID NOT NULL,
    "model_id" UUID,
    "model_name" TEXT NOT NULL,
    "category" "VehicleCategory" NOT NULL,
    "reg_number" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "purchase_date" TIMESTAMP(3),
    "odometer_km" INTEGER NOT NULL DEFAULT 0,
    "last_service_date" TIMESTAMP(3),
    "last_service_odo" INTEGER NOT NULL DEFAULT 0,
    "reminder_days_interval" INTEGER NOT NULL DEFAULT 90,
    "reminder_km_interval" INTEGER NOT NULL DEFAULT 3000,
    "is_primary" BOOLEAN NOT NULL DEFAULT false,
    "image_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "vehicles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_documents" (
    "id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "doc_type" TEXT NOT NULL,
    "r2_object_key" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicle_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "maintenance_reminders" (
    "id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "rule_type" TEXT NOT NULL,
    "due_cycle_key" TEXT NOT NULL,
    "due_date" TIMESTAMP(3),
    "due_odo_km" INTEGER,
    "notified_at" TIMESTAMP(3),
    "acknowledged" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "maintenance_reminders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vehicle_service_history" (
    "id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "outlet_name" TEXT NOT NULL,
    "service_category" TEXT NOT NULL,
    "parts_replaced" TEXT[],
    "labour_details" TEXT NOT NULL,
    "cost_inr" INTEGER NOT NULL,
    "odometer_km" INTEGER NOT NULL,
    "invoice_code" TEXT NOT NULL,
    "technician_notes" TEXT,
    "source" TEXT NOT NULL,
    "service_date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vehicle_service_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garages" (
    "id" UUID NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "legal_name" TEXT NOT NULL,
    "owner_name" TEXT NOT NULL,
    "verification_status" "VerificationStatus" NOT NULL DEFAULT 'PENDING',
    "quality_flagged" BOOLEAN NOT NULL DEFAULT false,
    "complaints_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "garages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garage_branches" (
    "id" UUID NOT NULL,
    "garage_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "location" geography(Point, 4326),
    "sos_enabled" BOOLEAN NOT NULL DEFAULT false,
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "verification_status" "VerificationStatus" NOT NULL DEFAULT 'PENDING',
    "temporary_pause" BOOLEAN NOT NULL DEFAULT false,
    "is_call_only" BOOLEAN NOT NULL DEFAULT false,
    "rating_avg" DOUBLE PRECISION NOT NULL DEFAULT 4.5,
    "review_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "garage_branches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garage_documents" (
    "id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "doc_type" TEXT NOT NULL,
    "r2_object_key" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "garage_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garage_services" (
    "id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "base_price_inr" INTEGER NOT NULL,
    "duration_mins" INTEGER NOT NULL DEFAULT 60,
    "is_active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "garage_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garage_brand_compatibility" (
    "id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "brand_id" UUID NOT NULL,

    CONSTRAINT "garage_brand_compatibility_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garage_working_hours" (
    "id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "day_of_week" INTEGER NOT NULL,
    "open_time" TEXT NOT NULL,
    "close_time" TEXT NOT NULL,
    "is_closed" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "garage_working_hours_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garage_holidays" (
    "id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "holiday_date" DATE NOT NULL,
    "reason" TEXT,

    CONSTRAINT "garage_holidays_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garage_capacity" (
    "id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "slots_per_window" INTEGER NOT NULL DEFAULT 2,
    "sos_max_active" INTEGER NOT NULL DEFAULT 2,

    CONSTRAINT "garage_capacity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "garage_mechanics" (
    "id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "avatar_key" TEXT,
    "status" "StaffStatus" NOT NULL DEFAULT 'AVAILABLE',
    "active_jobs" INTEGER NOT NULL DEFAULT 0,
    "completed_jobs" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "garage_mechanics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mechanic_availability" (
    "id" UUID NOT NULL,
    "garage_mechanic_id" UUID NOT NULL,
    "day_of_week" INTEGER NOT NULL,
    "start_time" TEXT NOT NULL,
    "end_time" TEXT NOT NULL,
    "is_on_duty" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "mechanic_availability_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mechanic_service_skills" (
    "id" UUID NOT NULL,
    "garage_mechanic_id" UUID NOT NULL,
    "skill_name" TEXT NOT NULL,

    CONSTRAINT "mechanic_service_skills_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "showrooms" (
    "id" UUID NOT NULL,
    "brand_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "verification_status" "VerificationStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "showrooms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "showroom_branches" (
    "id" UUID NOT NULL,
    "showroom_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "location" geography(Point, 4326),
    "is_verified" BOOLEAN NOT NULL DEFAULT false,
    "verification_status" "VerificationStatus" NOT NULL DEFAULT 'PENDING',
    "is_call_only" BOOLEAN NOT NULL DEFAULT false,
    "rating_avg" DOUBLE PRECISION NOT NULL DEFAULT 4.7,
    "review_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "showroom_branches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "showroom_managers" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "showroom_branch_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "showroom_managers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "showroom_supervisors" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "showroom_branch_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "is_extra_seat" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "assigned_jobs" INTEGER NOT NULL DEFAULT 0,
    "completed_jobs" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "showroom_supervisors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "showroom_mechanics" (
    "id" UUID NOT NULL,
    "showroom_branch_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "specialty" TEXT NOT NULL,
    "status" "StaffStatus" NOT NULL DEFAULT 'AVAILABLE',
    "active_jobs" INTEGER NOT NULL DEFAULT 0,
    "completed_jobs" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "showroom_mechanics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "showroom_services" (
    "id" UUID NOT NULL,
    "showroom_branch_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "base_price_inr" INTEGER NOT NULL,
    "duration_mins" INTEGER NOT NULL DEFAULT 90,
    "is_active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "showroom_services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "showroom_working_hours" (
    "id" UUID NOT NULL,
    "showroom_branch_id" UUID NOT NULL,
    "day_of_week" INTEGER NOT NULL,
    "open_time" TEXT NOT NULL,
    "close_time" TEXT NOT NULL,
    "is_closed" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "showroom_working_hours_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "showroom_capacity" (
    "id" UUID NOT NULL,
    "showroom_branch_id" UUID NOT NULL,
    "slots_per_window" INTEGER NOT NULL DEFAULT 3,
    "bay_count" INTEGER NOT NULL DEFAULT 4,

    CONSTRAINT "showroom_capacity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sos_requests" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "rider_id" UUID NOT NULL,
    "vehicle_id" UUID NOT NULL,
    "area" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "pickup_location" geography(Point, 4326),
    "gps_accuracy_meters" INTEGER NOT NULL DEFAULT 15,
    "issue_summary" TEXT NOT NULL,
    "status" "SosStatus" NOT NULL DEFAULT 'SEARCHING',
    "current_garage_id" UUID,
    "attempt_number" INTEGER NOT NULL DEFAULT 0,
    "offer_expires_at" TIMESTAMP(3),
    "garage_distance_km" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "eta_minutes" INTEGER NOT NULL DEFAULT 0,
    "bike_sos_fee_inr" INTEGER NOT NULL DEFAULT 50,
    "garage_base_fee_inr" INTEGER NOT NULL DEFAULT 250,
    "extra_km_fee_inr" INTEGER NOT NULL DEFAULT 0,
    "total_garage_fee_inr" INTEGER NOT NULL DEFAULT 0,
    "bike_sos_fee_paid" BOOLEAN NOT NULL DEFAULT false,
    "idempotency_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sos_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sos_dispatch_attempts" (
    "id" UUID NOT NULL,
    "sos_request_id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "attempt_order" INTEGER NOT NULL,
    "distance_km" DOUBLE PRECISION NOT NULL,
    "status" "DispatchAttemptStatus" NOT NULL DEFAULT 'OFFERED',
    "offered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "responded_at" TIMESTAMP(3),
    "reason" TEXT,

    CONSTRAINT "sos_dispatch_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sos_dispatch_queue" (
    "id" UUID NOT NULL,
    "sos_request_id" UUID NOT NULL,
    "ordered_garage_ids" TEXT[],
    "current_index" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sos_dispatch_queue_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sos_status_history" (
    "id" UUID NOT NULL,
    "sos_request_id" UUID NOT NULL,
    "status" "SosStatus" NOT NULL,
    "label" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "actor_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sos_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sos_assignments" (
    "id" UUID NOT NULL,
    "sos_request_id" UUID NOT NULL,
    "garage_branch_id" UUID NOT NULL,
    "garage_mechanic_id" UUID,
    "accepted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "arrived_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),

    CONSTRAINT "sos_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mechanic_locations" (
    "id" UUID NOT NULL,
    "sos_assignment_id" UUID NOT NULL,
    "garage_mechanic_id" UUID NOT NULL,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "heading" DOUBLE PRECISION,
    "speed_kmph" DOUBLE PRECISION,
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mechanic_locations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sos_cancellations" (
    "id" UUID NOT NULL,
    "sos_request_id" UUID NOT NULL,
    "cancelled_by_role" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sos_cancellations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sos_refunds" (
    "id" UUID NOT NULL,
    "sos_request_id" UUID NOT NULL,
    "refund_id" UUID,
    "eligibility" TEXT NOT NULL,
    "amount_inr" INTEGER NOT NULL DEFAULT 50,
    "status" "RefundStatus" NOT NULL DEFAULT 'INITIATED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sos_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_capacity" (
    "id" UUID NOT NULL,
    "outlet_type" TEXT NOT NULL,
    "outlet_id" UUID NOT NULL,
    "slot_date" DATE NOT NULL,
    "slot_label" TEXT NOT NULL,
    "max_capacity" INTEGER NOT NULL,
    "booked_count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "booking_capacity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_slots" (
    "id" UUID NOT NULL,
    "capacity_id" UUID NOT NULL,
    "garage_branch_id" UUID,
    "showroom_branch_id" UUID,
    "slot_date" DATE NOT NULL,
    "slot_label" TEXT NOT NULL,

    CONSTRAINT "booking_slots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_bookings" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "rider_id" UUID,
    "vehicle_id" UUID,
    "garage_branch_id" UUID,
    "showroom_branch_id" UUID,
    "booking_slot_id" UUID,
    "supervisor_id" UUID,
    "service_type" TEXT NOT NULL,
    "problem_description" TEXT NOT NULL,
    "scheduled_date" DATE NOT NULL,
    "time_slot" TEXT NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'PENDING',
    "estimated_cost_inr" INTEGER NOT NULL DEFAULT 0,
    "is_walk_in" BOOLEAN NOT NULL DEFAULT false,
    "walk_in_rider_name" TEXT,
    "walk_in_vehicle_label" TEXT,
    "spares_requested" JSONB NOT NULL DEFAULT '[]',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "booking_status_history" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "status" "BookingStatus" NOT NULL,
    "note" TEXT,
    "actor_user_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "booking_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_jobs" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "status" "BookingStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "technician_notes" TEXT,
    "checklist" JSONB NOT NULL DEFAULT '[]',
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_job_items" (
    "id" UUID NOT NULL,
    "service_job_id" UUID NOT NULL,
    "item_type" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "qty" INTEGER NOT NULL DEFAULT 1,
    "unit_price_inr" INTEGER NOT NULL,
    "approved" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "service_job_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "job_assignments" (
    "id" UUID NOT NULL,
    "service_job_id" UUID NOT NULL,
    "garage_mechanic_id" UUID,
    "showroom_mechanic_id" UUID,
    "assigned_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "job_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "job_status_history" (
    "id" UUID NOT NULL,
    "service_job_id" UUID NOT NULL,
    "status" "BookingStatus" NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "job_status_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "customer_approvals" (
    "id" UUID NOT NULL,
    "service_job_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "cost_inr" INTEGER NOT NULL,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "responded_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "customer_approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_invoices" (
    "id" UUID NOT NULL,
    "booking_id" UUID NOT NULL,
    "invoice_code" TEXT NOT NULL,
    "subtotal_inr" INTEGER NOT NULL,
    "tax_inr" INTEGER NOT NULL DEFAULT 0,
    "total_inr" INTEGER NOT NULL,
    "pdf_r2_key" TEXT,
    "issued_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "service_invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_invoice_items" (
    "id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "qty" INTEGER NOT NULL DEFAULT 1,
    "unit_price_inr" INTEGER NOT NULL,
    "total_inr" INTEGER NOT NULL,

    CONSTRAINT "service_invoice_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "purpose" "PaymentPurpose" NOT NULL,
    "reference_id" TEXT NOT NULL,
    "amount_inr" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "razorpay_order_id" TEXT,
    "razorpay_payment_id" TEXT,
    "status" "PaymentStatus" NOT NULL DEFAULT 'CREATED',
    "idempotency_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_attempts" (
    "id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "gateway" TEXT NOT NULL DEFAULT 'RAZORPAY',
    "status" "PaymentStatus" NOT NULL,
    "error_code" TEXT,
    "error_desc" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_webhooks" (
    "id" UUID NOT NULL,
    "razorpay_event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_webhooks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "id" UUID NOT NULL,
    "payment_id" UUID,
    "code" TEXT NOT NULL,
    "rider_id" UUID NOT NULL,
    "amount_inr" INTEGER NOT NULL DEFAULT 50,
    "reason" TEXT NOT NULL,
    "status" "RefundStatus" NOT NULL DEFAULT 'INITIATED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refund_transactions" (
    "id" UUID NOT NULL,
    "refund_id" UUID NOT NULL,
    "razorpay_refund_id" TEXT,
    "status" "RefundStatus" NOT NULL,
    "amount_inr" INTEGER NOT NULL,
    "processed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refund_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_plans" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "owner_type" "SubscriptionOwnerType" NOT NULL,
    "cadence" "BillingCadence" NOT NULL,
    "price_inr" INTEGER NOT NULL,
    "is_launch" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "description" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "owner_type" "SubscriptionOwnerType" NOT NULL,
    "garage_branch_id" UUID,
    "showroom_branch_id" UUID,
    "extra_supervisor_id" UUID,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'PENDING_PAYMENT',
    "starts_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "renewal_date" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_transactions" (
    "id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "invoice_code" TEXT NOT NULL,
    "amount_inr" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "paid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_history" (
    "id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "previous_status" "SubscriptionStatus" NOT NULL,
    "next_status" "SubscriptionStatus" NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaints" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "rider_id" UUID NOT NULL,
    "garage_branch_id" UUID,
    "showroom_branch_id" UUID,
    "category" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "status" "ComplaintStatus" NOT NULL DEFAULT 'NEW',
    "free_rework_due" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "complaints_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaint_evidence" (
    "id" UUID NOT NULL,
    "complaint_id" UUID NOT NULL,
    "r2_object_key" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "complaint_evidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "complaint_resolutions" (
    "id" UUID NOT NULL,
    "complaint_id" UUID NOT NULL,
    "partner_response" TEXT,
    "admin_note" TEXT,
    "final_status" "ComplaintStatus" NOT NULL,
    "resolved_by_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "complaint_resolutions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ratings" (
    "id" UUID NOT NULL,
    "rider_id" UUID NOT NULL,
    "garage_branch_id" UUID,
    "showroom_branch_id" UUID,
    "source_type" TEXT NOT NULL,
    "source_id" UUID NOT NULL,
    "score" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ratings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reviews" (
    "id" UUID NOT NULL,
    "rating_id" UUID NOT NULL,
    "rider_id" UUID NOT NULL,
    "comment" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "target_role" "AuthRoleType" NOT NULL,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "is_read" BOOLEAN NOT NULL DEFAULT false,
    "delivery_status" TEXT NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_tickets" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "subject" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_messages" (
    "id" UUID NOT NULL,
    "ticket_id" UUID NOT NULL,
    "sender_role" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "marketplace_categories" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "marketplace_categories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "seller_profiles" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "seller_type" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "seller_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "marketplace_listings" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "seller_profile_id" UUID NOT NULL,
    "category_id" UUID NOT NULL,
    "condition" "ListingCondition" NOT NULL,
    "brand" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "kilometres" INTEGER NOT NULL DEFAULT 0,
    "owners" INTEGER NOT NULL DEFAULT 1,
    "price_inr" INTEGER NOT NULL,
    "area" TEXT NOT NULL,
    "reg_number_masked" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "contact_mode" TEXT NOT NULL DEFAULT 'CALL_ONLY',
    "status" "ListingModerationStatus" NOT NULL DEFAULT 'PENDING_REVIEW',
    "enquiries_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "marketplace_listings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "marketplace_listing_images" (
    "id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "r2_object_key" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "marketplace_listing_images_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "listing_moderation" (
    "id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "moderator_id" UUID,
    "status" "ListingModerationStatus" NOT NULL,
    "note" TEXT,
    "moderated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "listing_moderation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spare_parts" (
    "id" UUID NOT NULL,
    "seller_profile_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "brand" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "compatible_models" TEXT[],
    "price_inr" INTEGER NOT NULL,
    "stock_status" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "image_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spare_parts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spare_part_questions" (
    "id" UUID NOT NULL,
    "spare_part_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "question" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spare_part_questions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spare_part_answers" (
    "id" UUID NOT NULL,
    "question_id" UUID NOT NULL,
    "seller_name" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spare_part_answers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_configurations" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "updated_by" UUID,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "admin_configurations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "actor_user_id" UUID,
    "actor_name" TEXT NOT NULL,
    "actor_role" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "module" TEXT NOT NULL,
    "entity" TEXT NOT NULL,
    "previous_value" TEXT,
    "updated_value" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "system_settings" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "description" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "system_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "announcements" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "target_role" "AuthRoleType",
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "announcements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "report_snapshots" (
    "id" UUID NOT NULL,
    "report_type" TEXT NOT NULL,
    "period_start" TIMESTAMP(3) NOT NULL,
    "period_end" TIMESTAMP(3) NOT NULL,
    "metrics" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "users"("phone");

-- CreateIndex
CREATE INDEX "users_phone_is_active_idx" ON "users"("phone", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "user_profiles_user_id_key" ON "user_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "roles_code_key" ON "roles"("code");

-- CreateIndex
CREATE UNIQUE INDEX "permissions_code_key" ON "permissions"("code");

-- CreateIndex
CREATE UNIQUE INDEX "role_permissions_role_id_permission_id_key" ON "role_permissions"("role_id", "permission_id");

-- CreateIndex
CREATE INDEX "user_roles_user_id_idx" ON "user_roles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "user_roles_user_id_role_id_garage_branch_id_showroom_branch_key" ON "user_roles"("user_id", "role_id", "garage_branch_id", "showroom_branch_id");

-- CreateIndex
CREATE INDEX "sessions_user_id_revoked_at_idx" ON "sessions"("user_id", "revoked_at");

-- CreateIndex
CREATE UNIQUE INDEX "refresh_tokens_token_hash_key" ON "refresh_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "refresh_tokens_token_family_id_idx" ON "refresh_tokens"("token_family_id");

-- CreateIndex
CREATE INDEX "refresh_tokens_user_id_revoked_at_idx" ON "refresh_tokens"("user_id", "revoked_at");

-- CreateIndex
CREATE INDEX "otp_verifications_country_code_phone_created_at_idx" ON "otp_verifications"("country_code", "phone", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "device_tokens_token_key" ON "device_tokens"("token");

-- CreateIndex
CREATE INDEX "device_tokens_user_id_is_active_idx" ON "device_tokens"("user_id", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "rider_profiles_user_id_key" ON "rider_profiles"("user_id");

-- CreateIndex
CREATE INDEX "rider_addresses_rider_id_is_default_idx" ON "rider_addresses"("rider_id", "is_default");

-- CreateIndex
CREATE UNIQUE INDEX "vehicle_brands_name_key" ON "vehicle_brands"("name");

-- CreateIndex
CREATE UNIQUE INDEX "vehicle_models_brand_id_name_key" ON "vehicle_models"("brand_id", "name");

-- CreateIndex
CREATE INDEX "vehicles_rider_id_deleted_at_idx" ON "vehicles"("rider_id", "deleted_at");

-- CreateIndex
CREATE UNIQUE INDEX "maintenance_reminders_vehicle_id_rule_type_due_cycle_key_key" ON "maintenance_reminders"("vehicle_id", "rule_type", "due_cycle_key");

-- CreateIndex
CREATE INDEX "vehicle_service_history_vehicle_id_service_date_idx" ON "vehicle_service_history"("vehicle_id", "service_date");

-- CreateIndex
CREATE INDEX "garage_branches_sos_enabled_is_verified_temporary_pause_idx" ON "garage_branches"("sos_enabled", "is_verified", "temporary_pause");

-- CreateIndex
CREATE UNIQUE INDEX "garage_brand_compatibility_garage_branch_id_brand_id_key" ON "garage_brand_compatibility"("garage_branch_id", "brand_id");

-- CreateIndex
CREATE UNIQUE INDEX "garage_working_hours_garage_branch_id_day_of_week_key" ON "garage_working_hours"("garage_branch_id", "day_of_week");

-- CreateIndex
CREATE UNIQUE INDEX "garage_holidays_garage_branch_id_holiday_date_key" ON "garage_holidays"("garage_branch_id", "holiday_date");

-- CreateIndex
CREATE UNIQUE INDEX "garage_capacity_garage_branch_id_key" ON "garage_capacity"("garage_branch_id");

-- CreateIndex
CREATE INDEX "garage_mechanics_garage_branch_id_status_idx" ON "garage_mechanics"("garage_branch_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "mechanic_availability_garage_mechanic_id_day_of_week_key" ON "mechanic_availability"("garage_mechanic_id", "day_of_week");

-- CreateIndex
CREATE UNIQUE INDEX "mechanic_service_skills_garage_mechanic_id_skill_name_key" ON "mechanic_service_skills"("garage_mechanic_id", "skill_name");

-- CreateIndex
CREATE UNIQUE INDEX "showroom_managers_user_id_showroom_branch_id_key" ON "showroom_managers"("user_id", "showroom_branch_id");

-- CreateIndex
CREATE UNIQUE INDEX "showroom_supervisors_user_id_key" ON "showroom_supervisors"("user_id");

-- CreateIndex
CREATE INDEX "showroom_supervisors_showroom_branch_id_idx" ON "showroom_supervisors"("showroom_branch_id");

-- CreateIndex
CREATE INDEX "showroom_mechanics_showroom_branch_id_status_idx" ON "showroom_mechanics"("showroom_branch_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "showroom_working_hours_showroom_branch_id_day_of_week_key" ON "showroom_working_hours"("showroom_branch_id", "day_of_week");

-- CreateIndex
CREATE UNIQUE INDEX "showroom_capacity_showroom_branch_id_key" ON "showroom_capacity"("showroom_branch_id");

-- CreateIndex
CREATE UNIQUE INDEX "sos_requests_code_key" ON "sos_requests"("code");

-- CreateIndex
CREATE UNIQUE INDEX "sos_requests_idempotency_key_key" ON "sos_requests"("idempotency_key");

-- CreateIndex
CREATE INDEX "sos_requests_rider_id_status_idx" ON "sos_requests"("rider_id", "status");

-- CreateIndex
CREATE INDEX "sos_requests_current_garage_id_status_idx" ON "sos_requests"("current_garage_id", "status");

-- CreateIndex
CREATE INDEX "sos_dispatch_attempts_sos_request_id_status_idx" ON "sos_dispatch_attempts"("sos_request_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "sos_dispatch_attempts_sos_request_id_garage_branch_id_key" ON "sos_dispatch_attempts"("sos_request_id", "garage_branch_id");

-- CreateIndex
CREATE UNIQUE INDEX "sos_dispatch_queue_sos_request_id_key" ON "sos_dispatch_queue"("sos_request_id");

-- CreateIndex
CREATE INDEX "sos_status_history_sos_request_id_created_at_idx" ON "sos_status_history"("sos_request_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "sos_assignments_sos_request_id_key" ON "sos_assignments"("sos_request_id");

-- CreateIndex
CREATE INDEX "mechanic_locations_sos_assignment_id_recorded_at_idx" ON "mechanic_locations"("sos_assignment_id", "recorded_at");

-- CreateIndex
CREATE UNIQUE INDEX "sos_cancellations_sos_request_id_key" ON "sos_cancellations"("sos_request_id");

-- CreateIndex
CREATE UNIQUE INDEX "sos_refunds_sos_request_id_key" ON "sos_refunds"("sos_request_id");

-- CreateIndex
CREATE UNIQUE INDEX "sos_refunds_refund_id_key" ON "sos_refunds"("refund_id");

-- CreateIndex
CREATE UNIQUE INDEX "booking_capacity_outlet_id_slot_date_slot_label_key" ON "booking_capacity"("outlet_id", "slot_date", "slot_label");

-- CreateIndex
CREATE UNIQUE INDEX "service_bookings_code_key" ON "service_bookings"("code");

-- CreateIndex
CREATE INDEX "service_bookings_rider_id_status_idx" ON "service_bookings"("rider_id", "status");

-- CreateIndex
CREATE INDEX "service_bookings_garage_branch_id_scheduled_date_idx" ON "service_bookings"("garage_branch_id", "scheduled_date");

-- CreateIndex
CREATE INDEX "service_bookings_showroom_branch_id_scheduled_date_idx" ON "service_bookings"("showroom_branch_id", "scheduled_date");

-- CreateIndex
CREATE INDEX "booking_status_history_booking_id_created_at_idx" ON "booking_status_history"("booking_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "service_jobs_booking_id_key" ON "service_jobs"("booking_id");

-- CreateIndex
CREATE UNIQUE INDEX "service_invoices_booking_id_key" ON "service_invoices"("booking_id");

-- CreateIndex
CREATE UNIQUE INDEX "service_invoices_invoice_code_key" ON "service_invoices"("invoice_code");

-- CreateIndex
CREATE UNIQUE INDEX "payments_razorpay_order_id_key" ON "payments"("razorpay_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_razorpay_payment_id_key" ON "payments"("razorpay_payment_id");

-- CreateIndex
CREATE UNIQUE INDEX "payments_idempotency_key_key" ON "payments"("idempotency_key");

-- CreateIndex
CREATE INDEX "payments_user_id_purpose_status_idx" ON "payments"("user_id", "purpose", "status");

-- CreateIndex
CREATE UNIQUE INDEX "payment_webhooks_razorpay_event_id_key" ON "payment_webhooks"("razorpay_event_id");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_code_key" ON "refunds"("code");

-- CreateIndex
CREATE UNIQUE INDEX "refund_transactions_razorpay_refund_id_key" ON "refund_transactions"("razorpay_refund_id");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_plans_code_key" ON "subscription_plans"("code");

-- CreateIndex
CREATE INDEX "subscriptions_garage_branch_id_status_idx" ON "subscriptions"("garage_branch_id", "status");

-- CreateIndex
CREATE INDEX "subscriptions_showroom_branch_id_status_idx" ON "subscriptions"("showroom_branch_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_transactions_invoice_code_key" ON "subscription_transactions"("invoice_code");

-- CreateIndex
CREATE UNIQUE INDEX "complaints_code_key" ON "complaints"("code");

-- CreateIndex
CREATE INDEX "complaints_status_created_at_idx" ON "complaints"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "ratings_source_type_source_id_key" ON "ratings"("source_type", "source_id");

-- CreateIndex
CREATE UNIQUE INDEX "reviews_rating_id_key" ON "reviews"("rating_id");

-- CreateIndex
CREATE INDEX "notifications_user_id_is_read_created_at_idx" ON "notifications"("user_id", "is_read", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "support_tickets_code_key" ON "support_tickets"("code");

-- CreateIndex
CREATE UNIQUE INDEX "marketplace_categories_name_key" ON "marketplace_categories"("name");

-- CreateIndex
CREATE UNIQUE INDEX "seller_profiles_user_id_key" ON "seller_profiles"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "marketplace_listings_code_key" ON "marketplace_listings"("code");

-- CreateIndex
CREATE INDEX "marketplace_listings_status_condition_area_idx" ON "marketplace_listings"("status", "condition", "area");

-- CreateIndex
CREATE UNIQUE INDEX "listing_moderation_listing_id_key" ON "listing_moderation"("listing_id");

-- CreateIndex
CREATE INDEX "spare_parts_brand_category_idx" ON "spare_parts"("brand", "category");

-- CreateIndex
CREATE UNIQUE INDEX "admin_configurations_key_key" ON "admin_configurations"("key");

-- CreateIndex
CREATE INDEX "audit_logs_module_created_at_idx" ON "audit_logs"("module", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "system_settings_key_key" ON "system_settings"("key");

-- AddForeignKey
ALTER TABLE "user_profiles" ADD CONSTRAINT "user_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_permission_id_fkey" FOREIGN KEY ("permission_id") REFERENCES "permissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_fkey" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "otp_verifications" ADD CONSTRAINT "otp_verifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_tokens" ADD CONSTRAINT "device_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rider_profiles" ADD CONSTRAINT "rider_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rider_addresses" ADD CONSTRAINT "rider_addresses_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "rider_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_models" ADD CONSTRAINT "vehicle_models_brand_id_fkey" FOREIGN KEY ("brand_id") REFERENCES "vehicle_brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "rider_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_brand_id_fkey" FOREIGN KEY ("brand_id") REFERENCES "vehicle_brands"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicles" ADD CONSTRAINT "vehicles_model_id_fkey" FOREIGN KEY ("model_id") REFERENCES "vehicle_models"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_documents" ADD CONSTRAINT "vehicle_documents_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "maintenance_reminders" ADD CONSTRAINT "maintenance_reminders_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vehicle_service_history" ADD CONSTRAINT "vehicle_service_history_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garages" ADD CONSTRAINT "garages_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_branches" ADD CONSTRAINT "garage_branches_garage_id_fkey" FOREIGN KEY ("garage_id") REFERENCES "garages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_documents" ADD CONSTRAINT "garage_documents_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_services" ADD CONSTRAINT "garage_services_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_brand_compatibility" ADD CONSTRAINT "garage_brand_compatibility_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_brand_compatibility" ADD CONSTRAINT "garage_brand_compatibility_brand_id_fkey" FOREIGN KEY ("brand_id") REFERENCES "vehicle_brands"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_working_hours" ADD CONSTRAINT "garage_working_hours_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_holidays" ADD CONSTRAINT "garage_holidays_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_capacity" ADD CONSTRAINT "garage_capacity_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "garage_mechanics" ADD CONSTRAINT "garage_mechanics_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mechanic_availability" ADD CONSTRAINT "mechanic_availability_garage_mechanic_id_fkey" FOREIGN KEY ("garage_mechanic_id") REFERENCES "garage_mechanics"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mechanic_service_skills" ADD CONSTRAINT "mechanic_service_skills_garage_mechanic_id_fkey" FOREIGN KEY ("garage_mechanic_id") REFERENCES "garage_mechanics"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showrooms" ADD CONSTRAINT "showrooms_brand_id_fkey" FOREIGN KEY ("brand_id") REFERENCES "vehicle_brands"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_branches" ADD CONSTRAINT "showroom_branches_showroom_id_fkey" FOREIGN KEY ("showroom_id") REFERENCES "showrooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_managers" ADD CONSTRAINT "showroom_managers_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_managers" ADD CONSTRAINT "showroom_managers_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_supervisors" ADD CONSTRAINT "showroom_supervisors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_supervisors" ADD CONSTRAINT "showroom_supervisors_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_mechanics" ADD CONSTRAINT "showroom_mechanics_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_services" ADD CONSTRAINT "showroom_services_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_working_hours" ADD CONSTRAINT "showroom_working_hours_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "showroom_capacity" ADD CONSTRAINT "showroom_capacity_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_requests" ADD CONSTRAINT "sos_requests_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "rider_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_requests" ADD CONSTRAINT "sos_requests_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_requests" ADD CONSTRAINT "sos_requests_current_garage_id_fkey" FOREIGN KEY ("current_garage_id") REFERENCES "garage_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_dispatch_attempts" ADD CONSTRAINT "sos_dispatch_attempts_sos_request_id_fkey" FOREIGN KEY ("sos_request_id") REFERENCES "sos_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_dispatch_attempts" ADD CONSTRAINT "sos_dispatch_attempts_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_dispatch_queue" ADD CONSTRAINT "sos_dispatch_queue_sos_request_id_fkey" FOREIGN KEY ("sos_request_id") REFERENCES "sos_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_status_history" ADD CONSTRAINT "sos_status_history_sos_request_id_fkey" FOREIGN KEY ("sos_request_id") REFERENCES "sos_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_assignments" ADD CONSTRAINT "sos_assignments_sos_request_id_fkey" FOREIGN KEY ("sos_request_id") REFERENCES "sos_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_assignments" ADD CONSTRAINT "sos_assignments_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_assignments" ADD CONSTRAINT "sos_assignments_garage_mechanic_id_fkey" FOREIGN KEY ("garage_mechanic_id") REFERENCES "garage_mechanics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mechanic_locations" ADD CONSTRAINT "mechanic_locations_sos_assignment_id_fkey" FOREIGN KEY ("sos_assignment_id") REFERENCES "sos_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mechanic_locations" ADD CONSTRAINT "mechanic_locations_garage_mechanic_id_fkey" FOREIGN KEY ("garage_mechanic_id") REFERENCES "garage_mechanics"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_cancellations" ADD CONSTRAINT "sos_cancellations_sos_request_id_fkey" FOREIGN KEY ("sos_request_id") REFERENCES "sos_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_refunds" ADD CONSTRAINT "sos_refunds_sos_request_id_fkey" FOREIGN KEY ("sos_request_id") REFERENCES "sos_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sos_refunds" ADD CONSTRAINT "sos_refunds_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "refunds"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_slots" ADD CONSTRAINT "booking_slots_capacity_id_fkey" FOREIGN KEY ("capacity_id") REFERENCES "booking_capacity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_slots" ADD CONSTRAINT "booking_slots_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_slots" ADD CONSTRAINT "booking_slots_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_bookings" ADD CONSTRAINT "service_bookings_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "rider_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_bookings" ADD CONSTRAINT "service_bookings_vehicle_id_fkey" FOREIGN KEY ("vehicle_id") REFERENCES "vehicles"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_bookings" ADD CONSTRAINT "service_bookings_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_bookings" ADD CONSTRAINT "service_bookings_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_bookings" ADD CONSTRAINT "service_bookings_booking_slot_id_fkey" FOREIGN KEY ("booking_slot_id") REFERENCES "booking_slots"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_bookings" ADD CONSTRAINT "service_bookings_supervisor_id_fkey" FOREIGN KEY ("supervisor_id") REFERENCES "showroom_supervisors"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_status_history" ADD CONSTRAINT "booking_status_history_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_jobs" ADD CONSTRAINT "service_jobs_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_job_items" ADD CONSTRAINT "service_job_items_service_job_id_fkey" FOREIGN KEY ("service_job_id") REFERENCES "service_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_assignments" ADD CONSTRAINT "job_assignments_service_job_id_fkey" FOREIGN KEY ("service_job_id") REFERENCES "service_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_assignments" ADD CONSTRAINT "job_assignments_garage_mechanic_id_fkey" FOREIGN KEY ("garage_mechanic_id") REFERENCES "garage_mechanics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_assignments" ADD CONSTRAINT "job_assignments_showroom_mechanic_id_fkey" FOREIGN KEY ("showroom_mechanic_id") REFERENCES "showroom_mechanics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "job_status_history" ADD CONSTRAINT "job_status_history_service_job_id_fkey" FOREIGN KEY ("service_job_id") REFERENCES "service_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "customer_approvals" ADD CONSTRAINT "customer_approvals_service_job_id_fkey" FOREIGN KEY ("service_job_id") REFERENCES "service_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_invoices" ADD CONSTRAINT "service_invoices_booking_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "service_invoice_items" ADD CONSTRAINT "service_invoice_items_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "service_invoices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refund_transactions" ADD CONSTRAINT "refund_transactions_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "refunds"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "subscription_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_extra_supervisor_id_fkey" FOREIGN KEY ("extra_supervisor_id") REFERENCES "showroom_supervisors"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_transactions" ADD CONSTRAINT "subscription_transactions_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscription_history" ADD CONSTRAINT "subscription_history_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "rider_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaints" ADD CONSTRAINT "complaints_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_evidence" ADD CONSTRAINT "complaint_evidence_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "complaint_resolutions" ADD CONSTRAINT "complaint_resolutions_complaint_id_fkey" FOREIGN KEY ("complaint_id") REFERENCES "complaints"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ratings" ADD CONSTRAINT "ratings_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "rider_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ratings" ADD CONSTRAINT "ratings_garage_branch_id_fkey" FOREIGN KEY ("garage_branch_id") REFERENCES "garage_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ratings" ADD CONSTRAINT "ratings_showroom_branch_id_fkey" FOREIGN KEY ("showroom_branch_id") REFERENCES "showroom_branches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_rating_id_fkey" FOREIGN KEY ("rating_id") REFERENCES "ratings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_rider_id_fkey" FOREIGN KEY ("rider_id") REFERENCES "rider_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_ticket_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "seller_profiles" ADD CONSTRAINT "seller_profiles_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketplace_listings" ADD CONSTRAINT "marketplace_listings_seller_profile_id_fkey" FOREIGN KEY ("seller_profile_id") REFERENCES "seller_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketplace_listings" ADD CONSTRAINT "marketplace_listings_category_id_fkey" FOREIGN KEY ("category_id") REFERENCES "marketplace_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketplace_listing_images" ADD CONSTRAINT "marketplace_listing_images_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "marketplace_listings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "listing_moderation" ADD CONSTRAINT "listing_moderation_listing_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "marketplace_listings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spare_parts" ADD CONSTRAINT "spare_parts_seller_profile_id_fkey" FOREIGN KEY ("seller_profile_id") REFERENCES "seller_profiles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spare_part_questions" ADD CONSTRAINT "spare_part_questions_spare_part_id_fkey" FOREIGN KEY ("spare_part_id") REFERENCES "spare_parts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spare_part_answers" ADD CONSTRAINT "spare_part_answers_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "spare_part_questions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
