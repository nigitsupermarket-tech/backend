import { Request, Response, NextFunction } from "express";
import { recordActivity } from "../services/warehouseActivity.service";
import bcrypt from "bcryptjs";
import { v4 as uuidv4 } from "uuid";
import prisma from "../config/database";
import { generateTokens, verifyRefreshToken } from "../utils/jwt";
import { log as logActivity } from "../utils/activityLogger";
import { canEnterApp, effectiveAppAccess, isApp } from "../lib/appAccess";
import {
  AppError,
  UnauthorizedError,
  ConflictError,
  NotFoundError,
} from "../utils/appError";
import {
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendWelcomeEmail,
} from "../services/email.service";
import { AuthRequest } from "../middlewares/auth.middleware";
import { REVOKE_SESSIONS } from "../utils/password";

// ─── Cookie helpers ───────────────────────────────────────────────────────────

const IS_PROD = process.env.NODE_ENV === "production";

// ✅ SESSION PERSISTENCE: Access token cookie — 12 hours, matching
// JWT_EXPIRES_IN. Long enough to cover a full shift on a busy POS without
// forcing frequent re-logins.
const ACCESS_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: IS_PROD,
  sameSite: "strict" as const,
  maxAge: 12 * 60 * 60 * 1000,
};

// ✅ SESSION PERSISTENCE: Refresh token cookie — 30 days, rolling.
// Every time a refresh happens the cookie is re-set to another 30 days,
// so users who open the site regularly are effectively always logged in.
const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: IS_PROD,
  sameSite: "strict" as const,
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
};

function setAuthCookies(
  res: Response,
  accessToken: string,
  refreshToken: string,
) {
  res.cookie("accessToken", accessToken, ACCESS_COOKIE_OPTIONS);
  res.cookie("refreshToken", refreshToken, REFRESH_COOKIE_OPTIONS);
}

function clearAuthCookies(res: Response) {
  res.clearCookie("accessToken");
  res.clearCookie("refreshToken");
}

// ─── Rotating refresh token — grace window helper ──────────────────────────
//
// BUG FIX: previously a refresh token was single-slot — the instant it
// rotated, the old one stopped working. If two requests both held the
// *same* pre-rotation token (e.g. the POS tab and a second open tab/device
// on the same account, or two API calls that both hit a 401 close together
// and both kicked off a refresh), the loser of that race got "Invalid
// refresh token" → hard logout, even though the account/session was
// perfectly valid. That's what was logging cashiers out mid-checkout.
//
// Fix: on rotation, keep the just-replaced token valid for a short grace
// window (60s) instead of invalidating it immediately. A request presenting
// the previous token within that window is treated as valid and silently
// handed the *current* tokens rather than being rejected.
const REFRESH_GRACE_WINDOW_MS = 60_000;

function isValidRefreshToken(
  user: {
    refreshToken: string | null;
    previousRefreshToken: string | null;
    previousRefreshTokenExpiresAt: Date | null;
  },
  token: string,
): boolean {
  if (user.refreshToken === token) return true;
  if (
    user.previousRefreshToken === token &&
    user.previousRefreshTokenExpiresAt &&
    user.previousRefreshTokenExpiresAt.getTime() > Date.now()
  ) {
    return true;
  }
  return false;
}

async function rotateRefreshToken(
  userId: string,
  oldToken: string,
  newToken: string,
) {
  await prisma.user.update({
    where: { id: userId },
    data: {
      refreshToken: newToken,
      previousRefreshToken: oldToken,
      previousRefreshTokenExpiresAt: new Date(
        Date.now() + REFRESH_GRACE_WINDOW_MS,
      ),
    },
  });
}

