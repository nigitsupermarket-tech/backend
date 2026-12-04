// backend/src/lib/emailProvider.ts
// Which provider sends mail, and the Resend call. Resend is the default; SMTP stays as a fallback.
export interface EmailCfg { provider: "RESEND" | "SMTP"; fromName: string; fromEmail: string; resendApiKey: string | null }
export interface Msg { to: string; subject: string; html: string; text?: string }

/** Settings saved in the admin win; the environment fills the gaps. Resend is used unless SMTP was chosen, or Resend has no key and SMTP is configured. */
export function resolveEmailCfg(row: any | null, env: NodeJS.ProcessEnv = process.env): EmailCfg {
  const key = (row?.resendApiKey || env.RESEND_API_KEY || "").trim() || null;
  const smtpReady = !!(env.SMTP_HOST && env.EMAIL_FROM);
  let provider: "RESEND" | "SMTP" = row?.provider === "SMTP" ? "SMTP" : "RESEND";
  if (provider === "RESEND" && !key && smtpReady) provider = "SMTP"; // never leave mail dead while SMTP works
  return {
    provider,
    fromName: (row?.fromName || env.EMAIL_FROM_NAME || "Nigittriple Industry").trim(),
    fromEmail: (row?.fromEmail || env.EMAIL_FROM || "").trim(),
    resendApiKey: key,
  };
}

export async function sendViaResend(cfg: EmailCfg, m: Msg, f: typeof fetch = fetch): Promise<void> {
  if (!cfg.resendApiKey) throw new Error("Resend is not set up: add the API key in Settings → Email");
  if (!cfg.fromEmail) throw new Error("Add a From email address in Settings → Email");
  const res = await f("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${cfg.resendApiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: `${cfg.fromName} <${cfg.fromEmail}>`, to: [m.to], subject: m.subject, html: m.html, ...(m.text ? { text: m.text } : {}) }),
  });
  if (!res.ok) {
    let detail = ""; try { const j: any = await res.json(); detail = j?.message || j?.error || ""; } catch { /* body was not JSON */ }
    throw new Error(`Resend refused the email (${res.status})${detail ? `: ${detail}` : ""}`);
  }
}
export const maskKey = (k: string | null | undefined) => (k ? `re_••••${k.slice(-4)}` : null);
