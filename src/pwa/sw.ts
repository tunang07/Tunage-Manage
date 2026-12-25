/// <reference lib="webworker" />

import { CacheableResponsePlugin } from "workbox-cacheable-response";
import { clientsClaim } from "workbox-core";
import { ExpirationPlugin } from "workbox-expiration";
import * as navigationPreload from "workbox-navigation-preload";
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  matchPrecache,
  precacheAndRoute,
} from "workbox-precaching";
import type { PrecacheEntry } from "workbox-precaching";
import {
  NavigationRoute,
  registerRoute,
  setCatchHandler,
} from "workbox-routing";
import { CacheFirst } from "workbox-strategies";

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<PrecacheEntry | string>;
};

declare const __TANAGE_BUILD_ID__: string;

const SW_LIFECYCLE_CHANNEL = "tanage:sw-lifecycle";
const STATIC_MEDIA_CACHE = "tanage-static-media-v1";
const TANAGE_IDB_NAME = "TanageVaultDB";
const TANAGE_APP_META_STORE = "appMeta";
const ACTIVE_PUSH_META_KEY = "activePushRegistrationMeta";

interface SkipWaitingMessage {
  readonly type: "SKIP_WAITING";
}

interface DeclarativeNotificationActionLike {
  readonly action?: string;
  readonly title?: string;
}

interface DeclarativeNotificationDataLike {
  readonly targetPath?: string;
  readonly kind?: string;
  readonly entityId?: string;
  readonly entityKind?: "timeBlock" | "course" | "tutoringSession";
  readonly reminderId?: string;
  readonly dateKey?: string;
  readonly promptKind?: "hydration" | "task_pre" | "task_done";
  readonly waterTargetMl?: number;
  readonly waterCurrentMl?: number;
  readonly taskTitle?: string;
  readonly startTimeHm?: string;
  readonly durationMin?: number;
  readonly eventId?: string;
}

interface DeclarativeNotificationLike {
  readonly title?: string;
  readonly lang?: string;
  readonly dir?: NotificationDirection;
  readonly body?: string;
  readonly navigate?: string;
  readonly tag?: string;
  readonly icon?: string;
  readonly badge?: string;
  readonly app_badge?: number;
  readonly actions?: readonly DeclarativeNotificationActionLike[];
  readonly data?: DeclarativeNotificationDataLike;
}

interface DeclarativePushEnvelopeLike {
  readonly web_push?: number;
  readonly app_badge?: number;
  readonly mutable?: boolean;
  readonly notification?: DeclarativeNotificationLike;
}

interface PushEventWithDeclarativeFallback extends PushEvent {
  readonly notification?: DeclarativeNotificationLike;
}

interface PushSubscriptionChangeEventLike extends ExtendableEvent {
  readonly oldSubscription?: PushSubscription | null;
  readonly newSubscription?: PushSubscription | null;
}

interface StoredActivePushRegistrationMeta {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly appOrigin: string;
  readonly vapidPublicKeyUsed: string;
  readonly preferences: {
    readonly enabled: boolean;
    readonly preClassLeadMinutes: 10 | 15 | 30;
    readonly pomodoroPushEnabled: boolean;
    readonly deadlineAndTuitionAlerts: boolean;
    readonly healthNudgesEnabled?: boolean;
    readonly weeklySundayDigest: boolean;
    readonly quietHours: {
      readonly enabled: boolean;
      readonly startHm: string;
      readonly endHm: string;
    };
  };
}

function isSkipWaitingMessage(value: unknown): value is SkipWaitingMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (value as { readonly type?: unknown }).type === "SKIP_WAITING"
  );
}

