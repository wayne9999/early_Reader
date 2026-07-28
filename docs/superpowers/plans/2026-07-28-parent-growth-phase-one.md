# Parent Growth Phase One Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Launch a privacy-conscious parent acquisition funnel backed by HubSpot Free while hardening ReadNest's Firebase modular monolith, deployment boundaries, analytics, and operational documentation.

**Architecture:** Keep React, Firebase Auth, Firestore, Cloud Functions, Stripe, GitHub Pages development hosting, and Firebase production hosting. The browser submits only consented adult lead fields to an App Check-protected callable. The callable validates and rate-limits the request, sends it through a provider-neutral HubSpot adapter, and writes a redacted receipt for operations. Child learning data never enters HubSpot. The integration remains disabled until all required provider configuration is present.

**Tech Stack:** React 18, TypeScript, Vite, Firebase callable Functions and Firestore, Firebase App Check, HubSpot authenticated Forms API, Vitest, Testing Library, Playwright, GitHub Actions.

## Global Constraints

- Preserve all current reading, memory, activity, account, billing, teacher, analytics, and deployment behavior.
- Never send child names, ages, grades, learning events, assignments, voice data, student Firebase IDs, or report content to HubSpot.
- Never store the HubSpot access token in Vite variables, browser storage, Firestore, logs, or source control.
- Keep development and production Firebase projects, Stripe modes, HubSpot form IDs, and receipt data isolated.
- Do not add the HubSpot browser tracking script to the child-facing application.
- Treat HubSpot as a replaceable marketing provider behind a typed adapter.
- Keep client errors friendly and generic; log request IDs and redacted causes server-side.
- Reject production startup or deployment when lead capture is enabled but required configuration is absent.
- Use TDD for every behavior change and commit after every independently passing task.
- Do not deploy production until development tests and a manual smoke test pass.

---

## Task 1: Establish the Functions Test Harness

**Files:**
- Modify: `functions/package.json`
- Modify: `functions/package-lock.json`
- Create: `functions/src/shared/configuration.test.ts`
- Create: `functions/src/shared/configuration.ts`

- [ ] **Step 1: Write failing configuration tests**

Add tests that prove:

```ts
describe("readMarketingConfiguration", () => {
  it("returns disabled when lead capture is off");
  it("requires portal and form IDs when lead capture is enabled");
  it("keeps development and production form IDs explicit");
  it("does not expose or parse the access token");
});
```

The pure parser accepts a `Record<string, string | undefined>` and returns:

```ts
export type MarketingConfiguration = {
  enabled: boolean;
  environment: "development" | "production";
  hubspotPortalId: string | null;
  hubspotParentFormId: string | null;
  consentVersion: string;
};
```

- [ ] **Step 2: Run the failing test**

Run:

```powershell
cd functions
npm test -- --run src/shared/configuration.test.ts
```

Expected: fail because the test script, Vitest, and implementation do not exist.

- [ ] **Step 3: Add the Functions test dependency and scripts**

Add `vitest` to `functions/devDependencies` and scripts:

```json
"test": "vitest run",
"test:watch": "vitest"
```

Run `npm install` in `functions` to update the lockfile.

- [ ] **Step 4: Implement the pure configuration parser**

Create `functions/src/shared/configuration.ts`. Parse exact booleans, accept only `development` or `production`, default consent version to `parent-lead-v1`, and throw a configuration error when enabled fields are missing. Do not read secrets in this module.

- [ ] **Step 5: Run Functions tests and typecheck**

Run:

```powershell
cd functions
npm test -- --run src/shared/configuration.test.ts
npm run check
```

Expected: both pass.

- [ ] **Step 6: Commit**

```powershell
git add functions/package.json functions/package-lock.json functions/src/shared/configuration.ts functions/src/shared/configuration.test.ts
git commit -m "test: add functions configuration harness"
```

---

## Task 2: Define and Validate the Adult Parent Lead Contract

**Files:**
- Create: `functions/src/marketing/parentLeadContract.ts`
- Create: `functions/src/marketing/parentLeadContract.test.ts`

- [ ] **Step 1: Write failing validation tests**

Cover:

