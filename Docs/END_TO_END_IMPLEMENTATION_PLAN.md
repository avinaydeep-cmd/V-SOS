# Bike SOS End-to-End Implementation Plan

## Goal

Make production functionality genuinely end-to-end: screens display persisted server data, user actions call the correct API, the backend validates and persists those actions, and the UI reflects the server's result. Keep demo behavior separate from production behavior.

## Scope and working assumptions

- Frontend: `Bike-frontend/frontend` (React, TypeScript, Vite, Capacitor).
- Backend: `Bike-Backend/backend` (Express, TypeScript, Prisma, PostgreSQL/PostGIS).
- Do not treat the older `Bike-SOS Full Stack` copy as the active app unless we verify that deployment uses it.
- The root worktree currently has many unrelated modifications/deletions and untracked files. Before implementation, inspect and preserve them; do not clean, reset, or overwrite them.
- Keep static presentation content (labels, icons, illustrations) in the frontend. Move mutable operational/business data (availability, pricing, slots, counts, service/catalog records, status) to backend APIs where it is intended to be live.
- Do not put credentials in source control. Real provider testing depends on configured development credentials and services.

## Current status

**Progress estimate:** The earlier estimate of 65% code-level completion and 30% release readiness was provisional, not a workflow-by-workflow measurement. The latest audit found enabled production controls that are no-ops and authorization/workflow gaps, so those percentages should not be treated as a reliable completion measure until the core flows below are closed and retested. Release readiness is still blocked by unverified deployed migrations, provider/device testing, and complete role-to-role smoke tests.

**Latest verification:** backend: all 73 tests passed, TypeScript check and build passed. Frontend: TypeScript check and production build passed. Prisma schema validation passed. The frontend build still reports the existing large JavaScript chunk. Razorpay test-mode credentials successfully created a ₹1 order, but it was not captured; no full production-database end-to-end run has been performed.

### Completed and verified in code

