import nodemailer from "nodemailer";
import prisma from "../config/database";
import { resolveEmailCfg, sendViaResend, type EmailCfg } from "../lib/emailProvider";
import { createApprovalLinks } from "./approvalLinkIssue.service";
import type { ApprovalRequestType } from "../lib/approvalLinkToken";

// ✅ FIX: Centralised brand colours — was using #C71EFF (purple) which belongs
// to a different project (EquipUniverse/SuperBusinessWoman). NigitTriple is green.
const BRAND_GREEN = "#166534"; // green-800
const BRAND_GREEN_LIGHT = "#16a34a"; // green-600
const BRAND_GOLD = "#d97706"; // amber-600

const createTransporter = () => {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASSWORD,
    },
  });
};

interface EmailData {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

const baseStyles = `
  body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; background: #f9fafb; }
  .wrapper { padding: 32px 16px; }
  .container { max-width: 600px; margin: 0 auto; }
  .header { background: ${BRAND_GREEN}; padding: 28px 32px; text-align: center; border-radius: 8px 8px 0 0; }
  .header h1 { margin: 0; color: #fff; font-size: 24px; font-weight: 700; letter-spacing: -0.5px; }
  .header span { color: ${BRAND_GOLD}; }
  .content { padding: 32px; background: #fff; border: 1px solid #e5e7eb; border-top: none; border-radius: 0 0 8px 8px; }
  .content h2 { margin-top: 0; color: #111827; }
  .content p { color: #4b5563; margin: 0 0 16px; }
  .button { display: inline-block; padding: 13px 32px; background: ${BRAND_GREEN_LIGHT}; color: #fff !important; text-decoration: none; border-radius: 8px; font-weight: 600; font-size: 15px; }
  .link-fallback { word-break: break-all; color: ${BRAND_GREEN_LIGHT}; font-size: 13px; }
  .note { color: #9ca3af; font-size: 13px; }
  .footer { text-align: center; padding: 20px; color: #9ca3af; font-size: 13px; }
`;


// ── one-time "approve from email" links ─────────────────────────────────────
// Returns lowercase-email → personal URL. Never throws: if links can't be
// made (switch off, DB hiccup) the email simply goes out without one, exactly
// as before.
async function personalApprovalLinks(
  requestType: ApprovalRequestType,
  requestId: string | undefined,
  emails: string[],
): Promise<Map<string, string>> {
  if (!requestId) return new Map();
  try {
    return await createApprovalLinks({ requestType, requestId, recipientEmails: emails });
  } catch (err) {
    console.error("[approval-links] could not create links:", (err as Error)?.message);
    return new Map();
  }
}

const approvalLinkBlock = (url?: string): string =>
  url
    ? `<p style="text-align:center;margin:28px 0 8px;">
          <a href="${url}" class="button" style="background:#166534;">Review &amp; decide (no login)</a>
        </p>
        <p class="note" style="text-align:center;margin:0 0 20px;">This personal link works once and does not expire. Please don't forward this email — anyone with the link can decide this request.</p>`
    : "";

let cfgCache: { at: number; cfg: EmailCfg } | null = null;
/** Called by the email-settings endpoints after a save so the change applies at once. */
export const resetEmailConfigCache = () => { cfgCache = null; };
async function emailCfg(): Promise<EmailCfg> {
  if (cfgCache && Date.now() - cfgCache.at < 60_000) return cfgCache.cfg;
  let row: any = null;
  try { row = await prisma.emailSetting.findUnique({ where: { key: "main" } }); } catch { /* DB hiccup: fall back to env */ }
  const cfg = resolveEmailCfg(row); cfgCache = { at: Date.now(), cfg }; return cfg;
}

export async function sendEmail(data: EmailData): Promise<void> {
  try {
    const cfg = await emailCfg();
    if (cfg.provider === "RESEND") await sendViaResend(cfg, data);
    else {
      const transporter = createTransporter();
      await transporter.sendMail({
        from: `${cfg.fromName} <${cfg.fromEmail}>`,
        to: data.to, subject: data.subject, html: data.html, text: data.text,
      });
    }
    console.log(`✉️  Email sent (${cfg.provider}) to ${data.to}: ${data.subject}`);
  } catch (error) {
    console.error("Email sending error:", error);
    throw new Error("Failed to send email");
  }
}

/**
 * Verification email — sent on register and resend-verification
 */
export async function sendVerificationEmail(
  email: string,
  name: string,
  verificationToken: string,
): Promise<void> {
  const verificationUrl = `${process.env.CLIENT_URL}/verify-email?token=${verificationToken}`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}</style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>Nigit<span>Triple</span> Industry</h1></div>
      <div class="content">
        <h2>Welcome, ${name}!</h2>
        <p>Thank you for registering. Please verify your email address to activate your account.</p>
        <p style="text-align:center;margin:28px 0;">
          <a href="${verificationUrl}" class="button">Verify Email Address</a>
        </p>
        <p>Or copy and paste this link into your browser:</p>
        <p><a href="${verificationUrl}" class="link-fallback">${verificationUrl}</a></p>
        <p class="note">This link expires in 24 hours. If you didn't create an account, you can safely ignore this email.</p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: "Verify Your Email Address – Nigittriple Industry",
    html,
    text: `Welcome ${name}! Verify your email by visiting: ${verificationUrl}\n\nThis link expires in 24 hours.`,
  });
}