function isSameOriginClientSource(
  source: ExtendableMessageEvent["source"],
): boolean {
  if (source === null || !("url" in source) || typeof source.url !== "string") {
    return false;
  }
  try {
    return new URL(source.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

function isPresignedOrMediaUrl(url: URL): boolean {
  if (url.pathname.startsWith("/api/v1/media/")) {
    return true;
  }
  if (
    url.searchParams.has("X-Amz-Signature") ||
    url.searchParams.has("X-Amz-Algorithm")
  ) {
    return true;
  }
  const href = url.href;
  return (
    href.includes("X-Amz-Signature") || href.includes("X-Amz-Algorithm")
  );
}

function isStreamOrAuthPath(request: Request, url: URL): boolean {
  if (isPresignedOrMediaUrl(url)) {
    return true;
  }
  const acceptHeader = (request.headers.get("accept") ?? "").toLowerCase();
  if (acceptHeader.includes("text/event-stream")) {
    return true;
  }
  return (
    url.pathname === "/api" ||
    url.pathname.startsWith("/api/auth/") ||
    url.pathname.startsWith("/api/v1/media/") ||
    url.pathname.startsWith("/api/v1/") ||
    url.pathname.startsWith("/api/") ||
    url.pathname.startsWith("/__/") ||
    url.pathname.includes("/oauth") ||
    url.pathname.includes("/passkey") ||
    url.pathname.includes("/token")
  );
}

function decodeBase64UrlToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const normalized = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLength);
  const raw = atob(padded);
  const buffer = new ArrayBuffer(raw.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function readActivePushMetaFromIdb(): Promise<StoredActivePushRegistrationMeta | null> {
  return new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }

    try {
      const openReq = indexedDB.open(TANAGE_IDB_NAME);
      openReq.onerror = () => resolve(null);
      openReq.onsuccess = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains(TANAGE_APP_META_STORE)) {
          db.close();
          resolve(null);
          return;
        }
        try {
          const tx = db.transaction(TANAGE_APP_META_STORE, "readonly");
          const store = tx.objectStore(TANAGE_APP_META_STORE);
          const getReq = store.get(ACTIVE_PUSH_META_KEY);
          getReq.onerror = () => {
            db.close();
            resolve(null);
          };
          getReq.onsuccess = () => {
            const row = getReq.result as
              | { readonly key?: string; readonly value?: unknown }
              | undefined;
            db.close();
            const val = row?.value;
            if (typeof val !== "object" || val === null) {
              resolve(null);
              return;
            }
            const meta = val as Partial<StoredActivePushRegistrationMeta>;
            if (
              typeof meta.deviceId === "string" &&
              meta.deviceId.length >= 4 &&
              typeof meta.deviceLabel === "string" &&
              typeof meta.appOrigin === "string" &&
              typeof meta.vapidPublicKeyUsed === "string" &&
              meta.vapidPublicKeyUsed.length >= 40 &&
              typeof meta.preferences === "object" &&
              meta.preferences !== null
            ) {
              resolve(meta as StoredActivePushRegistrationMeta);
              return;
            }
            resolve(null);
          };
        } catch {
          db.close();
          resolve(null);
        }
      };
    } catch {
      resolve(null);
    }
  });
}

