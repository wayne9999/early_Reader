import { initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, Timestamp, type DocumentData, type QueryDocumentSnapshot, type Transaction } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { defineSecret } from "firebase-functions/params";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { HttpsError, onCall, onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import Stripe from "stripe";
import { parseBudgetLimit, recordAiBudgetActual, reserveAiBudget, type AiBudgetDecision } from "./aiBudget.js";
import { buildOpenAiInsight, buildRuleBasedInsight, loadRecentLearningEvents, summarizeLearningEvents, writeStudentInsight } from "./aiLearning.js";
import { sendSupportSummaryEmail, summarizeSupportCase } from "./supportWorkflow.js";

initializeApp();

const readnestEnvironment = process.env.READNEST_ENVIRONMENT;
const isProductionEnvironment = readnestEnvironment === "production";
const stripeSecretKey = defineSecret("STRIPE_SECRET_KEY");
const stripeWebhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
const stripeLiveSecretKey = isProductionEnvironment ? defineSecret("STRIPE_LIVE_SECRET_KEY") : stripeSecretKey;
const stripeLiveWebhookSecret = isProductionEnvironment ? defineSecret("STRIPE_LIVE_WEBHOOK_SECRET") : stripeWebhookSecret;
const openAiApiKey = defineSecret("OPENAI_API_KEY");
const resendApiKey = defineSecret("RESEND_API_KEY");
const elevenLabsApiKey = defineSecret("ELEVENLABS_API_KEY");
const appBaseUrl = process.env.READNEST_APP_BASE_URL ?? "https://myreadnest.org/";
const aiModel = process.env.READNEST_AI_MODEL ?? "gpt-5.5";
const supportNotificationEmail = process.env.SUPPORT_NOTIFICATION_EMAIL ?? "support@myreadnest.org";
const supportFromEmail = process.env.SUPPORT_FROM_EMAIL ?? "ReadNest Support <support@myreadnest.org>";
// App Check is enforced by default in production; READNEST_ENFORCE_APP_CHECK=false
// is a deliberate, temporary rollback switch only.
const enforceAppCheck = process.env.READNEST_ENFORCE_APP_CHECK
  ? process.env.READNEST_ENFORCE_APP_CHECK === "true"
  : isProductionEnvironment;
const expectedFirebaseProjectId = process.env.READNEST_EXPECTED_FIREBASE_PROJECT_ID;
const runtimeFirebaseProjectId = process.env.GCLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT ?? process.env.FIREBASE_PROJECT_ID;
const aiWarningLimitUsd = parseBudgetLimit(process.env.READNEST_AI_WARNING_LIMIT_USD, 10);
const aiMonthlyLimitUsd = parseBudgetLimit(process.env.READNEST_AI_MONTHLY_LIMIT_USD, 15);
const aiEstimatedCostPerInsightUsd = parseBudgetLimit(process.env.READNEST_AI_ESTIMATED_COST_PER_INSIGHT_USD, 0.05);
const aiEstimatedInputTokenCostPerMillionUsd = parseBudgetLimit(process.env.READNEST_AI_INPUT_COST_PER_1M_USD, 0);
const aiEstimatedOutputTokenCostPerMillionUsd = parseBudgetLimit(process.env.READNEST_AI_OUTPUT_COST_PER_1M_USD, 0);

type SubscriptionTier = "free" | "familyPlus" | "teacherPro";
type SubscriptionStatus = "free" | "checkoutStarted" | "active" | "pastDue" | "canceled";
type StripeMode = "test" | "live";
type BillingRuntime = {
  appBaseUrl: string;
  collectionName: "testSubscriptions" | "subscriptions";
  mode: StripeMode;
  secretKey: ReturnType<typeof defineSecret>;
  webhookSecret: ReturnType<typeof defineSecret>;
};
type AiJobRequestKind = "teacherRequested" | "scheduled" | "legacyRecommendation" | "thresholdTriggered";

function hasSuperAdminClaim(request: { auth?: { token: unknown } | null }) {
  const token = request.auth?.token as Record<string, unknown> | undefined;
  return token?.superAdmin === true;
}

const defaultTeacherCapacity = 12;
const learningCoachThresholdEvents = 8;
const learningCoachCooldownMs = 12 * 60 * 60 * 1000;

if (
  expectedFirebaseProjectId &&
  runtimeFirebaseProjectId &&
  expectedFirebaseProjectId !== runtimeFirebaseProjectId
) {
  throw new Error(
    `Firebase project boundary violation: expected ${expectedFirebaseProjectId}, received ${runtimeFirebaseProjectId}.`
  );
}

type LogSeverity = "info" | "warning" | "error";
type RateLimitAction =
  | "acceptInvite"
  | "billingPortal"
  | "checkout"
  | "claimStudent"
  | "dataDeletion"
  | "manageAssignment"
  | "learningRecommendation"
  | "studentInsight"
  | "supportCase"
  | "voiceClip";

async function enforceUserRateLimit(options: {
  userId: string;
  action: RateLimitAction;
  maxAttempts: number;
  windowMs: number;
}) {
  const db = getFirestore();
  const limitRef = db.doc(`abuseRateLimits/${options.userId}_${options.action}`);
  const nowMs = Date.now();

  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(limitRef);
    const data = snapshot.data() ?? {};
    const windowStartedAtMs = typeof data.windowStartedAtMs === "number" ? data.windowStartedAtMs : 0;
    const count = typeof data.count === "number" ? data.count : 0;
    const windowExpired = !windowStartedAtMs || nowMs - windowStartedAtMs >= options.windowMs;
    const nextCount = windowExpired ? 1 : count + 1;

    if (!windowExpired && count >= options.maxAttempts) {
      const retryAfterSeconds = Math.max(1, Math.ceil((options.windowMs - (nowMs - windowStartedAtMs)) / 1000));
      throw new HttpsError(
        "resource-exhausted",
        `Too many requests. Please wait about ${retryAfterSeconds} seconds and try again.`
      );
    }

    transaction.set(limitRef, {
      userId: options.userId,
      action: options.action,
      count: nextCount,
      windowStartedAtMs: windowExpired ? nowMs : windowStartedAtMs,
      expiresAt: Timestamp.fromMillis((windowExpired ? nowMs : windowStartedAtMs) + options.windowMs),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: "rate-limiter"
    }, { merge: true });
  });
}

function cleanUserText(value: unknown, limit: number) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, limit) : "";
}

function cleanContactEmail(value: unknown) {
  const email = cleanUserText(value, 160).toLowerCase();

  if (!email) {
    return null;
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError("invalid-argument", "Enter a valid contact email address.");
  }

  return email;
}

async function writeOperationalLog(options: {
  severity: LogSeverity;
  eventName: string;
  message: string;
  correlationId?: string;
  resourceType?: string;
  resourceId?: string;
  metadata?: Record<string, unknown>;
}) {
  const logPayload = {
    service: "readnest-functions",
    environment: readnestEnvironment ?? "unknown",
    firebaseProjectId: runtimeFirebaseProjectId ?? "unknown",
    ...options,
    timestamp: new Date().toISOString()
  };

  if (options.severity === "error") {
    console.error(logPayload);
  } else if (options.severity === "warning") {
    console.warn(logPayload);
  } else {
    console.info(logPayload);
  }

  try {
    await getFirestore().collection("systemLogs").add({
      ...logPayload,
      createdAt: FieldValue.serverTimestamp(),
      createdBy: "readnest-functions"
    });
  } catch (error) {
    console.warn({
      service: "readnest-functions",
      eventName: "system_log_write_failed",
      message: error instanceof Error ? error.message : "Failed to write operational log.",
      originalEventName: options.eventName
    });
  }
}

function firestoreConsoleUrl(collectionPath: string, documentId: string) {
  const projectId = process.env.GCLOUD_PROJECT ?? process.env.FIREBASE_PROJECT_ID ?? "readnest-f9c67";
  const encodedPath = encodeURIComponent(`${collectionPath}/${documentId}`).replaceAll("%2F", "~2F");

  return `https://console.firebase.google.com/project/${projectId}/firestore/databases/-default-/data/${encodedPath}`;
}

const testBillingRuntime: BillingRuntime = {
  appBaseUrl: process.env.STRIPE_TEST_APP_BASE_URL ?? "https://wayne9999.github.io/early_Reader/",
  collectionName: "testSubscriptions",
  mode: "test",
  secretKey: stripeSecretKey,
  webhookSecret: stripeWebhookSecret
};

const liveBillingRuntime: BillingRuntime = {
  appBaseUrl,
  collectionName: "subscriptions",
  mode: "live",
  secretKey: stripeLiveSecretKey,
  webhookSecret: stripeLiveWebhookSecret
};

function stripeClient(runtime: BillingRuntime) {
  const expectedEnvironment = runtime.mode === "live" ? "production" : "development";

  if (readnestEnvironment && readnestEnvironment !== expectedEnvironment) {
    throw new HttpsError(
      "failed-precondition",
      `Stripe ${runtime.mode} billing is disabled in the ${readnestEnvironment} environment.`
    );
  }

  const secretKey = runtime.secretKey.value();
  const expectedPrefix = runtime.mode === "live" ? "sk_live_" : "sk_test_";

  if (!secretKey.startsWith(expectedPrefix)) {
    throw new HttpsError(
      "failed-precondition",
      `Stripe ${runtime.mode} mode is configured with the wrong secret-key type.`
    );
  }

  return new Stripe(secretKey, {
    apiVersion: "2025-08-27.basil"
  });
}

function assertStripeEventMode(event: Stripe.Event, runtime: BillingRuntime) {
  const expectsLiveEvent = runtime.mode === "live";

  if (event.livemode !== expectsLiveEvent) {
    throw new Error(
      `Rejected Stripe ${event.livemode ? "live" : "test"} event in ${runtime.mode} environment.`
    );
  }
}

