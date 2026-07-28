import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const functionsSource = readFileSync("functions/src/index.ts", "utf8");
const superAdminScript = readFileSync("functions/scripts/set-super-admin.mjs", "utf8");
const developmentDeployWorkflow = readFileSync(".github/workflows/deploy-firebase.yml", "utf8");
const productionDeployWorkflow = readFileSync(".github/workflows/deploy-production-backend.yml", "utf8");
const developmentWebWorkflow = readFileSync(".github/workflows/deploy-pages.yml", "utf8");

describe("Firebase backend contract", () => {
  it("uses the server-issued super admin claim for elevated backend operations", () => {
    expect(functionsSource).toContain("function hasSuperAdminClaim");
    expect(functionsSource).toContain("token?.superAdmin === true");
  });

  it("provisions super admins only through verified Firebase identities", () => {
    expect(superAdminScript).toContain("getUserByEmail");
    expect(superAdminScript).toContain("READNEST_SUPER_ADMIN_CREATE_MISSING");
    expect(superAdminScript).toContain("account.emailVerified");
    expect(superAdminScript).toContain("setCustomUserClaims");
    expect(superAdminScript).not.toContain("sk_");
    expect(superAdminScript).not.toContain("private_key");
  });

  it("bootstraps a missing QA profile without replacing an existing profile", () => {
    expect(superAdminScript).toContain('db.collection("users").doc(account.uid)');
    expect(superAdminScript).toContain('action === "grant" && !profileSnapshot.exists');
    expect(superAdminScript).toContain('role: "admin"');
    expect(superAdminScript).not.toContain("profileRef.set({\n    ...profileSnapshot");
  });

  it("deploys every callable whose authorization recognizes super admin access", () => {
    for (const workflow of [developmentDeployWorkflow, productionDeployWorkflow]) {
      expect(workflow).toContain("functions:acceptTeacherInvite");
      expect(workflow).toContain("functions:fulfillDataDeletion");
    }
  });

  it("always exposes live billing functions to Firebase manifest discovery", () => {
    expect(functionsSource).toContain(
      'const stripeLiveSecretKey = defineSecret("STRIPE_LIVE_SECRET_KEY");'
    );
    expect(functionsSource).toContain(
      'const stripeLiveWebhookSecret = defineSecret("STRIPE_LIVE_WEBHOOK_SECRET");'
    );
    expect(functionsSource).toContain(
      "export const stripeWebhook = createStripeWebhook(liveBillingRuntime);"
    );
    expect(functionsSource).toContain(
      "export const createBillingPortalSession = createPortalFunction(liveBillingRuntime);"
    );
    expect(functionsSource).toContain(
      "export const createCheckoutSession = createCheckoutFunction(liveBillingRuntime);"
    );
  });

  it("loads development Firebase web config from the isolated project instead of blank variables", () => {
    expect(developmentWebWorkflow).toContain("Load development Firebase web configuration");
    expect(developmentWebWorkflow).toContain("firebase.googleapis.com/v1beta1/projects/${FIREBASE_PROJECT_ID}/webApps");
    expect(developmentWebWorkflow).toContain('"ReadNest Development Web"');
    expect(developmentWebWorkflow).toContain('${app_name}/config');
    expect(developmentWebWorkflow).toContain('echo "VITE_FIREBASE_API_KEY=');
    expect(developmentWebWorkflow).not.toContain("VITE_FIREBASE_API_KEY: ${{ vars.DEV_VITE_FIREBASE_API_KEY }}");
  });

  it("uses disabled placeholders for live Stripe secrets in development", () => {
    expect(developmentDeployWorkflow).toContain("Ensure disabled live Stripe secret placeholders");
    expect(developmentDeployWorkflow).toContain("disabled_in_development");
    expect(developmentDeployWorkflow).not.toContain("secrets.STRIPE_LIVE_SECRET_KEY");
    expect(developmentDeployWorkflow).not.toContain("secrets.STRIPE_LIVE_WEBHOOK_SECRET");
  });

  it("enforces App Check by default in production", () => {
    expect(functionsSource).toContain("const enforceAppCheck = process.env.READNEST_ENFORCE_APP_CHECK");
    expect(functionsSource).toContain(": isProductionEnvironment;");
  });

  describe("acceptTeacherInvite", () => {
    it("is exposed as a callable", () => {
      expect(functionsSource).toContain("export const acceptTeacherInvite = onCall(");
    });

    it("only accepts active, unexpired invites", () => {
      expect(functionsSource).toContain('invite.status !== "active"');
      expect(functionsSource).toContain("expiresAtMs && expiresAtMs < Date.now()");
    });

    it("consumes the invite so codes are single-use", () => {
      expect(functionsSource).toContain('status: "accepted"');
      expect(functionsSource).toContain("acceptedBy: studentId");
    });

    it("respects teacher capacity for auto-approved invites", () => {
      expect(functionsSource).toContain("This teacher's roster is full");
    });

    it("restricts acceptance to student accounts", () => {
      expect(functionsSource).toContain('studentProfile.role !== "student"');
    });
  });

  describe("fulfillDataDeletion", () => {
    it("is exposed as an admin-only callable", () => {
      expect(functionsSource).toContain("export const fulfillDataDeletion = onCall(");
      expect(functionsSource).toContain('requesterDoc.data()?.role !== "admin" && !hasSuperAdminClaim(request)');
    });

    it("requires explicit confirmation of the target user id", () => {
      expect(functionsSource).toContain("confirmation !== targetUserId");
    });

    it("deletes the full user document subtree and the auth account", () => {
      expect(functionsSource).toContain("db.recursiveDelete(db.doc(`users/${targetUserId}`))");
      expect(functionsSource).toContain("getAuth().deleteUser(targetUserId)");
    });

    it("removes assignment links, invites, child profiles, and analytics events", () => {
      expect(functionsSource).toContain('db.collection("teacherStudentLinks").where("studentId", "==", targetUserId)');
      expect(functionsSource).toContain('db.collection("teacherStudentLinks").where("teacherId", "==", targetUserId)');
      expect(functionsSource).toContain('db.collection("teacherInvites").where("teacherId", "==", targetUserId)');
      expect(functionsSource).toContain('db.collection("childProfiles").where("parentUid", "==", targetUserId)');
      expect(functionsSource).toContain('db.collection("analyticsEvents").where("userId", "==", targetUserId)');
    });

    it("resolves the originating support case when provided", () => {
      expect(functionsSource).toContain('resolution: "dataDeleted"');
    });
  });
});
