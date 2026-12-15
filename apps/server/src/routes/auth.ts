import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { isIP } from "node:net";
import { z } from "zod";
import { ChangeOwnPasswordBody, LoginBody, publicOrigin, SESSION_COOKIE, type SessionStatus } from "@nebula/shared";
import type { Ctx } from "../app";
import { SESSION_TTL_MS } from "../auth";
import { clearPaused, pausedList } from "../tasks";
import { notFound } from "../owner";

/** Solo Next en loopback, tras el borde HTTPS de Railway, entrega una IP única y validada. */
export function clientIp(req: FastifyRequest) {
  const direct = req.socket.remoteAddress ?? "";
  const loopback = direct === "127.0.0.1" || direct === "::1" || direct === "::ffff:127.0.0.1";
  const xff = req.headers["x-forwarded-for"];
  if (loopback && publicOrigin()?.protocol === "https:" && typeof xff === "string" && isIP(xff)) return xff;
  return direct.slice(0, 64) || "desconocida";
}

export const reqMeta = (req: FastifyRequest) => ({ ip: clientIp(req), userAgent: String(req.headers["user-agent"] ?? "") });

export function setSessionCookie(reply: FastifyReply, token: string, secure: boolean) {
  reply.header("set-cookie", `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? "; Secure" : ""}`);
}

export function clearSessionCookie(reply: FastifyReply, secure: boolean) {
  reply.header("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`);
}

export const authRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    const status = (req: FastifyRequest): SessionStatus => ({
      profile: ctx.profile,
      user: ctx.auth.user(req.user!.id)!,
      // con la contraseña temporal no se enseña nada de la cuenta todavía
      paused: req.user!.mustChangePassword ? [] : pausedList(ctx.db(), req.user!.id),
    });

    app.post("/login", async (req, reply) => {
      const { username, password } = LoginBody.parse(req.body);
      const { token, user } = await ctx.auth.login(username, password, reqMeta(req));
      setSessionCookie(reply, token, ctx.secureCookies);
      req.user = user;
      return status(req);
    });

    app.post("/logout", async (req, reply) => {
      if (req.sessionId) ctx.auth.logout(req.sessionId);
      clearSessionCookie(reply, ctx.secureCookies);
      return { ok: true };
    });

    app.get("/me", async (req) => status(req));

    app.post("/password", async (req, reply) => {
      const { currentPassword, newPassword } = ChangeOwnPasswordBody.parse(req.body);
      const { token } = await ctx.auth.changeOwnPassword(req.user!.id, currentPassword, newPassword, reqMeta(req));
      setSessionCookie(reply, token, ctx.secureCookies);
      return status(req);
    });

    /** Tras un reinicio: el usuario confirma qué reanudar. Aquí solo se descarta la lista; reanudar va por cada motor. */
    app.post("/paused/ack", async (req) => {
      const { ids } = z.object({ ids: z.array(z.string()).optional() }).parse(req.body ?? {});
      // un id que no está en la lista propia (ajeno o ya descartado): 404, sin tocar nada
      if (ids?.length) {
        const mine = new Set(pausedList(ctx.db(), req.user!.id).map((p) => p.id));
        if (ids.some((id) => !mine.has(id))) throw notFound("No está en la lista de pausas.");
      }
      clearPaused(ctx.db(), req.user!.id, ids);
      return status(req);
    });
  };