function tierFromPrice(priceId: string | null | undefined, runtime: BillingRuntime): SubscriptionTier {
  if (!priceId) {
    return "free";
  }

  const teacherPriceId = runtime.mode === "live"
    ? process.env.STRIPE_LIVE_TEACHER_PRO_PRICE_ID
    : process.env.STRIPE_TEACHER_PRO_PRICE_ID;
  const familyPriceId = runtime.mode === "live"
    ? process.env.STRIPE_LIVE_FAMILY_PLUS_PRICE_ID
    : process.env.STRIPE_FAMILY_PLUS_PRICE_ID;

  if (priceId === teacherPriceId) {
    return "teacherPro";
  }

  if (priceId === familyPriceId) {
    return "familyPlus";
  }

  return "free";
}

function statusFromStripe(status?: Stripe.Subscription.Status | null): SubscriptionStatus {
  if (status === "active" || status === "trialing") {
    return "active";
  }

  if (status === "past_due" || status === "unpaid" || status === "incomplete") {
    return "pastDue";
  }

  if (status === "canceled" || status === "incomplete_expired") {
    return "canceled";
  }

  return "free";
}

async function findUserIdForCustomer(customerId: string, runtime: BillingRuntime) {
  const snapshot = await getFirestore()
    .collection(runtime.collectionName)
    .where("stripeCustomerId", "==", customerId)
    .limit(1)
    .get();

  return snapshot.docs[0]?.id ?? null;
}

type SubscriptionWriteResult = {
  applied: boolean;
  tier: SubscriptionTier;
  status: SubscriptionStatus;
};

async function writeSubscription(
  userId: string,
  data: Record<string, unknown>,
  eventId: string,
  runtime: BillingRuntime,
  options: { eventCreated?: number; skipIfActive?: boolean } = {}
): Promise<SubscriptionWriteResult> {
  const db = getFirestore();
  const subscriptionRef = db.doc(`${runtime.collectionName}/${userId}`);

  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(subscriptionRef);
    const existing = snapshot.data() ?? {};
    const existingResult: SubscriptionWriteResult = {
      applied: false,
      tier: (existing.tier as SubscriptionTier) ?? "free",
      status: (existing.status as SubscriptionStatus) ?? "free"
    };
    const lastStripeEventCreated =
      typeof existing.lastStripeEventCreated === "number" ? existing.lastStripeEventCreated : 0;

    // Stripe does not guarantee webhook delivery order. Never let an older
    // event overwrite subscription state written by a newer event.
    if (options.eventCreated && options.eventCreated < lastStripeEventCreated) {
      return existingResult;
    }

    if (options.skipIfActive && existing.status === "active") {
      return existingResult;
    }

    transaction.set(
      subscriptionRef,
      {
        ...data,
        userId,
        source: "stripe",
        environment: runtime.mode === "live" ? "production" : "development",
        firebaseProjectId: runtimeFirebaseProjectId ?? null,
        stripeMode: runtime.mode,
        lastStripeEventId: eventId,
        ...(options.eventCreated ? { lastStripeEventCreated: options.eventCreated } : {}),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: "stripe-webhook"
      },
      { merge: true }
    );

    const merged = { ...existing, ...data };

    return {
      applied: true,
      tier: (merged.tier as SubscriptionTier) ?? "free",
      status: (merged.status as SubscriptionStatus) ?? "free"
    };
  });
}

async function setSubscriptionClaim(userId: string, tier: SubscriptionTier, status: SubscriptionStatus) {
  const user = await getAuth().getUser(userId);
  const existingClaims = user.customClaims ?? {};

  await getAuth().setCustomUserClaims(userId, {
    ...existingClaims,
    subscriptionTier: tier,
    subscriptionStatus: status,
    hasFamilyPlus: tier === "familyPlus" && status === "active",
    hasTeacherPro: tier === "teacherPro" && status === "active"
  });
}

// Every live-mode subscription state change must also refresh auth claims so
// refunds, disputes, and failed payments revoke paid access, not just grants.
async function syncSubscriptionClaims(userId: string, runtime: BillingRuntime, result: SubscriptionWriteResult) {
  if (runtime.mode !== "live" || !result.applied) {
    return;
  }

  try {
    await setSubscriptionClaim(userId, result.tier, result.status);
  } catch (error) {
    await writeOperationalLog({
      severity: "error",
      eventName: "subscription_claim_sync_failed",
      message: error instanceof Error ? error.message : "Failed to sync subscription claims.",
      resourceType: runtime.collectionName,
      resourceId: userId,
      metadata: { tier: result.tier, status: result.status }
    });
  }
}

function priceIdForTier(tier: SubscriptionTier, runtime: BillingRuntime) {
  if (tier === "familyPlus") {
    return runtime.mode === "live"
      ? process.env.STRIPE_LIVE_FAMILY_PLUS_PRICE_ID
      : process.env.STRIPE_FAMILY_PLUS_PRICE_ID;
  }

  if (tier === "teacherPro") {
    return runtime.mode === "live"
      ? process.env.STRIPE_LIVE_TEACHER_PRO_PRICE_ID
      : process.env.STRIPE_TEACHER_PRO_PRICE_ID;
  }

  return null;
}

function positiveNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function safeString(value: unknown, fallback: string) {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function timestampMillis(value: unknown) {
  if (!value) {
    return 0;
  }

  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string") {
    return Date.parse(value) || 0;
  }

  if (typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") {
    return value.toMillis();
  }

  if (typeof value === "object" && "toDate" in value && typeof value.toDate === "function") {
    const date = value.toDate();
    return date instanceof Date ? date.getTime() : 0;
  }

  return 0;
}

async function isAssignedTeacher(teacherId: string, studentId: string) {
  const link = await getFirestore().doc(`teacherStudentLinks/${teacherId}_${studentId}`).get();
  return link.exists && link.data()?.status === "active";
}

async function assertCanRequestStudentInsight(requesterId: string, studentId: string, isSuperAdmin = false) {
  if (isSuperAdmin) {
    return;
  }

  if (requesterId === studentId) {
    return;
  }

  if (await isAssignedTeacher(requesterId, studentId)) {
    return;
  }

  const requester = await getFirestore().doc(`users/${requesterId}`).get();

  if (requester.data()?.role === "admin") {
    return;
  }

  throw new HttpsError("permission-denied", "Only assigned teachers, admins, or the student account can request this insight.");
}

function subscriptionCollectionName() {
  return readnestEnvironment === "production" ? "subscriptions" : "testSubscriptions";
}

async function assertCanCreateVoiceClip(userId: string, isSuperAdmin = false) {
  if (isSuperAdmin) {
    return;
  }

  const db = getFirestore();
  const [userDoc, subscriptionDoc] = await Promise.all([
    db.doc(`users/${userId}`).get(),
    db.doc(`${subscriptionCollectionName()}/${userId}`).get()
  ]);
  const role = userDoc.data()?.role;
  const subscription = subscriptionDoc.data() ?? {};
  const tier = subscription.tier;
  const status = subscription.status;

  if (role === "admin") {
    return;
  }

  if (role === "student" && tier === "familyPlus" && status === "active") {
    return;
  }

  if (role === "teacher" && tier === "teacherPro" && status === "active") {
    return;
  }

  throw new HttpsError("permission-denied", "Premium voice activities require an active Family Plus or Teacher Pro subscription.");
}

function sanitizeVoiceText(value: unknown) {
  const text = cleanUserText(value, 260);

  if (text.length < 3) {
    throw new HttpsError("invalid-argument", "Voice text is too short.");
  }

  return text;
}

const premiumVoiceActivityIds = new Set(["echoReader", "voiceQuest"]);

function estimateOpenAiCost(inputTokens: number, outputTokens: number) {
  const inputCost = (inputTokens / 1_000_000) * aiEstimatedInputTokenCostPerMillionUsd;
  const outputCost = (outputTokens / 1_000_000) * aiEstimatedOutputTokenCostPerMillionUsd;
  const total = inputCost + outputCost;

  return Math.round(total * 10000) / 10000;
}

async function createAiAnalysisJob(options: {
  studentId: string;
  requestedBy: string;
  requestKind: AiJobRequestKind;
  consentAccepted: boolean;
  source?: string;
  queuedReason?: string;
}) {
  const createdAt = FieldValue.serverTimestamp();
  const jobRef = await getFirestore().collection("aiAnalysisJobs").add({
    studentId: options.studentId,
    requestedBy: options.requestedBy,
    requestKind: options.requestKind,
    consentAccepted: options.consentAccepted,
    source: options.source ?? "readnest-backend",
    queuedReason: options.queuedReason ?? null,
    status: "queued",
    attempts: 0,
    createdAt,
    updatedAt: createdAt,
    createdBy: options.requestedBy,
    updatedBy: options.requestedBy
  });

  await getFirestore().doc(`users/${options.studentId}/learningCoachState/current`).set({
    studentId: options.studentId,
    activeJobId: jobRef.id,
    activeJobStatus: "queued",
    activeJobRequestKind: options.requestKind,
    lastQueuedAt: createdAt,
    queuedReason: options.queuedReason ?? null,
    updatedAt: createdAt,
    updatedBy: options.requestedBy
  }, { merge: true });

  return jobRef.id;
}