// ─── Warehouse session (separate slot) ────────────────────────────────────────
// The warehouse app keeps its own refresh-token slot and never uses the shared cookies, so
// signing in or out of the supermarket (or any other app) cannot end a warehouse session,
// and vice versa. Clients of that app send { app: "WAREHOUSE" } and keep tokens themselves.
// The restaurant app works the same way, with its own slot.
const isWarehouseApp = (app: unknown) => app === "WAREHOUSE" || app === "RESTAURANT";
type Slot = { token: string; prev: string; prevExp: string };
const slotOf = (app: unknown): Slot =>
  app === "RESTAURANT"
    ? { token: "restaurantRefreshToken", prev: "previousRestaurantRefreshToken", prevExp: "previousRestaurantRefreshExpiresAt" }
    : { token: "warehouseRefreshToken", prev: "previousWarehouseRefreshToken", prevExp: "previousWarehouseRefreshExpiresAt" };

async function rotateWarehouseRefreshToken(userId: string, oldToken: string, newToken: string, app?: unknown) {
  const f = slotOf(app);
  await prisma.user.update({
    where: { id: userId },
    data: { [f.token]: newToken, [f.prev]: oldToken, [f.prevExp]: new Date(Date.now() + REFRESH_GRACE_WINDOW_MS) },
  });
}
function isValidWarehouseRefreshToken(user: any, token: string, app?: unknown): boolean {
  const f = slotOf(app);
  if (user[f.token] && user[f.token] === token) return true;
  return !!user[f.prev] && user[f.prev] === token && !!user[f.prevExp] && new Date(user[f.prevExp]).getTime() > Date.now();
}

// ─── Register ─────────────────────────────────────────────────────────────────