```ts
it("accepts a normalized adult parent lead");
it("requires a valid adult email");
it("requires adult confirmation and processing consent");
it("keeps marketing consent optional and separate");
it("rejects unknown fields");
it("rejects child and student-shaped fields");
it("rejects an occupied honeypot");
it("bounds first name, source, UTM, and page path lengths");
it("allows only parent-guide, family-plus, and reading-tips interests");
```

The accepted input is:

```ts
export type ParentLeadInput = {
  adultEmail: string;
  adultFirstName?: string;
  interest: "parent-guide" | "family-plus" | "reading-tips";
  source?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  pagePath: string;
  adultConfirmed: true;
  processingConsent: true;
  marketingConsent?: boolean;
  website?: string;
};
```

- [ ] **Step 2: Run the focused failing test**

```powershell
cd functions
npm test -- --run src/marketing/parentLeadContract.test.ts
```

Expected: fail because the contract does not exist.

- [ ] **Step 3: Implement strict validation**

Use an allowlist of keys, lowercase and trim email, trim optional text, reject control characters, cap fields, and return a new normalized object. Do not mutate the caller's payload. Use a generic `InvalidParentLeadError` without echoing PII.

- [ ] **Step 4: Run focused and full Functions tests**

```powershell
cd functions
npm test -- --run src/marketing/parentLeadContract.test.ts
npm test
npm run check
```

- [ ] **Step 5: Commit**

```powershell
git add functions/src/marketing/parentLeadContract.ts functions/src/marketing/parentLeadContract.test.ts
git commit -m "feat: validate consented parent leads"
```

---

## Task 3: Add a Replaceable HubSpot Adapter

**Files:**
- Create: `functions/src/marketing/hubspotAdapter.ts`
- Create: `functions/src/marketing/hubspotAdapter.test.ts`

- [ ] **Step 1: Write failing adapter tests with a fake fetch**

Verify:

```ts
it("submits only allowlisted adult fields");
it("maps processing and optional marketing consent separately");
it("uses the authenticated HubSpot Forms endpoint");
it("sets a bounded request timeout");
it("does not include the access token or email in errors");
it("classifies 429 and 5xx responses as retryable");
it("classifies validation and consent responses as non-retryable");
```

Use dependency injection:

```ts
export type HubSpotAdapterDependencies = {
  fetch: typeof fetch;
  accessToken: string;
  portalId: string;
  formId: string;
  timeoutMs?: number;
};
```

- [ ] **Step 2: Run the failing adapter test**

```powershell
cd functions
npm test -- --run src/marketing/hubspotAdapter.test.ts
```

- [ ] **Step 3: Implement the adapter**

POST to:

```text
https://api.hsforms.com/submissions/v3/integration/secure/submit/{portalId}/{formId}
```

Send adult email, optional adult first name, interest, source/UTM, page path, environment, and legal consent. Use `Authorization: Bearer <token>`, `AbortSignal.timeout`, and a stable provider result:

```ts
export type MarketingProviderResult = {
  provider: "hubspot";
  accepted: boolean;
  providerRequestId: string | null;
};
```

Never return provider response bodies to the browser.

- [ ] **Step 4: Run focused and full Functions verification**

```powershell
cd functions
npm test -- --run src/marketing/hubspotAdapter.test.ts
npm test
npm run check
```

- [ ] **Step 5: Commit**

```powershell
git add functions/src/marketing/hubspotAdapter.ts functions/src/marketing/hubspotAdapter.test.ts
git commit -m "feat: add secure HubSpot parent lead adapter"
```

---

## Task 4: Add the Protected Parent Lead Callable

**Files:**
- Create: `functions/src/marketing/submitParentLead.ts`
- Create: `functions/src/marketing/submitParentLead.test.ts`
- Modify: `functions/src/index.ts`
- Modify: `firestore.rules`
- Modify: `firestore.indexes.json`

- [ ] **Step 1: Write failing handler tests**

Test the handler as a dependency-injected service, separate from the Firebase export:

```ts
it("rejects an invalid App Check request when enforcement is enabled");
it("validates before calling HubSpot");
it("rate-limits by hashed IP and adult email hash");
it("returns success without leaking provider details");
it("writes a redacted receipt after provider acceptance");
it("writes no plaintext email to the receipt");
it("does not persist a receipt when validation fails");
it("returns unavailable when provider configuration is disabled");
```

Receipt shape:

```ts
type MarketingLeadReceipt = {
  requestId: string;
  provider: "hubspot";
  environment: "development" | "production";
  result: "accepted" | "failed";
  interest: ParentLeadInput["interest"];
  source: string | null;
  consentVersion: string;
  processingConsent: true;
  marketingConsent: boolean;
  adultEmailHash: string;
  providerRequestId: string | null;
  createdAt: FirebaseFirestore.FieldValue;
  expiresAt: FirebaseFirestore.Timestamp;
};
```

- [ ] **Step 2: Run the failing handler test**

```powershell
cd functions
npm test -- --run src/marketing/submitParentLead.test.ts
```

- [ ] **Step 3: Implement the dependency-injected handler**

Use SHA-256 hashes for rate-limit and receipt identifiers, a 90-day `expiresAt`, an opaque UUID request ID, and `HttpsError` mappings that expose no PII. Limit attempts per hashed IP and hashed email in `abuseRateLimits`.

- [ ] **Step 4: Export the callable from `functions/src/index.ts`**

Define `HUBSPOT_ACCESS_TOKEN` with `defineSecret`, then export the callable returned by `createSubmitParentLeadCallable`. Pass the secret, Firestore instance, environment/project guard, rate-limit store, clock, UUID factory, logger, and HubSpot adapter through the callable factory's typed dependency argument. The callable must use `region: "us-central1"`, bounded timeout/memory, and App Check enforcement controlled by `READNEST_ENFORCE_APP_CHECK`.

- [ ] **Step 5: Deny client access to receipts**

Add:

```text
match /marketingLeadReceipts/{receiptId}
```

with no client create/update/delete and admin-only read. Keep `abuseRateLimits` backend-only. Add a single-field TTL exemption/index configuration only if Firebase requires it; document `expiresAt` as the TTL field.

- [ ] **Step 6: Run handler, Functions, and Firestore rule tests**

```powershell
cd functions
npm test -- --run src/marketing/submitParentLead.test.ts
npm test
npm run check
cd ..
npm run test -- --run src/services/firestoreRulesPrivacy.test.ts
```

- [ ] **Step 7: Commit**

```powershell
git add functions/src/marketing/submitParentLead.ts functions/src/marketing/submitParentLead.test.ts functions/src/index.ts firestore.rules firestore.indexes.json
git commit -m "feat: add protected parent lead intake"
```

---

## Task 5: Add the Frontend Parent Lead Service

**Files:**
- Create: `src/services/parentLead.ts`
- Create: `src/services/parentLead.test.ts`
- Modify: `src/services/productAnalytics.ts`
- Create: `src/services/productAnalytics.test.ts`

- [ ] **Step 1: Write failing service tests**

Cover:

```ts
it("calls submitParentLead through Firebase Functions");
it("does not use localStorage or Firestore for adult lead PII");
it("maps invalid-argument to a friendly form error");
it("maps resource-exhausted to a retry-later message");
it("maps unavailable to a non-destructive disabled message");
it("does not expose Firebase or HubSpot error details");
```

- [ ] **Step 2: Add failing analytics contract tests**

Add event names:

```text
parent_landing_viewed
parent_lead_started
parent_lead_submitted
parent_lead_failed
second_session_started
```

Verify metadata filtering still removes keys containing `name`, `email`, or `child`.

- [ ] **Step 3: Implement the callable service**

Use `httpsCallable` with the existing `getFirebaseRuntime().functions`. Throw a typed, presentation-safe `ParentLeadSubmissionError`. Reject locally when `VITE_PARENT_LEAD_CAPTURE_ENABLED` is not exactly `true`.

- [ ] **Step 4: Extend privacy-safe product analytics**

Extend `ProductEventName` and the Firestore rule allowlist together. Never add adult email or child metadata to events.

- [ ] **Step 5: Run focused tests and typecheck**

```powershell
npm run test -- --run src/services/parentLead.test.ts src/services/productAnalytics.test.ts
npm run check
```

- [ ] **Step 6: Commit**

```powershell
git add src/services/parentLead.ts src/services/parentLead.test.ts src/services/productAnalytics.ts src/services/productAnalytics.test.ts firestore.rules
git commit -m "feat: add parent lead client and funnel events"
```

---

## Task 6: Add the Parent-Focused Conversion Form