async function runAiAnalysisJob(jobId: string, job: DocumentData) {
  const db = getFirestore();
  const studentId = typeof job.studentId === "string" ? job.studentId : "";

  if (!studentId) {
    await writeOperationalLog({
      severity: "error",
      eventName: "ai_job_invalid",
      message: "AI job is missing studentId.",
      correlationId: jobId,
      resourceType: "aiAnalysisJobs",
      resourceId: jobId
    });
    await db.doc(`aiAnalysisJobs/${jobId}`).set({
      status: "failed",
      error: "Missing studentId",
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: "ai-worker"
    }, { merge: true });
    return;
  }

  await writeOperationalLog({
    severity: "info",
    eventName: "ai_job_started",
    message: "AI analysis job started.",
    correlationId: jobId,
    resourceType: "aiAnalysisJobs",
    resourceId: jobId,
    metadata: {
      studentId,
      requestKind: job.requestKind ?? null
    }
  });

  const runningAt = FieldValue.serverTimestamp();
  await db.doc(`aiAnalysisJobs/${jobId}`).set({
    status: "running",
    attempts: FieldValue.increment(1),
    startedAt: runningAt,
    updatedAt: runningAt,
    updatedBy: "ai-worker"
  }, { merge: true });
  await db.doc(`users/${studentId}/learningCoachState/current`).set({
    studentId,
    activeJobId: jobId,
    activeJobStatus: "running",
    updatedAt: runningAt,
    updatedBy: "ai-worker"
  }, { merge: true });

  try {
    const events = await loadRecentLearningEvents(db, studentId);
    const summary = summarizeLearningEvents(studentId, events);
    let insight = buildRuleBasedInsight(summary);
    let provider = "rule-based";
    let providerError: string | null = null;
    let budgetDecision: AiBudgetDecision | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let actualCostUsd: number | null = null;

    try {
      const apiKey = openAiApiKey.value();

      if (apiKey) {
        budgetDecision = await reserveAiBudget(db, {
          jobId,
          studentId,
          model: aiModel,
          estimatedCostUsd: aiEstimatedCostPerInsightUsd,
          warningLimitUsd: aiWarningLimitUsd,
          hardLimitUsd: aiMonthlyLimitUsd
        });

        if (budgetDecision.allowed) {
          const result = await buildOpenAiInsight({ apiKey, model: aiModel, summary });
          insight = result.insight;
          inputTokens = result.inputTokens;
          outputTokens = result.outputTokens;
          actualCostUsd = estimateOpenAiCost(result.inputTokens, result.outputTokens);
          provider = budgetDecision.mode === "warning" ? "openai-warning" : "openai";

          await recordAiBudgetActual(db, {
            jobId,
            monthKey: budgetDecision.monthKey,
            actualCostUsd: actualCostUsd || budgetDecision.reservedUsd,
            estimatedCostUsd: budgetDecision.reservedUsd,
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens
          });
        } else {
          provider = "budget-fallback";
          providerError = `Monthly AI budget limit reached (${budgetDecision.estimatedMonthlySpendUsd}/${budgetDecision.hardLimitUsd} USD).`;
          await writeOperationalLog({
            severity: "warning",
            eventName: "ai_budget_fallback",
            message: providerError,
            correlationId: jobId,
            resourceType: "aiAnalysisJobs",
            resourceId: jobId,
            metadata: {
              studentId,
              monthKey: budgetDecision.monthKey
            }
          });
        }
      }
    } catch (error) {
      providerError = error instanceof Error ? error.message : "OpenAI provider failed";
      await writeOperationalLog({
        severity: "warning",
        eventName: "ai_provider_fallback",
        message: "OpenAI insight generation failed; using rule-based fallback.",
        correlationId: jobId,
        resourceType: "aiAnalysisJobs",
        resourceId: jobId,
        metadata: { studentId, providerError }
      });
    }

    const insightId = await writeStudentInsight(db, studentId, summary, insight);

    await db.doc(`aiAnalysisJobs/${jobId}`).set({
      status: "succeeded",
      insightId,
      provider,
      providerError,
      model: insight.model,
      budget: budgetDecision,
      inputTokens,
      outputTokens,
      actualCostUsd,
      sourceEventCount: events.length,
      completedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: "ai-worker"
    }, { merge: true });
    await writeOperationalLog({
      severity: "info",
      eventName: "ai_job_succeeded",
      message: "AI analysis job completed.",
      correlationId: jobId,
      resourceType: "aiAnalysisJobs",
      resourceId: jobId,
      metadata: {
        studentId,
        insightId,
        provider,
        sourceEventCount: events.length
      }
    });
  } catch (error) {
    const failedAt = FieldValue.serverTimestamp();
    await db.doc(`aiAnalysisJobs/${jobId}`).set({
      status: "failed",
      error: error instanceof Error ? error.message : "Insight processing failed",
      updatedAt: failedAt,
      updatedBy: "ai-worker"
    }, { merge: true });
    await db.doc(`users/${studentId}/learningCoachState/current`).set({
      studentId,
      activeJobId: jobId,
      activeJobStatus: "failed",
      lastError: error instanceof Error ? error.message : "Insight processing failed",
      updatedAt: failedAt,
      updatedBy: "ai-worker"
    }, { merge: true });
    await writeOperationalLog({
      severity: "error",
      eventName: "ai_job_failed",
      message: error instanceof Error ? error.message : "Insight processing failed",
      correlationId: jobId,
      resourceType: "aiAnalysisJobs",
      resourceId: jobId,
      metadata: { studentId }
    });
    throw error;
  }
}

async function handleSubscription(
  subscription: Stripe.Subscription,
  eventId: string,
  runtime: BillingRuntime,
  eventCreated?: number
) {
  const customerId = typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
  const userId = subscription.metadata.firebaseUid || await findUserIdForCustomer(customerId, runtime);
  const firstItem = subscription.items.data[0];
  const tier = tierFromPrice(firstItem?.price.id, runtime);
  const status = statusFromStripe(subscription.status);

  if (!userId) {
    await writeOperationalLog({
      severity: "warning",
      eventName: "stripe_subscription_unmapped",
      message: "Stripe subscription event has no mapped Firebase user.",
      correlationId: eventId,
      resourceType: "stripeEvent",
      resourceId: eventId,
      metadata: {
        customerId,
        subscriptionId: subscription.id
      }
    });
    return;
  }

  const writeResult = await writeSubscription(
    userId,
    {
      tier,
      status,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscription.id,
      currentPeriodEnd: firstItem?.current_period_end ? firstItem.current_period_end * 1000 : null,
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      lastPaymentError: null
    },
    eventId,
    runtime,
    { eventCreated }
  );
  await syncSubscriptionClaims(userId, runtime, writeResult);
}

async function handleCheckoutCompleted(
  session: Stripe.Checkout.Session,
  eventId: string,
  runtime: BillingRuntime,
  eventCreated?: number
) {
  const userId = session.metadata?.firebaseUid || session.client_reference_id;
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id;
  const subscriptionId = typeof session.subscription === "string" ? session.subscription : session.subscription?.id;

  if (!userId || !customerId) {
    await writeOperationalLog({
      severity: "warning",
      eventName: "stripe_checkout_missing_user",
      message: "Checkout completed without Firebase user metadata.",
      correlationId: eventId,
      resourceType: "stripeEvent",
      resourceId: eventId,
      metadata: { sessionId: session.id }
    });
    return;
  }

  if (subscriptionId) {
    const subscription = await stripeClient(runtime).subscriptions.retrieve(subscriptionId);
    await handleSubscription(subscription, eventId, runtime, eventCreated);
    return;
  }

  // Non-subscription checkout (e.g. a one-time payment) must never downgrade
  // an already-active subscription document.
  await writeSubscription(userId, {
    status: "checkoutStarted",
    stripeCustomerId: customerId,
    stripeSubscriptionId: null
  }, eventId, runtime, { eventCreated, skipIfActive: true });
}

async function handleInvoicePaymentFailed(
  invoice: Stripe.Invoice,
  eventId: string,
  runtime: BillingRuntime,
  eventCreated?: number
) {
  const customerId = typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;
  const userId = customerId ? await findUserIdForCustomer(customerId, runtime) : null;

  if (!userId) {
    await writeOperationalLog({
      severity: "warning",
      eventName: "stripe_invoice_failure_unmapped",
      message: "Invoice failure has no mapped Firebase user.",
      correlationId: eventId,
      resourceType: "stripeEvent",
      resourceId: eventId,
      metadata: { invoiceId: invoice.id }
    });
    return;
  }

  const writeResult = await writeSubscription(userId, {
    status: "pastDue",
    lastPaymentError: invoice.last_finalization_error?.message ?? "invoice.payment_failed"
  }, eventId, runtime, { eventCreated });
  await syncSubscriptionClaims(userId, runtime, writeResult);
}

async function handleRefundOrDispute(
  charge: Stripe.Charge,
  eventId: string,
  status: SubscriptionStatus,
  runtime: BillingRuntime,
  eventCreated?: number
) {
  const customerId = typeof charge.customer === "string" ? charge.customer : charge.customer?.id;
  const userId = customerId ? await findUserIdForCustomer(customerId, runtime) : null;

  if (!userId) {
    await writeOperationalLog({
      severity: "warning",
      eventName: "stripe_charge_unmapped",
      message: "Refund or dispute has no mapped Firebase user.",
      correlationId: eventId,
      resourceType: "stripeEvent",
      resourceId: eventId,
      metadata: { chargeId: charge.id }
    });
    return;
  }

  const writeResult = await writeSubscription(userId, {
    status,
    lastPaymentError: status === "canceled" ? "refund_or_dispute" : "payment_dispute"
  }, eventId, runtime, { eventCreated });
  await syncSubscriptionClaims(userId, runtime, writeResult);
}

async function handleDispute(dispute: Stripe.Dispute, eventId: string, runtime: BillingRuntime, eventCreated?: number) {
  if (!dispute.charge || typeof dispute.charge !== "string") {
    await writeOperationalLog({
      severity: "warning",
      eventName: "stripe_dispute_missing_charge",
      message: "Dispute event has no charge id.",
      correlationId: eventId,
      resourceType: "stripeEvent",
      resourceId: eventId,
      metadata: { disputeId: dispute.id }
    });
    return;
  }

  const charge = await stripeClient(runtime).charges.retrieve(dispute.charge);
  await handleRefundOrDispute(charge, eventId, "pastDue", runtime, eventCreated);
}