- Production and sandbox modes are separated; production state is hydrated from API responses.
- Marketplace/spare response mapping was improved, and listing submission uses the backend category contract.
- Partner branch hydration was added for garage/showroom/supervisor views; rider profile, vehicle history, addresses, and support messages use their supported APIs.
- Public outlet discovery returns configured hours and server-computed open/closed state. Availability uses configured weekly hours, garage holidays/pauses, slot interval, selected service duration, and database capacity.
- Rider booking creation waits for the server response; the backend validates the active service and slot and supplies the configured price.
- Garage and showroom owners can save weekly hours/slot interval and create, edit, deactivate, or reactivate branch services through branch-scoped APIs.
- Garage and showroom booking capacity now saves to the existing capacity records. Garage and showroom mechanic create/update actions now use branch-scoped APIs and refresh from server state.
- Manager supervisor activation, Admin call-only settings, and garage temporary pause now persist to their existing backend fields. Inactive supervisors are omitted from newly issued role/branch claims and cannot be assigned to new showroom bookings.
- SOS uses a backend quote and Razorpay Checkout. The backend checks the user, payment purpose, order, amount, currency, and provider-captured status before dispatch. The exact paid amount is used for eligible refund records.
- Subscription plans and prices are loaded from the plans API. Garage, showroom base-plan, and extra-supervisor purchases use server-priced Razorpay orders; the backend enforces role/branch/seat ownership and stores the exact plan code on each payment. Captured payments activate/renew the corresponding subscription and create a payment-linked invoice; same-plan renewals extend the current term. Partner and Admin invoice/pricing views use hydrated server records. Subscriptions renew manually; this does not implement Razorpay recurring mandates.
- Spare inventory and stock holds are now branch-owned backend records. Partners can create inventory, change price/quantity, activate/deactivate listings, and confirm/decline/fulfil rider requests. Rider checkout uses server prices, an idempotency key, per-branch orders, atomic stock holds, and releases reserved stock on decline. Rider and partner screens render server-backed catalog/request data. Migration `0005_spare_inventory_and_holds` is new and remains unapplied pending deployment.
- Marketplace sellers can view their listings and enquiry requests, accept/close enquiries, upload listing images using owned R2 keys, and receive Admin moderation feedback. Buyers create persisted callback/test-ride enquiries; duplicate open requests reuse the existing enquiry. Migration `0006_marketplace_enquiries` is new and remains unapplied pending deployment.
- Admin SOS charts and dashboard counts use persisted SOS aggregates; demand zones count requests by area over 30 days. The Admin rider directory is searchable and paginated from rider profiles and registered vehicles. Rider broadcasts create persisted role-targeted in-app notifications and an announcement record; the UI reports success only after the API confirms recipient count.
- Booking workflow gaps found in the latest audit have been closed in code: mechanic assignment is branch-scoped and updates mechanic workload state; spare responses persist and an "in stock" claim must match active branch inventory/pricing; completed-booking ratings persist and rehydrate; booking status changes enforce branch/supervisor ownership and a workshop transition graph; status history is recorded; approved additional work is added to the job and booking estimate; walk-ins use the branch service catalog and server price, validate showroom scope, and can assign an available mechanic atomically.
- Completed service history now uses the vehicle's persisted odometer instead of a hard-coded zero. The garage flow includes inspection, repair, quality-check, ready, and handover steps; the backend prevents skipping to completion. The manager chart now groups actual current-month bookings rather than adding sample counts. Spare responses no longer invent an ETA; the rider sees "ETA pending" until a real date is supplied.
- Rider vehicle maintenance interval edits now validate their allowed ranges and replace pending persisted reminder schedules using the vehicle's last-service date/odometer. Previously sent or acknowledged reminder records are preserved.
- An hourly backend reminder scanner now claims due date- or odometer-based reminders atomically, persists rider inbox notifications, and sends FCM only when push is enabled. Completed linked-vehicle bookings reset the service date/odometer baseline and schedule the next intervals. Automated tests cover due/not-due cases, push opt-out, duplicate claims, and service completion; live database and Firebase delivery remain unverified.
- Focused backend tests cover these API slices. These are not a substitute for live provider or full browser/device tests.

### Functionality and remaining gaps by area