**Files:**
- Create: `src/features/home/ParentGuideForm.tsx`
- Create: `src/features/home/ParentGuideForm.test.tsx`
- Modify: `src/features/home/HomePage.tsx`
- Create: `src/features/home/HomePage.test.tsx`
- Modify: `src/styles.css`

- [ ] **Step 1: Write failing component tests**

Test:

```ts
it("explains the parent guide value before asking for email");
it("requires adult confirmation and processing consent");
it("keeps marketing consent unchecked and optional");
it("submits a parent-guide lead");
it("shows a useful success state");
it("preserves entered values after a retryable failure");
it("does not render when lead capture is disabled");
it("is keyboard operable and has an announced status message");
```

- [ ] **Step 2: Run the failing component test**

```powershell
npm run test -- --run src/features/home/ParentGuideForm.test.tsx
```

- [ ] **Step 3: Implement the form**

Content promise:

```text
Get a free 5-minute reading routine
Receive a short parent guide with one calm routine, words to practice, and what to try next.
```

Fields: optional adult first name, required adult email, hidden honeypot, required adult/processing checkbox, optional marketing checkbox. Add explicit copy that the form is for adults and must not contain child information. Use a live region for pending, success, and error status.

- [ ] **Step 4: Place the form on the parent section of the homepage**

Place it after the parent value explanation and before pricing. Keep the current child-facing hero intact. Do not create a modal or gate free activities.

- [ ] **Step 5: Add responsive styles**

Use existing home tokens and card radius. Verify 320px, 375px, 768px, and desktop widths. Keep inputs and buttons at least 44px tall and honor reduced motion.

- [ ] **Step 6: Run component, homepage, accessibility, and type tests**

```powershell
npm run test -- --run src/features/home/ParentGuideForm.test.tsx src/features/home/HomePage.test.tsx
npm run check
```

- [ ] **Step 7: Commit**

```powershell
git add src/features/home/ParentGuideForm.tsx src/features/home/ParentGuideForm.test.tsx src/features/home/HomePage.tsx src/styles.css
git commit -m "feat: add parent guide conversion form"
```

---

## Task 7: Enforce Environment Isolation and Deployment Configuration

**Files:**
- Modify: `.env.example`
- Modify: `scripts/validate-deployment-env.mjs`
- Create: `scripts/validate-deployment-env.test.mjs`
- Modify: `.github/workflows/deploy-firebase.yml`
- Modify: `.github/workflows/deploy-production-backend.yml`
- Modify: `.github/workflows/deploy-pages.yml`
- Modify: `.github/workflows/deploy-production.yml`

- [ ] **Step 1: Write failing deployment validation cases**

Prove:

```text
disabled lead capture does not require HubSpot IDs
enabled development capture requires development portal/form IDs
enabled production capture requires production portal/form IDs
production cannot reuse the configured development form ID
access tokens are rejected when presented as VITE_ variables
```

- [ ] **Step 2: Run the failing validation tests**

```powershell
node --test scripts/validate-deployment-env.test.mjs
```

- [ ] **Step 3: Add documented environment values**

Add:

```dotenv
VITE_PARENT_LEAD_CAPTURE_ENABLED=false
HUBSPOT_PARENT_LEAD_ENABLED=false
HUBSPOT_PORTAL_ID=
HUBSPOT_PARENT_FORM_ID=
HUBSPOT_CONSENT_VERSION=parent-lead-v1
HUBSPOT_ACCESS_TOKEN=
```

Clearly mark `HUBSPOT_ACCESS_TOKEN` as a Firebase/GitHub secret and never a `VITE_*` value.

- [ ] **Step 4: Update development workflows**

Use development-scoped repository variables:

```text
DEV_HUBSPOT_PARENT_LEAD_ENABLED
DEV_HUBSPOT_PORTAL_ID
DEV_HUBSPOT_PARENT_FORM_ID
DEV_HUBSPOT_CONSENT_VERSION
```

Use `HUBSPOT_ACCESS_TOKEN` from the development GitHub secret only when `sync_secrets` is explicitly enabled. Add `submitParentLead` to the development Functions deploy target.

- [ ] **Step 5: Update production workflows**

Use production-scoped environment variables:

```text
PROD_HUBSPOT_PARENT_LEAD_ENABLED
PROD_HUBSPOT_PORTAL_ID
PROD_HUBSPOT_PARENT_FORM_ID
PROD_HUBSPOT_CONSENT_VERSION
```

Use the production environment secret `HUBSPOT_ACCESS_TOKEN`. Keep production approval protection. Add `submitParentLead` to the production Functions deploy target.

- [ ] **Step 6: Run validation and workflow syntax checks**

```powershell
node --test scripts/validate-deployment-env.test.mjs
npm run validate:deployment-env
npm run check
```

Also inspect workflow diffs to ensure development still targets `readnest-dev-f9c67` and production still targets `readnest-f9c67`.

- [ ] **Step 7: Commit**

```powershell
git add .env.example scripts/validate-deployment-env.mjs scripts/validate-deployment-env.test.mjs .github/workflows/deploy-firebase.yml .github/workflows/deploy-production-backend.yml .github/workflows/deploy-pages.yml .github/workflows/deploy-production.yml
git commit -m "ci: isolate HubSpot lead environments"
```

---

## Task 8: Document HubSpot, Consent, Funnel, and Operations

**Files:**
- Create: `docs/hubspot-setup.md`
- Create: `docs/parent-growth-funnel.md`
- Create: `docs/architecture/readnest-architecture.md`
- Create: `docs/architecture/threat-model.md`
- Create: `docs/data-governance.md`
- Modify: `docs/go-live-readiness.md`
- Modify: `docs/production-env.md`
- Modify: `docs/deployment.md`
- Modify: `README.md`
- Modify: `PROJECT_STATUS.md`
- Modify: `.codex/project.md`

- [ ] **Step 1: Document exact HubSpot setup**

Include:

1. Create the free HubSpot account.
2. Create a parent guide form with processing consent and separate optional marketing consent.
3. Create a private app with only the Forms scope required by the authenticated Forms API.
4. Save portal/form IDs as environment variables.
5. Save the access token as a GitHub environment secret and Firebase Functions secret.
6. Keep development and production forms separate.
7. Test with an adult-owned test email and delete the test contact afterward.
8. Rotate/revoke the private app token procedure.

- [ ] **Step 2: Document the funnel and reporting**

Define:

```text
homepage view -> parent guide lead -> free activity -> signup ->
onboarding -> first saved practice -> second session -> paywall ->
checkout -> active Family Plus
```

Provide GA4/Firestore event names, weekly metrics, source/UTM conventions, and a rule that no child-identifying metadata enters analytics.

- [ ] **Step 3: Document architecture and threat model**

Record modular-monolith boundaries, trust boundaries, secrets, App Check, rate limits, PII redaction, provider outages, retry behavior, environment isolation, Stripe authority, and rollback.

- [ ] **Step 4: Document data governance**

Record owners, source of truth, retention, and deletion:

```text
HubSpot adult leads: adult consented marketing data only
marketingLeadReceipts: hashed operational receipt, 90-day TTL
analyticsEvents: no child-identifying metadata
learning data: Firestore only, existing deletion workflow
```

Add backup/recovery decisions as `Needs Work` where they remain unresolved; do not claim completion.

- [ ] **Step 5: Reconcile status documents**

Update stale architecture statements, deployed environment names, Node versions, test counts only after verification, and Phase 1 operational status. Preserve known risks rather than erasing them.

- [ ] **Step 6: Commit**

```powershell
git add docs README.md PROJECT_STATUS.md .codex/project.md
git commit -m "docs: add parent growth operations guide"
```

---

## Task 9: Add End-to-End Funnel and Mobile Coverage

**Files:**
- Create: `tests/e2e/parent-lead-funnel.spec.js`
- Modify: `playwright.config.mjs`
- Modify: `src/test/setup.ts` only if shared browser mocks are required

- [ ] **Step 1: Write an E2E test using a callable route stub**

Cover:

```ts
test("adult parent can request the guide without exposing child data");
test("marketing consent remains optional");
test("failed submission is recoverable");
test("the form is usable at 320px and 375px");
test("free reading remains accessible when lead capture is disabled");
```

Intercept the Firebase callable response. Do not call HubSpot in browser tests.

- [ ] **Step 2: Run the focused E2E suite**

```powershell
npx playwright test tests/e2e/parent-lead-funnel.spec.js
```

