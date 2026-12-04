import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { publicUser, type SessionService } from "../services/session-service.js";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1)
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(8).max(128)
});

export async function registerAuthRoutes(app: FastifyInstance, sessions: SessionService) {
  app.post("/auth/login", async (request, reply) => {
    const input = loginSchema.parse(request.body);
    const result = await sessions.login(input.email, input.password);
    sessions.setCookie(reply, result.rawSessionToken);
    return { user: publicUser(result.context.user) };
  });

  app.post("/auth/logout", async (request, reply) => sessions.logout(request, reply));

  app.post("/auth/change-password", async (request, reply) => {
    const input = changePasswordSchema.parse(request.body);
    const result = await sessions.changePassword(request, input.currentPassword, input.newPassword);
    sessions.setCookie(reply, result.rawSessionToken);
    return { ok: true, user: publicUser(result.context.user) };
  });

  app.get("/auth/me", async (request) => {
    const context = await sessions.requireSession(request);
    return { user: publicUser(context.user) };
  });
}
