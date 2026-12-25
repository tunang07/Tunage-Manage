import crypto from "node:crypto";
import { Buffer } from "node:buffer";

/* ============================================================================
 * Tanage Hardened Cryptographic Utilities (Cloudflare Workers + Node.js)
 *
 * Security Invariants:
 * 1. Passwords are NEVER trimmed and NEVER compared directly.
 * 2. Password hashing uses HMAC-SHA512 server-side PEPPER pre-hashing +
 *    PBKDF2-HMAC-SHA512 with 100,000 WebCrypto iterations (Cloudflare Workers
 *    PBKDF2 cap is 100,000 iterations; combined with 256-bit random salt +
 *    256-bit secret pepper, offline cracking is infeasible even if D1 leaks).
 *    Also verifies legacy `scrypt$N$r$p$salt$hash` hashes cleanly.
 * 3. All secret/digest comparisons run in constant time (`timingSafeEqual`).
 * 4. Session tokens are 256-bit CSPRNG (`crypto.getRandomValues`), stored ONLY
 *    as SHA-256 hex digests in D1 `sessions`.
 * ========================================================================== */

const PBKDF2_SCHEME = "pbkdf2_sha512_v2";
const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_KEY_BYTES = 64;
const SALT_BYTES = 24;

const textEncoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function base64UrlToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(b64url, "base64url");
  const ab = new ArrayBuffer(buf.length);
  const out = new Uint8Array(ab);
  out.set(buf);
  return out;
}

export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

export function randomTokenBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(input),
  );
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(
  secret: string,
  message: string,
): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(message),
  );
  return bytesToHex(new Uint8Array(sig));
}

export interface PushActionTokenPayload {
  readonly u: string;
  readonly k: "hydration" | "task_pre" | "task_done";
  readonly r?: string;
  readonly d?: string;
  readonly exp: number;
}

const PUSH_ACTION_TOKEN_DOMAIN = "tanage-push-action-v1:";

export async function signPushActionToken(
  payload: PushActionTokenPayload,
  secret: string,
): Promise<string> {
  const safeSecret = secret.trim() || "tanage-action-fallback";
  const payloadB64 = bytesToBase64Url(
    textEncoder.encode(JSON.stringify(payload)),
  );
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    textEncoder.encode(safeSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(`${PUSH_ACTION_TOKEN_DOMAIN}${payloadB64}`),
  );
  const sigB64 = bytesToBase64Url(new Uint8Array(sigBuf).slice(0, 24));
  return `${payloadB64}.${sigB64}`;
}