- [ ] **Step 3: Fix only observed issues**

Adjust selectors, form state, responsive CSS, or route mocks based on failures. Do not weaken assertions.

- [ ] **Step 4: Run desktop and mobile smoke coverage**

```powershell
npx playwright test tests/e2e/parent-lead-funnel.spec.js tests/e2e/activity-smoke.spec.js tests/e2e/account-signup.spec.js
```

- [ ] **Step 5: Commit**

```powershell
git add tests/e2e/parent-lead-funnel.spec.js playwright.config.mjs src/test/setup.ts
git commit -m "test: cover parent acquisition funnel"
```

---

## Task 10: Verify, Release to Development, Then Gate Production

**Files:**
- Modify after evidence: `docs/go-live-readiness.md`
- Modify after evidence: `PROJECT_STATUS.md`

- [ ] **Step 1: Run the full local quality gate**

```powershell
npm run check
npm run test
npm run test:coverage
npm run validate:content
npm run validate:seo
npm run build
npm audit --audit-level=moderate
cd functions
npm run check
npm test
npm run build
npm audit --audit-level=moderate
cd ..
```

Expected: every command exits zero. Record exact counts and any intentional warnings.

- [ ] **Step 2: Run the relevant E2E suite**

```powershell
npm run test:e2e
```

Expected: all supported projects pass. Treat unrelated pre-existing failures as release blockers until triaged and documented.

- [ ] **Step 3: Configure development HubSpot only**

Owner supplies the development HubSpot private app token, portal ID, and parent form ID. Set:

```text
DEV_HUBSPOT_PARENT_LEAD_ENABLED=true
DEV_HUBSPOT_PORTAL_ID
DEV_HUBSPOT_PARENT_FORM_ID
DEV_HUBSPOT_CONSENT_VERSION=parent-lead-v1
HUBSPOT_ACCESS_TOKEN as the development deployment secret
```

Keep production capture disabled.

- [ ] **Step 4: Deploy development**

Deploy development backend with rules, Functions, and explicit secret sync. Deploy GitHub Pages development frontend with lead capture enabled.

- [ ] **Step 5: Smoke-test development**

Verify:

1. Homepage and free reading still load.
2. Form rejects missing consent.
3. Form accepts an adult test email.
4. HubSpot receives only allowlisted adult fields.
5. Firestore receipt contains only hashes and operational metadata.
6. Analytics contain no email, name, or child data.
7. Rate limiting returns a friendly message.
8. HubSpot outage simulation does not break the homepage.

- [ ] **Step 6: Record evidence and open the production PR**

Update readiness/status docs with command results, GitHub Actions run links, development URL, request ID, redacted receipt screenshot, and rollback instructions. Open a PR to the protected production flow.

- [ ] **Step 7: Configure production only after approval**

Create a separate production HubSpot form/private app if the HubSpot account permits it; otherwise use a distinct production form and production-scoped token. Set production variables and environment secret. Confirm the form's privacy text with legal review.

- [ ] **Step 8: Deploy production behind the existing approval gate**

Deploy production backend first, then frontend. Never enable the frontend flag before the callable is healthy.

- [ ] **Step 9: Smoke-test production**

Use an adult-controlled test email. Verify the same eight checks as development, then delete the test contact and associated operational receipt according to the runbook.

- [ ] **Step 10: Commit evidence**

```powershell
git add docs/go-live-readiness.md PROJECT_STATUS.md
git commit -m "docs: record parent funnel release evidence"
```

---

## Phase One Exit Criteria

- [ ] Parent guide capture is live only where provider configuration is complete.
- [ ] Only adult, consented, allowlisted data reaches HubSpot.
- [ ] Child data and learning data remain in Firebase.
- [ ] The access token exists only in Firebase Secret Manager/GitHub secrets.
- [ ] App Check, honeypot, validation, and rate limits protect the callable.
- [ ] Redacted receipts expire after 90 days.
- [ ] Development and production use separate Firebase projects and HubSpot form configuration.
- [ ] Free activities and current paid flows are unchanged.
- [ ] Funnel events can measure parent acquisition through Family Plus activation.
- [ ] Tests, audits, builds, rules, and mobile E2E pass.
- [ ] Development evidence exists before production approval.
- [ ] Production has a tested rollback path.