export const register = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { name, email, phone, password } = req.body;

    const existingUser = await prisma.user.findUnique({ where: { email } });

    if (existingUser) {
      if (!existingUser.emailVerified) {
        await prisma.verificationToken.deleteMany({
          where: { email, type: "email_verification" },
        });

        const verificationToken = uuidv4();
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
        await prisma.verificationToken.create({
          data: {
            email,
            token: verificationToken,
            type: "email_verification",
            expiresAt,
          },
        });

        await sendVerificationEmail(
          email,
          existingUser.name,
          verificationToken,
        );

        res.status(200).json({
          success: true,
          message:
            "A new verification email has been sent. Please check your inbox.",
        });
        return;
      }

      throw new ConflictError("User with this email already exists");
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    const user = await prisma.user.create({
      data: { name, email, phone, password: hashedPassword, role: "CUSTOMER" },
    });

    await prisma.verificationToken.deleteMany({
      where: { email: user.email, type: "email_verification" },
    });

    const verificationToken = uuidv4();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await prisma.verificationToken.create({
      data: {
        email: user.email,
        token: verificationToken,
        type: "email_verification",
        expiresAt,
      },
    });

    await sendVerificationEmail(user.email, user.name, verificationToken);

    res.status(201).json({
      success: true,
      message:
        "Registration successful. Please check your email to verify your account.",
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// ─── Login ────────────────────────────────────────────────────────────────────

export const login = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { email, password, app } = req.body;

    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) throw new UnauthorizedError("Invalid email or password");

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid)
      throw new UnauthorizedError("Invalid email or password");

    if (!user.emailVerified) {
      throw new UnauthorizedError(
        "Please verify your email before logging in. Check your inbox or request a new link at /verify-email",
      );
    }

    // App gate: a client app names itself ("WAREHOUSE", "SUPERMARKET"…).
    // Staff without that app on their list are refused — same message as a
    // bad password would leak nothing, but this one is helpful to real staff.
    if (app !== undefined) {
      if (!isApp(app) || !canEnterApp(user.role, user.appAccess as string[], app)) {
        throw new AppError("Your account does not have access to this app", 403);
      }
    }

    const { accessToken, refreshToken } = generateTokens({
      userId: user.id,
      email: user.email,
      role: user.role,
      apps: effectiveAppAccess(user.role, user.appAccess as string[]),
    });

    // Persist the new refresh token in DB (the warehouse app has its own slot and no cookies)
    const warehouse = isWarehouseApp(app);
    await prisma.user.update({
      where: { id: user.id },
      data: warehouse
        ? { [slotOf(app).token]: refreshToken, [slotOf(app).prev]: null, [slotOf(app).prevExp]: null, lastLogin: new Date() }
        : { refreshToken, lastLogin: new Date() },
    });

    // ✅ Set both tokens as httpOnly cookies (30-day refresh)
    if (!warehouse) setAuthCookies(res, accessToken, refreshToken);

    // The warehouse app has its own activity log; the line is written before the reply (serverless hosts can cut off later work).
    if (app === "WAREHOUSE") await recordActivity({ userId: user.id, userName: user.name, userRole: user.role, action: "LOGIN", entity: "session", summary: `${user.name} signed in`, ip: (req.headers?.["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() || req.socket?.remoteAddress || null });

    logActivity({
      userId: user.id,
      action: "login",
      entity: "session",
      metadata: { email: user.email, role: user.role },
      req,
    });

    res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          image: user.image,
          appAccess: effectiveAppAccess(user.role, user.appAccess as string[]),
        },
        accessToken,
        refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ─── Logout ───────────────────────────────────────────────────────────────────

export const logout = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    if (!req.user) throw new UnauthorizedError();

    if (isWarehouseApp(req.body?.app)) {
      const who: any = await prisma.user.update({
        where: { id: req.user.userId },
        data: { [slotOf(req.body?.app).token]: null, [slotOf(req.body?.app).prev]: null, [slotOf(req.body?.app).prevExp]: null },
      });
      if (req.body?.app === "WAREHOUSE") await recordActivity({ userId: req.user.userId, userName: who?.name ?? "Unknown", userRole: who?.role, action: "LOGOUT", entity: "session", summary: `${who?.name ?? "Someone"} signed out` });
    } else {
      await prisma.user.update({
        where: { id: req.user.userId },
        data: { refreshToken: null },
      });
      clearAuthCookies(res);
    }

    logActivity({
      userId: req.user.userId,
      action: "logout",
      entity: "session",
      req,
    });

    res.status(200).json({ success: true, message: "Logout successful" });
  } catch (error) {
    next(error);
  }
};

// ─── Refresh Token ────────────────────────────────────────────────────────────

/**
 * ✅ SESSION PERSISTENCE: Rolling refresh token strategy.
 * Every call to this endpoint:
 *   1. Validates the incoming refresh token.
 *   2. Issues a brand-new access token (15 min).
 *   3. Issues a brand-new refresh token (30 days) — "rolling".
 *   4. Saves the new refresh token to DB and re-sets the cookies.
 *
 * This means: as long as the user opens the app within 30 days of their
 * last visit, they are silently re-authenticated — no login screen ever.
 */
export const refreshToken = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    // The warehouse app sends its own token in the body and is checked against its own slot —
    // a supermarket cookie in the same browser must never be mistaken for it.
    const warehouse = isWarehouseApp(req.body?.app);
    // Accept token from cookie (preferred) or request body (fallback for mobile)
    const token = warehouse ? req.body?.refreshToken : req.cookies?.refreshToken || req.body?.refreshToken;

    if (!token) throw new UnauthorizedError("Refresh token not provided");

    let decoded;
    try { decoded = verifyRefreshToken(token); } catch { throw new UnauthorizedError("Invalid refresh token"); }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
    });

    if (!user || !(warehouse ? isValidWarehouseRefreshToken(user as any, token, req.body?.app) : isValidRefreshToken(user, token))) {
      throw new UnauthorizedError("Invalid refresh token");
    }

    const tokens = generateTokens({
      userId: user.id,
      email: user.email,
      role: user.role,
      apps: effectiveAppAccess(user.role, user.appAccess as string[]),
    });

    // ✅ Rolling: save the new refresh token, keeping the old one valid for
    // a short grace window (see rotateRefreshToken above) instead of
    // invalidating it immediately.
    if (warehouse) await rotateWarehouseRefreshToken(user.id, token, tokens.refreshToken, req.body?.app);
    else await rotateRefreshToken(user.id, token, tokens.refreshToken);

    // ✅ Re-set cookies with fresh 30-day window
    if (!warehouse) setAuthCookies(res, tokens.accessToken, tokens.refreshToken);

    res.status(200).json({
      success: true,
      message: "Token refreshed successfully",
      data: tokens,
    });
  } catch (error) {
    next(error);
  }
};

