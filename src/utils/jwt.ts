import jwt, { Secret, SignOptions } from "jsonwebtoken";
import { randomUUID } from "crypto";

export interface TokenPayload {
  userId: string;
  email: string;
  role: string;
  /** Apps this user may use (see lib/appAccess). Absent on pre-existing tokens. */
  apps?: string[];
}

const JWT_SECRET: Secret =
  (process.env.JWT_SECRET as Secret) ?? "fallback-secret-key";

const JWT_REFRESH_SECRET: Secret =
  (process.env.JWT_REFRESH_SECRET as Secret) ?? "fallback-refresh-secret";

// Access token: 18 hours (long-lived enough to cover a full shift on a
// busy POS without forcing re-logins; refresh still rotates it daily).
// Previously 15m — that meant a silent-refresh every 15 minutes, and any
// network hiccup during that refresh would log the cashier/admin out.
const JWT_EXPIRES_IN: SignOptions["expiresIn"] =
  (process.env.JWT_EXPIRES_IN as SignOptions["expiresIn"]) ?? "18h";

// ✅ SESSION PERSISTENCE: Refresh token extended to 30 days (was 7d).
// Combined with rolling refresh (each refresh call issues a new 30d token),
// users who visit at least once a month are NEVER logged out.
const JWT_REFRESH_EXPIRES_IN: SignOptions["expiresIn"] =
  (process.env.JWT_REFRESH_EXPIRES_IN as SignOptions["expiresIn"]) ?? "30d";

export function generateAccessToken(payload: TokenPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

export function generateRefreshToken(payload: TokenPayload): string {
  // jti makes every refresh token unique, even two issued in the same second.
  return jwt.sign({ ...payload, jti: randomUUID() }, JWT_REFRESH_SECRET, {
    expiresIn: JWT_REFRESH_EXPIRES_IN,
  });
}

export function verifyAccessToken(token: string): TokenPayload {
  try {
    return jwt.verify(token, JWT_SECRET) as TokenPayload;
  } catch {
    throw new Error("Invalid or expired token");
  }
}

export function verifyRefreshToken(token: string): TokenPayload {
  try {
    return jwt.verify(token, JWT_REFRESH_SECRET) as TokenPayload;
  } catch {
    throw new Error("Invalid or expired refresh token");
  }
}

export function decodeToken(token: string): TokenPayload | null {
  try {
    return jwt.decode(token) as TokenPayload;
  } catch {
    return null;
  }
}

export function generateTokens(payload: TokenPayload): {
  accessToken: string;
  refreshToken: string;
} {
  return {
    accessToken: generateAccessToken(payload),
    refreshToken: generateRefreshToken(payload),
  };
}
