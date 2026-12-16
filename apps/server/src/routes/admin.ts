// Panel de administrador (docs/MULTIUSUARIO.md, bloque 4). Todas las rutas exigen `role = admin` (403 al resto).
// Las contraseñas temporales van en el campo `password` (el log lo redacta) y se devuelven una sola vez; las
// respuestas de la API ya llevan `cache-control: no-store`. Desactivar pasa siempre por `ctx.setUserDisabled`,
// que además de cerrar las sesiones corta lo que esperaba y pausa todos los motores de la cuenta.
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { CreateUserBody, SetRoleBody, type TempPasswordResult } from "@nebula/shared";
import type { Ctx } from "../app";
import { requireAdmin, tempPassword } from "../auth";
import { adminUser, auditLog, listUsers, systemLoad } from "../admin";
import { notFound } from "../owner";
import { MAX_RUNNING_MANUAL } from "../trading";
import { VANITY_PER_USER, VANITY_TOTAL } from "../vanity";
import { LAUNCHES_PER_USER } from "../launches";

const Id = z.object({ id: z.string().min(1).max(64) });

export const adminRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    // La foto de la sesión es de cuando llegó la petición: tras leer el cuerpo se vuelve a mirar en la base que la
    // sesión sigue abierta y su cuenta sigue siendo admin activo. Lo que espera un hash lo vuelve a mirar dentro de
    // su transacción (`still`). Entre el preHandler y el handler queda una microtarea en la que otra petición puede
    // quitarle el rol: desactivar, reactivar y cambiar el rol lo vuelven a mirar justo antes del cambio, sin esperas.
    app.addHook("preHandler", async (req) => {
      requireAdmin(req.user ?? null);
      ctx.auth.assertAdminSession(req.sessionId);
    });

    const me = (req: { user?: { id: string } | null }) => req.user!.id;
    const still = (req: { sessionId: string | null }) => () => ctx.auth.adminSessionAlive(req.sessionId);
    const found = (id: string) => {
      const u = adminUser(ctx.db(), id);
      if (!u) throw notFound("La cuenta no existe.");
      return u;
    };

    app.get("/admin/users", async () => listUsers(ctx.db()));

    app.post("/admin/users", async (req): Promise<TempPasswordResult> => {
      const { username, role } = CreateUserBody.parse(req.body);
      const password = tempPassword();
      const u = await ctx.auth.createUser({ username, password, role, mustChangePassword: true }, me(req), still(req));
      return { user: found(u.id), password };
    });

    app.post("/admin/users/:id/reset-password", async (req): Promise<TempPasswordResult> => {
      const { id } = Id.parse(req.params);
      const { password } = await ctx.auth.resetPassword(id, me(req), still(req));
      return { user: found(id), password };
    });

    app.post("/admin/users/:id/disable", async (req) => {
      const { id } = Id.parse(req.params);
      ctx.auth.assertAdminSession(req.sessionId); // pegada al cambio: sin esperas entre las dos
      ctx.setUserDisabled(id, true, me(req));
      return found(id);
    });

    app.post("/admin/users/:id/enable", async (req) => {
      const { id } = Id.parse(req.params);
      ctx.auth.assertAdminSession(req.sessionId);
      ctx.setUserDisabled(id, false, me(req));
      return found(id);
    });

    app.post("/admin/users/:id/role", async (req) => {
      const { id } = Id.parse(req.params);
      const { role } = SetRoleBody.parse(req.body);
      ctx.auth.assertAdminSession(req.sessionId);
      ctx.auth.setRole(id, role, me(req));
      return found(id);
    });

    app.get("/admin/system", async () => {
      const g = ctx.chain.state().grpc;
      return systemLoad(ctx.db(), {
        vanityRunning: ctx.vanity.runningCount(),
        liveIndexers: ctx.live.watching(),
        limits: { launchesPerUser: LAUNCHES_PER_USER, manualOrdersPerUser: MAX_RUNNING_MANUAL, vanityPerUser: VANITY_PER_USER, vanityTotal: VANITY_TOTAL },
        grpc: { configured: g.configured, connected: g.connected, host: g.host, latencyMs: g.latencyMs, streams: g.streams, watchedMints: g.watchedMints, error: g.error },
      });
    });

    app.get("/admin/audit", async (req) => {
      const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
      return auditLog(ctx.db(), limit);
    });
  };