| Area | Implemented | Still pending |
|---|---|---|
| Rider account | Sign-in/role routing, profile/address persistence, vehicles and service history, support ticket/message APIs, and scheduled in-app maintenance reminders with opted-in FCM dispatch. | Test fresh-account and expired-session flows against the deployed database; verify reminder delivery with a configured Firebase project/device token and close any remaining UI/API field mismatches. |
| SOS | Server quote, secure web checkout, captured-payment verification, payment-gated dispatch, idempotency, and refund records linked to the paid fee. The production UI no longer offers the unsupported retry action; it explains that a new SOS needs a new quote/payment. | Complete a captured Razorpay test transaction and Android checkout test. Dashboard webhook setup/delivery cannot be verified because the user does not have Razorpay Admin access; it remains an external release blocker. Gateway refunds are queued for admin processing rather than automatically issued. |
| Service booking | Active outlet services/prices, hours/open status, date-specific slots, duration/capacity validation, persisted booking creation, persisted per-slot capacity settings, active-supervisor assignment, branch-scoped mechanic assignment, branch-inventory-backed spare responses, rider-owned completed-booking ratings, additional-work price capture, walk-in catalog pricing, vehicle ownership checks, valid booking transitions/history, and post-completion service-interval reset. | Exercise all of these flows against the deployed database. Add a real intake inspection/odometer/condition checklist, itemized and revisioned estimates, parts procurement/consumption, explicit QC checklist evidence, delivery acknowledgement, and deployed end-to-end coverage. |
| Garage/showroom operations | Owned-branch hydration, weekly schedule/interval, service-catalog CRUD, SOS offer/status APIs, mechanic create/update, capacity settings, persisted supervisor activation, call-only mode, temporary garage pause, server-priced subscription checkout, manual renewal, and API-backed invoices. | Confirm payment migration state in the deployed database; apply migration `0005_spare_inventory_and_holds`; complete live Razorpay test transactions and role-based smoke tests. Previously issued access tokens may remain valid until expiry (default 15 minutes); immediate role-session revocation remains a hardening item. |
| Marketplace and spare parts | Branch-owned inventory, server-priced holds, idempotency, stock release, rider/partner workflows, persisted seller enquiries, R2 listing images, and moderation feedback are API-backed. | Apply migrations `0005_spare_inventory_and_holds` and `0006_marketplace_enquiries`; smoke-test the complete flows against the deployed API and configured storage. |
| Admin and reporting | Database-backed SOS KPIs/trends/demand zones, paginated rider directory, persisted ADMIN-account listing and rider announcements/notifications, and existing partner, complaint, refund, marketplace, audit, and subscription workflows. Manager service-category chart now groups current-month bookings returned by the API without fabricated counts. | Implement permission-level Admin RBAC and complete paginated invoice/report history; replace the client-side chart aggregation with a date-filtered reporting endpoint when report scale/accuracy requires it; verify announcement delivery/realtime and Admin workflows against the deployed API. |
| Realtime and providers | API routes and integration clients exist for some socket, maps, push, upload, OTP, and AI workflows. | Verify socket authorization/room scoping and reconnect behavior; test OTP/SMS, maps, push, AI, storage uploads, and Razorpay with configured providers; define native Android payment behavior. |
| Production readiness | Backend validation, branch scoping, idempotency, tests, and build checks exist for completed slices. | Run role-by-role web and Android end-to-end tests, offline/retry/permission-denied/duplicate-submit cases, security/RBAC checks, migration verification, and deployment configuration checks. Do not mark an enabled control complete until production mode sends a request, verifies ownership, persists the change, and refreshes from the API. |

### Static data: what is acceptable and what is not

- Static labels, icons, illustrations, translations, and demo-only seed records are acceptable.
- Production prices, outlet hours/status, service catalog, available booking slots/capacity, booking/payment/refund state, staff, inventory, and dashboard metrics must come from the backend or be clearly labeled as estimates.
- Admin dashboard KPIs, SOS trends, area demand, rider directory, and Admin-account list now come from persisted API data. Remaining work includes fine-grained Admin permissions and a wider audit for sample rows in production views. Spare catalog prices and stock now come from the API in production; demo mode still intentionally uses local seed data. Demo seed data must never be shown as production business data.
- The Manager "Service Categories & Monthly Volume" chart now uses actual branch bookings and displays an empty state when this month has no records. It is still a client-side aggregation of the loaded booking list, not a paginated, server-filtered reporting API.
- The supervisor walk-in flow now selects an active showroom service and available mechanic from hydrated branch data; the backend verifies the branch, service, and mechanic and uses the configured service price, ignoring client-supplied price. Walk-in jobs still have a free-text vehicle label rather than a registered owner/vehicle profile, so they cannot yet create a durable vehicle-linked service history.
- Spare-response UI no longer invents expected dates/lead times. It shows an ETA only when a real date is saved; otherwise it says the ETA is pending. "In stock" and its displayed price are checked against active branch inventory.
- Vehicle maintenance reminder intervals are sent by the frontend and now regenerate pending backend reminder records. Verify when/how those records are delivered to riders; no deployed reminder notification run has been confirmed.
- User preferences such as theme/language may remain device-local; operational records and purchasable inventory may not.

### Automotive service lifecycle audit

The target is a traceable workshop job, not just a booking status card. Validate this lifecycle across rider, supervisor, mechanic, manager, and garage roles:

