import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { Ctx } from "../app";
import { logActivity } from "../db";
import { VaultError } from "../signer";
import { bundleTransport } from "../chain/jito";
import { solToLamports } from "../chain/types";
import { settingsFor } from "../settings";
import { ownedWallets, uid } from "../owner";

export const chainRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    const solUsdQuick = async () => {
      let t: NodeJS.Timeout | undefined;
      const late = new Promise<null>((r) => (t = setTimeout(() => r(null), 1500)));
      try {
        return await Promise.race([ctx.chain.get().reader.solUsd().catch(() => null), late]);
      } catch {
        return null;
      } finally {
        clearTimeout(t);
      }
    };
    // Estado del RPC para la topbar: no expone nada sensible y no cuenta como actividad
    // sendPerSec: límite de envíos por segundo de Ajustes (p. ej. 1 en Helius Free); 0 = sin límite
    // jito: propina por compra, venta y creación (0 si está apagado) para las vistas previas de la web; `simulated` en
    // el perfil de pruebas (la propina va en la tx, pero no se envía nada al Block Engine)
    // solUsd: precio de SOL del oráculo para la barra de estado (el lector lo guarda 30 s: una lectura del RPC cada
    // 30 s para todas las cuentas); si el RPC tarda más de 1,5 s, va sin precio y no frena el resto del estado
    app.get("/chain/status", async (req) => {
      // la propina es de cada cuenta; Jito activado y el RPC, de todos
      const me = req.user?.id ?? null;
      const j = ctx.chain.jito(me);
      const mode = ctx.chain.state().mode;
      const solUsd = mode === "off" ? null : await solUsdQuick();
      // Revalidar rol de admin DESPUÉS de cualquier await: una cuenta degradada mientras llegaba solUsd no ve datos de admin
      const st = ctx.chain.state();
      const isAdmin = req.user?.role === "admin" && ctx.auth.adminSessionAlive(req.sessionId);
      const grpc = isAdmin ? st.grpc : { configured: st.grpc.configured, connected: st.grpc.connected, latencyMs: st.grpc.latencyMs };
      const prefs = settingsFor(ctx.db(), me);
      return { profile: ctx.profile, ...st, grpc, solUsd, slippage: { buy: prefs.slippageBuyPct, sell: prefs.slippageSellPct }, sendPerSec: prefs.rpcSendPerSec ?? 0, jito: { enabled: j.enabled, tipLamports: (j.enabled ? j.tipLamports : 0n).toString(), bundleTipLamports: ctx.chain.bundleTip(me).toString(), simulated: j.simulated, bundle: bundleTransport(j, mode === "off" ? "off" : mode) } };
    });

    // Saldos de todas las wallets activas (lecturas en lotes de 100)
    app.get("/wallets/balances", async (req) => {
      if (!ctx.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
      const rows = ctx.db().prepare("SELECT address FROM wallet WHERE archived = 0 AND user_id = ?").all(uid(req)) as { address: string }[];
      const map = await ctx.chain.get().reader.balances(rows.map((r) => r.address));
      return { at: Date.now(), balances: Object.fromEntries([...map].map(([a, l]) => [a, l.toString()])) };
    });

    // Solo en el perfil de pruebas y con un RPC local: llena wallets propias con SOL de prueba
    app.post("/dev/airdrop", async (req) => {
      if (ctx.profile !== "test") throw Object.assign(new Error("El airdrop solo existe en el perfil de pruebas."), { statusCode: 404 });
      if (!ctx.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
      const { walletIds, sol } = z.object({ walletIds: z.array(z.string()).min(1).max(100), sol: z.number().positive().max(100) }).parse(req.body);
      const chain = ctx.chain.get();
      if (!chain.reader.airdrop) throw Object.assign(new Error("Este RPC no admite airdrop."), { statusCode: 409 });
      const me = uid(req);
      const done: string[] = [];
      for (const w of ownedWallets(ctx.db(), me, walletIds)) {
        await chain.reader.airdrop(w.address, solToLamports(sol));
        done.push(w.label);
      }
      logActivity(ctx.db(), me, "dev.airdrop", `Airdrop de prueba de ${sol} SOL a ${done.length} wallets`);
      return { ok: done.length };
    });
  };
