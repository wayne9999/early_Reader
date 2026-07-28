# ReadNest Parent Growth and Architecture Hardening Design

**Status:** Approved direction, written design pending owner review

**Date:** 2026-07-28

## 1. Objective

Prepare ReadNest to acquire and convert paying parents without rebuilding the
product behind a separate backend API. Preserve React, Firebase Auth,
Firestore, Firebase Functions, Stripe, the development/production split, and
all working learning activities.

The program has two coordinated outcomes:

1. reduce the architectural risks that make rapid live iteration unsafe; and
2. establish a privacy-conscious parent acquisition system using HubSpot Free.

The first commercial audience is parents and caregivers purchasing Family
Plus. Teachers remain an important trust, support, and organic partnership
channel, but paid acquisition will not initially optimize for Teacher Pro.

## 2. Governing Principles

This design applies the following WayneOS principles:

- use a modular monolith until measured scale or ownership pressure justifies
  distribution;
- make authorization decisions at server boundaries;
- fail fast on invalid production configuration;
- keep vendor integrations behind small provider-neutral interfaces;
- never treat cache, analytics, CRM, or search indexes as authoritative product
  state;
- expose safe errors with correlation identifiers and keep diagnostic detail in
  protected logs;
- make externally visible actions auditable and idempotent;
- require test and deployment evidence before declaring a phase complete;
- keep rollbacks deterministic; and
- do not introduce speculative infrastructure.

## 3. Scope

### 3.1 Included

- Split the Firebase Functions entry point into bounded modules while retaining
  the same deployed function names and regions.
- Remove commented legacy backend implementations.
- Make demo and local fallback behavior impossible in production.
- Move privileged roles and capabilities toward signed Firebase custom claims
  without changing the existing account experience.
- Add data schema versions, retention classifications, migration conventions,
  backup guidance, recovery objectives, and deletion mappings.
- Replace source-text-only security confidence with Firebase Emulator behavior
  tests where practical.
- Consolidate overlapping deployment workflows while retaining:
  - GitHub Pages for development;
  - Firebase Hosting for production;
  - separate Firebase projects and Stripe modes; and
  - the production approval gate.
- Add a consented adult parent-interest form and a protected Firebase Function
  adapter for HubSpot.
- Add privacy-conscious acquisition and conversion events.
- Add parent-focused campaign landing content and a launch measurement
  dashboard specification.
- Update architecture, operations, environment, and project-memory documents.

### 3.2 Excluded

- A standalone REST or GraphQL backend.
- Migration away from Firebase.
- Microservices, Kubernetes, queues outside existing Google Cloud services, or
  a new database.
- HubSpot storage of child names, ages, grade levels, learning history,
  assessment results, teacher assignments, voice recordings, or Firebase
  student identifiers.
- HubSpot behavioral tracking in authenticated child activity pages.
- Automated ad bidding or paid AI ad-management software.
- Broad paid advertising before conversion and retention instrumentation is
  verified.

## 4. Target Architecture

### 4.1 Frontend

`RootApp` remains the composition root but delegates navigation, account state,
entitlements, shell rendering, and page selection to focused modules.

Production builds require Firebase configuration and reject demo mode. Demo
providers and local repositories remain available only when
`VITE_APP_ENVIRONMENT` is explicitly `development` or `test`.

The public parent acquisition surface includes:

- a parent-focused value proposition;
- a short explanation of free and Family Plus value;
- a consented "Get the parent reading guide" or "Join the parent pilot" form;
- clear links to Privacy, Children’s Privacy, and unsubscribe expectations; and
- preserved access to free reading activities without lead capture.

No child must provide an email address to play a guest activity.

### 4.2 Firebase Functions

`functions/src/index.ts` becomes an export-only composition file. Existing
deployed names remain stable.

```text
functions/src/
  index.ts
  shared/
    auth.ts
    configuration.ts
    errors.ts
    observability.ts
    rateLimit.ts
  billing/
    checkout.ts
    portal.ts
    stripeRuntime.ts
    webhook.ts
  identity/
    roles.ts
    deletion.ts
  classroom/
    assignments.ts
    invites.ts
  learning/
    coach.ts
    insights.ts
    scheduler.ts
  voice/
    activityVoice.ts
  support/
    intake.ts
    workflow.ts
  marketing/
    parentLead.ts
    hubspotAdapter.ts
```

Modules depend on shared provider-neutral utilities. Marketing cannot import
learning, classroom, AI, or child-profile repositories.

### 4.3 HubSpot Boundary

HubSpot is a replaceable CRM adapter, not product authority.

The browser calls `submitParentLead`, a Firebase callable protected by:

- Firebase App Check;
- a honeypot field;
- normalized and bounded inputs;
- email and request rate limits;
- an explicit adult confirmation;
- separate required processing consent and optional marketing consent;
- a versioned consent statement; and
- environment tagging.

Accepted fields are limited to:

- adult email;
- adult first name, optional;
- interest type, fixed to an approved enum;
- acquisition source and bounded UTM values;
- processing consent;
- optional marketing consent;
- consent text version;
- page path; and
- development or production environment.

The function forwards the submission to a HubSpot form using a server-side
private app token and the secure Forms API. The token is stored in Firebase
Secret Manager as `HUBSPOT_ACCESS_TOKEN`. Account and form identifiers are
runtime configuration:

- `HUBSPOT_PORTAL_ID`
- `HUBSPOT_PARENT_FORM_ID`

The private app receives only the `forms` scope unless a later approved change
requires more.

When HubSpot is not configured:

- production displays a friendly temporary-unavailable message and records a
  redacted operational failure;
- development can use an in-memory/test adapter; and
- product signup, authentication, learning, billing, and support remain
  unaffected.

HubSpot form configuration owns contact creation, subscription type, and email
communication consent. ReadNest never silently converts processing consent
into marketing consent.

### 4.4 Data and Privacy

Firebase remains authoritative for users, learning events, assignments,
subscriptions, consent related to child accounts, and operational audit data.

New backend-authored operational receipts contain:

- request ID;
- environment;
- HubSpot submission outcome;
- source;
- consent version;
- created and expiration timestamps; and
- a one-way normalized-email hash when required for rate limiting.

Receipts do not contain plaintext email or names. A TTL policy removes them
after 90 days. HubSpot remains responsible for adult contact preferences and
unsubscribe status.

The data-deletion runbook gains an adult marketing-contact step. A parent can
request deletion through the existing support flow; operations remove both the
HubSpot contact and applicable Firebase product data.

### 4.5 Identity and Authorization

The initial change does not redesign signup.

Privileged authorization uses signed claims:

- `superAdmin`
- `role`
- approved future capability identifiers

Firestore profile documents remain presentation and product-profile records.
They are not sufficient proof of administrative capability.

The migration is additive:

1. backend capability checks accept existing valid role state while claims are
   issued;
2. a controlled claim synchronization command updates accounts;
3. emulator and integration tests verify role isolation;
4. rules and callables switch to claims for privileged operations; and
5. old compatibility logic is removed only after production evidence.

## 5. Acquisition Funnel

The parent funnel is:

```text
Search, referral, community, or ad
  -> parent landing page
  -> free activity or parent guide
  -> parent account signup
  -> child onboarding and first completed practice
  -> second practice session
  -> Family Plus paywall
  -> Stripe checkout
  -> active subscription
  -> weekly progress value
```

HubSpot manages adult lead nurturing before signup and parent communication
preferences. Firebase Analytics and privacy-safe Firestore product events
measure product use. Stripe and trusted subscription documents measure
revenue.

The systems are joined only through aggregate reporting. A general-purpose
data pipeline linking identifiable HubSpot contacts to child activity is not
introduced.

## 6. Measurement

### 6.1 Required events

- `parent_landing_viewed`
- `parent_lead_started`
- `parent_lead_submitted`
- `parent_lead_failed`
- `free_activity_started`
- `free_activity_completed`
- `signup_started`
- `signup_completed`
- `onboarding_completed`
- `first_practice_completed`
- `second_session_started`
- `paywall_viewed`
- `checkout_started`
- `subscription_activated`
- `subscription_canceled`

Event payloads use campaign, page, activity type, tier, and environment. They
must not include email, child name, free-form text, voice, or reading answers.

### 6.2 Decision metrics

- landing page to free-activity start;
- free-activity completion;
- visitor to parent lead;
- visitor to signup;
- signup to first completed practice;
- first to second session;
- paywall to checkout;
- checkout to active subscription;
- seven-day parent/child return;
- cancellation and failed-payment rate; and
- acquisition cost per activated Family Plus household.

Paid campaigns do not scale from click-through rate alone.

## 7. Incremental Delivery

### Phase 1: Safety and measurement foundation

- Document architecture, trust boundaries, data classification, operational
  ownership, and rollback.
- Add production demo-mode guards.
- Add schema version and retention conventions.
- Add parent funnel event definitions and tests.
- Create the HubSpot adapter interface, callable contract, configuration
  validation, and disabled-state behavior.
- Add the parent lead UI behind a configuration flag.
- Add behavior tests and deployment validation.

Exit criteria:

- all existing tests and activities remain green;
- no child data can enter the marketing adapter;
- missing HubSpot production configuration fails safely;
- the lead flow works in a test adapter; and
- dev and production isolation tests pass.