1. **Vehicle and intake:** registered vehicle identity (registration/VIN where collected), current odometer, rider complaint, arrival/appointment time, and an intake condition record with photos/consent. Current booking captures a vehicle link or walk-in text label and a problem description; robust check-in inspection, odometer capture, and condition evidence are still missing.
2. **Diagnosis and estimate:** technician records findings, labor/parts lines, taxes/fees, and a versioned estimate. Rider explicitly approves/rejects each additional-work request before work proceeds. Additional-work approval is now stored as a job item and included in the booking's estimated total; itemized base-estimate lines, revisions, tax treatment, and a full estimate audit trail remain.
3. **Parts:** branch-specific availability/price, reservation or procurement, expected delivery date, installation/consumption against the job, and stock reconciliation. Partner spare replies now persist; "in stock" is tied to active branch inventory and its price. Procurement/consumption and booking-linked stock holds are not yet integrated with the repair job.
4. **Assignment and repair:** active branch mechanic(s), assignment changes, repair notes, task/checklist completion, and status history. Booking mechanic assignment now persists; available workload counts/status are maintained, and notes/status history are saved. Multi-technician assignment and structured repair tasks/checklists remain.
5. **Quality control and handover:** a separate QC checklist, rework outcome, customer-ready notification, final odometer, completion acknowledgement, and delivery timestamp. Status transitions now require inspection/repair, QC, ready, and completion in sequence; a recorded QC checklist/sign-off and rider handover acknowledgement remain.
6. **Invoice, payment, and records:** itemized, immutable invoice with the actual authorized work/parts, tax configuration, payment method/reference/status or explicit offline-paid reconciliation, and service-history entry linked to the invoice and odometer. Completion uses the configured base service price plus approved extra work, and linked-vehicle history uses its stored odometer; invoice lines/tax are still simple, and outlet-direct payment is not reconciled by the platform. Walk-ins need a registered customer/vehicle link for full service history.
7. **Aftercare:** rider rating/review, complaint/free-rework workflow, warranty/parts guarantee, and service reminders based on completed work and model/service intervals. Booking rating now persists and rehydrates; due reminders create rider inbox notifications, opted-in push is dispatched, and linked-vehicle completion resets the service baseline. Verify live Firebase delivery and odometer capture; warranty remains missing.
8. **Operational oversight:** truthful branch reports, productivity/quality measures, aging parts/jobs, cancellations, rework, and audit trails. Remove fabricated report values and distinguish live records from estimates.

For each step, the exit criterion is the same: API-backed source data, server-side ownership and validation, persisted/auditable mutations, a useful failure state, refresh-safe UI, and a focused regression test. The checklist is a gap inventory, not a claim that every optional automotive feature must be built before core booking flows work.

### Priority order to finish

1. **Verify the completed core slices against the deployed database:** test rider booking, supervisor assignment, mechanic workload changes, branch spare responses, extra-work approval/price update, QC-gated completion, invoice/history, rating, and walk-in creation through actual role sessions.
2. **Complete automotive job records:** add structured intake/odometer/condition evidence, itemized/revisioned estimate and approval history, parts procurement/consumption/stock reconciliation, QC sign-off/rework, invoice/payment reconciliation, registered walk-in customer/vehicle linking, warranty, and service reminders in a staged order based on confirmed product requirements.
3. **Verify remaining dynamic data:** verify hourly reminder scanning and FCM delivery in a deployed environment, including opt-out/no-token/failure cases; add server-side date-filtered reports/pagination; audit all production views for seeded/fallback operational data.
4. **Deploy and verify migrations:** apply `0005_spare_inventory_and_holds` and `0006_marketplace_enquiries` (payment plan migration `0004` was added earlier); verify inventory, marketplace-enquiry, and payment tables/constraints against the deployed PostgreSQL database.
5. **Provider verification:** test a captured Razorpay payment and web/Android checkout. Dashboard webhook configuration and delivery cannot be completed without Razorpay Admin access; keep that as an explicit external blocker and do not claim it is verified.
6. **Marketplace and Admin completeness:** smoke-test inventory/enquiries/media/moderation; implement permission-level Admin RBAC and paginated invoice/report APIs; verify persisted broadcasts, auditability, and Admin metrics against deployed data.
7. **Release hardening:** test all role flows against the deployed database/providers, verify migrations, permissions, realtime, offline/retry and Android permissions, then document deployment configuration.

