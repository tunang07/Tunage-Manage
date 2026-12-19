import crypto from "node:crypto";
import readline from "node:readline";
import { hashPasswordSecure, randomTokenBase64Url } from "../worker/crypto";

/* ============================================================================
 * Tanage Secure Admin & Cloudflare Secrets Generator (`pnpm run admin:setup`)
 *
 * Generates locally on your machine (NEVER saved to Git):
 *  - PASSWORD_PEPPER (256-bit random base64url)
 *  - ADMIN_PASSWORD_HASH (PBKDF2-HMAC-SHA512 100k iterations + pepper)
 *  - SESSION_SECRET (256-bit random base64url)
 *  - VAPID_PUBLIC_KEY & VAPID_PRIVATE_KEY (P-256 Web Push keypair)
 * ========================================================================== */

function generateVapidP256Pair(): {
  readonly publicKey: string;
  readonly privateKey: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const pubJwk = publicKey.export({ format: "jwk" }) as {
    readonly x: string;
    readonly y: string;
  };
  const privJwk = privateKey.export({ format: "jwk" }) as {
    readonly d: string;
  };
  const xBuf = Buffer.from(pubJwk.x, "base64url");
  const yBuf = Buffer.from(pubJwk.y, "base64url");
  const uncompressed = Buffer.concat([Buffer.from([0x04]), xBuf, yBuf]);
  return {
    publicKey: uncompressed.toString("base64url"),
    privateKey: privJwk.d,
  };
}

async function promptLine(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function main(): Promise<void> {
  const email = (
    process.env.ADMIN_EMAIL ||
    (await promptLine("Admin email (e.g. tuan2k7hy@gmail.com): "))
  )
    .trim()
    .toLowerCase();
  const password =
    process.env.ADMIN_PLAIN_PASSWORD ||
    (await promptLine("Admin password (kept strictly local, not trimmed): "));

  if (!email || !email.includes("@")) {
    console.error("Invalid email.");
    process.exit(1);
  }
  if (password.length < 8) {
    console.error("Password must be at least 8 characters.");
    process.exit(1);
  }

  const pepper = randomTokenBase64Url(32);
  const sessionSecret = randomTokenBase64Url(32);
  const passwordHash = await hashPasswordSecure(password, pepper);
  const vapid = generateVapidP256Pair();

  console.log("\n=== Tanage Cloudflare Worker Secrets (DO NOT COMMIT TO GIT) ===\n");
  console.log(`ADMIN_EMAIL=${email}`);
  console.log(`ADMIN_DISPLAY_NAME=Tuấn Anh`);
  console.log(`PASSWORD_PEPPER=${pepper}`);
  console.log(`ADMIN_PASSWORD_HASH=${passwordHash}`);
  console.log(`SESSION_SECRET=${sessionSecret}`);
  console.log(`VAPID_PUBLIC_KEY=${vapid.publicKey}`);
  console.log(`VAPID_PRIVATE_KEY=${vapid.privateKey}`);
  console.log("\nRun these commands to store secrets safely in Cloudflare:");
  console.log("  npx wrangler secret put ADMIN_EMAIL");
  console.log("  npx wrangler secret put PASSWORD_PEPPER");
  console.log("  npx wrangler secret put ADMIN_PASSWORD_HASH");
  console.log("  npx wrangler secret put SESSION_SECRET");
  console.log("  npx wrangler secret put VAPID_PUBLIC_KEY");
  console.log("  npx wrangler secret put VAPID_PRIVATE_KEY");
  console.log("  npx wrangler secret put GEMINI_API_KEYS   # (optional for TA-Bot)\n");
}

void main();
