import crypto from "crypto";
import { IncomingMessage } from "http";
import { Request, Response, NextFunction } from "express";
import { getDatabase } from "../db/database";
import { CONFIG } from "../config";

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

export function generateSalt(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const actualBuf = Buffer.from(hashPassword(password, salt), "hex");
  const expectedBuf = Buffer.from(expectedHash || "", "hex");
  if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function createSession(userId: string, username: string): string {
  const token = `cbsess_${crypto.randomBytes(32).toString("hex")}`;
  const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const db = getDatabase();

  db.prepare(`
    INSERT INTO user_sessions (token, user_id, username, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(token, userId, username, expiresAt);

  return token;
}

export function verifySession(token: string): { userId: string; username: string } | null {
  if (!token) return null;
  const db = getDatabase();
  const now = Math.floor(Date.now() / 1000);

  const session = db.prepare(`
    SELECT user_id, username, expires_at
    FROM user_sessions
    WHERE token = ? AND expires_at > ?
  `).get(token, now) as { user_id: string; username: string; expires_at: number } | undefined;

  if (!session) return null;
  return { userId: session.user_id, username: session.username };
}

export function destroySession(token: string): void {
  if (!token) return;
  const db = getDatabase();
  db.prepare("DELETE FROM user_sessions WHERE token = ?").run(token);
}

export function parseSessionToken(req: Pick<IncomingMessage, "headers">): string | null {
  // 1. Check Bearer Authorization header
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.substring(7).trim();
  }

  // 2. Check Cookie header for cb_session
  const cookieHeader = req.headers.cookie;
  if (typeof cookieHeader === "string") {
    const match = cookieHeader.match(/(?:^|;\s*)cb_session=([^;]+)/);
    if (match) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return null;
      }
    }
  }

  return null;
}

export function authenticateRequest(
  req: IncomingMessage
): { userId?: string; username: string; isRoot?: boolean } | null {
  // Only trust reverse-proxy SSO header from loopback peers or when explicitly opted in,
  // preventing direct external callers from spoofing X-Forwarded-User.
  const remoteAddr = req.socket?.remoteAddress || "";
  const trustedProxy =
    process.env.TRUST_PROXY_AUTH === "true" || LOOPBACK_ADDRS.has(remoteAddr);
  if (trustedProxy) {
    const forwardedUser = (req.headers["x-forwarded-user"] as string) || "";
    if (forwardedUser && forwardedUser.toLowerCase() === CONFIG.rootAdminUser) {
      return { username: forwardedUser, isRoot: true };
    }
  }

  const token = parseSessionToken(req);
  if (token) {
    const verified = verifySession(token);
    if (verified) {
      return verified;
    }
  }

  return null;
}

export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  // Normalize subpath prefix (e.g., /crypto/api/... -> /api/...) so auth rules apply identically under BASE_PATH
  let normalizedPath = req.path;
  if (CONFIG.basePath && normalizedPath.startsWith(CONFIG.basePath)) {
    normalizedPath = normalizedPath.slice(CONFIG.basePath.length) || "/";
  }

  const isApiPath = normalizedPath.startsWith("/api/");

  // Allow public login/health endpoints and non-API static assets without login
  if (
    normalizedPath === "/api/auth/login" ||
    normalizedPath.startsWith("/api/auth/login/") ||
    normalizedPath === "/api/system/health" ||
    (!isApiPath &&
      (normalizedPath.endsWith(".css") ||
        normalizedPath.endsWith(".js") ||
        normalizedPath.endsWith(".png") ||
        normalizedPath.endsWith(".ico") ||
        normalizedPath.endsWith(".svg")))
  ) {
    return next();
  }

  const user = authenticateRequest(req);
  if (user) {
    (req as any).user = user;
    return next();
  }

  // If request is an API call, return 401 Unauthorized
  if (isApiPath) {
    res.status(401).json({ ok: false, error: "Authentication required", loginRequired: true });
    return;
  }

  // For web UI, let the frontend index.html render and show the login modal
  next();
}