/**
 * Password reset email
 */
export async function sendPasswordResetEmail(
  email: string,
  name: string,
  resetToken: string,
): Promise<void> {
  const resetUrl = `${process.env.CLIENT_URL}/reset-password?token=${resetToken}`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}</style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>Nigit<span>Triple</span> Industry</h1></div>
      <div class="content">
        <h2>Reset Your Password</h2>
        <p>Hi ${name},</p>
        <p>We received a request to reset your password. Click the button below to set a new password:</p>
        <p style="text-align:center;margin:28px 0;">
          <a href="${resetUrl}" class="button">Reset Password</a>
        </p>
        <p>Or copy and paste this link:</p>
        <p><a href="${resetUrl}" class="link-fallback">${resetUrl}</a></p>
        <p class="note">This link expires in 1 hour. If you didn't request a password reset, please ignore this email — your password won't change.</p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: "Reset Your Password – Nigittriple Industry",
    html,
    text: `Hi ${name}, reset your password by visiting: ${resetUrl}\n\nThis link expires in 1 hour.`,
  });
}

/**
 * Welcome email — sent after email verification succeeds
 */
export async function sendWelcomeEmail(
  email: string,
  name: string,
): Promise<void> {
  const shopUrl = `${process.env.CLIENT_URL}/products`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}</style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>Nigit<span>Triple</span> Industry</h1></div>
      <div class="content">
        <h2>Welcome to Nigittriple Industry! 🎉</h2>
        <p>Hi ${name},</p>
        <p>Your email has been verified and your account is now active. We're excited to have you!</p>
        <p>Browse hundreds of quality grocery products delivered fast across Port Harcourt and Rivers State.</p>
        <p style="text-align:center;margin:28px 0;">
          <a href="${shopUrl}" class="button">Start Shopping</a>
        </p>
        <p class="note">Questions? Contact us at <a href="mailto:${process.env.EMAIL_FROM}" style="color:${BRAND_GREEN_LIGHT};">${process.env.EMAIL_FROM}</a></p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: "Welcome to Nigittriple Industry!",
    html,
    text: `Welcome ${name}! Your email is verified. Start shopping at ${shopUrl}`,
  });
}

/**
 * Order confirmation email
 */
export async function sendOrderConfirmationEmail(
  email: string,
  name: string,
  orderNumber: string,
  orderTotal: number,
): Promise<void> {
  const orderUrl = `${process.env.CLIENT_URL}/orders/${orderNumber}`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .order-box { background:#f0fdf4; border:1px solid #86efac; border-radius:8px; padding:20px; margin:20px 0; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>Order Confirmed ✓</h1></div>
      <div class="content">
        <p>Hi ${name},</p>
        <p>Thank you for your order! We've received it and will start processing shortly.</p>
        <div class="order-box">
          <p style="margin:0;"><strong>Order Number:</strong> ${orderNumber}</p>
          <p style="margin:8px 0 0;"><strong>Total:</strong> ₦${orderTotal.toLocaleString()}</p>
        </div>
        <p style="text-align:center;margin:28px 0;">
          <a href="${orderUrl}" class="button">View Order</a>
        </p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: `Order Confirmed – ${orderNumber}`,
    html,
    text: `Hi ${name}, your order ${orderNumber} (₦${orderTotal.toLocaleString()}) is confirmed. View at: ${orderUrl}`,
  });
}

/**
 * Order tracking update email
 */
