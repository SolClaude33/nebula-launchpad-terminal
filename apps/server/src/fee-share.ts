// Reparto de comisiones de Pump.fun (fee sharing) en los lanzamientos propios con `feeMode: "shared"`.
//
// Se fija DESPUÉS del lanzamiento, cuando ya no queda ninguna compra del plan en vuelo: al crear la configuración, el
// creador de la curva pasa a ser la configuración del reparto, y una compra preparada de antemano con la dev como
// creadora fallaría en la cadena (comprobado en Surfpool el 2026-12-15). Hasta entonces las comisiones son de la dev.
// Al fijar el reparto Pump.fun revoca al administrador: queda fijo para siempre.
//
// Pasos (los decide el adaptador leyendo la cadena, así que repetir es seguro): las cuentas sociales de GitHub que
// falten, la configuración y el reparto. Distribuir lo acumulado no necesita permisos: lo puede hacer cualquiera,
// también Pump.fun o un destinatario (entonces no queda registrado aquí).
import type { DB } from "./db";
import { kvGet, kvSet, logActivity } from "./db";
import { notFound } from "./owner";
import type { ChainManager } from "./chain-manager";
import type { FeeShare } from "./chain/types";
import { VaultError } from "./signer";
import { assertActive, generation } from "./active";

export type FeeShareCfg = { kind: "wallet" | "github"; value: string; login?: string; bps: number };
export type FeeShareState = {
  status: "PENDING" | "RUNNING" | "OK" | "FAILED";
  step?: "social" | "config" | "shares";
  error?: string;
  attempt: number;
  at: number;
};
type LaunchRow = { id: string; user_id: string; status: string; mint: string; config: string };
type Cfg = { name: string; symbol: string; feeMode: string; feeShares?: FeeShareCfg[]; devWalletId: string };

const LOGIN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/;
/** La búsqueda de un usuario de GitHub se guarda un día: la API sin token admite 60 consultas por hora e IP. */
const GITHUB_TTL_MS = 24 * 3600_000;
const STEPS_MAX = 6;

export const toFeeShares = (xs: FeeShareCfg[]): FeeShare[] => xs.map((x) => ({ recipient: x.kind === "wallet" ? { kind: "wallet", address: x.value } : { kind: "github", userId: x.value }, bps: x.bps }));

export class FeeShares {
  /** Para los tests: sin red. */
  fetchImpl: typeof fetch = (...a) => fetch(...a);
  private running = new Set<string>();
  private distributing = new Set<string>();
  private lookups: number[] = [];

  constructor(
    private db: () => DB,
    private chain: ChainManager,
    private log: (m: string) => void,
    private clock: () => number = Date.now,
  ) {}