Do not count a feature as complete merely because a screen or API exists: the user action must persist, the UI must reflect the authoritative response, authorization and failure cases must be tested, and the flow must pass an end-to-end smoke test.

## Phases

### 0. Confirm baseline and active deployment

**Frontend**
- Verify the actual frontend entry point, API base URL configuration, demo-mode selection, and role routing.
- Record current lint/build results before changing code.

**Backend**
- Verify the matching API server, database setup/migrations, sandbox-mode rules, and current test/build results.
- Confirm which frontend/backend copies are deployed and how they are configured to communicate.

**Exit check:** We agree on the active code paths and know which existing failures predate implementation.

### 1. Establish API contracts and reliable state handling

**Frontend**
- Compare API responses and request bodies with frontend domain types; add explicit response-to-view-model mapping rather than unchecked casts.
- Standardize loading, empty, error, retry, and success states. Show success only after the server confirms the operation.
- Keep business state from production APIs; keep device preferences and other explicitly client-only state local.

**Backend**
- Treat request schemas, authorization, and response DTOs as the contract; update the OpenAPI documentation where contracts change.
- Ensure role and ownership checks are applied consistently to reads and mutations.

**Exit check:** Contract tests or focused tests cover the important DTOs and invalid/unauthorized requests.

### 2. Complete authentication, profile, and role-specific hydration

**Frontend**
- Load the signed-in user's profile and role-specific data after session restoration.
- Hydrate garage/showroom branches and their mechanics/supervisors instead of relying on public discovery for partner self-management.
- Load rider vehicles, addresses, service history, and other account data through their respective APIs.
- Load admin overview, relevant queues, and audit/report data from admin APIs where supported.

**Backend**
- Confirm each required self-service and admin endpoint returns data for the authenticated role and tenant/branch.
- Add or complete endpoints only where the frontend has a defined product requirement and the API is missing.

**Exit check:** Fresh sign-in and refresh show the same persisted account and role data; pending/unverified partners can access their own registration state.

### 3. Complete core rider-to-service workflows

**SOS and location**
- Request a server quote before confirming SOS; connect the selected payment method to order creation and verification where payment is required.
- Use device GPS coordinates when permission is granted; make manual location selection and permission-denied behavior explicit.
- Reflect server-authoritative SOS status updates, including terminal history and refund outcomes.
- Verify dispatch, cancellation, and payment/refund behavior with backend tests.

**Progress:** GPS coordinates are persisted through the rider address API and used for SOS. The SOS screen displays the backend fee quote and now opens Razorpay Checkout; dispatch starts only after the backend verifies the captured payment against the stored order, rider, purpose, and SOS idempotency key. Eligible no-garage and unable-to-service outcomes create refund records linked to the captured payment for the exact paid amount; an admin still has to process the gateway refund. The frontend and backend flows are implemented and covered by tests, but live provider verification still requires configured Razorpay keys and a test-mode transaction.

**Bookings and service history**
- Load available service types, dates, slots, capacity, and prices from APIs.
- Create bookings from validated server selections and render the returned booking ID/status.
- Wire status changes, extra-work approval, ratings, and completed-job history to APIs.

