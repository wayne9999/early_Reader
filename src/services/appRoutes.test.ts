import { beforeEach, describe, expect, it } from "vitest";
import {
  canAccessView,
  clearPendingAuthView,
  hashForView,
  homeViewForRole,
  loadPendingAuthView,
  parseAppRoute,
  requiresAuthentication,
  savePendingAuthView
} from "./appRoutes";
import type { UserProfile } from "../types";

const studentProfile: UserProfile = {
  uid: "student-1",
  role: "student",
  displayName: "Jayden",
  email: "jayden@example.com",
  picture: null
};

const teacherProfile: UserProfile = {
  uid: "teacher-1",
  role: "teacher",
  displayName: "Mrs. Baker",
  email: "teacher@example.com",
  picture: null
};

describe("appRoutes", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  it("parses shareable hash routes and account return targets", () => {
    expect(parseAppRoute("#/donate")).toEqual({ view: "donate", nextView: null });
    expect(parseAppRoute("#/find-teacher")).toEqual({ view: "findTeacher", nextView: null });
    expect(parseAppRoute("#/children-privacy")).toEqual({ view: "childrenPrivacy", nextView: null });
    expect(parseAppRoute("#/sentence-builder")).toEqual({ view: "sentenceBuilder", nextView: null });
    expect(parseAppRoute("#/echo-reader")).toEqual({ view: "echoReader", nextView: null });
    expect(parseAppRoute("#/voice-quest")).toEqual({ view: "voiceQuest", nextView: null });
    expect(parseAppRoute("#/home")).toEqual({ view: "home", nextView: null });
    expect(parseAppRoute("#/account?next=teacher")).toEqual({ view: "account", nextView: "teacher" });
    expect(parseAppRoute("")).toEqual({ view: "home", nextView: null });
  });

  it("builds hash routes that work on static hosting", () => {
    expect(hashForView("home")).toBe("#/home");
    expect(hashForView("support")).toBe("#/support");
    expect(hashForView("refundPolicy")).toBe("#/refund-policy");
    expect(hashForView("soundSort")).toBe("#/sound-sort");
    expect(hashForView("voiceQuest")).toBe("#/voice-quest");
    expect(hashForView("account", "progress")).toBe("#/account?next=progress");
  });

  it("identifies protected and role-specific pages", () => {
    expect(requiresAuthentication("home")).toBe(false);
    expect(requiresAuthentication("reading")).toBe(false);
    expect(requiresAuthentication("privacy")).toBe(false);
    expect(requiresAuthentication("teacher")).toBe(true);
    expect(requiresAuthentication("rhymes")).toBe(true);
    expect(canAccessView(studentProfile, "progress")).toBe(true);
    expect(canAccessView(studentProfile, "home")).toBe(true);
    expect(canAccessView(studentProfile, "wordMeaning")).toBe(true);
    expect(canAccessView(studentProfile, "echoReader")).toBe(true);
    expect(canAccessView(studentProfile, "teacher")).toBe(false);
    expect(canAccessView(teacherProfile, "teacher")).toBe(true);
    expect(canAccessView(teacherProfile, "storyOrder")).toBe(true);
    expect(canAccessView(teacherProfile, "memory")).toBe(true);
    expect(canAccessView(teacherProfile, "progress")).toBe(false);
    expect(homeViewForRole("teacher")).toBe("teacher");
    expect(homeViewForRole("student")).toBe("reading");
  });

  it("lets only a server-verified super admin enter every role workspace", () => {
    const superAdminProfile: UserProfile = {
      ...studentProfile,
      isSuperAdmin: true
    };

    expect(canAccessView(superAdminProfile, "progress")).toBe(true);
    expect(canAccessView(superAdminProfile, "findTeacher")).toBe(true);
    expect(canAccessView(superAdminProfile, "teacher")).toBe(true);
    expect(canAccessView(superAdminProfile, "voiceQuest")).toBe(true);
  });

  it("stores only protected pending auth routes", () => {
    savePendingAuthView("teacher");

    expect(loadPendingAuthView()).toBe("teacher");

    savePendingAuthView("support");

    expect(loadPendingAuthView()).toBe("teacher");

    clearPendingAuthView();

    expect(loadPendingAuthView()).toBeNull();
  });
});