// ─── Silent Refresh (GET) ─────────────────────────────────────────────────────

/**
 * ✅ SESSION PERSISTENCE: Called by the frontend on every app load.
 * Unlike POST /refresh-token (which the axios interceptor fires on 401s),
 * this is a proactive call made during app boot to silently re-hydrate
 * the session without the user having to trigger an API error first.
 *
 * Returns the user profile + new tokens if the refresh cookie is valid.
 * Returns 401 if the refresh cookie is missing/expired (user must log in).
 *
 * @route GET /api/v1/auth/silent-refresh
 * @access Public (reads httpOnly cookie)
 */
export const silentRefresh = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const token = req.cookies?.refreshToken;

    if (!token) {
      res.status(401).json({ success: false, message: "No session found" });
      return;
    }

    let decoded;
    try {
      decoded = verifyRefreshToken(token);
    } catch {
      clearAuthCookies(res);
      res.status(401).json({ success: false, message: "Session expired" });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        image: true,
        role: true,
        appAccess: true,
        emailVerified: true,
        refreshToken: true,
        previousRefreshToken: true,
        previousRefreshTokenExpiresAt: true,
        customerSegment: true,
        totalSpent: true,
        orderCount: true,
        createdAt: true,
      },
    });

    if (!user || !isValidRefreshToken(user, token)) {
      clearAuthCookies(res);
      res.status(401).json({ success: false, message: "Session invalid" });
      return;
    }

    const tokens = generateTokens({
      userId: user.id,
      email: user.email,
      role: user.role,
      apps: effectiveAppAccess(user.role, user.appAccess as string[]),
    });

    // Rolling: save new refresh token, keeping the old one valid briefly
    await rotateRefreshToken(user.id, token, tokens.refreshToken);

    setAuthCookies(res, tokens.accessToken, tokens.refreshToken);

    const {
      refreshToken: _rt,
      previousRefreshToken: _prt,
      previousRefreshTokenExpiresAt: _prte,
      ...safeUser
    } = user;

    res.status(200).json({
      success: true,
      message: "Session restored",
      data: {
        user: safeUser,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ─── Verify Email ─────────────────────────────────────────────────────────────

export const verifyEmail = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { token } = req.body;

    if (!token) throw new AppError("Verification token is required", 400);

    const verificationToken = await prisma.verificationToken.findUnique({
      where: { token },
    });

    if (!verificationToken || verificationToken.type !== "email_verification") {
      throw new NotFoundError("Invalid verification token");
    }

    if (verificationToken.expiresAt < new Date()) {
      await prisma.verificationToken.delete({
        where: { id: verificationToken.id },
      });
      throw new AppError("Verification token has expired", 400);
    }

    const user = await prisma.user.update({
      where: { email: verificationToken.email },
      data: { emailVerified: true, emailVerifiedAt: new Date() },
    });

    await prisma.verificationToken.delete({
      where: { id: verificationToken.id },
    });

    try {
      await sendWelcomeEmail(user.email, user.name);
    } catch (emailErr) {
      console.error("Welcome email failed (non-fatal):", emailErr);
    }

    res
      .status(200)
      .json({ success: true, message: "Email verified successfully" });
  } catch (error) {
    next(error);
  }
};

// ─── Resend Verification ──────────────────────────────────────────────────────

export const resendVerification = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { email } = req.body;

    if (!email) throw new AppError("Email is required", 400);

    const user = await prisma.user.findUnique({ where: { email } });

    if (!user || user.emailVerified) {
      res.status(200).json({
        success: true,
        message:
          "If that email is registered and unverified, a new link has been sent.",
      });
      return;
    }

    await prisma.verificationToken.deleteMany({
      where: { email, type: "email_verification" },
    });

    const verificationToken = uuidv4();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await prisma.verificationToken.create({
      data: {
        email,
        token: verificationToken,
        type: "email_verification",
        expiresAt,
      },
    });

    await sendVerificationEmail(email, user.name, verificationToken);

    res.status(200).json({
      success: true,
      message: "Verification email sent. Please check your inbox.",
    });
  } catch (error) {
    next(error);
  }
};