export async function sendTrackingUpdateEmail(
  email: string,
  name: string,
  orderNumber: string,
  status: string,
  message: string,
  location?: string,
): Promise<void> {
  const trackingUrl = `${process.env.CLIENT_URL}/orders/${orderNumber}/tracking`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .update-box { background:#f0fdf4; border-left:4px solid ${BRAND_GREEN_LIGHT}; padding:20px; margin:20px 0; border-radius:0 8px 8px 0; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>📦 Order Update</h1></div>
      <div class="content">
        <p>Hi ${name},</p>
        <p>Your order <strong>${orderNumber}</strong> has been updated:</p>
        <div class="update-box">
          <h3 style="margin:0 0 8px;color:${BRAND_GREEN};">🚚 ${status}</h3>
          <p style="margin:0 0 8px;">${message}</p>
          ${location ? `<p style="margin:0;color:#6b7280;"><strong>📍 Location:</strong> ${location}</p>` : ""}
        </div>
        <p style="text-align:center;margin:28px 0;">
          <a href="${trackingUrl}" class="button">Track Your Order</a>
        </p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: `Order Update: ${status} – ${orderNumber}`,
    html,
    text: `Hi ${name}, your order ${orderNumber} update: ${status} - ${message}. Track at: ${trackingUrl}`,
  });
}

/**
 * Order shipped email
 */
export async function sendOrderShippedEmail(
  email: string,
  name: string,
  orderNumber: string,
  trackingNumber?: string,
  trackingUrl?: string,
  estimatedDelivery?: Date,
): Promise<void> {
  const orderTrackingUrl = `${process.env.CLIENT_URL}/orders/${orderNumber}/tracking`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .ship-box { background:#f0fdf4; border:1px solid #86efac; border-radius:8px; padding:20px; margin:20px 0; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>🚚 Your Order Has Shipped!</h1></div>
      <div class="content">
        <p>Hi ${name},</p>
        <p>Great news! Your order <strong>${orderNumber}</strong> is on its way.</p>
        <div class="ship-box">
          ${trackingNumber ? `<p style="margin:0 0 8px;"><strong>Tracking Number:</strong> ${trackingNumber}</p>` : ""}
          ${estimatedDelivery ? `<p style="margin:0;"><strong>Estimated Delivery:</strong> ${estimatedDelivery.toLocaleDateString("en-NG", { dateStyle: "full" })}</p>` : ""}
        </div>
        <p style="text-align:center;margin:28px 0;">
          <a href="${orderTrackingUrl}" class="button">Track on Our Site</a>
          ${trackingUrl ? `&nbsp;&nbsp;<a href="${trackingUrl}" class="button" style="background:#6b7280;">Track with Carrier</a>` : ""}
        </p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: `Order Shipped – ${orderNumber}`,
    html,
    text: `Hi ${name}, order ${orderNumber} shipped! ${trackingNumber ? `Tracking: ${trackingNumber}. ` : ""}Track at: ${orderTrackingUrl}`,
  });
}

/**
 * Order delivered email
 */
export async function sendOrderDeliveredEmail(
  email: string,
  name: string,
  orderNumber: string,
): Promise<void> {
  const reviewUrl = `${process.env.CLIENT_URL}/orders/${orderNumber}`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}</style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>✅ Order Delivered!</h1></div>
      <div class="content">
        <p>Hi ${name},</p>
        <p>Your order <strong>${orderNumber}</strong> has been successfully delivered. We hope you love your purchase!</p>
        <p>If you have any questions or concerns, please don't hesitate to contact us.</p>
        <p style="text-align:center;margin:28px 0;">
          <a href="${reviewUrl}" class="button">Rate Your Purchase</a>
        </p>
        <p>Thank you for shopping with Nigittriple Industry!</p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: `Order Delivered – ${orderNumber}`,
    html,
    text: `Hi ${name}, your order ${orderNumber} has been delivered! Thank you for shopping with us.`,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// APPEND these two functions to the bottom of src/services/email.service.ts
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Bank transfer instructions — sent right after a BANK_TRANSFER order is placed.
 * Shows the customer account details + their order number as the payment reference.
 */
