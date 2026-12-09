import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  createTokenCipher,
  decryptTokenFields,
  encryptTokenFields,
  parseKeyring,
  safeEqual,
} from "../app/lib/crypto.ts";
import { discountValueError, parseSaleInput, readJsonBody, BodyTooLargeError, InvalidBodyError, cleanText } from "../app/lib/validation.ts";
import { createRateLimiter } from "../app/lib/rate-limit.ts";
import { createLogger, redact } from "../app/lib/logger.ts";
import { loadConfig } from "../app/lib/env.ts";
import { applySecurityHeaders } from "../app/lib/security-headers.ts";

const key = () => randomBytes(32).toString("base64");

test("tokens round-trip and are bound to their row", () => {
  const cipher = createTokenCipher(parseKeyring(`k1:${key()}`));
  const enc = cipher.encrypt("shpat_secret", "offline_demo.myshopify.com:access");
  assert.ok(enc.startsWith("enc:v1:k1:"));
  assert.ok(!enc.includes("shpat_secret"));
  assert.notEqual(enc, cipher.encrypt("shpat_secret", "offline_demo.myshopify.com:access"), "random IV");
  assert.equal(cipher.decrypt(enc, "offline_demo.myshopify.com:access"), "shpat_secret");
  assert.throws(() => cipher.decrypt(enc, "offline_other.myshopify.com:access"));
});

test("tampered ciphertext is rejected", () => {
  const cipher = createTokenCipher(parseKeyring(`k1:${key()}`));
  const enc = cipher.encrypt("shpat_secret", "aad");
  const parts = enc.split(":");
  const data = Buffer.from(parts[5], "base64url");
  data[0] ^= 1;
  parts[5] = data.toString("base64url");
  assert.throws(() => cipher.decrypt(parts.join(":"), "aad"));
});

test("key rotation: old values still decrypt, new values use the new key", () => {
  const k1 = key();
  const old = createTokenCipher(parseKeyring(`k1:${k1}`));
  const value = old.encrypt("token", "aad");
  const rotated = createTokenCipher(parseKeyring(`k2:${key()},k1:${k1}`));
  assert.equal(rotated.decrypt(value, "aad"), "token");
  assert.ok(rotated.needsRotation(value));
  assert.ok(rotated.encrypt("token", "aad").startsWith("enc:v1:k2:"));
  assert.throws(() => createTokenCipher(parseKeyring(`k3:${key()}`)).decrypt(value, "aad"), /Unknown encryption key/);
});

test("legacy plaintext tokens are readable for migration", () => {
  const cipher = createTokenCipher(parseKeyring(`k1:${key()}`));
  assert.equal(cipher.decrypt("shpat_plain", "aad"), "shpat_plain");
});

test("session token fields are encrypted and restored", () => {
  const cipher = createTokenCipher(parseKeyring(`k1:${key()}`));
  const session = { id: "offline_a.myshopify.com", shop: "a.myshopify.com", accessToken: "at", refreshToken: "rt" };
  const stored = encryptTokenFields(session, cipher);
  assert.notEqual(stored.accessToken, "at");
  assert.notEqual(stored.refreshToken, "rt");
  assert.equal(stored.shop, "a.myshopify.com");
  assert.deepEqual(decryptTokenFields(stored, cipher), session);
  // Access and refresh ciphertexts can't be swapped.
  assert.throws(() => decryptTokenFields({ ...stored, accessToken: stored.refreshToken }, cipher));
});

test("keyring validation", () => {
  assert.throws(() => parseKeyring(undefined), /not set/);
  assert.throws(() => parseKeyring("k1:short"), /32 bytes/);
  assert.throws(() => parseKeyring(`bad id:${key()}`), /Invalid encryption key id/);
  const k = key();
  assert.throws(() => parseKeyring(`k1:${k},k1:${k}`), /Duplicate/);
});

test("safeEqual", () => {
  assert.ok(safeEqual("abc", "abc"));
  assert.ok(!safeEqual("abc", "abd"));
  assert.ok(!safeEqual("abc", "abcd"));
});

const NOW = new Date("2026-11-01T10:00:00Z");
const valid = {
  name: "Black Friday",
  discountType: "PERCENTAGE",
  discountValue: "20",
  rounding: "END_99",
  targetType: "PRODUCTS",
  targets: [{ id: "gid://shopify/Product/123", title: "Shirt" }],
  startsAt: "2026-11-01T16:00:00+05:30",
  endsAt: "2026-11-02T16:00:00+05:30",
};