  /** Usuario de GitHub → id numérico (el que usa Pump.fun). Solo cuentas personales: las organizaciones no cobran. */
  async github(login: string) {
    const l = login.trim().replace(/^@/, "");
    if (!LOGIN.test(l)) throw Object.assign(new Error("Ese usuario de GitHub no es válido."), { statusCode: 400 });
    const key = `github:${l.toLowerCase()}`;
    const hit = kvGet(this.db(), key);
    if (hit) {
      const c = JSON.parse(hit) as { at: number; id: string; login: string; name: string | null };
      if (this.clock() - c.at < GITHUB_TTL_MS) return { id: c.id, login: c.login, name: c.name };
    }
    // las consultas nuevas salen a GitHub desde la IP del servidor, compartida por todas las cuentas
    const now = this.clock();
    this.lookups = this.lookups.filter((t) => now - t < 60_000);
    if (this.lookups.length >= 20) throw Object.assign(new Error("Demasiadas consultas a GitHub seguidas. Espera un minuto."), { statusCode: 429 });
    this.lookups.push(now);
    let r: Response;
    try {
      // User-Agent genérico: nunca datos del operador
      r = await this.fetchImpl(`https://api.github.com/users/${encodeURIComponent(l)}`, { headers: { "user-agent": "nox-launchpad", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(5000) });
    } catch {
      throw Object.assign(new Error("No se pudo consultar GitHub. Prueba de nuevo en un momento."), { statusCode: 502 });
    }
    if (r.status === 404) throw Object.assign(new Error(`No existe el usuario de GitHub «${l}».`), { statusCode: 404, code: "NOT_FOUND" });
    if (r.status === 403 || r.status === 429) throw Object.assign(new Error("GitHub limita las consultas desde esta IP. Prueba en unos minutos."), { statusCode: 503 });
    if (!r.ok) throw Object.assign(new Error(`GitHub respondió ${r.status}.`), { statusCode: 502 });
    const j = (await r.json()) as { id?: unknown; login?: unknown; name?: unknown; type?: unknown };
    if (typeof j.id !== "number" || !Number.isSafeInteger(j.id) || j.id <= 0 || typeof j.login !== "string" || j.login.toLowerCase() !== l.toLowerCase()) throw Object.assign(new Error("GitHub devolvió una respuesta inesperada."), { statusCode: 502 });
    if (j.type !== "User") throw Object.assign(new Error(`«${j.login}» es una organización de GitHub: solo cobran las cuentas personales.`), { statusCode: 400 });
    const out = { id: String(j.id), login: j.login, name: typeof j.name === "string" ? j.name.slice(0, 80) : null };
    kvSet(this.db(), key, JSON.stringify({ ...out, at: this.clock() }));
    return out;
  }

  state(launchId: string): FeeShareState | null {
    const v = kvGet(this.db(), `feeShare:${launchId}`);
    const state = v ? (JSON.parse(v) as FeeShareState) : null;
    if (state?.status === "RUNNING" && !this.running.has(launchId)) return { ...state, status: "FAILED" as const, error: "El servidor se reinició. Reintenta para comprobar el reparto en cadena." };
    return state;
  }

  private setState(launchId: string, s: Omit<FeeShareState, "at">) {
    const st = { ...s, at: this.clock() };
    kvSet(this.db(), `feeShare:${launchId}`, JSON.stringify(st));
    return st;
  }

  private row(userId: string, launchId: string) {
    const r = this.db().prepare("SELECT id, user_id, status, mint, config FROM launch WHERE id = ? AND user_id = ?").get(launchId, userId) as LaunchRow | undefined;
    if (!r) throw notFound("Lanzamiento no encontrado.");
    const cfg = JSON.parse(r.config) as Cfg;
    if (cfg.feeMode !== "shared" || !cfg.feeShares?.length) throw Object.assign(new Error("Este lanzamiento no reparte las comisiones."), { statusCode: 400 });
    return { r, cfg };
  }

  private devAddress(userId: string, cfg: Cfg) {
    const w = this.db().prepare("SELECT address FROM wallet WHERE id = ? AND user_id = ?").get(cfg.devWalletId, userId) as { address: string } | undefined;
    return w?.address;
  }

  private dev(userId: string, cfg: Cfg) {
    const address = this.devAddress(userId, cfg);
    if (!address) throw notFound("Wallet no encontrada.");
    return address;
  }

  /**
   * Fija el reparto (en segundo plano). Solo con el lanzamiento DONE: entonces no queda ninguna compra del plan
   * preparada ni en vuelo. Lo llama el motor de lanzamientos al terminar y el botón «Reintentar».
   */
  apply(userId: string, launchId: string) {
    const { r } = this.row(userId, launchId);
    if (r.status !== "DONE") throw Object.assign(new Error("El reparto se fija cuando el lanzamiento termina sus compras."), { statusCode: 409 });
    assertActive(this.db(), userId);
    const cur = this.state(launchId);
    if (cur?.status === "OK") return cur;
    if (this.running.has(launchId)) return cur!;
    const st = this.setState(launchId, { status: "RUNNING", attempt: (cur?.attempt ?? 0) + 1 });
    this.running.add(launchId);
    void this.run(userId, launchId, st.attempt).finally(() => this.running.delete(launchId));
    return st;
  }

  async waitIdle(launchId: string, timeoutMs = 30_000) {
    const t = Date.now();
    while (this.running.has(launchId) && Date.now() - t < timeoutMs) await new Promise((ok) => setTimeout(ok, 20));
    return this.state(launchId);
  }

  /** Si la firma anterior aún puede entrar, no se arma otra transacción al reintentar. */
  private async checkPending(userId: string, mint: string, kind: "fee-share" | "distribute") {
    const db = this.db();
    const prev = db.prepare("SELECT idempotency_key FROM tx WHERE user_id = ? AND mint = ? AND kind = ? AND status = 'SENT' LIMIT 1").get(userId, mint, kind) as { idempotency_key: string } | undefined;
    if (!prev) return;
    await this.chain.get().reconcile(prev.idempotency_key);
    const result = db.prepare("SELECT status FROM tx WHERE idempotency_key = ? AND user_id = ?").get(prev.idempotency_key, userId) as { status: string };
    if (result.status === "SENT") throw Object.assign(new Error("La confirmación anterior sigue pendiente. Espera antes de reintentar."), { statusCode: 409 });
    if (kind === "distribute" && result.status === "CONFIRMED") throw Object.assign(new Error("La distribución anterior ya se confirmó. Actualiza el saldo."), { statusCode: 409 });
  }

  private async run(userId: string, launchId: string, attempt: number) {
    const db = this.db();
    const { r, cfg } = this.row(userId, launchId);
    const shares = toFeeShares(cfg.feeShares!);
    const gen = generation(userId);
    const fail = (msg: string, step?: FeeShareState["step"]) => {
      this.setState(launchId, { status: "FAILED", attempt, error: msg, ...(step ? { step } : {}) });
      logActivity(db, userId, "launch.feeshare", `Reparto de comisiones de $${cfg.symbol} sin fijar: ${msg} Comprueba el reparto antes de distribuir.`);
    };
    try {
      await this.checkPending(userId, r.mint, "fee-share");
      const creator = this.dev(userId, cfg);
      const chain = this.chain.get();
      if (chain.kind === "rpc" && attempt > 1) await chain.launchAlt.status();
      for (let i = 0; i < STEPS_MAX; i++) {
        const next = await chain.adapter.feeShareNext({ mint: r.mint, creator, shares });
        if (next.step === "done") {
          this.setState(launchId, { status: "OK", attempt });
          logActivity(db, userId, "launch.feeshare", `Reparto de comisiones de $${cfg.symbol} fijado: ${describe(cfg.feeShares!)}. Queda fijo para siempre.`);
          return;
        }
        if (next.step === "mismatch") return fail("El token ya tiene otro reparto fijado y no se puede cambiar.");
        this.setState(launchId, { status: "RUNNING", attempt, step: next.step });
        const res = await chain.sender.send(next.tx, { idempotencyKey: `feeshare:${launchId}:${attempt}:${i}:${next.step}`, owner: userId, gen });
        if (res.status === "pending") return fail("La confirmación está pendiente. Reintenta en unos segundos.", next.step);
        if (res.status !== "confirmed") return fail(`${STEP_LABEL[next.step]}: ${"message" in res ? res.message : "no se envió"}`, next.step);
      }
      fail("No terminó en los pasos previstos.");
    } catch (e) {
      this.log(`Reparto de comisiones de ${launchId}: ${(e as Error).message}`);
      fail(e instanceof VaultError || (e as { statusCode?: number }).statusCode === 409 ? (e as Error).message : "No se pudo comprobar o fijar el reparto en cadena. Reintenta desde Comisiones.");
    }
  }

  /** Los lanzamientos propios con reparto: estado y lo acumulado para distribuir. */
  async list(userId: string) {
    const rows = this.db().prepare("SELECT id, user_id, status, mint, config FROM launch WHERE user_id = ? AND status IN ('DONE','BUYING','CREATED','PAUSED') ORDER BY created_at DESC").all(userId) as LaunchRow[];
    const chain = this.chain.get();
    const out = [];
    for (const r of rows) {
      const cfg = JSON.parse(r.config) as Cfg;
      if (cfg.feeMode !== "shared" || !cfg.feeShares?.length) continue;
      const vault = await chain.adapter.feeShareVault(r.mint, this.devAddress(userId, cfg)).catch(() => null);
      out.push({
        launchId: r.id,
        mint: r.mint,
        name: cfg.name,
        symbol: cfg.symbol,
        launchStatus: r.status,
        shares: cfg.feeShares.map((x) => ({ ...x, address: chain.adapter.feeRecipientAddress(x.kind === "wallet" ? { kind: "wallet", address: x.value } : { kind: "github", userId: x.value }) })),
        state: this.state(r.id),
        vault: vault && { distributable: vault.distributable.toString(), minimum: vault.minimum.toString(), canDistribute: vault.canDistribute },
      });
    }
    return { items: out };
  }

  /** Reparte lo acumulado entre los destinatarios; la fee la paga la wallet dev del lanzamiento. */
  async distribute(userId: string, launchId: string) {
    const { r, cfg } = this.row(userId, launchId);
    if (this.state(launchId)?.status !== "OK" || r.status !== "DONE") throw Object.assign(new Error("Primero hay que fijar el reparto."), { statusCode: 409 });
    if (this.distributing.has(launchId)) throw Object.assign(new Error("Ya se está distribuyendo."), { statusCode: 409 });
    this.distributing.add(launchId);
    try {
      return await this.pay(userId, r, cfg, generation(userId));
    } finally {
      this.distributing.delete(launchId);
    }
  }

  private async pay(userId: string, r: LaunchRow, cfg: Cfg, gen: number) {
    const launchId = r.id;
    const chain = this.chain.get();
    await this.checkPending(userId, r.mint, "distribute");
    if (chain.kind === "rpc") await chain.launchAlt.status();
    const payer = this.dev(userId, cfg);
    const vault = await chain.adapter.feeShareVault(r.mint, payer);
    if (!vault) throw Object.assign(new Error("Este token aún no tiene el reparto configurado."), { statusCode: 409 });
    if (!vault.canDistribute) throw Object.assign(new Error(`Aún no hay comisiones suficientes para distribuir (mínimo ${(Number(vault.minimum) / 1e9).toLocaleString("es-ES", { maximumFractionDigits: 6 })} SOL).`), { statusCode: 409 });
    const n = Number(kvGet(this.db(), `distribute:${launchId}`) ?? 0) + 1;
    kvSet(this.db(), `distribute:${launchId}`, String(n));
    const res = await chain.sender.send(await chain.adapter.buildDistributeTx({ mint: r.mint, payer }), { idempotencyKey: `distribute:${launchId}:${n}`, owner: userId, gen });
    if (res.status === "confirmed") logActivity(this.db(), userId, "rewards.distribute", `Comisiones de $${cfg.symbol} distribuidas: ${(Number(vault.distributable) / 1e9).toLocaleString("es-ES", { maximumFractionDigits: 6 })} SOL entre ${cfg.feeShares!.length} destinatarios`);
    return res.status === "confirmed" ? { status: "confirmed" as const, signature: res.signature, lamports: vault.distributable.toString() } : res.status === "pending" ? { status: "pending" as const, message: res.message } : { status: "failed" as const, message: "message" in res ? res.message : "No se envió." };
  }
}

const STEP_LABEL = { social: "Cuentas de GitHub en Pump.fun", config: "Configuración del reparto", shares: "Fijar el reparto" } as const;

function describe(xs: FeeShareCfg[]) {
  return xs.map((x) => `${x.kind === "github" ? `GitHub @${x.login ?? x.value}` : `${x.value.slice(0, 4)}…${x.value.slice(-4)}`} ${(x.bps / 100).toLocaleString("es-ES", { maximumFractionDigits: 2 })} %`).join(", ");
}