### Phase 2: HubSpot connection and organic pilot

- Owner creates the HubSpot Free account, parent subscription type, consented
  form, and least-privilege private app.
- Store the token in development and production Firebase secrets.
- Configure separate development and production forms or environment-tagged
  test submissions.
- Deploy to development and verify contact, consent, source, and deduplication.
- Deploy through the production approval gate.
- Recruit parent testers and run parent interviews.
- Publish parent guide and parent-focused landing content.

Exit criteria:

- an explicitly consented test parent appears correctly in HubSpot;
- unsubscribed contacts are not marketed to;
- duplicate email submission updates rather than multiplies the contact;
- deletion is exercised once in test mode; and
- funnel reporting distinguishes development from production.

### Phase 3: Backend modularization and governance

- Split Firebase Functions by domain without renaming deployed functions.
- Remove dead legacy code.
- Add custom-claim role migration.
- Add Firebase Emulator authorization tests.
- Add architecture tests for allowed dependency directions.
- Consolidate deployment workflows and pin third-party actions.
- Add backup, restore, incident, and migration runbooks.

Exit criteria:

- public contracts and deployed names are unchanged;
- unassigned teachers and unrelated students fail real emulator access tests;
- checkout and webhook paths pass sandbox tests;
- production deployment has an explicit rollback artifact; and
- source files comply with the agreed module boundaries.

### Phase 4: Controlled parent acquisition

- Start with organic search, parent communities, libraries, tutors, and teacher
  referrals.
- Run small Google Search and Meta parent campaigns only after funnel events
  are verified.
- Use one outcome per campaign.
- Review results weekly and stop campaigns that do not produce activated
  households.
- Defer paid AI ad-management software until multiple campaigns and meaningful
  conversion volume make optimization complexity real.

Exit criteria:

- campaign source reaches subscription activation reporting;
- spend caps and stop rules are documented;
- no child-derived advertising audiences exist; and
- scale decisions use retention and paid activation, not traffic alone.

## 8. Failure Handling and Observability

Every marketing request receives a correlation ID.

Public failures use:

- `invalid-argument`
- `failed-precondition`
- `resource-exhausted`
- `unavailable`
- `internal`

Messages are safe and actionable. HubSpot response bodies, tokens, email
addresses, and free-form payloads are not logged.

Operational events include:

- `parent_lead_received`
- `parent_lead_rejected`
- `hubspot_submission_succeeded`
- `hubspot_submission_failed`
- `hubspot_configuration_invalid`

Cloud Logging is the diagnostic authority. Firestore operational receipts are
bounded, redacted, and temporary.

## 9. Testing Strategy

- Unit tests for input normalization, consent rules, field allowlists, UTM
  bounds, redaction, adapter mapping, retries, and safe errors.
- Contract tests proving the HubSpot adapter cannot receive child-domain types.
- Firebase Emulator tests for marketing receipt, role, student, teacher, and
  admin rules.
- Integration tests using a fake HubSpot HTTP server.
- Development smoke test against a HubSpot test form after credentials exist.
- Existing unit, coverage, build, audit, and Playwright suites remain required.
- Mobile smoke tests verify that the parent form and consent controls fit common
  phone widths.

## 10. Rollback

- The parent lead component is controlled by a runtime build flag.
- The HubSpot callable can be undeployed or disabled without affecting product
  signup and learning.
- Modularization commits preserve export names and can be reverted by domain.
- Claim migration retains a documented compatibility window.
- Production uses the existing approval gate and saved Firebase Hosting
  versions.

## 11. Manual Owner Inputs

Phase 1 can be implemented without HubSpot credentials.

Phase 2 requires:

1. a HubSpot Free account;
2. a parent marketing subscription type;
3. a form with separate processing and communication consent;
4. a private app with the `forms` scope;
5. `HUBSPOT_ACCESS_TOKEN`;
6. `HUBSPOT_PORTAL_ID`; and
7. `HUBSPOT_PARENT_FORM_ID`.

The token must be entered through GitHub/Firebase secret storage, never chat,
source control, Vite variables, or Firestore.

## 12. Success Criteria

- ReadNest retains its current stack and working product behavior.
- Paying parents are the primary measurable acquisition audience.
- HubSpot contains only consented adult marketing data.
- Child learning and identity data remain in Firebase.
- Production has no active demo authority or local-storage entitlement path.
- Privileged authorization is progressively moved to signed claims.
- Backend domains become independently understandable and testable without
  becoming separately deployed services.
- Dev and production remain isolated.
- Marketing spend starts only after activation and retention can be measured.
- Every completed phase has test, deployment, and rollback evidence.