// ─── Forgot Password ──────────────────────────────────────────────────────────

export const forgotPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { email } = req.body;

    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
      res.status(200).json({
        success: true,
        message: "If the email exists, a password reset link has been sent.",
      });
      return;
    }

    await prisma.verificationToken.deleteMany({
      where: { email: user.email, type: "password_reset" },
    });

    const resetToken = uuidv4();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

    await prisma.verificationToken.create({
      data: {
        email: user.email,
        token: resetToken,
        type: "password_reset",
        expiresAt,
      },
    });

    try {
      await sendPasswordResetEmail(user.email, user.name, resetToken);
    } catch (emailErr) {
      console.error("Password reset email failed:", emailErr);
    }

    res.status(200).json({
      success: true,
      message: "If the email exists, a password reset link has been sent.",
    });
  } catch (error) {
    next(error);
  }
};

// ─── Reset Password ───────────────────────────────────────────────────────────

export const resetPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const { token, password } = req.body;

    const resetToken = await prisma.verificationToken.findUnique({
      where: { token },
    });

    if (!resetToken || resetToken.type !== "password_reset") {
      throw new NotFoundError("Invalid or expired reset link");
    }

    if (resetToken.expiresAt < new Date()) {
      await prisma.verificationToken.delete({ where: { id: resetToken.id } });
      throw new AppError(
        "Reset link has expired. Please request a new one.",
        400,
      );
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    await prisma.user.update({
      where: { email: resetToken.email },
      data: { password: hashedPassword, ...REVOKE_SESSIONS },
    });

    await prisma.verificationToken.delete({ where: { id: resetToken.id } });

    res
      .status(200)
      .json({ success: true, message: "Password reset successful" });
  } catch (error) {
    next(error);
  }
};

// ─── Get Me ───────────────────────────────────────────────────────────────────

export const getMe = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    if (!req.user) throw new UnauthorizedError();

    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        image: true,
        role: true,
        appAccess: true,
        emailVerified: true,
        customerSegment: true,
        totalSpent: true,
        orderCount: true,
        createdAt: true,
      },
    });

    if (!user) throw new NotFoundError("User not found");

    res.status(200).json({
      success: true,
      data: { user: { ...user, appAccess: effectiveAppAccess(user.role, user.appAccess as string[]) } },
    });
  } catch (error) {
    next(error);
  }
};

// ─── Update Password ──────────────────────────────────────────────────────────

export const updatePassword = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    if (!req.user) throw new UnauthorizedError();

    const { currentPassword, newPassword } = req.body;

    const user = await prisma.user.findUnique({
      where: { id: req.user.userId },
    });
    if (!user) throw new NotFoundError("User not found");

    const isPasswordValid = await bcrypt.compare(
      currentPassword,
      user.password,
    );
    if (!isPasswordValid)
      throw new UnauthorizedError("Current password is incorrect");

    const isSamePassword = await bcrypt.compare(newPassword, user.password);
    if (isSamePassword) {
      throw new AppError(
        "New password must be different from your current password",
        400,
      );
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword, ...REVOKE_SESSIONS },
    });

    clearAuthCookies(res);

    res.status(200).json({
      success: true,
      message: "Password updated successfully. Please log in again.",
    });
  } catch (error) {
    next(error);
  }
};