function createStripeWebhook(runtime: BillingRuntime) {
  return onRequest(
    {
      secrets: [runtime.secretKey, runtime.webhookSecret],
      region: "us-central1",
      cors: false
    },
    async (request, response) => {
      const signature = request.header("stripe-signature");

      if (!signature) {
        response.status(400).send("Missing Stripe signature");
        return;
      }

      let event: Stripe.Event;

      try {
        event = stripeClient(runtime).webhooks.constructEvent(
          request.rawBody,
          signature,
          runtime.webhookSecret.value()
        );
        assertStripeEventMode(event, runtime);
      } catch (error) {
        response.status(400).send(`Invalid Stripe signature: ${error instanceof Error ? error.message : "unknown error"}`);
        return;
      }

      try {
        switch (event.type) {
          case "checkout.session.completed":
            await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session, event.id, runtime, event.created);
            break;
          case "customer.subscription.created":
          case "customer.subscription.updated":
          case "customer.subscription.deleted":
            await handleSubscription(event.data.object as Stripe.Subscription, event.id, runtime, event.created);
            break;
          case "invoice.payment_failed":
            await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice, event.id, runtime, event.created);
            break;
          case "charge.refunded": {
            const charge = event.data.object as Stripe.Charge;

            // charge.refunded fires for partial refunds too; only a fully
            // refunded charge should cancel paid access.
            if (charge.refunded === true) {
              await handleRefundOrDispute(charge, event.id, "canceled", runtime, event.created);
            } else {
              await writeOperationalLog({
                severity: "info",
                eventName: "stripe_partial_refund_ignored",
                message: "Partial refund received; subscription access unchanged.",
                correlationId: event.id,
                resourceType: "stripeEvent",
                resourceId: event.id,
                metadata: { chargeId: charge.id }
              });
            }
            break;
          }
          case "charge.dispute.created":
            await handleDispute(event.data.object as Stripe.Dispute, event.id, runtime, event.created);
            break;
          default:
            break;
        }

        await writeOperationalLog({
          severity: "info",
          eventName: "stripe_webhook_processed",
          message: `Stripe ${runtime.mode} webhook event processed.`,
          correlationId: event.id,
          resourceType: "stripeEvent",
          resourceId: event.id,
          metadata: { type: event.type, stripeMode: runtime.mode }
        });
        response.status(200).json({ received: true });
      } catch (error) {
        await writeOperationalLog({
          severity: "error",
          eventName: "stripe_webhook_failed",
          message: error instanceof Error ? error.message : "Stripe webhook handling failed.",
          correlationId: event.id,
          resourceType: "stripeEvent",
          resourceId: event.id,
          metadata: { type: event.type, stripeMode: runtime.mode }
        });
        response.status(500).send("Webhook handling failed");
      }
    }
  );
}

export const stripeWebhook = isProductionEnvironment ? createStripeWebhook(liveBillingRuntime) : undefined;
export const stripeWebhookTest = createStripeWebhook(testBillingRuntime);

function createPortalFunction(runtime: BillingRuntime) {
  return onCall(
    {
      secrets: [runtime.secretKey],
      region: "us-central1",
      enforceAppCheck
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Sign in before managing billing.");
      }

      await enforceUserRateLimit({
        userId: request.auth.uid,
        action: "billingPortal",
        maxAttempts: 6,
        windowMs: 10 * 60 * 1000
      });

      const subscription = await getFirestore()
        .doc(`${runtime.collectionName}/${request.auth.uid}`)
        .get();
      const stripeCustomerId = subscription.data()?.stripeCustomerId;

      if (!stripeCustomerId || typeof stripeCustomerId !== "string") {
        throw new HttpsError("failed-precondition", "No Stripe customer is linked to this account yet.");
      }

      const session = await stripeClient(runtime).billingPortal.sessions.create({
        customer: stripeCustomerId,
        return_url: `${runtime.appBaseUrl}#/account`
      });

      return { url: session.url };
    }
  );
}

export const createBillingPortalSession = isProductionEnvironment ? createPortalFunction(liveBillingRuntime) : undefined;
export const createBillingPortalSessionTest = createPortalFunction(testBillingRuntime);

function createCheckoutFunction(runtime: BillingRuntime) {
  return onCall(
    {
      secrets: [runtime.secretKey],
      region: "us-central1",
      enforceAppCheck
    },
    async (request) => {
      if (!request.auth) {
        throw new HttpsError("unauthenticated", "Sign in before starting checkout.");
      }

      await enforceUserRateLimit({
        userId: request.auth.uid,
        action: "checkout",
        maxAttempts: 5,
        windowMs: 15 * 60 * 1000
      });

      const requestedTier = request.data?.tier;

      if (requestedTier !== "familyPlus" && requestedTier !== "teacherPro") {
        throw new HttpsError("invalid-argument", "Choose Family Plus or Teacher Pro.");
      }

      const db = getFirestore();
      const userId = request.auth.uid;
      const userDoc = await db.doc(`users/${userId}`).get();
      const userProfile = userDoc.data() ?? {};
      const role = typeof userProfile.role === "string" ? userProfile.role : "";

      if (!userDoc.exists || (role !== "student" && role !== "teacher" && role !== "admin")) {
        throw new HttpsError("failed-precondition", "Finish account setup before starting checkout.");
      }

      if (requestedTier === "familyPlus" && role !== "student" && !hasSuperAdminClaim(request)) {
        throw new HttpsError("permission-denied", "Family Plus is only available for student or parent accounts.");
      }

      if (requestedTier === "teacherPro" && role !== "teacher" && role !== "admin" && !hasSuperAdminClaim(request)) {
        throw new HttpsError("permission-denied", "Teacher Pro is only available for teacher accounts.");
      }

      const priceId = priceIdForTier(requestedTier, runtime);

      if (!priceId) {
        throw new HttpsError("failed-precondition", `Stripe ${runtime.mode} price ID is not configured for this plan.`);
      }

      const stripe = stripeClient(runtime);
      const subscriptionRef = db.doc(`${runtime.collectionName}/${userId}`);
      const subscriptionDoc = await subscriptionRef.get();
      let stripeCustomerId = subscriptionDoc.data()?.stripeCustomerId;

      if (typeof stripeCustomerId !== "string" || !stripeCustomerId) {
        const customer = await stripe.customers.create({
          email: typeof userProfile.email === "string" ? userProfile.email : (request.auth.token.email as string | undefined),
          name: typeof userProfile.displayName === "string" ? userProfile.displayName : undefined,
          metadata: {
            firebaseUid: userId,
            role,
            firebaseProjectId: runtimeFirebaseProjectId ?? "unknown",
            stripeMode: runtime.mode
          }
        });
        stripeCustomerId = customer.id;
      }

      await subscriptionRef.set({
        userId,
        tier: requestedTier,
        status: "checkoutStarted",
        source: "stripe",
        stripeCustomerId,
        environment: runtime.mode === "live" ? "production" : "development",
        stripeMode: runtime.mode,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: userId
      }, { merge: true });

      const session = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer: stripeCustomerId,
        client_reference_id: userId,
        line_items: [
          {
            price: priceId,
            quantity: 1
          }
        ],
        allow_promotion_codes: true,
        success_url: `${runtime.appBaseUrl}#/account`,
        cancel_url: `${runtime.appBaseUrl}#/account`,
        metadata: {
          firebaseUid: userId,
          tier: requestedTier,
          role,
          stripeMode: runtime.mode
        },
        subscription_data: {
          metadata: {
            firebaseUid: userId,
            tier: requestedTier,
            role,
            stripeMode: runtime.mode
          }
        }
      });

      if (!session.url) {
        throw new HttpsError("internal", "Stripe did not return a checkout URL.");
      }

      await writeOperationalLog({
        severity: "info",
        eventName: "stripe_checkout_session_created",
        message: `Stripe ${runtime.mode} checkout session created.`,
        correlationId: session.id,
        resourceType: "stripeCheckoutSession",
        resourceId: session.id,
        metadata: {
          userId,
          tier: requestedTier,
          role,
          stripeMode: runtime.mode
        }
      });

      return { url: session.url };
    }
  );
}

export const createCheckoutSession = isProductionEnvironment ? createCheckoutFunction(liveBillingRuntime) : undefined;
export const createCheckoutSessionTest = createCheckoutFunction(testBillingRuntime);

