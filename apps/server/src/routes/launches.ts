import type { FastifyPluginAsync } from "fastify";
import { isSolanaAddress } from "@nebula/shared";
import { z } from "zod";
import type { Ctx } from "../app";
import { requireAdmin } from "../auth";
import { uid } from "../owner";
import { VaultError } from "../signer";
import { MainnetIpfsUnavailable } from "../ipfs";
import { SimEvent } from "../launches";

export const launchRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    app.addHook("preHandler", async () => {
      if (!ctx.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    });
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof MainnetIpfsUnavailable) return reply.code(409).send({ code: "IPFS_UNAVAILABLE", message: err.message });
      throw err;
    });

    // REQ-LAUNCH-002: el archivo va del navegador a la API local; la clave de IPFS nunca sale de la bóveda.
    // 10 MB de vídeo ≈ 13,4 MB en base64: el límite se sube solo aquí.
    app.post("/launches/media", { bodyLimit: 15 * 1024 * 1024 }, async (req) => {
      const { fileB64, contentType } = z.object({ fileB64: z.string().min(4), contentType: z.string() }).parse(req.body);
      return ctx.launches.uploadMedia(Buffer.from(fileB64, "base64"), contentType);
    });

    // REQ-LAUNCH-011: estimaciones del resumen calculadas por el adaptador
    app.post("/launches/quote", async (req) => {
      const { devBuyLamports, buys } = z.object({ devBuyLamports: z.string().regex(/^\d+$/), buys: z.array(z.string().regex(/^\d+$/)).max(40) }).parse(req.body);
      const q = await ctx.launches.quote(BigInt(devBuyLamports), buys.map(BigInt));
      return { devTokens: q.devTokens.toString(), buyTokens: q.buyTokens.map(String), supply: q.supply.toString(), marketCapLamports: q.marketCapLamports.toString(), graduationPct: q.graduationPct, padFeeBps: q.padFeeBps };
    });

    // Gráfico del plan: simulación sobre una curva nueva, sin otros compradores
    app.post("/launches/simulate", async (req) => {
      const { devBuyLamports, events } = z.object({ devBuyLamports: z.string().regex(/^\d{1,15}$/), events: z.array(SimEvent).max(60) }).parse(req.body);
      return ctx.launches.simulate(BigInt(devBuyLamports), events);
    });

    // Vista previa del token a clonar (nombre y símbolo; la foto, por /live/:mint/image). No sube nada.
    app.get("/launches/clone/preview", async (req) => {
      const { mint } = z.object({ mint: z.string().refine(isSolanaAddress, "Dirección de token no válida") }).parse(req.query);
      return ctx.cloner.preview(uid(req), mint);
    });

    app.post("/launches/preflight", async (req) => ctx.launches.preflight(uid(req), req.body));

    // REQ-LAUNCH-005: clonar metadatos de un token (solo rellena el formulario)
    app.post("/launches/clone", async (req) => {
      const { mint } = z.object({ mint: z.string().refine(isSolanaAddress, "Dirección de token no válida") }).parse(req.body);
      return ctx.cloner.clone(uid(req), mint);
    });

    app.post("/launches/alt", async (req) => {
      ctx.auth.assertAdminSession(req.sessionId);
      const { payerWalletId } = z.object({ payerWalletId: z.string() }).parse(req.body);
      return ctx.launches.ensureAlt(uid(req), payerWalletId, () => ctx.auth.isActiveAdmin(uid(req)));
    });
    // REQ-LAUNCH-006: mint vanity del borrador (generar en local con hilos aparte, o importar la clave)
    const Draft = z.object({ draftId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/) });
    app.get("/launches/:draftId/vanity", async (req) => ctx.vanity.status(uid(req), Draft.parse(req.params).draftId));
    app.post("/launches/:draftId/vanity/generate", async (req) => {
      const b = z.object({ prefix: z.string().max(8).default(""), suffix: z.string().max(8).default(""), ci: z.boolean().default(false) }).parse(req.body);
      return ctx.vanity.start(uid(req), Draft.parse(req.params).draftId, b);
    });
    app.post("/launches/:draftId/vanity/cancel", async (req) => ctx.vanity.cancel(uid(req), Draft.parse(req.params).draftId));
    app.post("/launches/:draftId/vanity/import", async (req) => ctx.vanity.importKey(uid(req), Draft.parse(req.params).draftId, z.object({ secret: z.string().min(32).max(1024) }).parse(req.body).secret));
    app.post("/launches/:draftId/vanity/clear", async (req) => ctx.vanity.unbind(uid(req), Draft.parse(req.params).draftId));

    // Recuperar el rent de la tabla de direcciones: desactivar y, ~512 slots después, cerrar
    // La tabla es global (solo cuentas fijas del programa): solo el administrador la ve, la desactiva y la cierra
    app.get("/launches/alt", async (req) => {
      requireAdmin(req.user);
      ctx.auth.assertAdminSession(req.sessionId);
      return ctx.launches.altInfo(uid(req));
    });
    app.post("/launches/alt/deactivate", async (req) => {
      ctx.auth.assertAdminSession(req.sessionId);
      return ctx.launches.deactivateAlt(uid(req), () => ctx.auth.isActiveAdmin(uid(req)));
    });
    app.post("/launches/alt/close", async (req) => {
      ctx.auth.assertAdminSession(req.sessionId);
      return ctx.launches.closeAlt(uid(req), z.object({ recipientId: z.string() }).parse(req.body).recipientId, () => ctx.auth.isActiveAdmin(uid(req)));
    });

    // El mint del borrador, reservado antes de lanzar: el asistente abre el Live de ese mint en el mismo clic
    app.post("/launches/:draftId/reserve", async (req) => ctx.launches.reserveMint(uid(req), Draft.parse(req.params).draftId));

    // Un solo botón: comprueba y lanza (o programa) en la misma llamada; sin dry-run aparte
    app.post("/launches/launch", async (req) => ctx.launches.launchNow(uid(req), req.body));
    app.post("/launches/schedule-now", async (req) => {
      const { config, at } = z.object({ config: z.unknown(), at: z.number().int() }).parse(req.body);
      return ctx.launches.scheduleNow(uid(req), config, at);
    });

    app.post("/launches/:id/execute", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      return ctx.launches.execute(uid(req), id);
    });

    // REQ-LAUNCH-015: programar y cancelar (hasta T−10 s)
    app.post("/launches/:id/schedule", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const { at } = z.object({ at: z.number().int() }).parse(req.body);
      return ctx.launches.schedule(uid(req), id, at);
    });
    app.post("/launches/:id/schedule/cancel", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      return ctx.launches.cancelSchedule(uid(req), id);
    });

    // Ventas programadas: cancelar las que aún no han salido (todas, o la de una wallet)
    app.post("/launches/:id/sells/cancel", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const { walletId } = z.object({ walletId: z.string().optional() }).parse(req.body ?? {});
      return ctx.launches.cancelSells(uid(req), id, walletId);
    });

    app.post("/launches/:id/resume", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      return ctx.launches.resume(uid(req), id);
    });

    app.get("/launches", async (req) => {
      const q = z.object({ all: z.enum(["0", "1"]).default("0"), archived: z.enum(["0", "1"]).default("0") }).parse(req.query);
      return { items: q.all === "1" ? ctx.launches.listAll(uid(req), q.archived === "1") : ctx.launches.list(uid(req)) };
    });

    // REQ-LAUNCH-020: archivar o recuperar un lanzamiento (solo cambia la lista; nada en cadena)
    app.post("/launches/:id/archive", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const { archived } = z.object({ archived: z.boolean() }).parse(req.body);
      return ctx.launches.archive(uid(req), id, archived);
    });

    // REQ-LAUNCH-004: borradores en el servidor
    app.get("/drafts", async (req) => ({ items: ctx.drafts.list(uid(req)) }));
    app.get("/drafts/latest", async (req) => ({ draft: ctx.drafts.latest(uid(req)) }));
    app.get("/drafts/:id", async (req) => ctx.drafts.get(uid(req), z.object({ id: z.string() }).parse(req.params).id));
    app.put("/drafts/:id", { bodyLimit: 4 * 1024 * 1024 }, async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const data = z.record(z.string(), z.unknown()).parse(req.body);
      return ctx.drafts.save(uid(req), id, data);
    });
    app.delete("/drafts/:id", async (req) => ctx.drafts.remove(uid(req), z.object({ id: z.string() }).parse(req.params).id));

    // Informe detallado por firma del lanzamiento: exclusivo de cuentas admin con sesión vigente (revalidado tras espera)
    app.get("/launches/:id/report", async (req) => {
      requireAdmin(req.user ?? null);
      ctx.auth.assertAdminSession(req.sessionId);
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const report = await ctx.reports.getLaunchReport(uid(req), id);
      ctx.auth.assertAdminSession(req.sessionId);
      return report;
    });

    app.get("/launches/:id", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const { wait } = z.object({ wait: z.literal("created").optional() }).parse(req.query);
      // `wait=created`: mientras se está creando, la respuesta se retiene (5 s como mucho) y sale en cuanto el token
      // existe. El Live se entera al momento, sin sumar la espera entre dos sondeos.
      const until = Date.now() + 5000;
      for (;;) {
        const v = ctx.launches.view(uid(req), id);
        if (!wait || v.status !== "CREATING" || v.createSignature || Date.now() >= until || req.raw.socket.destroyed) return v;
        await new Promise((ok) => setTimeout(ok, 25));
      }
    });
  };
