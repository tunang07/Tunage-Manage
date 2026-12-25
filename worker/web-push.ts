import { base64UrlToBytes, bytesToBase64Url } from "./crypto";

/* ============================================================================
 * Pure Web Crypto RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256)
 * + RFC 8030 Declarative Web Push Sender for Cloudflare Workers
 *
 * Zero Node-HTTP dependencies. Works identically on Cloudflare Workers Edge,
 * Safari iOS 16.4+/18.4+ Home Screen PWA, Android Chrome, and Desktop browsers.
 * ========================================================================== */

const textEncoder = new TextEncoder();

export interface WebPushTarget {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface VapidCredentials {
  readonly subject: string;
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface PushNotificationActionItem {
  readonly action: string;
  readonly title: string;
  readonly navigate?: string;
}

export interface RichPushNotificationInput {
  readonly title: string;
  readonly body: string;
  readonly appOrigin: string;
  readonly targetPath: string;
  readonly kind: string;
  readonly tag?: string;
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
  readonly actionToken?: string;
  readonly actions?: readonly PushNotificationActionItem[];
  readonly eventId: string;
  readonly appBadge?: number;
}

export interface WebPushSendOutcome {
  readonly ok: boolean;
  readonly status: number;
  readonly expired: boolean;
  readonly error?: string;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const ab = new ArrayBuffer(total);
  const out = new Uint8Array(ab);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function hkdfDeriveBytes(
  salt: Uint8Array<ArrayBuffer>,
  ikm: Uint8Array<ArrayBuffer>,
  info: Uint8Array<ArrayBuffer>,
  lengthBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    ikm,
    { name: "HKDF" },
    false,
    ["deriveBits"],
  );
  const bits = await globalThis.crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info,
    },
    key,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Signs an RFC 8292 VAPID ES256 JWT using Web Crypto ECDSA P-256.
 * Web Crypto ECDSA produces IEEE P1363 raw 64-byte `(r || s)` which is exact JWS ES256 format.
 */
export async function buildVapidAuthorizationHeader(
  endpointUrl: string,
  vapid: VapidCredentials,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<string> {
  const aud = new URL(endpointUrl).origin;
  const pubRaw = base64UrlToBytes(vapid.publicKey);
  if (pubRaw.length !== 65 || pubRaw[0] !== 0x04) {
    throw new Error("Invalid VAPID uncompressed P-256 public key");
  }
  const x = bytesToBase64Url(pubRaw.slice(1, 33));
  const y = bytesToBase64Url(pubRaw.slice(33, 65));

  const signingKey = await globalThis.crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x,
      y,
      d: vapid.privateKey,
      ext: false,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const headerB64 = bytesToBase64Url(
    textEncoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })),
  );
  const payloadB64 = bytesToBase64Url(
    textEncoder.encode(
      JSON.stringify({
        aud,
        exp: nowSec + 12 * 60 * 60,
        sub: vapid.subject,
      }),
    ),
  );