function extractRelativeTargetPath(rawTarget: unknown): string {
  if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
    return "/?tab=routine";
  }
  const trimmed = rawTarget.trim();
  try {
    const parsed = new URL(trimmed, self.location.origin);
    if (parsed.origin === self.location.origin) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}` || "/?tab=routine";
    }
  } catch {
    // Fall through to safe path normalization
  }
  return trimmed.startsWith("/") ? trimmed : "/?tab=routine";
}

function normalizeNotificationPayload(
  event: PushEventWithDeclarativeFallback,
): {
  readonly title: string;
  readonly body: string;
  readonly lang: string;
  readonly dir: NotificationDirection;
  readonly icon: string;
  readonly badge: string;
  readonly tag?: string;
  readonly appBadge?: number;
  readonly targetPath: string;
  readonly kind: string;
  readonly entityId?: string;
  readonly entityKind?: "timeBlock" | "course" | "tutoringSession";
  readonly reminderId?: string;
  readonly dateKey?: string;
  readonly promptKind?: "hydration" | "task_pre" | "task_done";
  readonly waterTargetMl?: number;
  readonly waterCurrentMl?: number;
  readonly taskTitle?: string;
  readonly startTimeHm?: string;
  readonly durationMin?: number;
  readonly actions: readonly { readonly action: string; readonly title: string }[];
  readonly eventId: string;
} {
  let envelope: DeclarativePushEnvelopeLike | null = null;

  if (event.data) {
    try {
      const parsed = event.data.json() as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        envelope = parsed as DeclarativePushEnvelopeLike;
      }
    } catch {
      try {
        const text = event.data.text();
        if (text && text.trim().length > 0) {
          envelope = {
            web_push: 8030,
            notification: {
              title: "Tanage",
              body: text.trim().slice(0, 300),
            },
          };
        }
      } catch {
        envelope = null;
      }
    }
  } else if (event.notification && typeof event.notification === "object") {
    envelope = {
      web_push: 8030,
      app_badge: event.notification.app_badge,
      notification: event.notification,
    };
  }

  const notif = envelope?.notification;
  const title =
    typeof notif?.title === "string" && notif.title.trim().length > 0
      ? notif.title.trim().slice(0, 120)
      : "Tanage";
  const body =
    typeof notif?.body === "string" && notif.body.trim().length > 0
      ? notif.body.trim().slice(0, 380)
      : "Bạn có thông báo mới từ Tanage.";
  const lang =
    typeof notif?.lang === "string" && notif.lang.trim().length > 0
      ? notif.lang
      : "vi-VN";
  const dir: NotificationDirection =
    notif?.dir === "rtl" || notif?.dir === "auto" || notif?.dir === "ltr"
      ? notif.dir
      : "ltr";

  const icon =
    typeof notif?.icon === "string" && notif.icon.trim().length > 0
      ? notif.icon
      : `${self.location.origin}/pwa-192x192.png`;
  const badge =
    typeof notif?.badge === "string" && notif.badge.trim().length > 0
      ? notif.badge
      : `${self.location.origin}/pwa-monochrome-badge.png`;

  const rawBadge =
    typeof envelope?.app_badge === "number"
      ? envelope.app_badge
      : typeof notif?.app_badge === "number"
        ? notif.app_badge
        : undefined;
  const appBadge =
    typeof rawBadge === "number" && Number.isFinite(rawBadge) && rawBadge >= 0
      ? Math.floor(rawBadge)
      : undefined;

  const targetPath = extractRelativeTargetPath(
    notif?.data?.targetPath ?? notif?.navigate,
  );
  const kind =
    typeof notif?.data?.kind === "string" && notif.data.kind.length > 0
      ? notif.data.kind
      : "schedule_reminder";
  const entityId =
    typeof notif?.data?.entityId === "string" && notif.data.entityId.length > 0
      ? notif.data.entityId
      : undefined;
  const eventId =
    typeof notif?.data?.eventId === "string" && notif.data.eventId.length > 0
      ? notif.data.eventId
      : `sw-${Date.now()}`;
  const tag =
    typeof notif?.tag === "string" && notif.tag.trim().length > 0
      ? notif.tag.trim().slice(0, 64)
      : undefined;

  const entityKind =
    notif?.data?.entityKind === "timeBlock" ||
    notif?.data?.entityKind === "course" ||
    notif?.data?.entityKind === "tutoringSession"
      ? notif.data.entityKind
      : undefined;
  const reminderId =
    typeof notif?.data?.reminderId === "string" && notif.data.reminderId.length > 0
      ? notif.data.reminderId
      : undefined;
  const dateKey =
    typeof notif?.data?.dateKey === "string" && notif.data.dateKey.length > 0
      ? notif.data.dateKey
      : undefined;
  const promptKind =
    notif?.data?.promptKind === "hydration" ||
    notif?.data?.promptKind === "task_pre" ||
    notif?.data?.promptKind === "task_done"
      ? notif.data.promptKind
      : undefined;
  const waterTargetMl =
    typeof notif?.data?.waterTargetMl === "number" && Number.isFinite(notif.data.waterTargetMl)
      ? notif.data.waterTargetMl
      : undefined;
  const waterCurrentMl =
    typeof notif?.data?.waterCurrentMl === "number" && Number.isFinite(notif.data.waterCurrentMl)
      ? notif.data.waterCurrentMl
      : undefined;
  const taskTitle =
    typeof notif?.data?.taskTitle === "string" && notif.data.taskTitle.length > 0
      ? notif.data.taskTitle
      : undefined;
  const startTimeHm =
    typeof notif?.data?.startTimeHm === "string" && notif.data.startTimeHm.length > 0
      ? notif.data.startTimeHm
      : undefined;
  const durationMin =
    typeof notif?.data?.durationMin === "number" && Number.isFinite(notif.data.durationMin)
      ? notif.data.durationMin
      : undefined;

  const actions = Array.isArray(notif?.actions)
    ? notif.actions
        .filter(
          (a): a is { readonly action: string; readonly title: string } =>
            typeof a?.action === "string" &&
            a.action.length > 0 &&
            typeof a?.title === "string" &&
            a.title.length > 0,
        )
        .slice(0, 3)
    : [];

  return {
    title,
    body,
    lang,
    dir,
    icon,
    badge,
    tag,
    appBadge,
    targetPath,
    kind,
    entityId,
    entityKind,
    reminderId,
    dateKey,
    promptKind,
    waterTargetMl,
    waterCurrentMl,
    taskTitle,
    startTimeHm,
    durationMin,
    actions,
    eventId,
  };
}

// 1. Precache Vite App Shell & purge outdated Workbox caches
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// 2. Claim open clients once activated (non-disruptive prompt flow waits for SKIP_WAITING)
clientsClaim();

// 3. Enable Navigation Preload during activate on supported browsers
navigationPreload.enable();

// 4. Offline-First SPA Navigation Route (serves / and shortcuts /?tab=... from precache)
// Strictly denies /api/*, internal /__* routes, and missing static file extensions (404)
const boundShellHandler = createHandlerBoundToURL("/index.html");
const navigationRoute = new NavigationRoute(
  async (options) => {
    const fetchEvent = options.event;
    if ("preloadResponse" in fetchEvent && fetchEvent.preloadResponse) {
      fetchEvent.waitUntil(
        Promise.resolve(fetchEvent.preloadResponse).catch(() => undefined),
      );
    }
    return boundShellHandler(options);
  },
  {
    denylist: [
      /^\/api\/auth\//,
      /^\/api\/v1\/media\//,
      /^\/api\/v1\//,
      /^\/api(\/|$)/,
      /^\/__\//,
      /X-Amz-Signature/i,
      /X-Amz-Algorithm/i,
      /\/[^/?]+\.[^/]+$/,
    ],
  },
);
registerRoute(navigationRoute);

// 5. Safe Same-Origin Runtime Caching: ONLY static fonts & images (never /api/*, never opaque status 0)
// Business/domain data & auth tokens are strictly excluded and owned by IndexedDB (Layer 3)
registerRoute(
  ({ url, request }) => {
    if (request.method !== "GET") {
      return false;
    }
    if (url.origin !== self.location.origin) {
      return false;
    }
    if (isStreamOrAuthPath(request, url)) {
      return false;
    }
    return request.destination === "font" || request.destination === "image";
  },
  new CacheFirst({
    cacheName: STATIC_MEDIA_CACHE,
    plugins: [
      new CacheableResponsePlugin({ statuses: [200] }),
      new ExpirationPlugin({
        maxEntries: 60,
        maxAgeSeconds: 30 * 24 * 60 * 60,
        purgeOnQuotaError: true,
      }),
    ],
  }),
);

// 6. Safe Catch Handler: only fallback to precached /index.html for non-API navigations
setCatchHandler(async ({ request }) => {
  const url = new URL(request.url);
  if (isStreamOrAuthPath(request, url)) {
    return Response.error();
  }
  if (
    request.mode === "navigate" &&
    url.origin === self.location.origin &&
    !url.pathname.startsWith("/api/") &&
    !url.pathname.startsWith("/__/") &&
    !/\/[^/?]+\.[^/]+$/.test(url.pathname)
  ) {
    const cachedShell = await matchPrecache("/index.html");
    if (cachedShell) {
      return cachedShell;
    }
  }
  return Response.error();
});

// 7. Controlled Prompt-for-Update Handshake (only skipWaiting on validated SKIP_WAITING)
self.addEventListener("message", (event: ExtendableMessageEvent) => {
  if (!isSkipWaitingMessage(event.data)) {
    return;
  }
  if (!isSameOriginClientSource(event.source)) {
    return;
  }
  event.waitUntil(self.skipWaiting());
});

// 8. Notify background tabs via BroadcastChannel after activation
self.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(
    Promise.resolve().then(() => {
      if (typeof BroadcastChannel === "undefined") {
        return;
      }
      try {
        const channel = new BroadcastChannel(SW_LIFECYCLE_CHANNEL);
        channel.postMessage({
          type: "SW_ACTIVATED",
          buildId: __TANAGE_BUILD_ID__,
          activatedAt: Date.now(),
        });
        channel.close();
      } catch {
        // Silently ignore BroadcastChannel failures in restricted contexts
      }
    }),
  );
});

// 9. Layer 6 Cross-OS Declarative Web Push (8030) Event Handler
// Always calls `showNotification(..., { silent: false })` so WebKit/Chromium never penalize silent pushes.
self.addEventListener("push", (rawEvent: PushEvent) => {
  const event = rawEvent as PushEventWithDeclarativeFallback;
  event.waitUntil(
    (async () => {
      const normalized = normalizeNotificationPayload(event);

      if (
        normalized.appBadge !== undefined &&
        typeof self.navigator.setAppBadge === "function"
      ) {
        try {
          await self.navigator.setAppBadge(normalized.appBadge);
        } catch {
          // Ignore Badging API restrictions
        }
      }

      interface CrossOsNotificationAction {
        readonly action: string;
        readonly title: string;
      }

      interface CrossOsNotificationOptions extends NotificationOptions {
        readonly renotify?: boolean;
        readonly vibrate?: readonly number[];
        readonly actions?: readonly CrossOsNotificationAction[];
        readonly requireInteraction?: boolean;
      }

      const maxActionsRaw =
        typeof Notification !== "undefined" &&
        "maxActions" in Notification &&
        typeof (Notification as { readonly maxActions?: unknown }).maxActions === "number"
          ? (Notification as { readonly maxActions: number }).maxActions
          : 3;
      const maxActions = Math.max(0, Math.min(3, maxActionsRaw));

      // On Desktop platforms capped at 2 actions, prioritize 250 ml & 500 ml for hydration
      let resolvedActions = normalized.actions;
      if (
        normalized.kind === "health_hydration" &&
        maxActions === 2 &&
        normalized.actions.length >= 3
      ) {
        const preferred = normalized.actions.filter(
          (a) => a.action === "water_250" || a.action === "water_500",
        );
        resolvedActions =
          preferred.length === 2 ? preferred : normalized.actions.slice(0, 2);
      } else if (maxActions > 0 && normalized.actions.length > maxActions) {
        resolvedActions = normalized.actions.slice(0, maxActions);
      } else if (maxActions === 0) {
        resolvedActions = [];
      }

      const showOptions: CrossOsNotificationOptions = {
        body: normalized.body,
        lang: normalized.lang,
        dir: normalized.dir,
        icon: normalized.icon,
        badge: normalized.badge,
        silent: false,
        vibrate: [200, 90, 200],
        ...(resolvedActions.length > 0
          ? { actions: resolvedActions, requireInteraction: true }
          : {}),
        // Per Notifications spec, `renotify: true` requires `tag` and ensures
        // Android Chrome (Samsung/Oppo) wakes lock screen & chimes on recurring tags.
        ...(normalized.tag ? { tag: normalized.tag, renotify: true } : {}),
        data: {
          targetPath: normalized.targetPath,
          kind: normalized.kind,
          ...(normalized.entityId ? { entityId: normalized.entityId } : {}),
          ...(normalized.entityKind ? { entityKind: normalized.entityKind } : {}),
          ...(normalized.reminderId ? { reminderId: normalized.reminderId } : {}),
          ...(normalized.dateKey ? { dateKey: normalized.dateKey } : {}),
          ...(normalized.promptKind ? { promptKind: normalized.promptKind } : {}),
          ...(normalized.taskTitle ? { taskTitle: normalized.taskTitle } : {}),
          ...(normalized.startTimeHm ? { startTimeHm: normalized.startTimeHm } : {}),
          ...(typeof normalized.durationMin === "number"
            ? { durationMin: normalized.durationMin }
            : {}),
          eventId: normalized.eventId,
        },
      };

      await self.registration.showNotification(normalized.title, showOptions);

      // Notify open same-origin PWA tabs for real-time in-app card / admin updates
      const isInteractivePush =
        normalized.promptKind === "hydration" ||
        normalized.promptKind === "task_pre" ||
        normalized.promptKind === "task_done";

      if (normalized.kind === "admin_approval" || isInteractivePush) {
        const openClients = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        for (const client of openClients) {
          try {
            if (new URL(client.url).origin === self.location.origin) {
              if (normalized.kind === "admin_approval") {
                client.postMessage({
                  type: "TANAGE_ADMIN_PENDING_UPDATE",
                  entityId: normalized.entityId,
                });
              } else {
                client.postMessage({
                  type: "TANAGE_PUSH_ACTION_SYNC",
                  refreshReminders: true,
                });
              }
            }
          } catch {
            // Non-critical client postMessage failure
          }
        }
      }
    })(),
  );
});

// 10. Layer 6 Notification Click Handler
// - Native OS action buttons (`water_*`, `task_okie`, `task_snooze`, `task_confirm_done`, `task_extend_15`)
//   execute silently in the background via `/api/v1/push/action` without forcing the app open.
// - Tapping the notification body focuses/opens the PWA to `targetPath` (triggering styled in-app cards).
self.addEventListener("notificationclick", (event: NotificationEvent) => {
  event.notification.close();

  const action = typeof event.action === "string" ? event.action.trim() : "";
  const rawData = (event.notification.data ?? {}) as {
    readonly targetPath?: unknown;
    readonly eventId?: unknown;
    readonly reminderId?: unknown;
    readonly dateKey?: unknown;
    readonly taskTitle?: unknown;
    readonly startTimeHm?: unknown;
    readonly durationMin?: unknown;
  };
  const targetPath = extractRelativeTargetPath(rawData.targetPath);
  const targetUrl = new URL(targetPath, self.location.origin).toString();
  const eventId =
    typeof rawData.eventId === "string" ? rawData.eventId : undefined;
  const reminderId =
    typeof rawData.reminderId === "string" ? rawData.reminderId : undefined;
  const dateKey =
    typeof rawData.dateKey === "string" ? rawData.dateKey : undefined;
  const taskTitle =
    typeof rawData.taskTitle === "string" ? rawData.taskTitle : "Công việc";
  const startTimeHm =
    typeof rawData.startTimeHm === "string" ? rawData.startTimeHm : "";
  const durationMin =
    typeof rawData.durationMin === "number" ? rawData.durationMin : 60;

  async function notifyOpenWindows(msg: {
    readonly needsPull?: boolean;
    readonly refreshReminders?: boolean;
    readonly toastMessage?: string;
  }): Promise<boolean> {
    const clientsList = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    let hasVisibleClient = false;
    for (const client of clientsList) {
      try {
        if (new URL(client.url).origin === self.location.origin) {
          client.postMessage({
            type: "TANAGE_PUSH_ACTION_SYNC",
            ...msg,
          });
          if (client.visibilityState === "visible") {
            hasVisibleClient = true;
          }
        }
      } catch {
        // Non-critical
      }
    }
    return hasVisibleClient;
  }

  async function showSilentAckIfBackground(
    hasVisibleClient: boolean,
    title: string,
    body: string,
    tag: string,
  ): Promise<void> {
    if (hasVisibleClient) return;
    try {
      await self.registration.showNotification(title, {
        body,
        lang: "vi-VN",
        icon: `${self.location.origin}/pwa-192x192.png`,
        badge: `${self.location.origin}/pwa-monochrome-badge.png`,
        tag,
        silent: true,
        data: { targetPath },
      });
    } catch {
      // Non-critical ack notification failure
    }
  }

  event.waitUntil(
    (async () => {
      // Background interactive action button handlers (Android Chrome / Desktop)
      if (action.startsWith("water_")) {
        const vol = Number.parseInt(action.slice("water_".length), 10);
        if (Number.isFinite(vol) && vol >= 30 && vol <= 2000) {
          try {
            const res = await fetch("/api/v1/push/action", {
              method: "POST",
              credentials: "include",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                type: "water_log",
                volumeMl: vol,
                ...(dateKey ? { dateKey } : {}),
              }),
            });
            const data = (await res.json().catch(() => null)) as {
              readonly ok?: boolean;
              readonly waterMl?: number;
              readonly targetMl?: number;
              readonly remainingMl?: number;
            } | null;

            if (res.ok && data?.ok) {
              const rem = Math.max(0, Number(data.remainingMl ?? 0));
              const summary =
                rem > 0
                  ? `Đã cộng +${vol} ml · Còn lại ${rem} ml hôm nay.`
                  : `Đã cộng +${vol} ml · Hoàn thành mục tiêu nước hôm nay!`;
              const hasVisible = await notifyOpenWindows({
                needsPull: true,
                refreshReminders: true,
                toastMessage: `💧 ${summary}`,
              });
              await showSilentAckIfBackground(
                hasVisible,
                "💧 Đã ghi lượng nước uống",
                summary,
                `water-ack-${dateKey ?? "today"}`,
              );
              return;
            }
          } catch {
            // Fall through to opening app if network/auth failed
          }
        }
      }

      if (action === "task_okie" && reminderId) {
        try {
          const res = await fetch("/api/v1/push/action", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "task_okie", reminderId }),
          });
          if (res.ok) {
            const summary = startTimeHm
              ? `Sẽ tự chạy đếm ngầm ${durationMin}p từ ${startTimeHm} cho "${taskTitle}".`
              : `Đã bật đếm ngầm ${durationMin}p cho "${taskTitle}".`;
            const hasVisible = await notifyOpenWindows({
              refreshReminders: true,
              toastMessage: `🟢 Okie! ${summary}`,
            });
            await showSilentAckIfBackground(
              hasVisible,
              "🟢 Đã xác nhận lịch trình",
              summary,
              `task-ack-${reminderId}`,
            );
            return;
          }
        } catch {
          // Fall through to opening app
        }
      }

      if (action === "task_snooze" && reminderId) {
        try {
          const res = await fetch("/api/v1/push/action", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "task_snooze", reminderId }),
          });
          const data = (await res.json().catch(() => null)) as {
            readonly ok?: boolean;
            readonly dismissed?: boolean;
          } | null;
          if (res.ok && data?.ok) {
            const summary = data.dismissed
              ? `Đã bỏ qua đếm ngầm cho "${taskTitle}" hôm nay.`
              : `Đã hoãn "${taskTitle}" — sẽ nhắc lại sau 10 phút.`;
            const hasVisible = await notifyOpenWindows({
              refreshReminders: true,
              toastMessage: `🔴 ${summary}`,
            });
            await showSilentAckIfBackground(
              hasVisible,
              "🔴 Đã hoãn nhắc lịch",
              summary,
              `task-snooze-${reminderId}`,
            );
            return;
          }
        } catch {
          // Fall through
        }
      }

      if (action === "task_confirm_done" && reminderId) {
        try {
          const res = await fetch("/api/v1/push/action", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ type: "task_confirm_done", reminderId }),
          });
          if (res.ok) {
            const summary = `Đã hoàn thành & gạch ngang "${taskTitle}" trong Tanage.`;
            const hasVisible = await notifyOpenWindows({
              needsPull: true,
              refreshReminders: true,
              toastMessage: `✅ ${summary}`,
            });
            await showSilentAckIfBackground(
              hasVisible,
              "✅ Đã gạch ngang công việc",
              summary,
              `task-done-ack-${reminderId}`,
            );
            return;
          }
        } catch {
          // Fall through
        }
      }

      if (action === "task_extend_15" && reminderId) {
        try {
          const res = await fetch("/api/v1/push/action", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              type: "task_extend",
              reminderId,
              extraMinutes: 15,
            }),
          });
          if (res.ok) {
            const summary = `Đã kéo dài đếm ngầm thêm 15 phút cho "${taskTitle}".`;
            const hasVisible = await notifyOpenWindows({
              refreshReminders: true,
              toastMessage: `⏳ ${summary}`,
            });
            await showSilentAckIfBackground(
              hasVisible,
              "⏳ Gia hạn thêm 15 phút",
              summary,
              `task-ext-${reminderId}`,
            );
            return;
          }
        } catch {
          // Fall through
        }
      }

      if (typeof self.navigator.clearAppBadge === "function") {
        try {
          await self.navigator.clearAppBadge();
        } catch {
          // Non-critical
        }
      }

      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      const sameOriginClient = windowClients.find((client) => {
        try {
          return new URL(client.url).origin === self.location.origin;
        } catch {
          return false;
        }
      });

      if (sameOriginClient) {
        sameOriginClient.postMessage({
          type: "TANAGE_PUSH_NAVIGATE",
          targetPath,
          targetUrl,
          eventId,
        });
        if (typeof sameOriginClient.focus === "function") {
          await sameOriginClient.focus().catch(() => undefined);
        }
        return;
      }

      await self.clients.openWindow(targetUrl);
    })(),
  );
});

// 11. Layer 6 Push Subscription Renewal (`pushsubscriptionchange`)
// Reads `activePushRegistrationMeta` from IndexedDB (`TanageVaultDB.appMeta`) and re-syncs
// cleanly with `/api/v1/push/subscribe` using `credentials: "include"`.
self.addEventListener("pushsubscriptionchange", (rawEvent: Event) => {
  const event = rawEvent as PushSubscriptionChangeEventLike;

  event.waitUntil(
    (async () => {
      const meta = await readActivePushMetaFromIdb();
      if (!meta || !meta.preferences.enabled) {
        // User signed out or disabled push — do NOT silently resubscribe
        return;
      }

      let nextSub = event.newSubscription ?? null;
      if (!nextSub) {
        try {
          const applicationServerKey = decodeBase64UrlToUint8Array(
            meta.vapidPublicKeyUsed,
          );
          nextSub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey,
          });
        } catch {
          return;
        }
      }

      const json = nextSub.toJSON();
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!json.endpoint || !p256dh || !auth) {
        return;
      }

      try {
        await fetch("/api/v1/push/subscribe", {
          method: "POST",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            "x-tanage-device-id": meta.deviceId,
          },
          body: JSON.stringify({
            deviceId: meta.deviceId,
            deviceLabel: meta.deviceLabel,
            appOrigin: meta.appOrigin || self.location.origin,
            vapidPublicKeyUsed: meta.vapidPublicKeyUsed,
            subscription: {
              endpoint: json.endpoint,
              expirationTime: json.expirationTime ?? null,
              keys: { p256dh, auth },
            },
            preferences: meta.preferences,
          }),
        });
      } catch {
        // Transient offline renewal will be reconciled on next foreground open
      }
    })(),
  );
});
