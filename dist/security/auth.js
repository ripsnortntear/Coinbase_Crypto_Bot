"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.hashPassword = hashPassword;
exports.generateSalt = generateSalt;
exports.verifyPassword = verifyPassword;
exports.createSession = createSession;
exports.verifySession = verifySession;
exports.destroySession = destroySession;
exports.parseSessionToken = parseSessionToken;
exports.authenticateRequest = authenticateRequest;
exports.authMiddleware = authMiddleware;
const crypto_1 = __importDefault(require("crypto"));
const database_1 = require("../db/database");
const config_1 = require("../config");
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
function hashPassword(password, salt) {
    return crypto_1.default.scryptSync(password, salt, 64).toString("hex");
}
function generateSalt() {
    return crypto_1.default.randomBytes(16).toString("hex");
}
function verifyPassword(password, salt, expectedHash) {
    const actualBuf = Buffer.from(hashPassword(password, salt), "hex");
    const expectedBuf = Buffer.from(expectedHash || "", "hex");
    if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
        return false;
    }
    return crypto_1.default.timingSafeEqual(actualBuf, expectedBuf);
}
function createSession(userId, username) {
    const token = `cbsess_${crypto_1.default.randomBytes(32).toString("hex")}`;
    const expiresAt = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
    const db = (0, database_1.getDatabase)();
    db.prepare(`
    INSERT INTO user_sessions (token, user_id, username, expires_at)
    VALUES (?, ?, ?, ?)
  `).run(token, userId, username, expiresAt);
    return token;
}
function verifySession(token) {
    if (!token)
        return null;
    const db = (0, database_1.getDatabase)();
    const now = Math.floor(Date.now() / 1000);
    const session = db.prepare(`
    SELECT user_id, username, expires_at
    FROM user_sessions
    WHERE token = ? AND expires_at > ?
  `).get(token, now);
    if (!session)
        return null;
    return { userId: session.user_id, username: session.username };
}
function destroySession(token) {
    if (!token)
        return;
    const db = (0, database_1.getDatabase)();
    db.prepare("DELETE FROM user_sessions WHERE token = ?").run(token);
}
function parseSessionToken(req) {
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
            }
            catch {
                return null;
            }
        }
    }
    return null;
}
function authenticateRequest(req) {
    // Only trust reverse-proxy SSO header from loopback peers or when explicitly opted in,
    // preventing direct external callers from spoofing X-Forwarded-User.
    const remoteAddr = req.socket?.remoteAddress || "";
    const trustedProxy = process.env.TRUST_PROXY_AUTH === "true" || LOOPBACK_ADDRS.has(remoteAddr);
    if (trustedProxy) {
        const forwardedUser = req.headers["x-forwarded-user"] || "";
        if (forwardedUser && forwardedUser.toLowerCase() === config_1.CONFIG.rootAdminUser) {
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
function authMiddleware(req, res, next) {
    // Normalize subpath prefix (e.g., /crypto/api/... -> /api/...) so auth rules apply identically under BASE_PATH
    let normalizedPath = req.path;
    if (config_1.CONFIG.basePath && normalizedPath.startsWith(config_1.CONFIG.basePath)) {
        normalizedPath = normalizedPath.slice(config_1.CONFIG.basePath.length) || "/";
    }
    const isApiPath = normalizedPath.startsWith("/api/");
    // Allow public login/health endpoints and non-API static assets without login
    if (normalizedPath === "/api/auth/login" ||
        normalizedPath.startsWith("/api/auth/login/") ||
        normalizedPath === "/api/system/health" ||
        (!isApiPath &&
            (normalizedPath.endsWith(".css") ||
                normalizedPath.endsWith(".js") ||
                normalizedPath.endsWith(".png") ||
                normalizedPath.endsWith(".ico") ||
                normalizedPath.endsWith(".svg")))) {
        return next();
    }
    const user = authenticateRequest(req);
    if (user) {
        req.user = user;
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