export async function sendBankTransferInstructionsEmail(
  email: string,
  name: string,
  orderNumber: string,
  orderTotal: number,
  bank: {
    bankName: string;
    accountName: string;
    accountNumber: string;
    sortCode?: string;
  },
): Promise<void> {
  const orderUrl = `${process.env.CLIENT_URL}/account/orders`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .bank-box { background:#f0fdf4; border:2px solid #86efac; border-radius:8px; padding:24px; margin:20px 0; }
      .bank-row { display:flex; justify-content:space-between; padding:8px 0; border-bottom:1px solid #dcfce7; font-size:15px; }
      .bank-row:last-child { border-bottom:none; }
      .bank-label { color:#6b7280; font-size:13px; }
      .bank-value { font-weight:700; color:#111827; font-size:15px; letter-spacing:0.5px; }
      .ref-box { background:#fefce8; border:1px solid #fde68a; border-radius:6px; padding:14px 18px; margin:16px 0; text-align:center; }
      .ref-label { font-size:12px; color:#92400e; margin:0 0 4px; }
      .ref-value { font-size:20px; font-weight:800; color:#92400e; letter-spacing:1px; }
      .steps { padding-left:20px; color:#4b5563; }
      .steps li { margin-bottom:8px; }
      .warning { background:#fff7ed; border-left:4px solid #f97316; padding:12px 16px; border-radius:0 6px 6px 0; margin:16px 0; font-size:13px; color:#9a3412; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>Nigit<span>Triple</span> Industry</h1></div>
      <div class="content">
        <h2>Complete Your Payment 🏦</h2>
        <p>Hi ${name},</p>
        <p>Thank you for your order! To complete it, please transfer <strong>₦${orderTotal.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</strong> to the account below:</p>

        <div class="bank-box">
          <div class="bank-row">
            <span class="bank-label">Bank</span>
            <span class="bank-value">${bank.bankName}</span>
          </div>
          <div class="bank-row">
            <span class="bank-label">Account Name</span>
            <span class="bank-value">${bank.accountName}</span>
          </div>
          <div class="bank-row">
            <span class="bank-label">Account Number</span>
            <span class="bank-value">${bank.accountNumber}</span>
          </div>
          ${
            bank.sortCode
              ? `
          <div class="bank-row">
            <span class="bank-label">Sort Code</span>
            <span class="bank-value">${bank.sortCode}</span>
          </div>`
              : ""
          }
          <div class="bank-row">
            <span class="bank-label">Amount</span>
            <span class="bank-value" style="color:#16a34a;">₦${orderTotal.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</span>
          </div>
        </div>

        <div class="ref-box">
          <p class="ref-label">USE THIS AS YOUR TRANSFER NARRATION / REFERENCE</p>
          <p class="ref-value">${orderNumber}</p>
        </div>

        <p><strong>After transferring, please upload your proof of payment:</strong></p>
        <ol class="steps">
          <li>Go to <strong>My Orders</strong> on our website</li>
          <li>Open order <strong>${orderNumber}</strong></li>
          <li>Click <strong>"Upload Proof of Payment"</strong> and attach your receipt or screenshot</li>
          <li>Our team will verify and confirm your order within <strong>2–4 business hours</strong></li>
        </ol>

        <div class="warning">
          ⚠️ Always use your order number <strong>${orderNumber}</strong> as the transfer narration so we can match your payment quickly.
        </div>

        <p style="text-align:center;margin:28px 0;">
          <a href="${orderUrl}" class="button">Go to My Orders</a>
        </p>

        <p class="note">If you have any issues, contact us at <a href="mailto:${process.env.EMAIL_FROM}" style="color:#16a34a;">${process.env.EMAIL_FROM}</a></p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: `Payment Instructions – Order ${orderNumber} – NigitTriple`,
    html,
    text: `Hi ${name}, please transfer ₦${orderTotal.toLocaleString()} to ${bank.bankName}, Account: ${bank.accountNumber} (${bank.accountName}). Use ${orderNumber} as your reference. Then upload proof of payment on the website.`,
  });
}

/**
 * Bank transfer confirmed — sent by staff after manually verifying the transfer.
 * Triggers when admin hits "Confirm Payment" on the order detail page.
 */
export async function sendBankTransferConfirmedEmail(
  email: string,
  name: string,
  orderNumber: string,
  orderTotal: number,
): Promise<void> {
  const orderUrl = `${process.env.CLIENT_URL}/account/orders`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .confirm-box { background:#f0fdf4; border:1px solid #86efac; border-radius:8px; padding:20px; margin:20px 0; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>Payment Confirmed ✓</h1></div>
      <div class="content">
        <p>Hi ${name},</p>
        <p>Great news! We have received and verified your bank transfer for order <strong>${orderNumber}</strong>.</p>
        <div class="confirm-box">
          <p style="margin:0;"><strong>Order Number:</strong> ${orderNumber}</p>
          <p style="margin:8px 0 0;"><strong>Amount Received:</strong> ₦${orderTotal.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
          <p style="margin:8px 0 0;"><strong>Status:</strong> <span style="color:#16a34a;font-weight:700;">CONFIRMED ✓</span></p>
        </div>
        <p>We're now preparing your order for delivery. You'll receive another update once it ships.</p>
        <p style="text-align:center;margin:28px 0;">
          <a href="${orderUrl}" class="button">Track Your Order</a>
        </p>
        <p class="note">Questions? Reply to this email or contact us at <a href="mailto:${process.env.EMAIL_FROM}" style="color:#16a34a;">${process.env.EMAIL_FROM}</a></p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  await sendEmail({
    to: email,
    subject: `Payment Confirmed – Order ${orderNumber} – NigitTriple`,
    html,
    text: `Hi ${name}, your bank transfer for order ${orderNumber} (₦${orderTotal.toLocaleString()}) has been confirmed. Your order is now being processed.`,
  });
}

/**
 * Admin new-order notification email
 * Sent to every address in settings.adminNotificationEmails when a customer
 * places an online order.
 */
export async function sendAdminNewOrderEmail(
  adminEmails: string[],
  orderNumber: string,
  customerName: string,
  customerEmail: string,
  orderTotal: number,
  itemCount: number,
): Promise<void> {
  if (!adminEmails || adminEmails.length === 0) return;

  const adminOrderUrl = `${process.env.ADMIN_URL || process.env.CLIENT_URL}/admin/orders`;

  const html = `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .order-box { background:#f0fdf4; border:1px solid #86efac; border-radius:8px; padding:20px; margin:20px 0; }
      .badge { display:inline-block; background:${BRAND_GREEN_LIGHT}; color:#fff; font-weight:700; font-size:13px; padding:3px 10px; border-radius:99px; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>🛒 New Online Order</h1></div>
      <div class="content">
        <p>A new order has been placed on the website and is awaiting processing.</p>
        <div class="order-box">
          <p style="margin:0 0 8px;"><strong>Order Number:</strong> <span class="badge">${orderNumber}</span></p>
          <p style="margin:0 0 8px;"><strong>Customer:</strong> ${customerName} (${customerEmail})</p>
          <p style="margin:0 0 8px;"><strong>Items:</strong> ${itemCount} item${itemCount !== 1 ? "s" : ""}</p>
          <p style="margin:0;"><strong>Order Total:</strong> ₦${orderTotal.toLocaleString("en-NG", { minimumFractionDigits: 2 })}</p>
        </div>
        <p style="text-align:center;margin:28px 0;">
          <a href="${adminOrderUrl}" class="button">View Orders in Admin</a>
        </p>
        <p class="note">This is an automated notification. Do not reply to this email.</p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  // Send to all configured admin notification emails in parallel
  await Promise.allSettled(
    adminEmails.map((adminEmail) =>
      sendEmail({
        to: adminEmail,
        subject: `New Order: ${orderNumber} – ₦${orderTotal.toLocaleString("en-NG")}`,
        html,
        text: `New order ${orderNumber} placed by ${customerName} (${customerEmail}). Total: ₦${orderTotal.toLocaleString()}. ${itemCount} item(s). View orders at: ${adminOrderUrl}`,
      }),
    ),
  );
}

/**
 * Admin stock modification notification email
 * Sent to every address in settings.adminNotificationEmails when any user
 * submits a stock change request (Staff/Sales → pending, Admin → auto-approved).
 */
export async function sendAdminStockNotificationEmail(
  adminEmails: string[],
  params: {
    productName: string;
    productSku: string;
    requestedBy: string;
    requestedByRole: string;
    currentQty: number;
    requestedQty: number;
    reason?: string;
    source: string;
    autoApproved: boolean;
    /** StockApprovalRequest id — enables the personal no-login approval link. */
    requestId?: string;
  },
): Promise<void> {
  if (!adminEmails || adminEmails.length === 0) return;

  const adminStockUrl = `${process.env.ADMIN_URL || process.env.CLIENT_URL}/admin/stock-approvals`;
  const diff = params.requestedQty - params.currentQty;
  const diffLabel = diff > 0 ? `+${diff}` : `${diff}`;
  const statusBadge = params.autoApproved
    ? `<span style="color:#16a34a;font-weight:700;">AUTO-APPROVED</span>`
    : `<span style="color:#d97706;font-weight:700;">PENDING APPROVAL</span>`;

  const links = params.autoApproved
    ? new Map<string, string>()
    : await personalApprovalLinks("STOCK", params.requestId, adminEmails);

  const buildHtml = (approvalUrl?: string) => `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .stock-box { background:#f0fdf4; border:1px solid #86efac; border-radius:8px; padding:20px; margin:20px 0; }
      .badge { display:inline-block; font-weight:700; font-size:13px; padding:3px 10px; border-radius:99px; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>📦 Stock Modification Alert</h1></div>
      <div class="content">
        <p>A stock quantity change has been ${params.autoApproved ? "applied" : "requested"} on the system.</p>
        <div class="stock-box">
          <p style="margin:0 0 8px;"><strong>Product:</strong> ${params.productName} <span style="color:#6b7280;font-size:12px;">(${params.productSku})</span></p>
          <p style="margin:0 0 8px;"><strong>Modified by:</strong> ${params.requestedBy} <span style="color:#6b7280;font-size:12px;">(${params.requestedByRole})</span></p>
          <p style="margin:0 0 8px;"><strong>Change:</strong> ${params.currentQty} → ${params.requestedQty} units <span style="color:${diff > 0 ? "#16a34a" : "#dc2626"};font-weight:700;">(${diffLabel})</span></p>
          ${params.reason ? `<p style="margin:0 0 8px;"><strong>Reason:</strong> ${params.reason}</p>` : ""}
          <p style="margin:0 0 8px;"><strong>Source:</strong> ${params.source}</p>
          <p style="margin:0;"><strong>Status:</strong> ${statusBadge}</p>
        </div>
        ${!params.autoApproved ? `
        ${approvalLinkBlock(approvalUrl)}
        <p style="text-align:center;margin:28px 0;">
          <a href="${adminStockUrl}" class="button">Review in Admin</a>
        </p>` : ""}
        <p class="note">This is an automated security notification. Do not reply to this email.</p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  const subject = params.autoApproved
    ? `Stock Updated: ${params.productName} (${diffLabel} units) by ${params.requestedBy}`
    : `Stock Change Request: ${params.productName} by ${params.requestedBy} — Awaiting Approval`;

  await Promise.allSettled(
    adminEmails.map((adminEmail) =>
      sendEmail({
        to: adminEmail,
        subject,
        html: buildHtml(links.get(adminEmail.trim().toLowerCase())),
        text: `Stock change by ${params.requestedBy} (${params.requestedByRole}): ${params.productName} (${params.productSku}) — ${params.currentQty} → ${params.requestedQty} (${diffLabel}). Status: ${params.autoApproved ? "AUTO-APPROVED" : "PENDING APPROVAL"}. Reason: ${params.reason || "N/A"}`,
      }),
    ),
  );
}

// ── Warehouse approval request (PO, receipt, transfer, adjustment, store invoice) ──
export async function sendWarehouseApprovalEmail(
  adminEmails: string[],
  params: { approvalId: string; action: string; summary: string; requestedBy: string; requestedByRole: string; details?: { title: string; facts: [string, string][]; lines?: Record<string, any>[] } },
): Promise<void> {
  if (!adminEmails || adminEmails.length === 0) return;
  const reviewUrl = `${process.env.WAREHOUSE_URL || process.env.ADMIN_URL || process.env.CLIENT_URL}/approvals`;
  const links = await personalApprovalLinks("WAREHOUSE", params.approvalId, adminEmails);
  const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  const d = params.details;
  const detailHtml = d ? `
        <table style="width:100%;border-collapse:collapse;margin:8px 0 16px;font-size:14px;">${d.facts.map(([k, v]) => `<tr><td style="padding:4px 8px;color:#6b7280;width:38%;">${esc(k)}</td><td style="padding:4px 8px;"><strong>${esc(v)}</strong></td></tr>`).join("")}</table>
        ${d.lines?.length ? `<table style="width:100%;border-collapse:collapse;font-size:13px;"><tr>${Object.keys(d.lines[0]).map((h) => `<th style="text-align:left;border-bottom:1px solid #e5e7eb;padding:4px 6px;">${esc(h)}</th>`).join("")}</tr>${d.lines.slice(0, 30).map((l) => `<tr>${Object.values(l).map((v) => `<td style="padding:4px 6px;border-bottom:1px solid #f3f4f6;">${esc(v as any)}</td>`).join("")}</tr>`).join("")}</table>${d.lines.length > 30 ? `<p class="note">…and ${d.lines.length - 30} more lines in the full request.</p>` : ""}` : ""}` : "";
  const buildHtml = (approvalUrl?: string) => `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}</style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>🏭 Warehouse Approval Needed</h1></div>
      <div class="content">
        <p><strong>${esc(params.requestedBy)}</strong> (${esc(params.requestedByRole)}) is waiting for your approval:</p>
        <div style="background:#f0fdf4;border:1px solid #86efac;border-radius:8px;padding:16px;margin:16px 0;">
          <p style="margin:0 0 6px;"><strong>${esc(params.action.replace(/_/g, " "))}</strong></p>
          <p style="margin:0;">${esc(params.summary)}</p>
        </div>
        ${detailHtml}
        ${approvalLinkBlock(approvalUrl)}
        <p style="text-align:center;margin:28px 0;"><a href="${reviewUrl}" class="button">Review in Warehouse</a></p>
        <p class="note">This is an automated notification. Do not reply to this email.</p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>`;
  await Promise.allSettled(
    adminEmails.map((to) =>
      sendEmail({
        to,
        subject: `Warehouse approval: ${params.summary}`.slice(0, 140),
        html: buildHtml(links.get(to.trim().toLowerCase())),
        text: `${params.requestedBy} (${params.requestedByRole}) requests: ${params.action} — ${params.summary}`,
      }),
    ),
  );
}

// ── POS void-order approval request ─────────────────────────────────────────
export async function sendAdminVoidRequestEmail(
  adminEmails: string[],
  params: {
    posOrderNumber: string;
    orderTotal: number;
    requestedBy: string;
    requestedByRole: string;
    reason: string;
    /** VoidApprovalRequest id — enables the personal no-login approval link. */
    requestId?: string;
  },
): Promise<void> {
  if (!adminEmails || adminEmails.length === 0) return;

  const links = await personalApprovalLinks("VOID", params.requestId, adminEmails);
  const adminVoidUrl = `${process.env.ADMIN_URL || process.env.CLIENT_URL}/admin/pos/void-requests`;

  const buildHtml = (approvalUrl?: string) => `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .void-box { background:#fef2f2; border:1px solid #fecaca; border-radius:8px; padding:20px; margin:20px 0; }
      .badge { display:inline-block; font-weight:700; font-size:13px; padding:3px 10px; border-radius:99px; color:#d97706; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>⚠️ Void Order Approval Needed</h1></div>
      <div class="content">
        <p>A staff member has requested to void a completed POS order. This requires an admin's approval before it takes effect.</p>
        <div class="void-box">
          <p style="margin:0 0 8px;"><strong>Order:</strong> ${params.posOrderNumber}</p>
          <p style="margin:0 0 8px;"><strong>Order total:</strong> ₦${params.orderTotal.toLocaleString()}</p>
          <p style="margin:0 0 8px;"><strong>Requested by:</strong> ${params.requestedBy} <span style="color:#6b7280;font-size:12px;">(${params.requestedByRole})</span></p>
          <p style="margin:0 0 8px;"><strong>Reason:</strong> ${params.reason}</p>
          <p style="margin:0;"><strong>Status:</strong> <span class="badge">PENDING APPROVAL</span></p>
        </div>
        ${approvalLinkBlock(approvalUrl)}
        <p style="text-align:center;margin:28px 0;">
          <a href="${adminVoidUrl}" class="button">Review Request</a>
        </p>
        <p class="note">This is an automated security notification. Do not reply to this email.</p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  const subject = `Void Request: ${params.posOrderNumber} by ${params.requestedBy} — Awaiting Approval`;

  await Promise.allSettled(
    adminEmails.map((adminEmail) =>
      sendEmail({
        to: adminEmail,
        subject,
        html: buildHtml(links.get(adminEmail.trim().toLowerCase())),
        text: `${params.requestedBy} (${params.requestedByRole}) requested to void order ${params.posOrderNumber} (₦${params.orderTotal.toLocaleString()}). Reason: ${params.reason}. Status: PENDING APPROVAL.`,
      }),
    ),
  );
}

export async function sendAdminProductDeleteRequestEmail(
  adminEmails: string[],
  params: {
    productName: string;
    productSku: string;
    requestedBy: string;
    requestedByRole: string;
    reason: string;
    relatedRecords: {
      reviews: number;
      orderItems: number;
      posOrderItems: number;
      cartItems: number;
      wishlistItems: number;
      inventoryLogs: number;
      stockApprovals: number;
      variations: number;
      hasOrderHistory: boolean;
    };
    /** ProductDeleteApprovalRequest id — enables the personal no-login approval link. */
    requestId?: string;
  },
): Promise<void> {
  if (!adminEmails || adminEmails.length === 0) return;

  const links = await personalApprovalLinks("PRODUCT_DELETE", params.requestId, adminEmails);
  const adminDeleteUrl = `${process.env.ADMIN_URL || process.env.CLIENT_URL}/admin/products/delete-requests`;
  const r = params.relatedRecords;
  const relatedRows = [
    ["Order line items", r.orderItems],
    ["POS order line items", r.posOrderItems],
    ["Reviews", r.reviews],
    ["Cart items", r.cartItems],
    ["Wishlist items", r.wishlistItems],
    ["Inventory logs", r.inventoryLogs],
    ["Pending/past stock approvals", r.stockApprovals],
    ["Variations", r.variations],
  ]
    .filter(([, count]) => (count as number) > 0)
    .map(
      ([label, count]) =>
        `<li>${label}: <strong>${count}</strong></li>`,
    )
    .join("");

  const buildHtml = (approvalUrl?: string) => `
    <!DOCTYPE html><html><head><meta charset="utf-8"><style>${baseStyles}
      .void-box { background:#fef2f2; border:1px solid #fecaca; border-radius:8px; padding:20px; margin:20px 0; }
      .badge { display:inline-block; font-weight:700; font-size:13px; padding:3px 10px; border-radius:99px; color:#d97706; }
    </style></head>
    <body><div class="wrapper"><div class="container">
      <div class="header"><h1>⚠️ Product Delete Approval Needed</h1></div>
      <div class="content">
        <p>A staff member has requested to permanently (hard) delete a product. This requires an admin's approval before it takes effect.</p>
        <div class="void-box">
          <p style="margin:0 0 8px;"><strong>Product:</strong> ${params.productName} (${params.productSku})</p>
          <p style="margin:0 0 8px;"><strong>Requested by:</strong> ${params.requestedBy} <span style="color:#6b7280;font-size:12px;">(${params.requestedByRole})</span></p>
          <p style="margin:0 0 8px;"><strong>Reason:</strong> ${params.reason}</p>
          ${
            relatedRows
              ? `<p style="margin:12px 0 4px;"><strong>Related records that will be affected:</strong></p><ul style="margin:0 0 8px;padding-left:20px;">${relatedRows}</ul>`
              : `<p style="margin:0 0 8px;color:#065f46;">No related records — safe to review.</p>`
          }
          ${
            r.hasOrderHistory
              ? `<p style="margin:0 0 8px;color:#b91c1c;"><strong>⚠️ This product has order history.</strong> Order/POS line items will keep their own record of the product name/SKU, but will no longer link to a live product.</p>`
              : ""
          }
          <p style="margin:0;"><strong>Status:</strong> <span class="badge">PENDING APPROVAL</span></p>
        </div>
        ${approvalLinkBlock(approvalUrl)}
        <p style="text-align:center;margin:28px 0;">
          <a href="${adminDeleteUrl}" class="button">Review Request</a>
        </p>
        <p class="note">This is an automated security notification. Do not reply to this email.</p>
      </div>
      <div class="footer"><p>© ${new Date().getFullYear()} Nigittriple Industry. All rights reserved.</p></div>
    </div></div></body></html>
  `;

  const subject = `Product Delete Request: ${params.productName} by ${params.requestedBy} — Awaiting Approval`;

  await Promise.allSettled(
    adminEmails.map((adminEmail) =>
      sendEmail({
        to: adminEmail,
        subject,
        html: buildHtml(links.get(adminEmail.trim().toLowerCase())),
        text: `${params.requestedBy} (${params.requestedByRole}) requested to permanently delete product ${params.productName} (${params.productSku}). Reason: ${params.reason}. Status: PENDING APPROVAL.`,
      }),
    ),
  );
}
