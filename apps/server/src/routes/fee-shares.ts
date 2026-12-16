import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Ctx } from "../app";
import { uid } from "../owner";

const Id = z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/) });

/** Reparto de comisiones de Pump.fun: comprobar un usuario de GitHub, ver lo acumulado, reintentar y distribuir. */
export const feeShareRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    // cada consulta nueva sale a api.github.com (con caché de un día y un tope por minuto en `FeeShares.github`)
    app.get("/fee-shares/github/:login", async (req) => ctx.feeShares.github(z.object({ login: z.string().max(64) }).parse(req.params).login));
    app.get("/fee-shares", async (req) => ctx.feeShares.list(uid(req)));
    app.post("/fee-shares/:id/apply", async (req) => ctx.feeShares.apply(uid(req), Id.parse(req.params).id));
    app.post("/fee-shares/:id/distribute", async (req) => ctx.feeShares.distribute(uid(req), Id.parse(req.params).id));
  };