/*
  Billing functions above intentionally keep Stripe test and live mode isolated
  while sharing the non-billing Firebase application backend.
*/
/* legacy billing implementation removed below */
/*
export const stripeWebhookLegacy = onRequest(
  {
    secrets: [stripeSecretKey, stripeWebhookSecret],
    region: "us-central1",
    cors: false
  },
  async (request, response) => {
    const signature = request.header("stripe-signature");

    if (!signature) {
      response.status(400).send("Missing Stripe signature");
      return;
    }

    let event: Stripe.Event;

    try {
      event = stripeClient().webhooks.constructEvent(
        request.rawBody,
        signature,
        stripeWebhookSecret.value()
      );
      assertStripeEventMode(event);
    } catch (error) {
      response.status(400).send(`Invalid Stripe signature: ${error instanceof Error ? error.message : "unknown error"}`);
      return;
    }

    try {
      switch (event.type) {
        case "checkout.session.completed":
          await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session, event.id);
          break;
        case "customer.subscription.created":
        case "customer.subscription.updated":
        case "customer.subscription.deleted":
          await handleSubscription(event.data.object as Stripe.Subscription, event.id);
          break;
        case "invoice.payment_failed":
          await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice, event.id);
          break;
        case "charge.refunded":
          await handleRefundOrDispute(event.data.object as Stripe.Charge, event.id, "canceled");
          break;
        case "charge.dispute.created":
          await handleDispute(event.data.object as Stripe.Dispute, event.id);
          break;
        default:
          break;
      }

      await writeOperationalLog({
        severity: "info",
        eventName: "stripe_webhook_processed",
        message: "Stripe webhook event processed.",
        correlationId: event.id,
        resourceType: "stripeEvent",
        resourceId: event.id,
        metadata: { type: event.type }
      });
      response.status(200).json({ received: true });
    } catch (error) {
      await writeOperationalLog({
        severity: "error",
        eventName: "stripe_webhook_failed",
        message: error instanceof Error ? error.message : "Stripe webhook handling failed.",
        correlationId: event.id,
        resourceType: "stripeEvent",
        resourceId: event.id,
        metadata: { type: event.type }
      });
      response.status(500).send("Webhook handling failed");
    }
  }
);

export const createBillingPortalSession = onCall(
  {
    secrets: [stripeSecretKey],
    region: "us-central1",
    enforceAppCheck
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before managing billing.");
    }

    await enforceUserRateLimit({
      userId: request.auth.uid,
      action: "billingPortal",
      maxAttempts: 6,
      windowMs: 10 * 60 * 1000
    });

    const subscription = await getFirestore().doc(`subscriptions/${request.auth.uid}`).get();
    const stripeCustomerId = subscription.data()?.stripeCustomerId;

    if (!stripeCustomerId || typeof stripeCustomerId !== "string") {
      throw new HttpsError("failed-precondition", "No Stripe customer is linked to this account yet.");
    }

    const session = await stripeClient().billingPortal.sessions.create({
      customer: stripeCustomerId,
      return_url: `${appBaseUrl}#/account`
    });

    return { url: session.url };
  }
);

export const createCheckoutSessionLegacy = onCall(
  {
    secrets: [stripeSecretKey],
    region: "us-central1",
    enforceAppCheck
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before starting checkout.");
    }

    await enforceUserRateLimit({
      userId: request.auth.uid,
      action: "checkout",
      maxAttempts: 5,
      windowMs: 15 * 60 * 1000
    });

    const requestedTier = request.data?.tier;

    if (requestedTier !== "familyPlus" && requestedTier !== "teacherPro") {
      throw new HttpsError("invalid-argument", "Choose Family Plus or Teacher Pro.");
    }

    const db = getFirestore();
    const userId = request.auth.uid;
    const userDoc = await db.doc(`users/${userId}`).get();
    const userProfile = userDoc.data() ?? {};
    const role = typeof userProfile.role === "string" ? userProfile.role : "";

    if (!userDoc.exists || (role !== "student" && role !== "teacher" && role !== "admin")) {
      throw new HttpsError("failed-precondition", "Finish account setup before starting checkout.");
    }

    if (requestedTier === "familyPlus" && role !== "student" && !hasSuperAdminClaim(request)) {
      throw new HttpsError("permission-denied", "Family Plus is only available for student or parent accounts.");
    }

    if (requestedTier === "teacherPro" && role !== "teacher" && role !== "admin" && !hasSuperAdminClaim(request)) {
      throw new HttpsError("permission-denied", "Teacher Pro is only available for teacher accounts.");
    }

    const priceId = priceIdForTier(requestedTier);

    if (!priceId) {
      throw new HttpsError("failed-precondition", "Stripe price ID is not configured for this plan.");
    }

    const stripe = stripeClient();
    const subscriptionRef = db.doc(`subscriptions/${userId}`);
    const subscriptionDoc = await subscriptionRef.get();
    let stripeCustomerId = subscriptionDoc.data()?.stripeCustomerId;

    if (typeof stripeCustomerId !== "string" || !stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: typeof userProfile.email === "string" ? userProfile.email : (request.auth.token.email as string | undefined),
        name: typeof userProfile.displayName === "string" ? userProfile.displayName : undefined,
        metadata: {
          firebaseUid: userId,
          role
        }
      });
      stripeCustomerId = customer.id;
    }

    await subscriptionRef.set({
      userId,
      tier: requestedTier,
      status: "checkoutStarted",
      source: "stripe",
      stripeCustomerId,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: userId
    }, { merge: true });

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: stripeCustomerId,
      client_reference_id: userId,
      line_items: [
        {
          price: priceId,
          quantity: 1
        }
      ],
      allow_promotion_codes: true,
      success_url: `${appBaseUrl}#/account`,
      cancel_url: `${appBaseUrl}#/account`,
      metadata: {
        firebaseUid: userId,
        tier: requestedTier,
        role
      },
      subscription_data: {
        metadata: {
          firebaseUid: userId,
          tier: requestedTier,
          role
        }
      }
    });

    if (!session.url) {
      throw new HttpsError("internal", "Stripe did not return a checkout URL.");
    }

    await writeOperationalLog({
      severity: "info",
      eventName: "stripe_checkout_session_created",
      message: "Stripe checkout session created.",
      correlationId: session.id,
      resourceType: "subscriptions",
      resourceId: userId,
      metadata: {
        tier: requestedTier,
        role
      }
    });

    return { url: session.url };
  }
);
*/

export const claimPlacementStudent = onCall(
  {
    region: "us-central1",
    enforceAppCheck
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in as a teacher before claiming a student.");
    }

    const teacherId = request.auth.uid;
    await enforceUserRateLimit({
      userId: teacherId,
      action: "claimStudent",
      maxAttempts: 10,
      windowMs: 10 * 60 * 1000
    });

    const studentId = typeof request.data?.studentId === "string" ? request.data.studentId.trim() : "";

    if (!studentId || studentId === teacherId) {
      throw new HttpsError("invalid-argument", "Choose a valid unassigned student.");
    }

    const db = getFirestore();
    const studentAuth = await getAuth().getUser(studentId);
    const teacherRef = db.doc(`users/${teacherId}`);
    const teacherProfileRef = db.doc(`teacherProfiles/${teacherId}`);
    const teacherDirectoryRef = db.doc(`teacherDirectory/${teacherId}`);
    const queueRef = db.doc(`studentPlacementQueue/${studentId}`);
    const linkRef = db.doc(`teacherStudentLinks/${teacherId}_${studentId}`);

    await db.runTransaction(async (transaction: Transaction) => {
      const [teacherDoc, teacherProfileDoc, teacherDirectoryDoc, queueDoc, existingLinkDoc] = await Promise.all([
        transaction.get(teacherRef),
        transaction.get(teacherProfileRef),
        transaction.get(teacherDirectoryRef),
        transaction.get(queueRef),
        transaction.get(linkRef)
      ]);

      const teacher = teacherDoc.data() ?? {};
      const teacherProfile = teacherProfileDoc.data() ?? {};
      const teacherDirectory = teacherDirectoryDoc.data() ?? {};
      const role = teacher.role;

      if (role !== "teacher" && role !== "admin" && !hasSuperAdminClaim(request)) {
        throw new HttpsError("permission-denied", "Only teacher accounts can claim unassigned students.");
      }

      const queue = queueDoc.data();

      if (!queueDoc.exists || queue?.status !== "unassigned") {
        throw new HttpsError("failed-precondition", "This student is no longer in the unassigned holding space.");
      }

      if (existingLinkDoc.exists && existingLinkDoc.data()?.status === "active") {
        return;
      }

      const maxStudentLoad =
        positiveNumber(teacherProfile.maxStudentLoad)
        ?? positiveNumber(teacherDirectory.maxStudentLoad)
        ?? defaultTeacherCapacity;
      const activeStudentCount =
        positiveNumber(teacherDirectory.activeStudentCount)
        ?? positiveNumber(teacherProfile.activeStudentCount)
        ?? 0;

      if (activeStudentCount >= maxStudentLoad) {
        throw new HttpsError("resource-exhausted", `This teacher already has ${maxStudentLoad} active students.`);
      }

      const teacherName = safeString(teacherProfile.displayName, safeString(teacherDirectory.displayName, "Teacher"));
      const teacherEmail = typeof teacherProfile.email === "string"
        ? teacherProfile.email
        : typeof teacherDirectory.email === "string"
          ? teacherDirectory.email
          : null;
      const studentName = safeString(queue.studentName, "Student");
      const studentEmail = studentAuth.email ?? null;
      const latestProgressSnapshot = queue.latestProgressSnapshot ?? null;
      const now = FieldValue.serverTimestamp();

      transaction.set(linkRef, {
        teacherId,
        teacherName,
        teacherEmail,
        studentId,
        studentName,
        studentEmail,
        status: "active",
        latestProgressSnapshot,
        requestedAt: queue.createdAt ?? now,
        updatedAt: now,
        createdBy: "placement-queue",
        updatedBy: teacherId
      }, { merge: true });

      transaction.set(queueRef, {
        status: "assigned",
        assignedTeacherId: teacherId,
        assignedTeacherName: teacherName,
        holdingTeacherName: null,
        assignedAt: now,
        updatedAt: now,
        updatedBy: teacherId
      }, { merge: true });

      transaction.set(teacherDirectoryRef, {
        activeStudentCount: FieldValue.increment(1),
        updatedAt: now,
        updatedBy: teacherId
      }, { merge: true });

      transaction.set(teacherProfileRef, {
        activeStudentCount: FieldValue.increment(1),
        updatedAt: now,
        updatedBy: teacherId
      }, { merge: true });
    });

    return {
      linkId: `${teacherId}_${studentId}`,
      status: "active"
    };
  }
);

