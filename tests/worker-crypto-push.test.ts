import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  aggregateWeeklyReport,
  computeDaySnapshot,
} from "../src/lib/analytics-engine";
import {
  computeDrinkHydrationAndCaffeine,
  computeDynamicWaterTargetMl,
  computeHydrationPace,
  computeSleepHoursFromHm,
  computeTomorrowBedtimeAdvice,
  evaluateBodyMetrics,
  evaluateCaffeineStatus,
  isWithinHydrationWindowVN,
} from "../src/lib/health-engine";
import { createWorkerApiApp } from "../worker/app";
import {
  buildTaskReminderId,
  resolvePushActionSecret,
  runScheduledCronTick,
} from "../worker/cron-engine";
import {
  hashPasswordSecure,
  signPushActionToken,
  verifyPasswordSecure,
  verifyPushActionToken,
} from "../worker/crypto";
import {
  computeWorkerBsaWaterTargetMl,
  type D1DatabaseCompat,
  type D1PreparedStatementCompat,
  type WorkerEnv,
} from "../worker/types";
import {
  buildDeclarativePushEnvelope,
  buildVapidAuthorizationHeader,
  encryptWebPushPayloadRfc8291,
} from "../worker/web-push";

function createTestD1(): D1DatabaseCompat {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;");

  const makeStmt = (
    query: string,
    params: readonly unknown[] = [],
  ): D1PreparedStatementCompat => ({
    bind(...values: unknown[]) {
      return makeStmt(query, values);
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(query);
      const row = stmt.get(...(params as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName) return (row[colName] as T) ?? null;
      return row as T;
    },
    async all<T = Record<string, unknown>>(): Promise<{ readonly results: T[] }> {
      const stmt = sqlite.prepare(query);
      return { results: stmt.all(...(params as never[])) as T[] };
    },
    async run() {
      const stmt = sqlite.prepare(query);
      const info = stmt.run(...(params as never[]));
      return {
        success: true,
        meta: {
          changes: Number(info.changes ?? 0),
          last_row_id: Number(info.lastInsertRowid ?? 0),
        },
      };
    },
  });

  return {
    prepare(query: string) {
      return makeStmt(query);
    },
  };
}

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

  it("calculates BSA height+weight water target capped <= 2000ml, BMI, 07:00-22:00 window, caffeine cutoff, and 90-min sleep cycles", () => {
    // 70 kg, 170 cm -> Mosteller BSA = sqrt(11900/3600) = 1.818 -> 1800 ml (NOT 2450 ml!)
    const metrics70 = evaluateBodyMetrics(70, 170);
    assert.equal(metrics70.baseWaterTargetMl, 1800);
    assert.equal(metrics70.bmi, 24.2);
    assert.equal(metrics70.category, "overweight_mild");
    assert.equal(computeDynamicWaterTargetMl(70, false, { heightCm: 170 }), 1800);
    // Workout day adds +200 ml but strictly capped <= 2000 ml
    assert.equal(computeDynamicWaterTargetMl(70, true, { heightCm: 170 }), 2000);
    // Heavy tall user (95 kg, 185 cm) is strictly capped at 2000 ml on both rest & workout days
    assert.equal(computeDynamicWaterTargetMl(95, false, { heightCm: 185 }), 2000);
    assert.equal(computeDynamicWaterTargetMl(95, true, { heightCm: 185 }), 2000);
    // Worker formula matches client formula identically
    assert.equal(computeWorkerBsaWaterTargetMl(70, 170, false), 1800);
    assert.equal(computeWorkerBsaWaterTargetMl(70, 170, true), 2000);
    assert.equal(computeWorkerBsaWaterTargetMl(50, 160, false), 1500);

    // Hydration window strictly 07:00 – 22:00 (never after midnight!)
    assert.equal(isWithinHydrationWindowVN(0 * 60 + 30), false);
    assert.equal(isWithinHydrationWindowVN(6 * 60 + 59), false);
    assert.equal(isWithinHydrationWindowVN(7 * 60), true);
    assert.equal(isWithinHydrationWindowVN(22 * 60), true);
    assert.equal(isWithinHydrationWindowVN(22 * 60 + 1), false);

    const afterMidnightPace = computeHydrationPace(800, 1800, 23 * 60 + 30);
    assert.equal(afterMidnightPace.status, "resting");
    assert.equal(afterMidnightPace.remainingMl, 1000);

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

  it("handles profile heightCm, water quick-log subtraction, Okie/Hoan snooze, hidden countdown & confirm auto-strikethrough end-to-end", async () => {
    const db = createTestD1();
    const pepper = "test-pepper-hydration-reminders";
    const password = "StrongPassword!2026";
    const adminHash = await hashPasswordSecure(password, pepper);
    const env: WorkerEnv = {
      DB: db,
      ADMIN_EMAIL: "admin@tanage.test",
      ADMIN_DISPLAY_NAME: "Tuấn Anh",
      ADMIN_PASSWORD_HASH: adminHash,
      PASSWORD_PEPPER: pepper,
      SESSION_SECRET: "session-secret-reminders",
    };

    const app = createWorkerApiApp(env);
    const origin = "https://tanage.test";

    const api = (
      path: string,
      opts: { method?: string; cookie?: string | null; body?: unknown } = {},
    ) => {
      const headers = new Headers({ origin });
      if (opts.cookie) headers.set("cookie", opts.cookie);
      if (opts.body !== undefined) headers.set("content-type", "application/json");
      return app.fetch(
        new Request(`${origin}${path}`, {
          method: opts.method ?? "GET",
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        }),
      );
    };

    // 1. Login & update profile with 170cm + 70kg -> waterGoalMl becomes 1800 ml
    const loginRes = await api("/api/auth/login", {
      method: "POST",
      body: { email: "admin@tanage.test", password },
    });
    assert.equal(loginRes.status, 200);
    const cookieMatch = /tanage_sid=([^;]+)/.exec(loginRes.headers.get("set-cookie") ?? "");
    const cookie = cookieMatch ? `tanage_sid=${cookieMatch[1]}` : null;
    assert.ok(cookie);

    const profRes = await api("/api/auth/profile", {
      method: "PATCH",
      cookie,
      body: { weightKg: 70, heightCm: 170 },
    });
    assert.equal(profRes.status, 200);
    const profJson = (await profRes.json()) as {
      readonly user: { readonly heightCm: number; readonly weightKg: number; readonly waterGoalMl: number };
    };
    assert.equal(profJson.user.heightCm, 170);
    assert.equal(profJson.user.weightKg, 70);
    assert.equal(profJson.user.waterGoalMl, 1800);

    // 2. Quick water action logs +250 ml and subtracts remaining -> 1550 ml
    const waterActionRes = await api("/api/v1/push/action", {
      method: "POST",
      cookie,
      body: { type: "water_log", volumeMl: 250, dateKey: "2026-12-25" },
    });
    assert.equal(waterActionRes.status, 200);
    const waterJson = (await waterActionRes.json()) as {
      readonly waterMl: number;
      readonly targetMl: number;
      readonly remainingMl: number;
    };
    assert.equal(waterJson.waterMl, 250);
    assert.equal(waterJson.targetMl, 1800);
    assert.equal(waterJson.remainingMl, 1550);

    // 3. Push a TimeBlock (09:00, 60m) and run hidden countdown lifecycle
    const syncPushRes = await api("/api/v1/sync/push", {
      method: "POST",
      cookie,
      body: {
        operations: [
          {
            opId: "op-tb-1",
            entityTable: "timeBlocks",
            entityId: "tb-focus-1",
            operation: "CREATE",
            clientTimestamp: Date.now(),
            payload: {
              id: "tb-focus-1",
              dateKey: "2026-12-25",
              order: 0,
              startTimeHm: "09:00",
              durationMin: 60,
              title: "Ôn giải thuật",
              category: "study",
              completed: false,
            },
          },
        ],
      },
    });
    assert.equal(syncPushRes.status, 200);

    // Insert pending_ack reminder in the future (20m from now, 60m duration)
    const reminderId = buildTaskReminderId("admin-primary", "timeBlock", "tb-focus-1", "2026-12-25");
    const startMs = Date.now() + 20 * 60_000;
    const endMs = startMs + 60 * 60_000;
    await db
      .prepare(
        `INSERT INTO task_reminders (
          id, user_id, entity_kind, entity_id, date_key,
          title, subtitle, start_time_hm, duration_min,
          start_at_ms, end_at_ms, status, snooze_count, created_at, updated_at
        ) VALUES (?1, 'admin-primary', 'timeBlock', 'tb-focus-1', '2026-12-25',
          'Ôn giải thuật', 'Lịch trình cá nhân', '09:00', 60, ?2, ?3, 'pending_ack', 0, ?4, ?4)`,
      )
      .bind(reminderId, startMs, endMs, startMs - 30 * 60_000)
      .run();

    // User taps "Okie" -> status becomes acknowledged
    const okieRes = await api("/api/v1/push/action", {
      method: "POST",
      cookie,
      body: { type: "task_okie", reminderId },
    });
    assert.equal(okieRes.status, 200);
    const okieJson = (await okieRes.json()) as { readonly reminder: { readonly status: string } };
    assert.equal(okieJson.reminder.status, "acknowledged");

    // Verify `quick-context` with a `task_pre` token now reports `alreadyHandled: true` ("Okie")
    const preToken = await signPushActionToken(
      {
        u: "admin-primary",
        k: "task_pre",
        r: reminderId,
        d: "2026-12-25",
        exp: Date.now() + 3_600_000,
      },
      resolvePushActionSecret(env),
    );
    const preQcRes = await api(`/api/v1/push/quick-context?token=${encodeURIComponent(preToken)}`);
    assert.equal(preQcRes.status, 200);
    const preQcJson = (await preQcRes.json()) as {
      readonly alreadyHandled?: boolean;
      readonly handledLabel?: string;
    };
    assert.equal(preQcJson.alreadyHandled, true);
    assert.equal(preQcJson.handledLabel, "Okie");

    // Cron runs at endMs -> silently transitions to done_notified
    await runScheduledCronTick(db, env, endMs);
    const doneRow = await db
      .prepare("SELECT status FROM task_reminders WHERE id = ?1")
      .bind(reminderId)
      .first<{ readonly status: string }>();
    assert.equal(doneRow?.status, "done_notified");

    // User taps "Thêm 15 phút" -> extends end_at_ms by 15m and returns to running
    const extRes = await api("/api/v1/push/action", {
      method: "POST",
      cookie,
      body: { type: "task_extend", reminderId, extraMinutes: 15 },
    });
    assert.equal(extRes.status, 200);
    const extJson = (await extRes.json()) as {
      readonly reminder: { readonly status: string; readonly endAtMs: number };
    };
    assert.equal(extJson.reminder.status, "running");
    assert.ok(extJson.reminder.endAtMs >= endMs + 15 * 60_000);

    // User taps "Xác nhận xong" -> marks reminder confirmed AND sets timeBlock.completed = true
    const confirmRes = await api("/api/v1/push/action", {
      method: "POST",
      cookie,
      body: { type: "task_confirm_done", reminderId },
    });
    assert.equal(confirmRes.status, 200);
    const confirmJson = (await confirmRes.json()) as {
      readonly entityUpdated: boolean;
      readonly reminder: { readonly status: string };
    };
    assert.equal(confirmJson.entityUpdated, true);
    assert.equal(confirmJson.reminder.status, "confirmed");

    const tbRow = await db
      .prepare(
        "SELECT payload_json FROM sync_records WHERE user_id = 'admin-primary' AND entity_table = 'timeBlocks' AND entity_id = 'tb-focus-1'",
      )
      .first<{ readonly payload_json: string }>();
    assert.ok(tbRow);
    const tbObj = JSON.parse(tbRow.payload_json) as { readonly completed: boolean };
    assert.equal(tbObj.completed, true);

    // Verify Declarative Push Envelope preserves action buttons AND RFC 8030 `navigate` action URLs
    const envJson = JSON.parse(
      buildDeclarativePushEnvelope({
        title: "Nhắc uống nước · 09:30",
        body: "Còn 1550 ml hôm nay",
        appOrigin: origin,
        targetPath: "/?quickAction=tok123",
        kind: "health_hydration",
        actionToken: "tok123",
        eventId: "ev-1",
        actions: [
          { action: "water_150", title: "💧 150 ml" },
          { action: "water_250", title: "💧 250 ml" },
          { action: "water_500", title: "💧 500 ml" },
        ],
      }),
    ) as {
      readonly notification: {
        readonly actions: readonly { readonly action: string; readonly navigate?: string }[];
      };
    };
    assert.equal(envJson.notification.actions.length, 3);
    assert.equal(envJson.notification.actions[1]?.action, "water_250");
    assert.equal(
      envJson.notification.actions[1]?.navigate,
      `${origin}/?quickAction=tok123&do=water_250`,
    );

    // 4. Zero-login HMAC actionToken works WITHOUT any session cookie and enforces scope
    const actionSecret = resolvePushActionSecret(env);
    const waterToken = await signPushActionToken(
      {
        u: "admin-primary",
        k: "hydration",
        d: "2026-12-25",
        exp: Date.now() + 3_600_000,
      },
      actionSecret,
    );
    const verified = await verifyPushActionToken(waterToken, actionSecret);
    assert.equal(verified?.u, "admin-primary");
    assert.equal(verified?.k, "hydration");

    // Zero-cookie GET /api/v1/push/quick-context succeeds
    const qcRes = await api(
      `/api/v1/push/quick-context?token=${encodeURIComponent(waterToken)}`,
    );
    assert.equal(qcRes.status, 200);
    const qcJson = (await qcRes.json()) as {
      readonly kind: string;
      readonly water: { readonly currentMl: number; readonly remainingMl: number };
    };
    assert.equal(qcJson.kind, "hydration");
    assert.equal(qcJson.water.currentMl, 250);
    assert.equal(qcJson.water.remainingMl, 1550);

    // Zero-cookie POST /api/v1/push/action water_log succeeds (+500 -> remaining 1050)
    const zeroLoginWaterRes = await api("/api/v1/push/action", {
      method: "POST",
      body: { type: "water_log", volumeMl: 500, actionToken: waterToken },
    });
    assert.equal(zeroLoginWaterRes.status, 200);
    const zeroLoginWaterJson = (await zeroLoginWaterRes.json()) as {
      readonly waterMl: number;
      readonly remainingMl: number;
    };
    assert.equal(zeroLoginWaterJson.waterMl, 750);
    assert.equal(zeroLoginWaterJson.remainingMl, 1050);

    // Already-confirmed reminder reports `alreadyHandled: true` in quick-context
    const confirmedTaskToken = await signPushActionToken(
      {
        u: "admin-primary",
        k: "task_done",
        r: reminderId,
        d: "2026-12-25",
        exp: Date.now() + 3_600_000,
      },
      actionSecret,
    );
    const alreadyDoneQc = await api(
      `/api/v1/push/quick-context?token=${encodeURIComponent(confirmedTaskToken)}`,
    );
    assert.equal(alreadyDoneQc.status, 200);
    const alreadyDoneJson = (await alreadyDoneQc.json()) as {
      readonly alreadyHandled?: boolean;
      readonly handledLabel?: string;
    };
    assert.equal(alreadyDoneJson.alreadyHandled, true);
    assert.equal(alreadyDoneJson.handledLabel, "Đã xong");

    // Scope guard: hydration token CANNOT invoke task_okie (403)
    const crossScopeRes = await api("/api/v1/push/action", {
      method: "POST",
      body: { type: "task_okie", reminderId, actionToken: waterToken },
    });
    assert.equal(crossScopeRes.status, 403);

    // Invalid/tampered token is rejected (401)
    const tamperedRes = await api("/api/v1/push/action", {
      method: "POST",
      body: { type: "water_log", volumeMl: 150, actionToken: `${waterToken}x` },
    });
    assert.equal(tamperedRes.status, 401);

    // 5. Subscribe deduplicates stale endpoint for the exact same (user_id, device_id)
    const vapidPair = await globalThis.crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const vapidJwk = await globalThis.crypto.subtle.exportKey("jwk", vapidPair.privateKey);
    const vapidPubRaw = new Uint8Array(
      await globalThis.crypto.subtle.exportKey("raw", vapidPair.publicKey),
    );
    const vapidEnv: WorkerEnv = {
      ...env,
      VAPID_PUBLIC_KEY: bytesToBase64Url(vapidPubRaw),
      VAPID_PRIVATE_KEY: vapidJwk.d!,
    };
    const appWithVapid = createWorkerApiApp(vapidEnv);
    const apiVapid = (path: string, body: unknown) =>
      appWithVapid.fetch(
        new Request(`${origin}${path}`, {
          method: "POST",
          headers: {
            origin,
            cookie: cookie!,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
      );

    const subBase = {
      deviceId: "dev_same_iphone_001",
      deviceLabel: "iPhone (Màn hình chính)",
      appOrigin: origin,
      vapidPublicKeyUsed: vapidEnv.VAPID_PUBLIC_KEY,
      preferences: { enabled: true, preClassLeadMinutes: 30 },
    };
    const sub1 = await apiVapid("/api/v1/push/subscribe", {
      ...subBase,
      subscription: {
        endpoint: "https://web.push.apple.com/endpoint-old",
        keys: { p256dh: "p256dh-old-key-1234567890", auth: "auth-old-1234" },
      },
    });
    assert.equal(sub1.status, 200);
    const sub2 = await apiVapid("/api/v1/push/subscribe", {
      ...subBase,
      subscription: {
        endpoint: "https://web.push.apple.com/endpoint-new",
        keys: { p256dh: "p256dh-new-key-1234567890", auth: "auth-new-1234" },
      },
    });
    assert.equal(sub2.status, 200);
    const subCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = 'admin-primary' AND device_id = 'dev_same_iphone_001'")
      .first<{ readonly cnt: number }>();
    assert.equal(subCount?.cnt, 1);
  });
});