  const signingInput = `${headerB64}.${payloadB64}`;
  const sigBuf = await globalThis.crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    textEncoder.encode(signingInput),
  );

  const jwt = `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

/**
 * Encrypts a UTF-8 push payload per RFC 8291 (`aes128gcm`) & RFC 8188 record framing.
 */
export async function encryptWebPushPayloadRfc8291(
  plaintextUtf8: string,
  subscriberP256dhB64Url: string,
  subscriberAuthB64Url: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublicBytes = base64UrlToBytes(subscriberP256dhB64Url);
  const authSecretBytes = base64UrlToBytes(subscriberAuthB64Url);

  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error("Invalid subscriber p256dh key");
  }
  if (authSecretBytes.length !== 16) {
    throw new Error("Invalid subscriber auth secret");
  }

  // 1. Ephemeral P-256 ECDH key pair for the Application Server
  const asKeyPair = (await globalThis.crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;

  const asPublicRawBuf = await globalThis.crypto.subtle.exportKey(
    "raw",
    asKeyPair.publicKey,
  );
  const asPublicBytes = new Uint8Array(asPublicRawBuf);

  // 2. Import subscriber public key & compute ECDH shared secret
  const uaCryptoKey = await globalThis.crypto.subtle.importKey(
    "raw",
    uaPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const sharedSecretBuf = await globalThis.crypto.subtle.deriveBits(
    { name: "ECDH", public: uaCryptoKey },
    asKeyPair.privateKey,
    256,
  );
  const sharedSecretBytes = new Uint8Array(sharedSecretBuf);

  // 3. RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, 32)
  const keyInfo = concatBytes(
    textEncoder.encode("WebPush: info\0"),
    uaPublicBytes,
    asPublicBytes,
  );
  const ikm = await hkdfDeriveBytes(authSecretBytes, sharedSecretBytes, keyInfo, 32);

  // 4. Random 16-byte content salt
  const saltAb = new ArrayBuffer(16);
  const salt = new Uint8Array(saltAb);
  globalThis.crypto.getRandomValues(salt);

  // 5. CEK (16 bytes) & NONCE (12 bytes)
  const cekInfo = concatBytes(textEncoder.encode("Content-Encoding: aes128gcm\0"));
  const nonceInfo = concatBytes(textEncoder.encode("Content-Encoding: nonce\0"));
  const [cekBytes, nonceBytes] = await Promise.all([
    hkdfDeriveBytes(salt, ikm, cekInfo, 16),
    hkdfDeriveBytes(salt, ikm, nonceInfo, 12),
  ]);

  // 6. Plaintext + final record delimiter 0x02 (RFC 8188 Section 2)
  const paddedPlaintext = concatBytes(
    textEncoder.encode(plaintextUtf8),
    new Uint8Array([0x02]),
  );

  const aesKey = await globalThis.crypto.subtle.importKey(
    "raw",
    cekBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonceBytes, tagLength: 128 },
    aesKey,
    paddedPlaintext,
  );
  const cipherBytes = new Uint8Array(cipherBuf);

  // 7. RFC 8188 binary header: salt (16) || rs (4, BE uint32 = 4096) || idlen (1 = 65) || as_public (65)
  const rsBytes = new Uint8Array(4);
  new DataView(rsBytes.buffer).setUint32(0, 4096, false);
  const header = concatBytes(
    salt,
    rsBytes,
    new Uint8Array([asPublicBytes.byteLength]),
    asPublicBytes,
  );

  return concatBytes(header, cipherBytes);
}

/**
 * Builds an RFC 8030 Declarative Web Push JSON envelope (works natively on Safari 18.4+
 * AND falls through cleanly to `src/pwa/sw.ts` `push` handler on iOS 16.4–18.3, Android & Desktop).
 */
export function buildDeclarativePushEnvelope(
  input: RichPushNotificationInput,
): string {
  const safeOrigin = input.appOrigin.replace(/\/+$/, "");
  const safePath = input.targetPath.startsWith("/")
    ? input.targetPath
    : `/${input.targetPath}`;
  const navigate = `${safeOrigin}${safePath}`;

  const payload = {
    web_push: 8030,
    ...(typeof input.appBadge === "number" ? { app_badge: input.appBadge } : {}),
    mutable: false,
    notification: {
      title: input.title.slice(0, 120),
      body: input.body.slice(0, 380),
      lang: "vi-VN",
      dir: "ltr",
      navigate,
      icon: `${safeOrigin}/pwa-192x192.png`,
      badge: `${safeOrigin}/pwa-monochrome-badge.png`,
      silent: false,
      ...(input.tag ? { tag: input.tag.slice(0, 64) } : {}),
      ...(typeof input.appBadge === "number" ? { app_badge: input.appBadge } : {}),
      ...(input.actions && input.actions.length > 0
        ? {
            actions: input.actions.slice(0, 3).map((a) => {
              const rawActionNav = a.navigate?.trim();
              const actionNavigate = rawActionNav
                ? rawActionNav.startsWith("http://") || rawActionNav.startsWith("https://")
                  ? rawActionNav
                  : `${safeOrigin}${rawActionNav.startsWith("/") ? rawActionNav : `/${rawActionNav}`}`
                : input.actionToken
                  ? `${safeOrigin}/?quickAction=${encodeURIComponent(input.actionToken)}&do=${encodeURIComponent(a.action)}`
                  : navigate;
              return {
                action: a.action,
                title: a.title,
                navigate: actionNavigate,
              };
            }),
          }
        : {}),
      data: {
        targetPath: safePath,
        kind: input.kind,
        ...(input.entityId ? { entityId: input.entityId } : {}),
        ...(input.entityKind ? { entityKind: input.entityKind } : {}),
        ...(input.reminderId ? { reminderId: input.reminderId } : {}),
        ...(input.dateKey ? { dateKey: input.dateKey } : {}),
        ...(input.promptKind ? { promptKind: input.promptKind } : {}),
        ...(typeof input.waterTargetMl === "number"
          ? { waterTargetMl: input.waterTargetMl }
          : {}),
        ...(typeof input.waterCurrentMl === "number"
          ? { waterCurrentMl: input.waterCurrentMl }
          : {}),
        ...(input.taskTitle ? { taskTitle: input.taskTitle } : {}),
        ...(input.startTimeHm ? { startTimeHm: input.startTimeHm } : {}),
        ...(typeof input.durationMin === "number"
          ? { durationMin: input.durationMin }
          : {}),
        ...(input.actionToken ? { actionToken: input.actionToken } : {}),
        eventId: input.eventId,
      },
    },
  };

  return JSON.stringify(payload);
}

export async function sendWebPushMessage(
  target: WebPushTarget,
  payloadJson: string,
  vapid: VapidCredentials,
  ttlSeconds = 86_400,
): Promise<WebPushSendOutcome> {
  try {
    const [authHeader, encryptedBody] = await Promise.all([
      buildVapidAuthorizationHeader(target.endpoint, vapid),
      encryptWebPushPayloadRfc8291(payloadJson, target.p256dh, target.auth),
    ]);

    const response = await fetch(target.endpoint, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(Math.max(60, Math.floor(ttlSeconds))),
        Urgency: "high",
      },
      body: encryptedBody,
    });

    if (response.status >= 200 && response.status < 300) {
      return { ok: true, status: response.status, expired: false };
    }

    const expired = response.status === 404 || response.status === 410;
    const errText = await response.text().catch(() => "");
    return {
      ok: false,
      status: response.status,
      expired,
      error: errText.slice(0, 200) || `HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      expired: false,
      error: error instanceof Error ? error.message : "Push network failure",
    };
  }
}