test("valid sale input is accepted and normalized", () => {
  const r = parseSaleInput(valid, NOW);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.startsAt.toISOString(), "2026-11-01T10:30:00.000Z"); // 16:00 IST
    assert.equal(r.value.targets.length, 1);
  }
  // "Start now" submitted a few minutes late is clamped to now.
  const late = parseSaleInput({ ...valid, startsAt: "2026-11-01T09:55:00Z" }, NOW);
  assert.ok(late.ok && late.value.startsAt.getTime() === NOW.getTime());
});

test("malicious and malformed input is rejected", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ ...valid, name: "" }, "name"],
    [{ ...valid, discountType: "FREE" }, "discountType"],
    [{ ...valid, discountValue: "95" }, "discountValue"],
    [{ ...valid, discountValue: "1e3" }, "discountValue"],
    [{ ...valid, discountValue: "-5" }, "discountValue"],
    [{ ...valid, rounding: "UP" }, "rounding"],
    [{ ...valid, targets: [{ id: "gid://shopify/Customer/1" }] }, "targets"],
    [{ ...valid, targets: [{ id: "gid://shopify/Product/1' OR 1=1" }] }, "targets"],
    [{ ...valid, targets: [] }, "targets"],
    [{ ...valid, targets: Array.from({ length: 251 }, (_, i) => ({ id: `gid://shopify/Product/${i + 1}` })) }, "targets"],
    [{ ...valid, targetType: "COLLECTIONS" }, "targets"],
    [{ ...valid, startsAt: "2026-11-01T16:00" }, "startsAt"], // no timezone
    [{ ...valid, startsAt: "2026-10-01T12:00:00Z" }, "startsAt"], // past
    [{ ...valid, endsAt: valid.startsAt }, "endsAt"],
    [{ ...valid, endsAt: "2027-06-01T00:00:00Z" }, "endsAt"], // > 90 days
  ];
  for (const [input, field] of cases) {
    const r = parseSaleInput(input, NOW);
    assert.equal(r.ok, false, `expected rejection for ${field}: ${JSON.stringify(input).slice(0, 80)}`);
    if (!r.ok) assert.ok(r.errors[field], `expected error on ${field}, got ${JSON.stringify(r.errors)}`);
  }
  assert.equal(parseSaleInput(null, NOW).ok, false);
  assert.equal(parseSaleInput("x", NOW).ok, false);
});

// Regression (QA PT-11, PT-12): each mistake gets a message that names the actual problem.
test("validation messages name the actual problem", () => {
  const msg = (input: Record<string, unknown>, field: string) => {
    const r = parseSaleInput(input, NOW);
    assert.equal(r.ok, false);
    return r.ok ? "" : r.errors[field];
  };
  assert.equal(msg({ ...valid, discountValue: "0" }, "discountValue"), "Enter a percentage above 0 and up to 90");
  assert.equal(msg({ ...valid, discountValue: "95" }, "discountValue"), "Enter a percentage above 0 and up to 90");
  assert.equal(msg({ ...valid, discountValue: "-5" }, "discountValue"), "Enter a number above 0");
  assert.equal(msg({ ...valid, discountValue: "12.345" }, "discountValue"), "Enter a number with up to 2 decimals");
  assert.equal(msg({ ...valid, discountType: "FIXED_AMOUNT", discountValue: "0" }, "discountValue"), "Amount must be greater than 0");
  assert.equal(msg({ ...valid, endsAt: valid.startsAt }, "endsAt"), "End must be after start");
  assert.equal(msg({ ...valid, endsAt: "2026-11-01T10:00:00Z" }, "endsAt"), "End must be after start");
  assert.equal(msg({ ...valid, endsAt: "2026-11-01T10:33:00Z" }, "endsAt"), "Sale must run for at least 5 minutes");
});