**Progress:** Active outlet services, service prices/durations, slot choices, and per-date capacity are API-backed. The backend sets the booked service price instead of trusting the client. Public discovery returns configured outlet hours and server-computed open/closed status, which rider outlet cards display. Garage and showroom partners can configure all seven weekly hours and the interval between appointment starts; availability slots are generated from those saved hours/intervals and the selected service duration, and booking creation repeats validation using the database service record. Garage and showroom owners can manage branch services through authenticated, branch-scoped APIs; inactive services remain available in management views for reactivation and are excluded from public discovery and booking. Spare-part names are generic prompts with prices confirmed by the outlet.

**Profile and support**
- Persist editable profile fields and addresses through the correct endpoints.
- Connect support replies to ticket-message APIs and refresh the conversation from server state.

**Progress:** Supported profile/address fields and support ticket messages are API-backed and server-hydrated.

**Exit check:** A rider can complete SOS and booking flows against persistent backend data, and changes survive refresh/re-login.

### 4. Complete marketplace, spares, and partner operations

**Frontend**
- Normalize listing/spare DTOs, categories, moderation statuses, seller details, image URLs, and currency fields.
- Wire listing creation, moderation state, enquiries, spares requests, and cart/checkout behavior to supported APIs.
- Replace fixed operational values with API data or label them clearly as estimates/placeholders.
- Persist garage/showroom availability, mechanic/team actions, assignment, and branch settings through APIs.

**Backend**
- Validate listing categories/status transitions and partner/team permissions.
- Confirm marketplace and spares records include the fields the UI needs, or expose explicit DTOs for them.
- Ensure booking, assignment, and additional-work transitions are persisted and auditable.

**Exit check:** Rider and partner workflows show persisted data, and invalid category/status/ownership actions are rejected clearly.

### 5. Complete admin and operational workflows

**Frontend**
- Hydrate admin dashboards, SOS/refund queues, partner verification, complaints, marketplace moderation, staff, broadcasts, and audit/report pages from API responses.
- Remove fabricated dashboard metrics and sample customer rows from production views.
- Keep admin actions disabled or clearly marked when their backend workflow is not implemented.

**Backend**
- Verify admin endpoints enforce admin-only access, record state changes, and return current queue/overview data.
- Add missing audit/history behavior for important administrative mutations.

**Exit check:** Admin metrics reconcile with backend data, and each enabled action is persisted and auditable.

### 6. Realtime, uploads, and external services

- Verify Socket.IO events are authenticated, scoped to the correct user/branch, and used to refresh relevant server state.
- Complete upload presigning and file lifecycle handling for photos/documents where the product uses them.
- Validate OTP/SMS, Razorpay, push, maps/geolocation, email, and AI integrations in provider-enabled development environments.
- Document required environment variables and safe local setup; never commit secrets.

**Exit check:** Each integration has a testable success and failure path; missing credentials produce an explicit unavailable/configuration state, not fake success.

### 7. Production hardening and release verification

- Remove or isolate demo seed data and fallback behavior so it cannot appear as production business data.
- Verify role-based access, tenant/branch isolation, input validation, rate limits, and payment idempotency.
- Run frontend type-check/build and backend type-check/tests/build after each coherent change set.
- Add focused tests for the changed workflow; run end-to-end smoke tests for rider, garage, manager, supervisor, and admin roles.
- Verify web and Android behavior, including permission-denied, offline, retry, and expired-session cases.
- Update setup/API documentation for any changed configuration or workflow.

**Definition of done:** A role-based user can perform each enabled workflow in the UI, the backend authorizes and persists it, the UI renders the returned state, and automated checks cover its critical success and failure paths. Unsupported features are clearly identified rather than presented as completed.

## Recommended implementation order

1. Baseline and active deployment confirmation.
2. API contract mapping and production/demo separation.
3. Authentication/profile plus role-specific hydration.
4. SOS/payment/location and booking/slot flows.
5. Marketplace/spares and partner/team operations.
6. Admin data and mutations.
7. Realtime/provider integrations, then full hardening and release checks.

Each phase should be reviewed before proceeding to the next, with changes kept focused and existing worktree changes preserved.
