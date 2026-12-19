import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Ctx } from "../app";
import { notFound, uid } from "../owner";
import { VaultError } from "../signer";
import { isValidAddress } from "../chain/transfers";
import { OrderInput, QuoteInput } from "../trading";
import { logActivity } from "../db";
import { generation } from "../active";
import { requireAdmin } from "../auth";

const Mint = z.object({ mint: z.string().refine((v) => isValidAddress(v) || /^[\w-]{8,64}$/.test(v), "Dirección de token no válida") });

export const liveRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", async () => {
      if (!ctx.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    });

    // REQ-LIVE-001: estado del token y trades nuevos desde el cursor (la interfaz sondea cada segundo)
    app.get("/live/:mint", async (req) => {
      const { mint } = Mint.parse(req.params);
      const { after, historyBefore, through } = z.object({ after: z.coerce.number().int().min(0).default(0), historyBefore: z.coerce.number().int().positive().optional(), through: z.coerce.number().int().positive().optional() }).parse(req.query);
      if (historyBefore && through) return ctx.live.history(mint, historyBefore, through);
      return ctx.live.snapshot(uid(req), mint, after);
    });
    app.get("/live/:mint/holders", async (req) => ctx.live.holders(uid(req), Mint.parse(req.params).mint));
    app.get("/live/:mint/position", async (req) => ctx.live.position(uid(req), Mint.parse(req.params).mint));
    // Wallets del proyecto: las que el usuario suma a mano a las que ya tienen un papel en el token
    app.post("/live/:mint/wallets", async (req) => {
      const { mint } = Mint.parse(req.params);
      const ids = z.array(z.string().min(1).max(100)).max(1000).default([]);
      const b = z.object({ add: ids, remove: ids }).parse(req.body);
      ctx.live.setProjectWallets(uid(req), mint, b.add, b.remove);
      return { ok: true };
    });
    // Informes detallados de ejecución: exclusivos de cuentas admin con sesión vigente (revalidado tras espera)
    app.get("/live/:mint/report", async (req) => {
      requireAdmin(req.user ?? null);
      ctx.auth.assertAdminSession(req.sessionId);
      const report = await ctx.reports.getMintReport(uid(req), Mint.parse(req.params).mint);
      ctx.auth.assertAdminSession(req.sessionId);
      return report;
    });
    // La imagen del token: la descarga la API (acotada, como al clonar) y la sirve desde aquí; la web no carga
    // imágenes de otros orígenes. El tipo sale de la firma del archivo, nunca de la cabecera ajena.
    app.get("/live/:mint/image", async (req, reply) => {
      const img = await ctx.cloner.image(Mint.parse(req.params).mint, uid(req));
      if (!img) return reply.code(404).send({ code: "NO_IMAGE", message: "Este token no tiene imagen o no se pudo leer." });
      return reply.header("content-type", img.contentType).header("x-content-type-options", "nosniff").header("cache-control", "private, max-age=3600").send(img.bytes);
    });

    // REQ-LIVE-002 / REQ-COST-001: vista previa con desglose de costes por wallet
    app.post("/trade/quote", async (req) => ctx.trading.quote(uid(req), QuoteInput.parse(req.body)));
    app.post("/trade", async (req) => ctx.trading.create(uid(req), OrderInput.parse(req.body)));
    app.get("/trade/:id", async (req) => ctx.trading.view(uid(req), z.object({ id: z.string() }).parse(req.params).id));
    app.get("/trade/:id/report", async (req) => {
      requireAdmin(req.user ?? null);
      ctx.auth.assertAdminSession(req.sessionId);
      const report = await ctx.reports.getOrderReport(uid(req), z.object({ id: z.string() }).parse(req.params).id);
      ctx.auth.assertAdminSession(req.sessionId);
      return report;
    });
    app.post("/trade/:id/resume", async (req) => ctx.trading.resume(uid(req), z.object({ id: z.string() }).parse(req.params).id));

    // REQ-REW-001/002: comisiones de creador
    app.get("/rewards", async (req) => ctx.rewards.scan(uid(req)));
    app.post("/rewards/preview", async (req) => {
      const b = z.object({ walletIds: z.array(z.string()).min(1).max(200), fund: z.boolean().optional() }).parse(req.body);
      return ctx.rewards.preview(uid(req), b.walletIds, { fund: b.fund ?? false });
    });
    app.post("/rewards/:id/execute", async (req) => ctx.rewards.execute(uid(req), z.object({ id: z.string() }).parse(req.params).id));
    app.post("/rewards/:id/resume", async (req) => ctx.rewards.resume(uid(req), z.object({ id: z.string() }).parse(req.params).id));
    app.get("/rewards/:id", async (req) => ctx.rewards.view(uid(req), z.object({ id: z.string() }).parse(req.params).id));
    // REQ-WAL-010: recuperar rent de cuentas de token vacías
    app.get("/reclaim", async (req) => ctx.reclaim.scan(uid(req)));
    app.post("/reclaim/preview", async (req) => {
      const b = z.object({ walletIds: z.array(z.string()).min(1).max(500), toId: z.string() }).parse(req.body);
      return ctx.reclaim.preview(uid(req), b.walletIds, b.toId);
    });
    app.post("/reclaim/:id/execute", async (req) => ctx.reclaim.execute(uid(req), z.object({ id: z.string() }).parse(req.params).id));
    app.post("/reclaim/:id/resume", async (req) => ctx.reclaim.resume(uid(req), z.object({ id: z.string() }).parse(req.params).id));
    app.get("/reclaim/:id", async (req) => ctx.reclaim.view(uid(req), z.object({ id: z.string() }).parse(req.params).id));

    // Solo en el perfil de pruebas: en mainnet la migración a PumpSwap la hace Pump.fun
    app.post("/dev/migrate", async (req) => {
      const owner = uid(req);
      const gen = generation(owner);
      if (ctx.profile !== "test") throw Object.assign(new Error("La migración manual solo existe en el perfil de pruebas."), { statusCode: 404 });
      const { mint, payerWalletId } = z.object({ mint: z.string(), payerWalletId: z.string() }).parse(req.body);
      const w = ctx.db().prepare("SELECT address, label FROM wallet WHERE id = ? AND user_id = ? AND archived = 0").get(payerWalletId, owner) as { address: string; label: string } | undefined;
      if (!w) throw notFound("Wallet no encontrada.");
      const chain = ctx.chain.get();
      const info = await chain.adapter.tokenInfo(mint);
      if (info.venue !== "migrating") throw Object.assign(new Error(info.venue === "curve" ? "La curva aún no está completa." : "El token ya está en PumpSwap."), { statusCode: 409 });
      const res = await chain.sender.send(await chain.adapter.buildMigrateTx({ mint, payer: w.address }), { idempotencyKey: `migrate:${mint}`, owner, gen });
      if (res.status === "failed") throw Object.assign(new Error(res.message), { statusCode: 409 });
      logActivity(ctx.db(), owner, "dev.migrate", `Migración de prueba a PumpSwap de ${mint}, pagada por ${w.label}`);
      void ctx.live.refresh(mint);
      return res.status === "confirmed" ? { status: "confirmed", signature: res.signature } : { status: res.status, message: "message" in res ? res.message : undefined };
    });
  };
