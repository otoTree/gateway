import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { PublicApiError } from "../domain/errors.js";
import type { AdminRole, PlatformUser, SessionContext } from "../domain/types.js";
import { hashToken } from "../lib/crypto.js";
import { verifyPassword } from "../lib/password.js";
import type { DatabaseStore } from "../repositories/database-store.js";

const COOKIE_NAME = "gw_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;

export class SessionService {
  constructor(
    private readonly store: DatabaseStore,
    private readonly pepper: string,
    private readonly secureCookie = false
  ) {}

  async login(email: string, password: string): Promise<{ rawSessionToken: string; context: SessionContext }> {
    const user = await this.store.findUserByEmail(email);
    if (!user || user.status !== "active" || !verifyPassword(password, user.passwordHash)) {
      throw new PublicApiError(401, "invalid_login", "Email or password is incorrect.");
    }
    if (user.role === "account_admin") {
      const account = user.accountId ? await this.store.getAccount(user.accountId) : null;
      if (!account || account.status === "deleted") {
        throw new PublicApiError(401, "account_inactive", "Customer account is not available.");
      }
    }
    const lastLoginAt = new Date().toISOString();
    await this.store.updateUser(user.id, { lastLoginAt });
    return this.createSession({ ...user, lastLoginAt });
  }

  async changePassword(request: FastifyRequest, currentPassword: string, newPassword: string): Promise<{ rawSessionToken: string; context: SessionContext }> {
    const context = await this.requireSession(request);
    if (!verifyPassword(currentPassword, context.user.passwordHash)) {
      throw new PublicApiError(400, "current_password_invalid", "Current password is incorrect.");
    }
    if (verifyPassword(newPassword, context.user.passwordHash)) {
      throw new PublicApiError(400, "password_reuse_not_allowed", "New password must be different from the current password.");
    }
    const updated = await this.store.updateUser(context.user.id, { password: newPassword });
    if (!updated) throw new PublicApiError(404, "user_not_found", "User was not found.");
    await this.store.deleteSessionsForUser(updated.id);
    return this.createSession(updated);
  }

  setCookie(reply: FastifyReply, rawSessionToken: string) {
    reply.header(
      "set-cookie",
      `${COOKIE_NAME}=${rawSessionToken}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${this.secureCookie ? "; Secure" : ""}`
    );
  }

  clearCookie(reply: FastifyReply) {
    reply.header("set-cookie", `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${this.secureCookie ? "; Secure" : ""}`);
  }

  async requireSession(request: FastifyRequest): Promise<SessionContext> {
    const raw = cookieValue(request.headers.cookie, COOKIE_NAME);
    if (!raw) throw new PublicApiError(401, "login_required", "Login is required.");
    const session = await this.store.findSessionByHash(hashToken(raw, this.pepper));
    if (!session || Date.parse(session.expiresAt) <= Date.now()) {
      if (session) await this.store.deleteSession(session.id);
      throw new PublicApiError(401, "session_expired", "Session has expired.");
    }
    const user = await this.store.getUser(session.userId);
    if (!user || user.status !== "active") throw new PublicApiError(401, "user_inactive", "User is not active.");
    if (user.role === "account_admin") {
      const account = user.accountId ? await this.store.getAccount(user.accountId) : null;
      if (!account || account.status === "deleted") throw new PublicApiError(401, "account_inactive", "Customer account is not available.");
    }
    await this.store.touchSession(session.id);
    return { user, session };
  }

  async requireRole(request: FastifyRequest, roles: AdminRole[]): Promise<SessionContext> {
    const context = await this.requireSession(request);
    if (!roles.includes(context.user.role)) throw new PublicApiError(403, "admin_forbidden", "User role cannot access this resource.");
    return context;
  }

  async logout(request: FastifyRequest, reply: FastifyReply) {
    const raw = cookieValue(request.headers.cookie, COOKIE_NAME);
    if (raw) {
      const session = await this.store.findSessionByHash(hashToken(raw, this.pepper));
      if (session) await this.store.deleteSession(session.id);
    }
    this.clearCookie(reply);
    return { ok: true };
  }

  private async createSession(user: PlatformUser): Promise<{ rawSessionToken: string; context: SessionContext }> {
    const rawSessionToken = `sess_${randomBytes(32).toString("base64url")}`;
    const session = await this.store.createSession({
      userId: user.id,
      tokenHash: hashToken(rawSessionToken, this.pepper),
      expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString()
    });
    return { rawSessionToken, context: { user, session } };
  }
}

export function publicUser(user: SessionContext["user"]) {
  const { passwordHash: _passwordHash, ...safeUser } = user;
  return safeUser;
}

function cookieValue(header: string | undefined, name: string): string | null {
  if (!header) return null;
  const parts = header.split(";").map((part) => part.trim());
  for (const part of parts) {
    const [key, ...value] = part.split("=");
    if (key === name) return value.join("=");
  }
  return null;
}