// Regression (QA PT-13): the create form uses this to stop previewing values the server rejects (e.g. 95%).
test("discountValueError is the one rule for the form and the server", () => {
  assert.equal(discountValueError("PERCENTAGE", "90"), null);
  assert.notEqual(discountValueError("PERCENTAGE", "95"), null);
  assert.notEqual(discountValueError("PERCENTAGE", "0"), null);
  assert.equal(discountValueError("FIXED_AMOUNT", "5000"), null);
  assert.notEqual(discountValueError("FIXED_AMOUNT", "0.00"), null);
  assert.notEqual(discountValueError("FIXED_AMOUNT", "1e3"), null);
  assert.equal(discountValueError(null, "95"), null, "no type chosen yet: only the shape is checked");
});

test("text is cleaned of control and bidi characters", () => {
  assert.equal(cleanText("  Sale‮\u0000 2026 ", 100), "Sale 2026");
  assert.equal(cleanText("x".repeat(300), 100).length, 100);
  assert.equal(cleanText(42, 10), "");
});

test("cleanText strips every unsafe range and keeps tabs and non-ASCII text", () => {
  const unsafe = ["\u0000", "\u0008", "\n", "\r", "\u001f", "\u007f", "\u202a", "\u202e", "\u2066", "\u2069"];
  for (const ch of unsafe) assert.equal(cleanText(`a${ch}b`, 10), "ab", `U+${ch.charCodeAt(0).toString(16)}`);
  assert.equal(cleanText("a\tb", 10), "a\tb");
  // Escapes, not literal characters, so editors can't silently strip them (U+2029 is a paragraph separator).
  assert.equal(cleanText("Été 🎉 セール \u2029", 20), "Été 🎉 セール \u2029".trim());
});

test("JSON body size limit", async () => {
  const big = new Request("https://x.test", { method: "POST", body: JSON.stringify({ a: "x".repeat(70_000) }) });
  await assert.rejects(readJsonBody(big), BodyTooLargeError);
  const bad = new Request("https://x.test", { method: "POST", body: "{nope" });
  await assert.rejects(readJsonBody(bad), InvalidBodyError);
  const ok = new Request("https://x.test", { method: "POST", body: '{"a":1}' });
  assert.deepEqual(await readJsonBody(ok), { a: 1 });
});

test("rate limiter allows bursts then throttles per key", () => {
  let t = 0;
  const limiter = createRateLimiter({ capacity: 3, refillPerMinute: 6, now: () => t });
  assert.ok(limiter.take("a") && limiter.take("a") && limiter.take("a"));
  assert.ok(!limiter.take("a"));
  assert.ok(limiter.take("b"), "keys are independent");
  assert.equal(limiter.retryAfterSeconds("a"), 10);
  t += 10_000;
  assert.ok(limiter.take("a"));
});

test("logger redacts secrets", () => {
  const lines: string[] = [];
  const log = createLogger({ write: (line) => lines.push(line) });
  log.info("hello", { shop: "a.myshopify.com", accessToken: "shpat_x", nested: { apiSecret: "s", ok: 1 } });
  assert.ok(!lines[0].includes("shpat_x"));
  assert.ok(!lines[0].includes('"s"'));
  assert.ok(lines[0].includes("a.myshopify.com"));
  assert.deepEqual(redact({ authorization: "Bearer x" }), { authorization: "[redacted]" });
});

test("config fails fast with every problem listed", () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: "production", SHOPIFY_APP_URL: "http://insecure.example", SCOPES: "write_products,read_customers" }),
    (error: Error) =>
      /SHOPIFY_API_KEY is required/.test(error.message) &&
      /must use https/.test(error.message) &&
      /read_customers/.test(error.message) &&
      /TOKEN_ENCRYPTION_KEYS/.test(error.message) &&
      /SUPPORT_EMAIL/.test(error.message),
  );
  const config = loadConfig({
    NODE_ENV: "production",
    SHOPIFY_API_KEY: "k",
    SHOPIFY_API_SECRET: "s",
    SHOPIFY_APP_URL: "https://app.example.com",
    DATABASE_URL: "postgres://x",
    TOKEN_ENCRYPTION_KEYS: `k1:${key()}`,
    SUPPORT_EMAIL: "support@example.com",
  });
  assert.equal(config.billing.testMode, false);
  assert.deepEqual(config.scopes, ["write_products", "write_discounts"]);
});

