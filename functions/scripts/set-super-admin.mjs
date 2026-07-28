import { applicationDefault, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { FieldValue, getFirestore } from "firebase-admin/firestore";

const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
const email = process.env.READNEST_SUPER_ADMIN_EMAIL?.trim().toLowerCase();
const action = process.env.READNEST_SUPER_ADMIN_ACTION === "revoke" ? "revoke" : "grant";
const createMissing = process.env.READNEST_SUPER_ADMIN_CREATE_MISSING === "true";

if (!projectId || !email) {
  throw new Error("FIREBASE_PROJECT_ID and READNEST_SUPER_ADMIN_EMAIL are required.");
}

initializeApp({
  credential: applicationDefault(),
  projectId
});

let account;

try {
  account = await getAuth().getUserByEmail(email);
} catch (error) {
  if (error?.code !== "auth/user-not-found" || !createMissing || action !== "grant") {
    throw error;
  }

  account = await getAuth().createUser({
    email,
    emailVerified: true,
    displayName: "ReadNest QA Admin"
  });
}

if (!account.emailVerified) {
  throw new Error("Refusing to change super-admin access for an unverified Firebase email.");
}

const nextClaims = {
  ...(account.customClaims ?? {})
};

if (action === "grant") {
  nextClaims.superAdmin = true;
} else {
  delete nextClaims.superAdmin;
}

await getAuth().setCustomUserClaims(account.uid, nextClaims);
const db = getFirestore();
const profileRef = db.collection("users").doc(account.uid);
const profileSnapshot = await profileRef.get();
let profileCreated = false;

if (action === "grant" && !profileSnapshot.exists) {
  await profileRef.set({
    uid: account.uid,
    role: "admin",
    displayName: account.displayName ?? "ReadNest QA Admin",
    email: account.email ?? email,
    picture: account.photoURL ?? null,
    subscriptionTier: "free",
    subscriptionStatus: "free",
    status: "active",
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    createdBy: "github-actions-admin",
    updatedBy: "github-actions-admin"
  });
  profileCreated = true;
}

await db.collection("systemLogs").add({
  service: "readnest-admin",
  environment: projectId,
  eventName: action === "grant" ? "super_admin_granted" : "super_admin_revoked",
  severity: "info",
  message: `Super-admin QA access ${action === "grant" ? "granted" : "revoked"} for a verified Firebase identity.`,
  resourceType: "users",
  resourceId: account.uid,
  metadata: {
    email,
    emailVerified: true,
    profileCreated
  },
  createdAt: FieldValue.serverTimestamp(),
  createdBy: "github-actions-admin"
});

const verified = await getAuth().getUser(account.uid);
const enabled = verified.customClaims?.superAdmin === true;

if ((action === "grant") !== enabled) {
  throw new Error("Firebase did not persist the requested super-admin claim state.");
}

console.log(JSON.stringify({
  projectId,
  uid: verified.uid,
  email: verified.email,
  emailVerified: verified.emailVerified,
  superAdmin: enabled,
  profileCreated
}));
