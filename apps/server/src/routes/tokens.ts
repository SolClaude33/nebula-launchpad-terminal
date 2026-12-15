import type { FastifyPluginAsync } from "fastify";
import type { Ctx } from "../app";
import { VaultError } from "../signer";
import { BurnInput, SendInput } from "../token-ops";
import { uid } from "../owner";

// REQ-LIVE-005: enviar tokens y quemar supply desde el Live Workspace
export const tokenRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", async () => {
      if (!ctx.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    });
    app.post("/tokens/send/preview", async (req) => ctx.tokenOps.preview(uid(req), "send", SendInput.parse(req.body)));
    app.post("/tokens/send", async (req) => ctx.tokenOps.execute(uid(req), "send", SendInput.parse(req.body)));
    app.post("/tokens/burn/preview", async (req) => ctx.tokenOps.preview(uid(req), "burn", BurnInput.parse(req.body)));
    app.post("/tokens/burn", async (req) => ctx.tokenOps.execute(uid(req), "burn", BurnInput.parse(req.body)));
  };
