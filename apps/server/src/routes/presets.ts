import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Ctx } from "../app";
import { uid } from "../owner";
import { VaultError } from "../signer";
import { PresetKind } from "../presets";

// REQ-LAUNCH-018 / REQ-AUTO-009: presets de lanzamiento y de tareas
export const presetRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", async () => {
      if (!ctx.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    });
    app.get("/presets", async (req) => ({ items: ctx.presets.list(uid(req), z.object({ kind: PresetKind }).parse(req.query).kind) }));
    app.put("/presets/:id", { bodyLimit: 128 * 1024 }, async (req) => ctx.presets.save(uid(req), z.object({ id: z.string() }).parse(req.params).id, req.body));
    app.delete("/presets/:id", async (req) => ctx.presets.remove(uid(req), z.object({ id: z.string() }).parse(req.params).id));
  };
