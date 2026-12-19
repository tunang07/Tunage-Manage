import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  aggregateWeeklyReport,
  computeDaySnapshot,
} from "../src/lib/analytics-engine";
import {
  computeDrinkHydrationAndCaffeine,
  computeDynamicWaterTargetMl,
  computeSleepHoursFromHm,
  computeTomorrowBedtimeAdvice,
  evaluateCaffeineStatus,
} from "../src/lib/health-engine";
import {
  hashPasswordSecure,
  verifyPasswordSecure,
} from "../worker/crypto";
import {
  buildVapidAuthorizationHeader,
  encryptWebPushPayloadRfc8291,
} from "../worker/web-push";

function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

describe("5. Worker Security Crypto, Pure Web Crypto RFC 8291/8292 Push, Health & Weekly Analytics Engine", () => {
  it("hashes and verifies passwords using PBKDF2-SHA512 + HMAC pepper and rejects invalid credentials or peppers", async () => {
    const pepper = "super-secret-server-pepper-2026";
    const hash = await hashPasswordSecure("StrongUetPass!2026", pepper);
    assert.ok(hash.startsWith("pbkdf2_sha512_v2$100000$"));

    const valid = await verifyPasswordSecure("StrongUetPass!2026", hash, pepper);
    assert.equal(valid, true);

    const wrongPass = await verifyPasswordSecure("WrongPass!2026", hash, pepper);
    assert.equal(wrongPass, false);

    const wrongPepper = await verifyPasswordSecure(
      "StrongUetPass!2026",
      hash,
      "different-pepper",
    );
    assert.equal(wrongPepper, false);
  });

  it("encrypts Web Push payload with pure Web Crypto aes128gcm (RFC 8291) and signs ES256 VAPID JWT (RFC 8292)", async () => {
    // Generate ephemeral P-256 subscriber keypair + VAPID keypair
    const subKeyPair = await globalThis.crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const subPubRaw = new Uint8Array(
      await globalThis.crypto.subtle.exportKey("raw", subKeyPair.publicKey),
    );
    const authSecret = globalThis.crypto.getRandomValues(new Uint8Array(16));

    const payloadJson = JSON.stringify({
      web_push: 8030,
      notification: {
        title: "Tanage · 07:00",
        body: "Sắp tới môn Cấu trúc dữ liệu tại phòng 302-G2",
      },
    });

    const encrypted = await encryptWebPushPayloadRfc8291(
      payloadJson,
      bytesToBase64Url(subPubRaw),
      bytesToBase64Url(authSecret),
    );

    // RFC 8291 header: 16B salt + 4B rs (4096) + 1B idlen (65) + 65B server pubkey = 86B + ciphertext + 16B tag
    assert.ok(encrypted.byteLength > 86 + 16);
    assert.equal(encrypted[20], 65); // uncompressed P-256 key length
    assert.equal(encrypted[21], 0x04); // uncompressed point marker

    // VAPID ES256 keypair
    const vapidKeyPair = await globalThis.crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const vapidJwk = await globalThis.crypto.subtle.exportKey(
      "jwk",
      vapidKeyPair.privateKey,
    );
    const vapidPubRaw = new Uint8Array(
      await globalThis.crypto.subtle.exportKey("raw", vapidKeyPair.publicKey),
    );
    const vapidPubB64 = bytesToBase64Url(vapidPubRaw);

    const authHeader = await buildVapidAuthorizationHeader(
      "https://fcm.googleapis.com/fcm/send/example-token",
      {
        subject: "mailto:admin@tanage.app",
        publicKey: vapidPubB64,
        privateKey: vapidJwk.d!,
      },
    );

    assert.ok(authHeader.startsWith("vapid t="));
    assert.ok(authHeader.includes(`, k=${vapidPubB64}`));
    const jwt = authHeader.slice("vapid t=".length, authHeader.indexOf(", k="));
    assert.equal(jwt.split(".").length, 3);
  });

  it("calculates dynamic water target, caffeine cutoff warning, and tomorrow-class-aware 90-min sleep cycles", () => {
    // 62 kg * 35 = 2170 -> rounded to 2150; +400 on workout day = 2550
    const restTarget = computeDynamicWaterTargetMl(62, false);
    const workoutTarget = computeDynamicWaterTargetMl(62, true);
    assert.equal(restTarget, 2150);
    assert.equal(workoutTarget, 2550);

    const coffee = computeDrinkHydrationAndCaffeine("coffee", 250);
    assert.equal(coffee.effectiveMl, 200); // 80% hydration factor
    assert.equal(coffee.caffeineMg, 95);

    const lateCoffee = evaluateCaffeineStatus(95, [
      {
        id: "d1",
        loggedAt: Date.now(),
        timeHm: "16:30",
        drinkType: "coffee",
        volumeMl: 250,
        hydrationFactor: 0.8,
        effectiveMl: 200,
        caffeineMg: 95,
      },
    ]);
    assert.equal(lateCoffee.lateCutoffWarning, true);
    assert.ok(lateCoffee.message?.includes("15:00"));

    assert.equal(computeSleepHoursFromHm("23:30", "07:00"), 7.5);

    // Tomorrow (Monday 2026-12-21) has a 07:00 UET class -> wake 06:15 -> 5 cycles (7.5h + 15m) = 22:30
    const advice = computeTomorrowBedtimeAdvice({
      todayDateKey: "2026-12-20",
      courses: [
        {
          id: "c1",
          code: "INT2204",
          name: "Lập trình hướng đối tượng",
          dayOfWeek: 1,
          startTimeHm: "07:00",
          endTimeHm: "09:40",
          periodLabel: "Tiết 1-3",
          room: "302-G2",
          lecturer: "TS. A",
          bringNote: "",
          credits: 3,
          syllabusNote: "",
          attendedCount: 5,
          lastCheckInDateKey: null,
          absentCount: 0,
          maxAllowedAbsences: 3,
          updatedAt: Date.now(),
          syncStatus: "synced",
          deletedAt: null,
        },
      ],
      tutoringSessions: [],
      timeBlocks: [],
    });
    assert.equal(advice.earliestEventHm, "07:00");
    assert.equal(advice.targetWakeHm, "06:15");
    assert.equal(advice.optimalBedtime5CyclesHm, "22:30");
  });

  it("computes DailySnapshot 5-pillar scores and aggregates Monday WeeklyReport with deltas and subject focus", () => {
    const goals = {
      weightKg: 60,
      waterGoalMl: 2100,
      sleepGoalHours: 7.5,
      workoutGoalDays: 4,
    };

    const snapMon = computeDaySnapshot(
      "2026-12-14",
      {
        timeBlocks: [
          {
            id: "tb1",
            dateKey: "2026-12-14",
            order: 0,
            startTimeHm: "19:00",
            durationMin: 90,
            title: "Ôn DSA",
            category: "code",
            completed: true,
            updatedAt: 1,
            syncStatus: "synced",
            deletedAt: null,
          },
        ],
        vitals: [
          {
            id: "2026-12-14",
            dateKey: "2026-12-14",
            waterMl: 2500,
            caffeineMg: 0,
            drinkLogs: [],
            sleepHours: 7.5,
            sleepQuality: 5,
            workoutDone: true,
            workoutLogs: [
              {
                id: "w1",
                loggedAt: Date.now(),
                activityType: "gym",
                durationMin: 60,
                intensity: "intense",
              },
            ],
            focusMinutes: 90,
            focusSessions: [
              {
                id: "f1",
                completedAt: Date.now(),
                durationMin: 90,
                contextKind: "course",
                contextId: "c1",
                contextLabel: "INT2204 · OOP",
              },
            ],
            streakDays: 3,
            updatedAt: 1,
            syncStatus: "synced",
            deletedAt: null,
          },
        ],
        courses: [],
        tutoringSessions: [],
      },
      goals,
      { status: "sealed" },
    );

    assert.equal(snapMon.overallScore, 100);
    assert.equal(snapMon.pillars.schedule, 100);
    assert.equal(snapMon.pillars.focus, 100);
    assert.equal(snapMon.pillars.sleep, 100);
    assert.equal(snapMon.pillars.water, 100);
    assert.equal(snapMon.pillars.workout, 100);

    const report = aggregateWeeklyReport({
      weekKey: "2026-W51",
      weekDateKeys: [
        "2026-12-14",
        "2026-12-15",
        "2026-12-16",
        "2026-12-17",
        "2026-12-18",
        "2026-12-19",
        "2026-12-20",
      ],
      snapshots: [snapMon],
      goals,
    });

    assert.equal(report.totalFocusMinutes, 90);
    assert.equal(report.workoutDays, 1);
    assert.equal(report.avgWaterMl, 2500);
    assert.equal(report.sealedDaysCount, 1);
    assert.equal(report.focusByContext[0]?.label, "INT2204 · OOP");
  });
});
