import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Ctx } from "../app";
import { uid } from "../owner";
import { AVATAR_MAX_BYTES } from "../profile";

/** Perfil de la cuenta de la sesión (Dashboard): siempre el propio, nunca el de otra cuenta. */
export const profileRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    app.get("/profile", async (req) => ctx.profiles.get(uid(req)));
    app.put("/profile", async (req) => ctx.profiles.setName(uid(req), z.object({ displayName: z.string().max(200) }).parse(req.body).displayName));
    // base64 de hasta 512 KB (≈ 700 KB de texto)
    app.put("/profile/avatar", { bodyLimit: Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 4096 }, async (req) => {
      const { fileB64 } = z.object({ fileB64: z.string().min(1).max(Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 8) }).parse(req.body);
      return ctx.profiles.setAvatar(uid(req), Buffer.from(fileB64, "base64"));
    });
    app.delete("/profile/avatar", async (req) => ctx.profiles.clearAvatar(uid(req)));
    app.get("/profile/avatar", async (req, reply) => {
      const a = ctx.profiles.avatar(uid(req));
      if (!a) return reply.code(404).send({ code: "NOT_FOUND", message: "Sin avatar." });
      return reply.type(a.type).header("cache-control", "private, max-age=31536000, immutable").header("x-content-type-options", "nosniff").send(a.bytes);
    });
  };