export const updateTeacherAssignmentStatus = onCall(
  {
    region: "us-central1",
    enforceAppCheck
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in as a teacher before updating a student request.");
    }

    const teacherId = request.auth.uid;
    const linkId = cleanUserText(request.data?.linkId, 160);
    const nextStatus = cleanUserText(request.data?.status, 20);

    if (!linkId || (nextStatus !== "active" && nextStatus !== "declined")) {
      throw new HttpsError("invalid-argument", "Choose a valid student request and status.");
    }

    await enforceUserRateLimit({
      userId: teacherId,
      action: "manageAssignment",
      maxAttempts: 20,
      windowMs: 10 * 60 * 1000
    });

    const db = getFirestore();
    const teacherRef = db.doc(`users/${teacherId}`);
    const teacherProfileRef = db.doc(`teacherProfiles/${teacherId}`);
    const teacherDirectoryRef = db.doc(`teacherDirectory/${teacherId}`);
    const linkRef = db.doc(`teacherStudentLinks/${linkId}`);

    await db.runTransaction(async (transaction) => {
      const [teacherDoc, teacherProfileDoc, teacherDirectoryDoc, linkDoc] = await Promise.all([
        transaction.get(teacherRef),
        transaction.get(teacherProfileRef),
        transaction.get(teacherDirectoryRef),
        transaction.get(linkRef)
      ]);
      const teacher = teacherDoc.data() ?? {};
      const link = linkDoc.data() ?? {};

      if (!linkDoc.exists || link.teacherId !== teacherId) {
        throw new HttpsError("permission-denied", "This student request is not assigned to your teacher account.");
      }

      if (teacher.role !== "teacher" && teacher.role !== "admin" && !hasSuperAdminClaim(request)) {
        throw new HttpsError("permission-denied", "Only teacher accounts can manage student requests.");
      }

      if (link.status !== "requested" && link.status !== nextStatus) {
        throw new HttpsError("failed-precondition", "This student request has already been resolved.");
      }

      const teacherProfile = teacherProfileDoc.data() ?? {};
      const teacherDirectory = teacherDirectoryDoc.data() ?? {};
      const maxStudentLoad =
        positiveNumber(teacherProfile.maxStudentLoad)
        ?? positiveNumber(teacherDirectory.maxStudentLoad)
        ?? defaultTeacherCapacity;
      const activeStudentCount =
        positiveNumber(teacherDirectory.activeStudentCount)
        ?? positiveNumber(teacherProfile.activeStudentCount)
        ?? 0;
      const isActivating = nextStatus === "active" && link.status !== "active";

      if (isActivating && activeStudentCount >= maxStudentLoad) {
        throw new HttpsError("resource-exhausted", `This teacher already has ${maxStudentLoad} active students.`);
      }

      const now = FieldValue.serverTimestamp();
      transaction.set(linkRef, {
        status: nextStatus,
        updatedAt: now,
        updatedBy: teacherId
      }, { merge: true });

      const studentId = typeof link.studentId === "string" ? link.studentId : "";

      if (studentId) {
        const queueRef = db.doc(`studentPlacementQueue/${studentId}`);

        if (nextStatus === "active") {
          transaction.set(queueRef, {
            status: "assigned",
            assignedTeacherId: teacherId,
            assignedTeacherName: safeString(link.teacherName, safeString(teacherProfile.displayName, "Teacher")),
            holdingTeacherName: null,
            assignedAt: now,
            updatedAt: now,
            updatedBy: teacherId
          }, { merge: true });
        } else {
          transaction.set(queueRef, {
            status: "unassigned",
            requestedTeacherId: null,
            requestedTeacherName: null,
            holdingTeacherName: "ReadNest holding space",
            updatedAt: now,
            updatedBy: teacherId
          }, { merge: true });
        }
      }

      if (isActivating) {
        transaction.set(teacherDirectoryRef, {
          activeStudentCount: FieldValue.increment(1),
          updatedAt: now,
          updatedBy: teacherId
        }, { merge: true });
        transaction.set(teacherProfileRef, {
          activeStudentCount: FieldValue.increment(1),
          updatedAt: now,
          updatedBy: teacherId
        }, { merge: true });
      }
    });

    if (nextStatus === "active") {
      const link = await linkRef.get();
      const studentId = typeof link.data()?.studentId === "string" ? link.data()?.studentId : "";

      if (studentId) {
        const competingRequests = await db.collection("teacherStudentLinks")
          .where("studentId", "==", studentId)
          .get();
        const batch = db.batch();

        competingRequests.docs.forEach((requestDoc) => {
          if (requestDoc.id !== linkId && requestDoc.data().status === "requested") {
            batch.set(requestDoc.ref, {
              status: "declined",
              updatedAt: FieldValue.serverTimestamp(),
              updatedBy: "assignment-worker"
            }, { merge: true });
          }
        });

        if (!competingRequests.empty) {
          await batch.commit();
        }
      }
    }

    return { linkId, status: nextStatus };
  }
);

export const acceptTeacherInvite = onCall(
  {
    region: "us-central1",
    enforceAppCheck
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before using a teacher invite code.");
    }

    const studentId = request.auth.uid;
    await enforceUserRateLimit({
      userId: studentId,
      action: "acceptInvite",
      maxAttempts: 10,
      windowMs: 10 * 60 * 1000
    });

    const code = cleanUserText(request.data?.code, 40).toUpperCase();

    if (code.length < 4) {
      throw new HttpsError("invalid-argument", "Enter the invite code your teacher shared.");
    }

    const db = getFirestore();
    const studentDoc = await db.doc(`users/${studentId}`).get();
    const studentProfile = studentDoc.data() ?? {};

    if (studentProfile.role !== "student" && !hasSuperAdminClaim(request)) {
      throw new HttpsError("permission-denied", "Only student accounts can accept a teacher invite.");
    }

    const inviteQuery = await db.collection("teacherInvites")
      .where("code", "==", code)
      .limit(1)
      .get();
    const inviteDoc = inviteQuery.docs[0];

    if (!inviteDoc) {
      throw new HttpsError("not-found", "That invite code was not found. Check the code with your teacher.");
    }

    const inviteRef = inviteDoc.ref;
    const teacherId = typeof inviteDoc.data().teacherId === "string" ? inviteDoc.data().teacherId : "";

    if (!teacherId || teacherId === studentId) {
      throw new HttpsError("failed-precondition", "This invite code is not usable for this account.");
    }

    const teacherProfileRef = db.doc(`teacherProfiles/${teacherId}`);
    const teacherDirectoryRef = db.doc(`teacherDirectory/${teacherId}`);
    const linkRef = db.doc(`teacherStudentLinks/${teacherId}_${studentId}`);
    const queueRef = db.doc(`studentPlacementQueue/${studentId}`);
    let resultStatus: "active" | "requested" = "requested";
    let teacherNameResult = "Teacher";

    await db.runTransaction(async (transaction) => {
      const [inviteSnapshot, teacherProfileDoc, teacherDirectoryDoc, existingLinkDoc] = await Promise.all([
        transaction.get(inviteRef),
        transaction.get(teacherProfileRef),
        transaction.get(teacherDirectoryRef),
        transaction.get(linkRef)
      ]);
      const invite = inviteSnapshot.data() ?? {};

      if (invite.status !== "active") {
        throw new HttpsError("failed-precondition", "This invite code is no longer active.");
      }

      const expiresAtMs = timestampMillis(invite.expiresAt);

      if (expiresAtMs && expiresAtMs < Date.now()) {
        transaction.set(inviteRef, {
          status: "expired",
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: "invite-worker"
        }, { merge: true });
        throw new HttpsError("failed-precondition", "This invite code has expired. Ask your teacher for a new one.");
      }

      if (existingLinkDoc.exists && existingLinkDoc.data()?.status === "active") {
        throw new HttpsError("already-exists", "This teacher is already connected to your account.");
      }

      const teacherProfile = teacherProfileDoc.data() ?? {};
      const teacherDirectory = teacherDirectoryDoc.data() ?? {};
      const autoApprove = invite.autoApprove === true;
      const teacherName = safeString(teacherProfile.displayName, safeString(teacherDirectory.displayName, "Teacher"));
      const teacherEmail = typeof teacherProfile.email === "string"
        ? teacherProfile.email
        : typeof teacherDirectory.email === "string"
          ? teacherDirectory.email
          : null;
      const studentName = safeString(studentProfile.displayName, "Student");
      const now = FieldValue.serverTimestamp();

      if (autoApprove) {
        const maxStudentLoad =
          positiveNumber(teacherProfile.maxStudentLoad)
          ?? positiveNumber(teacherDirectory.maxStudentLoad)
          ?? defaultTeacherCapacity;
        const activeStudentCount =
          positiveNumber(teacherDirectory.activeStudentCount)
          ?? positiveNumber(teacherProfile.activeStudentCount)
          ?? 0;

        if (activeStudentCount >= maxStudentLoad) {
          throw new HttpsError("resource-exhausted", "This teacher's roster is full. Ask them for a new invite later.");
        }
      }

      const linkStatus = autoApprove ? "active" : "requested";

      transaction.set(linkRef, {
        teacherId,
        teacherName,
        teacherEmail,
        studentId,
        studentName,
        studentEmail: typeof studentProfile.email === "string" ? studentProfile.email : null,
        status: linkStatus,
        inviteId: inviteSnapshot.id,
        requestedAt: now,
        updatedAt: now,
        createdBy: "teacher-invite",
        updatedBy: studentId
      }, { merge: true });

      transaction.set(inviteRef, {
        status: "accepted",
        acceptedBy: studentId,
        acceptedAt: now,
        updatedAt: now,
        updatedBy: studentId
      }, { merge: true });

      if (autoApprove) {
        transaction.set(queueRef, {
          studentId,
          status: "assigned",
          assignedTeacherId: teacherId,
          assignedTeacherName: teacherName,
          holdingTeacherName: null,
          assignedAt: now,
          updatedAt: now,
          updatedBy: "teacher-invite"
        }, { merge: true });
        transaction.set(teacherDirectoryRef, {
          activeStudentCount: FieldValue.increment(1),
          updatedAt: now,
          updatedBy: "teacher-invite"
        }, { merge: true });
        transaction.set(teacherProfileRef, {
          activeStudentCount: FieldValue.increment(1),
          updatedAt: now,
          updatedBy: "teacher-invite"
        }, { merge: true });
      }

      resultStatus = linkStatus;
      teacherNameResult = teacherName;
    });

    await writeOperationalLog({
      severity: "info",
      eventName: "teacher_invite_accepted",
      message: `Teacher invite accepted with ${resultStatus} assignment.`,
      resourceType: "teacherInvites",
      resourceId: inviteRef.id,
      metadata: { teacherId, studentId, status: resultStatus }
    });

    return {
      status: resultStatus,
      teacherName: teacherNameResult,
      linkId: `${teacherId}_${studentId}`
    };
  }
);

export const requestStudentInsight = onCall(
  {
    region: "us-central1",
    enforceAppCheck
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before requesting recommendations.");
    }

    await enforceUserRateLimit({
      userId: request.auth.uid,
      action: "studentInsight",
      maxAttempts: 4,
      windowMs: 60 * 60 * 1000
    });

    const consentAccepted = request.data?.consentAccepted === true;
    const studentId = typeof request.data?.studentId === "string" ? request.data.studentId : request.auth.uid;

    if (!consentAccepted) {
      throw new HttpsError("failed-precondition", "Parent or teacher consent is required before AI-assisted recommendations.");
    }

    await assertCanRequestStudentInsight(request.auth.uid, studentId, hasSuperAdminClaim(request));
    const jobId = await createAiAnalysisJob({
      studentId,
      requestedBy: request.auth.uid,
      requestKind: "teacherRequested",
      consentAccepted
    });

    return {
      jobId,
      status: "queued",
      message: "Insight request recorded. The backend worker will generate an evidence-based summary asynchronously."
    };
  }
);