test("billing test mode is off unless explicitly enabled, even without NODE_ENV", () => {
  const base = {
    SHOPIFY_API_KEY: "k",
    SHOPIFY_API_SECRET: "s",
    SHOPIFY_APP_URL: "https://app.example.com",
    DATABASE_URL: "postgres://x",
    TOKEN_ENCRYPTION_KEYS: `k1:${key()}`,
  };
  // A host that forgets NODE_ENV=production must not hand out free (test) subscriptions.
  assert.equal(loadConfig(base).billing.testMode, false);
  assert.equal(loadConfig({ ...base, BILLING_TEST_MODE: "true" }).billing.testMode, true);
});

test("logger masks secrets inside string values too", () => {
  const masked = redact({
    error: new Error("connect failed: postgresql://app:hunter2@db.example.com/pricetide"),
    note: "token shpat_abc123DEF456 and Bearer eyJhbGciOi.payload.sig",
  }) as { error: { message: string }; note: string };
  assert.ok(!masked.error.message.includes("hunter2"));
  assert.match(masked.error.message, /postgresql:\/\/\[redacted\]@db\.example\.com/);
  assert.ok(!masked.note.includes("shpat_abc123DEF456"));
  assert.ok(!masked.note.includes("eyJhbGciOi"));
});

test("only the scopes the app uses are allowed", () => {
  const base = {
    SHOPIFY_API_KEY: "k",
    SHOPIFY_API_SECRET: "s",
    SHOPIFY_APP_URL: "https://app.example.com",
    DATABASE_URL: "postgres://x",
    TOKEN_ENCRYPTION_KEYS: `k1:${key()}`,
  };
  assert.throws(() => loadConfig({ ...base, SCOPES: "write_products,read_products" }), /read_products/);
});

test("public pages can't be framed; embedded pages keep Shopify's per-shop policy", () => {
  const publicHeaders = new Headers();
  applySecurityHeaders(publicHeaders, true, "/privacy");
  assert.equal(publicHeaders.get("Content-Security-Policy"), "frame-ancestors 'none'");

  const embedded = new Headers({ "Content-Security-Policy": "frame-ancestors https://a.myshopify.com https://admin.shopify.com" });
  applySecurityHeaders(embedded, true, "/app");
  assert.match(embedded.get("Content-Security-Policy") ?? "", /admin\.shopify\.com/);

  const appWithoutShop = new Headers();
  applySecurityHeaders(appWithoutShop, true, "/app/sales/new");
  assert.equal(appWithoutShop.get("Content-Security-Policy"), null, "never block the admin iframe");
  assert.equal(appWithoutShop.get("X-Frame-Options"), null);
});

test("config catches production mistakes that would otherwise fail silently", () => {
  const prod = {
    NODE_ENV: "production",
    SHOPIFY_API_KEY: "k",
    SHOPIFY_API_SECRET: "s",
    SHOPIFY_APP_URL: "https://app.example.com",
    DATABASE_URL: "postgresql://u:p@db.example.com/pricetide",
    TOKEN_ENCRYPTION_KEYS: `k1:${key()}`,
    SUPPORT_EMAIL: "support@example.com",
  };
  assert.doesNotThrow(() => loadConfig(prod));
  const fails = (overrides: Record<string, string>, pattern: RegExp) =>
    assert.throws(() => loadConfig({ ...prod, ...overrides }), pattern);
  fails({ SCHEDULER_ENABLED: "false" }, /CRON_SECRET/); // nothing would ever run sales
  fails({ SHOPIFY_APP_URL: "https://pink-cats.trycloudflare.com" }, /temporary development/);
  fails({ SHOPIFY_APP_URL: "https://localhost:3000" }, /temporary development/);
  fails({ DATABASE_URL: "mysql://x" }, /DATABASE_URL must be a postgres/);
  fails({ DIRECT_URL: "not a url" }, /DIRECT_URL must be a postgres/);
  fails({ SCHEDULER_ENABLED: "flase" }, /SCHEDULER_ENABLED must be true or false/);
  assert.doesNotThrow(() => loadConfig({ ...prod, SCHEDULER_ENABLED: "false", CRON_SECRET: "x".repeat(32) }));
  assert.doesNotThrow(() => loadConfig({ ...prod, DIRECT_URL: "postgres://u:p@direct.example.com/pricetide" }));
  // Tunnels are fine in development.
  assert.doesNotThrow(() => loadConfig({ ...prod, NODE_ENV: "development", SHOPIFY_APP_URL: "https://pink-cats.trycloudflare.com" }));
});
