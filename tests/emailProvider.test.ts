// Run: npx tsx tests/emailProvider.test.ts
import assert from "node:assert/strict";
import { resolveEmailCfg, sendViaResend, maskKey } from "../src/lib/emailProvider";

// Resend is the default, even with nothing saved
assert.equal(resolveEmailCfg(null, { RESEND_API_KEY: "re_abcdefghij1234" } as any).provider, "RESEND");
assert.equal(resolveEmailCfg(null, {} as any).provider, "RESEND", "no key, no SMTP: still Resend (it will say what is missing)");
// saved settings beat environment
const c = resolveEmailCfg({ provider: "RESEND", resendApiKey: "re_saved_key_12345", fromEmail: "Hi@X.com", fromName: "Shop" }, { RESEND_API_KEY: "re_env_key_12345", EMAIL_FROM: "env@x.com" } as any);
assert.equal(c.resendApiKey, "re_saved_key_12345"); assert.equal(c.fromEmail, "Hi@X.com"); assert.equal(c.fromName, "Shop");
// Resend chosen but no key, SMTP works: fall back so mail is not dead
assert.equal(resolveEmailCfg(null, { SMTP_HOST: "h", EMAIL_FROM: "a@b.co" } as any).provider, "SMTP");
assert.equal(resolveEmailCfg({ provider: "SMTP" }, { RESEND_API_KEY: "re_abcdefghij1234" } as any).provider, "SMTP", "explicit SMTP honoured");

(async () => {
// the Resend call
const calls: any[] = [];
const ok = (async (u: any, i: any) => { calls.push([u, i]); return { ok: true, status: 200 } as any; }) as any;
const cfg = { provider: "RESEND" as const, fromName: "Little Sicily", fromEmail: "hello@x.com", resendApiKey: "re_abcdefghij1234" };
await sendViaResend(cfg, { to: "a@b.co", subject: "S", html: "<p>x</p>" }, ok);
assert.equal(calls[0][0], "https://api.resend.com/emails"); assert.equal(calls[0][1].headers.Authorization, "Bearer re_abcdefghij1234");
const body = JSON.parse(calls[0][1].body); assert.equal(body.from, "Little Sicily <hello@x.com>"); assert.deepEqual(body.to, ["a@b.co"]); assert.equal("text" in body, false);
await assert.rejects(() => sendViaResend(cfg, { to: "a@b.co", subject: "S", html: "x" }, (async () => ({ ok: false, status: 403, json: async () => ({ message: "domain not verified" }) })) as any), /403.*domain not verified/);
await assert.rejects(() => sendViaResend({ ...cfg, resendApiKey: null }, { to: "a@b.co", subject: "S", html: "x" }, ok), /API key/);
await assert.rejects(() => sendViaResend({ ...cfg, fromEmail: "" }, { to: "a@b.co", subject: "S", html: "x" }, ok), /From email/);
assert.equal(maskKey("re_abcdefghij1234"), "re_••••1234"); assert.equal(maskKey(null), null);
console.log("emailProvider: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