export const createLearningRecommendation = onCall(
  {
    region: "us-central1",
    enforceAppCheck
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before requesting recommendations.");
    }

    await enforceUserRateLimit({
      userId: request.auth.uid,
      action: "learningRecommendation",
      maxAttempts: 4,
      windowMs: 60 * 60 * 1000
    });

    const consentAccepted = request.data?.consentAccepted === true;

    if (!consentAccepted) {
      throw new HttpsError("failed-precondition", "Parent or teacher consent is required before AI-assisted recommendations.");
    }

    const jobId = await createAiAnalysisJob({
      studentId: request.auth.uid,
      requestedBy: request.auth.uid,
      requestKind: "legacyRecommendation",
      consentAccepted,
      source: "legacy-callable"
    });

    return {
      jobId,
      status: "queued",
      message: "Recommendation request recorded. The backend worker will generate an evidence-based summary asynchronously."
    };
  }
);

export const createActivityVoiceClip = onCall(
  {
    region: "us-central1",
    enforceAppCheck,
    secrets: [elevenLabsApiKey],
    maxInstances: 10,
    timeoutSeconds: 30,
    memory: "256MiB"
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before using premium voice activities.");
    }

    const userId = request.auth.uid;
    const activityId = cleanUserText(request.data?.activityId, 60);
    const roundKey = cleanUserText(request.data?.roundKey, 100);
    const text = sanitizeVoiceText(request.data?.text);

    if (!premiumVoiceActivityIds.has(activityId)) {
      throw new HttpsError("invalid-argument", "Voice narration is available only for premium voice activities.");
    }

    await enforceUserRateLimit({
      userId,
      action: "voiceClip",
      maxAttempts: 20,
      windowMs: 60 * 60 * 1000
    });
    await assertCanCreateVoiceClip(userId, hasSuperAdminClaim(request));

    const apiKey = elevenLabsApiKey.value();

    if (!apiKey) {
      throw new HttpsError("failed-precondition", "Premium voice provider is not configured yet.");
    }

    const voiceId = process.env.ELEVENLABS_VOICE_ID ?? "EXAVITQu4vr4xnSDxMaL";
    const modelId = process.env.ELEVENLABS_MODEL_ID ?? "eleven_multilingual_v2";
    const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "xi-api-key": apiKey
      },
      body: JSON.stringify({
        text,
        model_id: modelId,
        voice_settings: {
          stability: 0.58,
          similarity_boost: 0.78,
          style: 0.25,
          use_speaker_boost: true
        }
      })
    });

    if (!response.ok) {
      const providerMessage = await response.text().catch(() => "");

      await writeOperationalLog({
        severity: "warning",
        eventName: "elevenlabs_voice_clip_failed",
        message: `ElevenLabs returned ${response.status}.`,
        resourceType: "activityVoiceClip",
        resourceId: `${activityId}:${roundKey}`,
        metadata: {
          userId,
          activityId,
          status: response.status,
          providerMessage: providerMessage.slice(0, 240)
        }
      });

      throw new HttpsError("unavailable", "Premium voice could not be created right now.");
    }

    const contentType = response.headers.get("content-type") ?? "audio/mpeg";
    const audioBytes = Buffer.from(await response.arrayBuffer());

    await writeOperationalLog({
      severity: "info",
      eventName: "elevenlabs_voice_clip_created",
      message: "Premium activity voice clip created.",
      resourceType: "activityVoiceClip",
      resourceId: `${activityId}:${roundKey}`,
      metadata: {
        userId,
        activityId,
        byteLength: audioBytes.byteLength,
        modelId
      }
    });

    return {
      provider: "elevenLabs",
      audioMimeType: contentType,
      audioBase64: audioBytes.toString("base64")
    };
  }
);

export const submitSupportCase = onCall(
  {
    region: "us-central1",
    enforceAppCheck
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in before contacting support.");
    }

    if (cleanUserText(request.data?.website, 200)) {
      throw new HttpsError("invalid-argument", "Could not submit this request.");
    }

    await enforceUserRateLimit({
      userId: request.auth.uid,
      action: "supportCase",
      maxAttempts: 3,
      windowMs: 60 * 60 * 1000
    });

    const type = cleanUserText(request.data?.type, 32);
    const subject = cleanUserText(request.data?.subject, 120);
    const message = cleanUserText(request.data?.message, 1200);
    const contactEmail = cleanContactEmail(request.data?.contactEmail ?? request.auth.token.email);
    const allowedTypes = new Set(["general", "billing", "dataDeletion", "teacherVerification", "technical"]);

    if (!allowedTypes.has(type)) {
      throw new HttpsError("invalid-argument", "Choose a valid support request type.");
    }

    if (subject.length < 3 || message.length < 10) {
      throw new HttpsError("invalid-argument", "Add a short subject and at least 10 characters of detail.");
    }

    const caseRef = getFirestore().collection("supportCases").doc();
    const now = FieldValue.serverTimestamp();
    await caseRef.set({
      userId: request.auth.uid,
      type,
      subject,
      message,
      contactEmail,
      status: "open",
      createdAt: now,
      updatedAt: now,
      createdBy: request.auth.uid,
      updatedBy: request.auth.uid,
      source: "callable"
    });

    return { caseId: caseRef.id };
  }
);

async function deleteQueryDocs(queryRef: FirebaseFirestore.Query, db: FirebaseFirestore.Firestore) {
  const snapshot = await queryRef.get();

  if (snapshot.empty) {
    return 0;
  }

  const batch = db.batch();
  snapshot.docs.forEach((docSnapshot) => batch.delete(docSnapshot.ref));
  await batch.commit();

  return snapshot.size;
}

export const fulfillDataDeletion = onCall(
  {
    region: "us-central1",
    enforceAppCheck,
    timeoutSeconds: 300
  },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Sign in as an admin before fulfilling data deletion.");
    }

    const requesterId = request.auth.uid;
    await enforceUserRateLimit({
      userId: requesterId,
      action: "dataDeletion",
      maxAttempts: 5,
      windowMs: 60 * 60 * 1000
    });

    const db = getFirestore();
    const requesterDoc = await db.doc(`users/${requesterId}`).get();

    if (requesterDoc.data()?.role !== "admin" && !hasSuperAdminClaim(request)) {
      throw new HttpsError("permission-denied", "Only admin accounts can fulfill data deletion requests.");
    }

    const targetUserId = cleanUserText(request.data?.userId, 128);
    const caseId = cleanUserText(request.data?.caseId, 128);
    const confirmation = cleanUserText(request.data?.confirm, 128);

    if (!targetUserId) {
      throw new HttpsError("invalid-argument", "Provide the userId whose data should be deleted.");
    }

    if (targetUserId === requesterId) {
      throw new HttpsError("failed-precondition", "Admins cannot delete their own account through this workflow.");
    }

    if (confirmation !== targetUserId) {
      throw new HttpsError(
        "failed-precondition",
        "Pass confirm equal to the target userId to acknowledge this action is irreversible."
      );
    }

    const deletedCollections: Record<string, number> = {};

    // The user document subtree covers learning progress, learning events,
    // summaries, AI insights, and learning coach state.
    await db.recursiveDelete(db.doc(`users/${targetUserId}`));
    deletedCollections.userTree = 1;

    for (const docPath of [
      `studentPlacementQueue/${targetUserId}`,
      `teacherProfiles/${targetUserId}`,
      `teacherDirectory/${targetUserId}`
    ]) {
      await db.doc(docPath).delete();
    }

    deletedCollections.studentLinks = await deleteQueryDocs(
      db.collection("teacherStudentLinks").where("studentId", "==", targetUserId),
      db
    );
    deletedCollections.teacherLinks = await deleteQueryDocs(
      db.collection("teacherStudentLinks").where("teacherId", "==", targetUserId),
      db
    );
    deletedCollections.teacherInvites = await deleteQueryDocs(
      db.collection("teacherInvites").where("teacherId", "==", targetUserId),
      db
    );
    deletedCollections.childProfiles = await deleteQueryDocs(
      db.collection("childProfiles").where("parentUid", "==", targetUserId),
      db
    );
    deletedCollections.analyticsEvents = await deleteQueryDocs(
      db.collection("analyticsEvents").where("userId", "==", targetUserId),
      db
    );

    // Subscription documents are retained: they are financial records tied to
    // Stripe transactions. Cancellation happens through Stripe, not deletion.

    try {
      await getAuth().deleteUser(targetUserId);
      deletedCollections.authAccount = 1;
    } catch (error) {
      const code = (error as { code?: string }).code;

      if (code !== "auth/user-not-found") {
        throw new HttpsError("internal", "Firestore data was deleted but the auth account could not be removed. Retry to finish.");
      }
    }

    if (caseId) {
      await db.doc(`supportCases/${caseId}`).set({
        status: "resolved",
        resolution: "dataDeleted",
        resolvedBy: requesterId,
        resolvedAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: requesterId
      }, { merge: true });
    }

    await writeOperationalLog({
      severity: "info",
      eventName: "data_deletion_fulfilled",
      message: "User data deletion completed.",
      resourceType: "users",
      resourceId: targetUserId,
      metadata: {
        requestedBy: requesterId,
        caseId: caseId || null,
        deletedCollections
      }
    });

    return {
      userId: targetUserId,
      deletedCollections,
      subscriptionRecordsRetained: true
    };
  }
);