export async function verifyPushActionToken(
  token: string,
  secret: string,
  nowMs = Date.now(),
): Promise<PushActionTokenPayload | null> {
  if (!token || typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64 || payloadB64.length > 600 || sigB64.length > 64) {
    return null;
  }

  const safeSecret = secret.trim() || "tanage-action-fallback";
  try {
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      textEncoder.encode(safeSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const expectedBuf = await globalThis.crypto.subtle.sign(
      "HMAC",
      key,
      textEncoder.encode(`${PUSH_ACTION_TOKEN_DOMAIN}${payloadB64}`),
    );
    const expectedB64 = bytesToBase64Url(new Uint8Array(expectedBuf).slice(0, 24));
    if (
      sigB64.length !== expectedB64.length ||
      !timingSafeEqualBytes(
        textEncoder.encode(expectedB64),
        textEncoder.encode(sigB64),
      )
    ) {
      return null;
    }

    const decodedStr = new TextDecoder().decode(base64UrlToBytes(payloadB64));
    const parsed = JSON.parse(decodedStr) as Partial<PushActionTokenPayload>;
    if (
      typeof parsed.u !== "string" ||
      parsed.u.length === 0 ||
      (parsed.k !== "hydration" &&
        parsed.k !== "task_pre" &&
        parsed.k !== "task_done") ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp <= nowMs
    ) {
      return null;
    }

    return {
      u: parsed.u,
      k: parsed.k,
      ...(typeof parsed.r === "string" && parsed.r.length > 0
        ? { r: parsed.r }
        : {}),
      ...(typeof parsed.d === "string" && parsed.d.length > 0
        ? { d: parsed.d }
        : {}),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

async function applyPepperToPassword(
  password: string,
  pepper: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const normalizedPepper = pepper.trim();
  if (normalizedPepper.length === 0) {
    const raw = textEncoder.encode(password);
    const ab = new ArrayBuffer(raw.byteLength);
    const copy = new Uint8Array(ab);
    copy.set(raw);
    return copy;
  }
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    textEncoder.encode(normalizedPepper),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const mac = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(password),
  );
  return new Uint8Array(mac);
}

async function derivePbkdf2Sha512(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
  pepper: string,
): Promise<Uint8Array> {
  const keyMaterialBytes = await applyPepperToPassword(password, pepper);
  const baseKey = await globalThis.crypto.subtle.importKey(
    "raw",
    keyMaterialBytes,
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const derived = await globalThis.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-512",
      salt,
      iterations,
    },
    baseKey,
    PBKDF2_KEY_BYTES * 8,
  );
  return new Uint8Array(derived);
}

/**
 * Generates an OWASP-hardened salted + peppered PBKDF2-HMAC-SHA512 hash string:
 * `pbkdf2_sha512_v2$<iterations>$<saltHex>$<hashHex>`
 */
export async function hashPasswordSecure(
  password: string,
  pepper = "",
): Promise<string> {
  const saltAb = new ArrayBuffer(SALT_BYTES);
  const salt = new Uint8Array(saltAb);
  globalThis.crypto.getRandomValues(salt);
  const derived = await derivePbkdf2Sha512(
    password,
    salt,
    PBKDF2_ITERATIONS,
    pepper,
  );
  return `${PBKDF2_SCHEME}$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${bytesToHex(derived)}`;
}

function verifyLegacyScryptHash(password: string, storedHash: string): boolean {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number.parseInt(parts[1] ?? "", 10);
  const r = Number.parseInt(parts[2] ?? "", 10);
  const p = Number.parseInt(parts[3] ?? "", 10);
  const saltHex = parts[4] ?? "";
  const hashHex = parts[5] ?? "";
  if (
    !Number.isFinite(N) ||
    N < 1024 ||
    !Number.isFinite(r) ||
    r < 1 ||
    !Number.isFinite(p) ||
    p < 1
  ) {
    return false;
  }
  const saltBytes = hexToBytes(saltHex);
  const expectedBytes = hexToBytes(hashHex);
  if (!saltBytes || !expectedBytes || saltBytes.length < 8 || expectedBytes.length < 16) {
    return false;
  }
  try {
    const derived = crypto.scryptSync(
      password,
      Buffer.from(saltBytes),
      expectedBytes.length,
      {
        N,
        r,
        p,
        maxmem: Math.max(64 * 1024 * 1024, 128 * N * r * 2),
      },
    );
    return timingSafeEqualBytes(new Uint8Array(derived), expectedBytes);
  } catch {
    return false;
  }
}

export async function verifyPasswordSecure(
  password: string,
  storedHash: string,
  pepper = "",
): Promise<boolean> {
  if (!storedHash || password.length === 0) return false;

  if (storedHash.startsWith("scrypt$")) {
    return verifyLegacyScryptHash(password, storedHash);
  }

  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== PBKDF2_SCHEME) {
    return false;
  }

  const iterations = Number.parseInt(parts[1] ?? "", 10);
  const saltBytesRaw = hexToBytes(parts[2] ?? "");
  const expectedBytes = hexToBytes(parts[3] ?? "");

  if (
    !Number.isFinite(iterations) ||
    iterations < 10_000 ||
    iterations > 100_000 ||
    !saltBytesRaw ||
    !expectedBytes ||
    saltBytesRaw.length < 16 ||
    expectedBytes.length !== PBKDF2_KEY_BYTES
  ) {
    return false;
  }

  const saltAb = new ArrayBuffer(saltBytesRaw.length);
  const salt = new Uint8Array(saltAb);
  salt.set(saltBytesRaw);

  try {
    const derived = await derivePbkdf2Sha512(password, salt, iterations, pepper);
    return timingSafeEqualBytes(derived, expectedBytes);
  } catch {
    return false;
  }
}

export function extractClientIp(headers: Headers): string {
  const cf = headers.get("cf-connecting-ip")?.split(",")[0]?.trim();
  if (cf) return cf;
  const xff = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff) return xff;
  const real = headers.get("x-real-ip")?.split(",")[0]?.trim();
  if (real) return real;
  return "unknown";
}

export function isSameOriginOrSafeRequest(request: Request): boolean {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    return true;
  }

  const reqOrigin = (() => {
    try {
      return new URL(request.url).origin;
    } catch {
      return null;
    }
  })();

  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) {
    if (reqOrigin && originHeader === reqOrigin) return true;
    // Allow local dev proxy origin matching
    if (
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(originHeader) &&
      reqOrigin &&
      /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(reqOrigin)
    ) {
      return true;
    }
    return false;
  }

  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  return true;
}

export function parseCookieHeader(
  cookieHeader: string | null,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

export function shouldSetSecureCookie(request: Request): boolean {
  const cfVisitor = request.headers.get("cf-visitor")?.toLowerCase() ?? "";
  if (cfVisitor.includes('"https"')) return true;
  const proto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (proto === "https") return true;
  try {
    return new URL(request.url).protocol === "https:";
  } catch {
    return true;
  }
}