export const updateLearningCoachState = onDocumentCreated(
  {
    document: "users/{studentId}/learningEvents/{eventId}",
    region: "us-central1"
  },
  async (event) => {
    const studentId = event.params.studentId;
    const db = getFirestore();
    const stateRef = db.doc(`users/${studentId}/learningCoachState/current`);
    const userRef = db.doc(`users/${studentId}`);
    const now = FieldValue.serverTimestamp();

    await db.runTransaction(async (transaction) => {
      const [userDoc, stateDoc] = await Promise.all([
        transaction.get(userRef),
        transaction.get(stateRef)
      ]);
      const profile = userDoc.data() ?? {};
      const state = stateDoc.data() ?? {};
      const nextEventCount = positiveNumber(state.eventsSinceLastInsight) ?? 0;
      const eventsSinceLastInsight = nextEventCount + 1;
      const activeJobStatus = typeof state.activeJobStatus === "string" ? state.activeJobStatus : "";
      const hasActiveJob = activeJobStatus === "queued" || activeJobStatus === "running";
      const lastQueuedAt = timestampMillis(state.lastQueuedAt);
      const cooldownHasPassed = Date.now() - lastQueuedAt >= learningCoachCooldownMs;
      const consentAccepted = profile.parentConsentAccepted === true || profile.aiRecommendationsConsentAccepted === true;
      const shouldQueue =
        consentAccepted
        && !hasActiveJob
        && eventsSinceLastInsight >= learningCoachThresholdEvents
        && cooldownHasPassed;

      transaction.set(stateRef, {
        studentId,
        status: shouldQueue ? "queued" : "collecting",
        activeJobStatus: shouldQueue ? "queued" : activeJobStatus || null,
        eventsSinceLastInsight,
        lastEventId: event.params.eventId,
        lastEventAt: now,
        thresholdEvents: learningCoachThresholdEvents,
        cooldownHours: learningCoachCooldownMs / 1000 / 60 / 60,
        consentAccepted,
        updatedAt: now,
        updatedBy: "learning-event-trigger"
      }, { merge: true });

      if (shouldQueue) {
        const jobRef = db.collection("aiAnalysisJobs").doc();
        transaction.set(jobRef, {
          studentId,
          requestedBy: "learning-event-trigger",
          requestKind: "thresholdTriggered",
          consentAccepted: true,
          source: "learning-event-threshold",
          queuedReason: `${eventsSinceLastInsight} new learning events since the last coach insight.`,
          status: "queued",
          attempts: 0,
          createdAt: now,
          updatedAt: now,
          createdBy: "learning-event-trigger",
          updatedBy: "learning-event-trigger"
        });
        transaction.set(stateRef, {
          activeJobId: jobRef.id,
          activeJobStatus: "queued",
          activeJobRequestKind: "thresholdTriggered",
          lastQueuedAt: now,
          queuedReason: `${eventsSinceLastInsight} new learning events since the last coach insight.`,
          updatedAt: now,
          updatedBy: "learning-event-trigger"
        }, { merge: true });
      }
    });
  }
);

export const processSupportCase = onDocumentCreated(
  {
    document: "supportCases/{caseId}",
    region: "us-central1",
    secrets: [openAiApiKey, resendApiKey],
    retry: true
  },
  async (event) => {
    const snapshot = event.data;

    if (!snapshot) {
      return;
    }

    const caseId = event.params.caseId;
    const supportCase = snapshot.data();
    const db = getFirestore();
    const detailUrl = firestoreConsoleUrl("supportCases", caseId);

    await writeOperationalLog({
      severity: "info",
      eventName: "support_case_received",
      message: "Support case received for backend processing.",
      correlationId: caseId,
      resourceType: "supportCases",
      resourceId: caseId,
      metadata: {
        type: supportCase.type ?? null,
        userId: supportCase.userId ?? null
      }
    });

    try {
      await snapshot.ref.set({
        aiSummaryStatus: "processing",
        emailNotificationStatus: "pending",
        adminDetailUrl: detailUrl,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: "support-case-worker"
      }, { merge: true });

      let openAiKey = "";
      let resendKey = "";

      try {
        openAiKey = openAiApiKey.value();
      } catch {
        openAiKey = "";
      }

      try {
        resendKey = resendApiKey.value();
      } catch {
        resendKey = "";
      }

      const summaryResult = await summarizeSupportCase({
        apiKey: openAiKey,
        model: aiModel,
        supportCase: {
          id: caseId,
          userId: typeof supportCase.userId === "string" ? supportCase.userId : "unknown",
          type: typeof supportCase.type === "string" ? supportCase.type : "general",
          subject: typeof supportCase.subject === "string" ? supportCase.subject : "Support request",
          message: typeof supportCase.message === "string" ? supportCase.message : "",
          contactEmail: typeof supportCase.contactEmail === "string" ? supportCase.contactEmail : null
        }
      });

      await snapshot.ref.set({
        aiSummaryStatus: "ready",
        aiSummaryProvider: summaryResult.provider,
        aiSummaryProviderError: summaryResult.providerError,
        aiSummary: summaryResult.summary.summary,
        aiUrgency: summaryResult.summary.urgency,
        aiCategory: summaryResult.summary.category,
        aiRecommendedNextSteps: summaryResult.summary.recommendedNextSteps,
        aiCustomerReplyDraft: summaryResult.summary.customerReplyDraft,
        aiSafetyFlags: summaryResult.summary.safetyFlags,
        adminDetailUrl: detailUrl,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: "support-case-worker"
      }, { merge: true });

      await writeOperationalLog({
        severity: summaryResult.providerError ? "warning" : "info",
        eventName: "support_case_summarized",
        message: summaryResult.providerError ? "Support case summarized with fallback." : "Support case summarized.",
        correlationId: caseId,
        resourceType: "supportCases",
        resourceId: caseId,
        metadata: {
          provider: summaryResult.provider,
          providerError: summaryResult.providerError,
          urgency: summaryResult.summary.urgency
        }
      });

      try {
        const emailResult = await sendSupportSummaryEmail({
          resendApiKey: resendKey,
          fromEmail: supportFromEmail,
          toEmail: supportNotificationEmail,
          supportCase: {
            id: caseId,
            userId: typeof supportCase.userId === "string" ? supportCase.userId : "unknown",
            type: typeof supportCase.type === "string" ? supportCase.type : "general",
            subject: typeof supportCase.subject === "string" ? supportCase.subject : "Support request",
            message: typeof supportCase.message === "string" ? supportCase.message : "",
            contactEmail: typeof supportCase.contactEmail === "string" ? supportCase.contactEmail : null
          },
          summary: summaryResult.summary,
          detailUrl
        });

        await snapshot.ref.set({
          emailNotificationStatus: emailResult.status,
          emailProviderMessage: emailResult.providerMessage,
          emailNotificationSentAt: emailResult.status === "sent" ? FieldValue.serverTimestamp() : null,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: "support-case-worker"
        }, { merge: true });
        await writeOperationalLog({
          severity: emailResult.status === "sent" ? "info" : "warning",
          eventName: emailResult.status === "sent" ? "support_email_sent" : "support_email_skipped",
          message: emailResult.providerMessage,
          correlationId: caseId,
          resourceType: "supportCases",
          resourceId: caseId,
          metadata: {
            toEmail: supportNotificationEmail,
            status: emailResult.status
          }
        });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : "Support email failed.";
        await snapshot.ref.set({
          emailNotificationStatus: "failed",
          emailProviderMessage: errorMessage,
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: "support-case-worker"
        }, { merge: true });
        await writeOperationalLog({
          severity: "error",
          eventName: "support_email_failed",
          message: errorMessage,
          correlationId: caseId,
          resourceType: "supportCases",
          resourceId: caseId,
          metadata: { toEmail: supportNotificationEmail }
        });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Support case processing failed.";
      await snapshot.ref.set({
        aiSummaryStatus: "failed",
        processingError: errorMessage,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: "support-case-worker"
      }, { merge: true });
      await writeOperationalLog({
        severity: "error",
        eventName: "support_case_processing_failed",
        message: errorMessage,
        correlationId: caseId,
        resourceType: "supportCases",
        resourceId: caseId
      });
      throw error;
    }
  }
);

export const processAiAnalysisJob = onDocumentCreated(
  {
    document: "aiAnalysisJobs/{jobId}",
    region: "us-central1",
    secrets: [openAiApiKey],
    retry: true
  },
  async (event) => {
    const snapshot = event.data;

    if (!snapshot) {
      return;
    }

    const job = snapshot.data();

    if (job.status !== "queued") {
      return;
    }

    await runAiAnalysisJob(event.params.jobId, job);
  }
);

export const enqueueDailyInsightJobs = onSchedule(
  {
    schedule: "every day 02:30",
    timeZone: "America/New_York",
    region: "us-central1"
  },
  async () => {
    const db = getFirestore();
    const snapshot = await db
      .collection("teacherStudentLinks")
      .where("status", "==", "active")
      .limit(250)
      .get();
    const uniqueStudentIds: string[] = Array.from(new Set(
      snapshot.docs
        .map((doc: QueryDocumentSnapshot) => doc.data().studentId)
        .filter((studentId: unknown): studentId is string => typeof studentId === "string")
    ));

    if (uniqueStudentIds.length === 0) {
      return;
    }

    // AI insight jobs may only run for students whose account holds recorded
    // parent/caregiver consent; scheduled processing gets no consent bypass.
    const studentDocs = await db.getAll(...uniqueStudentIds.map((studentId) => db.doc(`users/${studentId}`)));
    const consentedStudentIds = studentDocs
      .filter((studentDoc) => {
        const profile = studentDoc.data() ?? {};
        return profile.parentConsentAccepted === true || profile.aiRecommendationsConsentAccepted === true;
      })
      .map((studentDoc) => studentDoc.id);
    const skippedCount = uniqueStudentIds.length - consentedStudentIds.length;

    if (skippedCount > 0) {
      await writeOperationalLog({
        severity: "info",
        eventName: "ai_daily_jobs_consent_skipped",
        message: `Skipped ${skippedCount} student(s) without recorded consent for scheduled AI insights.`,
        resourceType: "aiAnalysisJobs",
        resourceId: "daily-schedule"
      });
    }

    await Promise.all(
      consentedStudentIds.map((studentId) =>
        createAiAnalysisJob({
          studentId,
          requestedBy: "scheduler",
          requestKind: "scheduled",
          consentAccepted: true,
          source: "daily-schedule"
        })
      )
    );
  }
);
