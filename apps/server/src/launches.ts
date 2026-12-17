// REQ-LAUNCH-002..017: lanzamiento real en Pump.fun.
// PREPARED (preflight) → CREATING → CREATED → BUYING (Quick) → DONE; PAUSED al bloquear/reiniciar.
// Cada envío lleva su idempotency key: launch:<id>:create y launch:<id>:buy:<walletId>.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { SlippagePct } from "@nebula/shared";
import type { Profile } from "@nebula/shared";
import type { DB } from "./db";
import { kvGet, kvSet, logActivity } from "./db";
import { notFound, ownAddresses, ownedWallet } from "./owner";
import { addPaused, assertUnambiguousPauses, clearPaused } from "./tasks";
import type { Vault } from "./signer";
import { VaultError } from "./signer";
import type { ChainManager } from "./chain-manager";
import { assertUriForProfile, type MetadataStore } from "./ipfs";
import { txFee } from "./chain/fees";
import { settingsFor, storedSettings } from "./settings";
import { MAX_BUNDLE_BUYS, bundleTransport } from "./chain/jito";
import type { PreparedTx, Presigned, SendResult } from "./chain/types";
import { claimId } from "./client-ids";
import { assertActive, generation, isActive } from "./active";
import { isValidAddress } from "./chain/transfers";
import { type FeeShares, toFeeShares } from "./fee-share";
import { extractProgramCode } from "./chain/sender";
import { classifyErrorCategory } from "./chain/tx-meta";
import type { ExecutionReports, StoredPriorAttempt, StoredQuote, StoredTimings } from "./execution-report";

const url = z.string().trim().max(200).refine((v) => v === "" || /^https?:\/\/\S+$/.test(v), "URL completa, con https://");
/** Una venta por tiempo va como pronto 1 s después de la compra de su wallet y como tarde 5 min tras la creación. */
export const MIN_SELL_AFTER_MS = 1_000;
export const MAX_SELL_AFTER_MS = 300_000;
/** Una venta por market cap: objetivo en USD. Sigue armada hasta 24 h (o hasta pausa, bloqueo, reinicio o cancelación). */
export const MIN_SELL_MC_USD = 100;
export const MAX_SELL_MC_USD = 1_000_000_000;
export const MC_SELL_MAX_MS = 24 * 3_600_000;

/** Un evento del plan para `simulate`: compra (`at` ms desde la creación) o venta por tiempo (`at`) o por market cap. */
export const SimEvent = z.discriminatedUnion("kind", [
  z.object({ id: z.string().min(1).max(64), kind: z.literal("buy"), lamports: z.string().regex(/^\d{1,15}$/), at: z.number().int().min(0).max(86_400_000) }),
  z
    .object({ id: z.string().min(1).max(64), kind: z.literal("sell"), of: z.string().min(1).max(64), pct: z.number().gt(0).max(100), at: z.number().int().min(0).max(86_400_000).optional(), mcLamports: z.string().regex(/^\d{1,20}$/).optional() })
    .refine((e) => (e.at === undefined) !== (e.mcLamports === undefined), "Una venta va por tiempo (at) o por market cap (mcLamports), no las dos."),
]);
export type SimEvent = z.infer<typeof SimEvent>;

/** Destinatarios del reparto de comisiones de Pump.fun (fee sharing). */
export const MAX_FEE_SHARES = 10;

export const LaunchConfig = z.object({
  draftId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/),
  name: z.string().trim().min(1).max(32),
  symbol: z.string().regex(/^[A-Z0-9]{1,10}$/, "Símbolo: 1-10 caracteres A-Z y 0-9"),
  description: z.string().max(500).default(""),
  imageCid: z.string().min(1),
  links: z.object({ x: url.default(""), telegram: url.default(""), web: url.default("") }).default({ x: "", telegram: "", web: "" }),
  devWalletId: z.string(),
  devBuyLamports: z.string().regex(/^\d+$/),
  /** quick: compras seguidas tras la creación · pro: igual, con una espera fija por wallet · manual: solo dev. */
  mode: z.enum(["quick", "pro", "manual"]),
  /**
   * `delayMs` (solo en Pro): milisegundos fijos entre el envío de la compra anterior y el de esta (la primera,
   * desde la creación confirmada). Las confirmaciones no frenan la siguiente compra. Sin aleatoriedad.
   */
  holders: z.array(z.object({ walletId: z.string(), lamports: z.string().regex(/^\d+$/), delayMs: z.number().int().min(0).max(10_000).default(0) })).max(40).default([]),
  /**
   * Wallets cuya compra va en el bundle atómico con la creación (Jito, máx. 5 tx: la creación ocupa una).
   * `holders` es el snipe: compra después, cuando el bundle ha aterrizado. Una wallet no puede estar en los dos.
   */
  bundle: z.array(z.object({ walletId: z.string().min(1), lamports: z.string().regex(/^\d+$/) })).max(MAX_BUNDLE_BUYS).default([]),
  slippagePct: SlippagePct,
  mayhem: z.boolean().default(false),
  /**
   * Destino de las comisiones de creador: la dev, los holders (Holder Rewards) o un reparto fijo entre hasta 10
   * destinatarios (`feeShares`, fee sharing de Pump.fun). El reparto se fija tras el lanzamiento y queda para siempre.
   */
  feeMode: z.enum(["creator", "holders", "shared"]),
  /** Solo con `feeMode: "shared"`. GitHub va por el id numérico de la cuenta; `login` es solo para mostrarlo. */
  feeShares: z
    .array(
      z.object({
        kind: z.enum(["wallet", "github"]),
        value: z.string().trim().min(1).max(64),
        login: z.string().max(39).optional(),
        bps: z.number().int().min(1).max(10_000),
      }),
    )
    .max(MAX_FEE_SHARES)
    .default([]),
  /**
   * REQ-LAUNCH-014 · Launch Guard («Complete Early» del Sniper Guard, sin Nuke): si las compras externas
   * acumuladas desde la creación superan el umbral dentro de la ventana, las compras planificadas que
   * quedan se omiten. Nunca vende. La lista blanca no cuenta como externa.
   */
  guard: z
    .object({
      thresholdLamports: z.string().regex(/^\d+$/),
      windowSec: z.number().int().min(1).max(3600),
      whitelist: z.array(z.string().max(64)).max(50).default([]),
    })
    .nullable()
    .default(null),
  /**
   * Ventas programadas: como mucho una por wallet —de bundle, de snipe o la dev (desde el 2026-11-12, a petición de
   * Nicol; la dev compra en T+0 con la creación)—, con UN disparador:
   * - `afterMs`: hora fija en ms desde que la creación entra en un bloque (el mismo T+0 que las compras). Si a su
   *   hora el lanzamiento está en pausa o la bóveda bloqueada, se omite: nunca se ejecuta con retraso.
   * - `mcUsd`: cuando el market cap del token llega a ese valor en USD (o lo supera). Sigue armada hasta 24 h.
   * `pct` es el porcentaje del saldo de esa wallet en ese momento. Sin aleatoriedad.
   */
  sells: z
    .array(
      z
        .object({
          walletId: z.string().min(1),
          afterMs: z.number().int().min(MIN_SELL_AFTER_MS).max(MAX_SELL_AFTER_MS).optional(),
          mcUsd: z.number().min(MIN_SELL_MC_USD).max(MAX_SELL_MC_USD).optional(),
          pct: z.number().min(1).max(100),
        })
        .refine((x) => (x.afterMs === undefined) !== (x.mcUsd === undefined), "Cada venta programada lleva un disparador: tiempo (afterMs) o market cap (mcUsd), no los dos."),
    )
    // 40 de snipe + 4 de bundle + la dev
    .max(45)
    .default([]),
}).superRefine((c, ctx) => {
  const msg = launchRoleError(c) ?? launchSellError(c) ?? feeShareError(c);
  if (msg) ctx.addIssue({ code: "custom", message: msg });
});
export type LaunchConfig = z.infer<typeof LaunchConfig>;

/**
 * Una venta programada: de la wallet dev, del bundle o del snipe, una sola por wallet y después de su compra. En
 * Manual la única wallet es la dev, así que solo ella puede llevar una.
 */
export function launchSellError(c: { mode: LaunchConfig["mode"]; devWalletId: string; devBuyLamports?: string; holders: { walletId: string; delayMs?: number }[]; bundle?: { walletId: string }[]; sells?: { walletId: string; afterMs?: number; mcUsd?: number }[] }): string | null {
  const sells = c.sells ?? [];
  if (!sells.length) return null;
  const ids = sells.map((x) => x.walletId);
  if (new Set(ids).size !== ids.length) return "Cada wallet admite una sola venta programada.";
  if (ids.includes(c.devWalletId) && c.devBuyLamports !== undefined && BigInt(c.devBuyLamports) <= 0n) return "La wallet dev no compra nada (dev buy 0): no tiene nada que vender.";
  // Momento de la compra de cada wallet: la dev y el bundle en T+0; el snipe, sus esperas acumuladas (solo en Pro)
  const buyAt = new Map<string, number>([[c.devWalletId, 0], ...(c.mode === "manual" ? [] : (c.bundle ?? []).map((b): [string, number] => [b.walletId, 0]))]);
  let acc = 0;
  if (c.mode !== "manual") for (const h of c.holders) buyAt.set(h.walletId, (acc += c.mode === "pro" ? (h.delayMs ?? 0) : 0));
  for (const x of sells) {
    const at = buyAt.get(x.walletId);
    if (at === undefined) return c.mode === "manual" ? "En Manual solo compra la wallet dev: es la única que puede llevar una venta programada." : "Una venta programada es de una wallet que no es la dev ni está en el bundle ni en el snipe.";
    if (x.afterMs !== undefined && x.afterMs < at + MIN_SELL_AFTER_MS) return `Una venta por tiempo tiene que ir al menos ${MIN_SELL_AFTER_MS.toLocaleString("es-ES")} ms después de la compra de su wallet.`;
  }
  return null;
}

/** Reparto de comisiones: de 1 a 10 destinatarios válidos, sin repetir, que suman exactamente el 100 %. */
export function feeShareError(c: { feeMode: string; feeShares?: { kind: string; value: string; bps: number }[] }): string | null {
  if (c.feeMode !== "shared") return null;
  const xs = c.feeShares ?? [];
  if (xs.length < 1) return "El reparto de comisiones necesita al menos un destinatario.";
  if (xs.length > MAX_FEE_SHARES) return `Pump.fun admite como mucho ${MAX_FEE_SHARES} destinatarios en el reparto.`;
  for (const x of xs) {
    if (x.kind === "wallet" && !isValidAddress(x.value)) return `«${x.value}» no es una dirección válida de Solana.`;
    if (x.kind === "github" && (!/^[1-9]\d{0,15}$/.test(x.value) || !Number.isSafeInteger(Number(x.value)))) return "Un destinatario de GitHub tiene que estar comprobado (id numérico de la cuenta).";
  }
  const keys = xs.map((x) => `${x.kind}:${x.value}`);
  if (new Set(keys).size !== keys.length) return "Hay un destinatario repetido en el reparto.";
  const total = xs.reduce((a, x) => a + x.bps, 0);
  if (total !== 10_000) return `El reparto tiene que sumar el 100 % (ahora suma ${(total / 100).toLocaleString("es-ES", { maximumFractionDigits: 2 })} %).`;
  return null;
}

/** Bundle y snipe son listas distintas. El solapamiento, el dev, el monto 0 y el tope de Jito se rechazan aquí. */
export function launchRoleError(c: { mode: LaunchConfig["mode"]; devWalletId: string; holders: { walletId: string; lamports: string }[]; bundle?: { walletId: string; lamports: string }[] }): string | null {
  const bundle = c.bundle ?? [];
  if (c.mode === "manual" && (bundle.length > 0 || c.holders.length > 0)) return "El modo Manual solo crea el token con el dev buy: no admite wallets de bundle ni de snipe.";
  if (c.mode !== "manual" && bundle.length + c.holders.length === 0) return `El modo ${MODE_LABEL[c.mode]} necesita al menos una wallet en el bundle o en el snipe.`;
  if (bundle.length > MAX_BUNDLE_BUYS) return `Jito admite 5 transacciones por bundle y la creación ocupa una: como máximo ${MAX_BUNDLE_BUYS} compras en el bundle.`;
  const ids = [...bundle.map((b) => b.walletId), ...c.holders.map((h) => h.walletId)];
  if (new Set(ids).size !== ids.length) return "Hay wallets repetidas, o una misma wallet está en el bundle y en el snipe.";
  if (ids.includes(c.devWalletId)) return "La wallet dev ya compra en la creación: no puede estar también en el bundle ni en el snipe.";
  if ([...bundle, ...c.holders].some((x) => BigInt(x.lamports) <= 0n)) return "Cada compra del bundle y del snipe tiene que ser mayor que 0.";
  return null;
}
/** Quick y Pro compran con las wallets del plan tras crear el token; Manual solo crea con el dev buy. */
const buysAfterCreate = (mode: LaunchConfig["mode"]) => mode !== "manual";
const MODE_LABEL: Record<LaunchConfig["mode"], string> = { quick: "Quick", pro: "Pro", manual: "Manual" };

type Status = "PREPARED" | "CREATING" | "CREATED" | "BUYING" | "DONE" | "FAILED" | "PAUSED";
type Row = { id: string; user_id: string; status: Status; paused_from: Status | null; config: string; preflight_fp: string | null; mint: string; create_sig: string | null; error: string | null; created_at: number; updated_at: number; scheduled_at: number | null; schedule_state: "WAITING" | "PAUSED" | "FIRED" | "FAILED" | null; schedule_error: string | null };

/** Lanzamientos en curso (creando o comprando) a la vez por cuenta. */
export const LAUNCHES_PER_USER = 1;
/** Margen mínimo para programar y última ventana para cancelar (REQ-LAUNCH-015: «hasta T−10 s»). */
export const SCHEDULE_MIN_LEAD_MS = 20_000;
export const SCHEDULE_CANCEL_CUTOFF_MS = 10_000;
const SCHEDULE_MAX_LEAD_MS = 30 * 86_400_000;
/** REVIEW-F1 P1-2: pasado este retraso (app cerrada o suspendida, RPC caído) no se lanza sin confirmar. */
export const SCHEDULE_GRACE_MS = 2 * 60_000;
/** `note`: dato informativo que no bloquea (p. ej. la propina de Jito de la creación). */
type Check = { label: string; kind: "simulated" | "checked" | "setup"; ok: boolean; reason?: string; note?: string; units?: number; action?: "create-alt" };
type Stored = LaunchConfig & { uri: string; preflight?: { ok: boolean; checks: Check[]; at: number } };

const ATA_BUFFER = 3_000_000n; // cuenta de token (Token-2022) + margen
/** Snipe preparado: se usa si se firmó hace menos de esto (el blockhash vive ~150 bloques, ~30–60 s). */
const PRESIGN_TTL_MS = 20_000;
// Una lectura y una firma en paralelo con el final de la espera Pro. Nunca se espera al RPC para salir.
const REFRESH_LEAD_MS = 250;
/** Cada cuánto se miran las ventas programadas, y cuánto retraso se tolera antes de omitir una (sin acumular). */
const SELL_TICK_MS = 100;
const SELL_LATE_MS = 10_000;
/** Una marca de «entró en un bloque» más vieja que esto no sirve de referencia (p. ej. al reanudar una pausa). */
const LANDED_MAX_AGE_MS = 10_000;
/** Al empezar las compras, cuánto se espera como mucho a que termine de prepararse (si no, camino normal). */
const PRESIGN_WAIT_MS = 1_500;
/**
 * Huella del dry-run: configuración + mint + la propina de Jito vigente. Si Nicol activa Jito o cambia la propina tras
 * un dry-run en verde, el lanzamiento exige volver a simular (nunca se envían costes que no se vieron).
 */
const fp = (c: LaunchConfig, mint: string, tipLamports: bigint, bundleTip = 0n) =>
  createHash("sha256")
    .update(JSON.stringify({ ...c, draftId: undefined, feeShares: c.feeMode === "shared" ? c.feeShares : undefined }) + mint + (tipLamports > 0n ? `|jito:${tipLamports}` : "") + ((c.bundle?.length ?? 0) > 0 && bundleTip > 0n ? `|bundle:${bundleTip}` : ""))
    .digest("hex");

type FireSnap = { id: string; state: "WAITING" | "PAUSED"; at: number | null; fp: string | null; gen: number };

export class Launches {
  private running = new Set<string>();

  constructor(
    private db: () => DB,
    private chain: ChainManager,
    private vault: Vault,
    readonly store: MetadataStore,
    private profile: Profile,
    private priority: (owner?: string) => number,
    private log: (m: string) => void,
    private clock: () => number = Date.now,
  ) {}

  private scheduler: NodeJS.Timeout | null = null;
  /** Lector de trades del token (el indexer del Live), para el Launch Guard */
  private trades: ((mint: string) => Promise<{ user: string; side: string; lamports: string; ts: number }[]>) | null = null;
  /** Solo para tests: se ejecuta antes de cada compra planificada */
  testHooks: { beforeBuy?: (id: string, ord: number) => Promise<void> } = {};

  attachTrades(fn: (mint: string) => Promise<{ user: string; side: string; lamports: string; ts: number }[]>) {
    this.trades = fn;
  }

  /** Arranca el indexer del Live para un mint (al lanzar: ya escucha cuando cae la creación). */
  private prewatch: ((mint: string) => void) | null = null;
  /** Avisa al Live de que la creación o una compra propia acaban de confirmarse (estado y trades al momento). */
  private kick: ((mint: string) => void) | null = null;
  /** Reparto de comisiones: se fija al terminar el lanzamiento (`fee-share.ts`). */
  private feeShares?: FeeShares;
  attachFeeShares(service: FeeShares) {
    this.feeShares = service;
  }

  /** Informe persistente de ejecución (cotización real, tiempos, conciliación por firma). */
  private reports?: ExecutionReports;
  attachReports(service: ExecutionReports) {
    this.reports = service;
  }

  /** Registra/programa informe sin propagar nunca un fallo hacia el motor de lanzamiento ni pausar compras. */
  private tryReport(fn: () => void) {
    try {
      fn();
    } catch (e) {
      this.log(`Informe de lanzamiento: ${(e as Error).message}`);
    }
  }

  private priorTxRow(idempotencyKey: string): { status: string; signature: string | null } | undefined {
    // owner: clave derivada del id del lanzamiento ya validado
    return this.db().prepare("SELECT status, signature FROM tx WHERE idempotency_key = ?").get(idempotencyKey) as { status: string; signature: string | null } | undefined;
  }

  private quoteOf(tx: PreparedTx, quotedAt: number): StoredQuote | null {
    return tx.quote
      ? {
          amountIn: tx.quote.amountIn.toString(),
          expectedOut: tx.quote.amountOut.toString(),
          limit: tx.quote.limit.toString(),
          slippagePct: tx.quote.slippagePct,
          venue: tx.quote.venue,
          projectedMarketCapLamports: tx.quote.marketCapLamports.toString(),
          quotedAt,
        }
      : null;
  }

  attachPrewatch(fn: (mint: string) => void, kick?: (mint: string) => void) {
    this.prewatch = fn;
    this.kick = kick ?? null;
  }
  private nudge(mint: string) {
    try {
      this.kick?.(mint);
    } catch {}
  }

  /**
   * Cuándo entró la creación en un bloque (epoch ms). El snipe cuenta su espera desde ahí y no desde que Nébula ve
   * la confirmación (que llega ~0,3–0,5 s después). Nunca sale nada antes de que la creación esté confirmada.
   */
  private landed = new Map<string, number>();
  private markLanded(id: string, at: number | undefined) {
    const t = at && at <= Date.now() && Date.now() - at < LANDED_MAX_AGE_MS ? at : Date.now();
    this.landed.set(id, t);
    kvSet(this.db(), `launch-landed:${id}`, String(t));
    this.armSells(id, t);
  }
  /** Saldos de las compras del bundle: se leen sin frenar el snipe y se esperan antes de cerrar el lanzamiento. */
  private marks = new Map<string, Promise<void>>();

  // ── Ventas programadas ──────────────────────────────────────────────
  // Cada wallet (dev, bundle o snipe) puede llevar UNA venta, por tiempo desde que la creación entra en un bloque o por
  // market cap. La de la dev solo existe si el operador la programa (nunca por defecto); su compra es el dev buy, que
  // va en la creación. Reglas: solo se dispara con el lanzamiento en marcha o terminado y la bóveda abierta; si a su hora
  // el lanzamiento está en pausa, la bóveda bloqueada o la app se reinició, la venta se omite (no hay ventas con
  // retraso ni acumuladas); se pueden cancelar todas mientras estén pendientes.
  private seller: { create: (o: { userId: string; id: string; mint: string; side: "sell"; walletIds: string[]; pct: number; slippagePct: number; mode: "parallel"; source: "launch"; label: string }) => Promise<unknown>; view: (id: string) => { items: { status: string; result: string | null; signature: string | null; reason: string | null }[] } } | null = null;
  /** Market cap actual del token en USD (indexer del Live + Pyth); null si no hay precio vigente. */
  private mcOf: ((mint: string) => Promise<number | null>) | null = null;
  attachSeller(t: NonNullable<Launches["seller"]>, mcOf?: (mint: string) => Promise<number | null>) {
    this.seller = t;
    this.mcOf = mcOf ?? null;
  }
  private sellTimer: NodeJS.Timeout | null = null;
  private selling = false;
  /** La creación ya está en un bloque: las ventas pendientes del lanzamiento reciben su hora. */
  private armSells(id: string, landedAt: number) {
    // por tiempo: su hora; por market cap: desde cuándo está armada (after_ms = 0)
    const r = this.db().prepare("UPDATE launch_sell SET due_at = ? + after_ms, updated_at = ? WHERE launch_id = ? AND status = 'PENDING' AND due_at IS NULL").run(landedAt, Date.now(), id);
    if (r.changes) this.watchSells();
  }
  private watchSells() {
    if (this.sellTimer) return;
    this.sellTimer = setInterval(() => void this.sellTick(), SELL_TICK_MS);
    this.sellTimer.unref?.();
  }
  private async sellTick() {
    if (this.selling) return;
    this.selling = true;
    try {
      const db = this.db();
      const rows = db
        .prepare(
          // owner: recorrido de todas las ventas armadas; cada una sale como orden del dueño de su lanzamiento (l.user_id)
          `SELECT s.launch_id, s.wallet_id, s.pct, s.due_at, s.mc_usd, l.user_id, l.status AS launch_status, l.mint, l.config, b.status AS buy_status, w.label
           FROM launch_sell s JOIN launch l ON l.id = s.launch_id
           LEFT JOIN launch_buy b ON b.launch_id = s.launch_id AND b.wallet_id = s.wallet_id
           LEFT JOIN wallet w ON w.id = s.wallet_id AND w.user_id = l.user_id
           WHERE s.status = 'PENDING' AND s.due_at IS NOT NULL ORDER BY s.due_at`,
        )
        .all() as { launch_id: string; wallet_id: string; pct: number; due_at: number; mc_usd: number | null; user_id: string; launch_status: Status; mint: string; config: string; buy_status: string | null; label: string | null }[];
      if (!rows.length) {
        if (this.sellTimer) clearInterval(this.sellTimer);
        this.sellTimer = null;
        return;
      }
      const now = Date.now();
      const upd = db.prepare("UPDATE launch_sell SET status = ?, order_id = ?, reason = ?, updated_at = ? WHERE launch_id = ? AND wallet_id = ? AND status = 'PENDING'");
      // market cap de cada mint, una lectura por pasada (el vigilante del Live lo mantiene al día)
      const mcs = new Map<string, number | null>();
      for (const r of rows) {
        if (r.mc_usd === null || mcs.has(r.mint) || !this.mcOf || !this.vault.isUnlocked()) continue;
        mcs.set(r.mint, await this.mcOf(r.mint).catch(() => null));
      }
      for (const r of rows) {
        if (now < r.due_at) continue;
        const byMc = r.mc_usd !== null;
        const skip = (why: string) => {
          upd.run("SKIPPED", null, why, now, r.launch_id, r.wallet_id);
          logActivity(db, r.user_id, "launch.sell", `Venta programada de ${r.label ?? "una wallet"} omitida: ${why}`);
        };
        if (!this.vault.isUnlocked()) skip("La bóveda estaba bloqueada a su hora. Una venta programada no se ejecuta con retraso.");
        else if (!["CREATED", "BUYING", "DONE"].includes(r.launch_status)) skip(`El lanzamiento estaba ${r.launch_status === "PAUSED" ? "en pausa" : "parado"} a su hora. Pausar nunca vende.`);
        else if (!byMc && now - r.due_at > SELL_LATE_MS) skip(r.buy_status === "PENDING" ? "La compra de esta wallet no se confirmó a tiempo." : "Se pasó su hora (más de 10 s). Una venta programada no se ejecuta con retraso.");
        else if (byMc && now - r.due_at > MC_SELL_MAX_MS) skip("Caducó: el market cap no llegó al objetivo en 24 h.");
        // la dev no tiene fila de compra: su compra es el dev buy, dentro de la creación (ya confirmada en estos estados)
        else if (r.wallet_id === (JSON.parse(r.config) as Stored).devWalletId ? false : r.buy_status === "PENDING") continue;
        else if (r.wallet_id !== (JSON.parse(r.config) as Stored).devWalletId && r.buy_status !== "OK") skip("La compra de esta wallet no entró: no hay nada que vender.");
        else if (!this.seller) skip("El motor de órdenes no está disponible.");
        // por market cap: espera armada hasta que el market cap llegue al objetivo (sin precio vigente, no dispara)
        else if (byMc && !((mcs.get(r.mint) ?? null) !== null && mcs.get(r.mint)! >= r.mc_usd!)) continue;
        else {
          // Se marca ANTES de crear la orden: una misma venta no puede salir dos veces
          const orderId = randomUUID();
          if (!upd.run("SENT", orderId, null, now, r.launch_id, r.wallet_id).changes) continue;
          const symbol = (JSON.parse(r.config) as Stored).symbol;
          void this.seller
            .create({ userId: r.user_id, id: orderId, mint: r.mint, side: "sell", walletIds: [r.wallet_id], pct: r.pct, slippagePct: settingsFor(db, r.user_id).slippageSellPct, mode: "parallel", source: "launch", label: `$${symbol}` })
            .catch((e) => {
              db.prepare("UPDATE launch_sell SET status = 'FAILED', reason = ?, updated_at = ? WHERE launch_id = ? AND wallet_id = ?").run((e as Error).message, Date.now(), r.launch_id, r.wallet_id);
            });
        }
      }
    } catch (e) {
      this.log(`Ventas programadas: ${(e as Error).message}`);
    } finally {
      this.selling = false;
    }
  }
  /** Omite las ventas pendientes (pausa, bloqueo, reinicio, fallo del lanzamiento). Devuelve cuántas. */
  private dropSells(why: string, id?: string, status: "SKIPPED" | "CANCELLED" = "SKIPPED", userId?: string) {
    const db = this.db();
    const r = id
      ? db.prepare("UPDATE launch_sell SET status = ?, reason = ?, updated_at = ? WHERE launch_id = ? AND status = 'PENDING'").run(status, why, Date.now(), id)
      : userId
        ? db.prepare("UPDATE launch_sell SET status = ?, reason = ?, updated_at = ? WHERE status = 'PENDING' AND launch_id IN (SELECT id FROM launch WHERE user_id = ?)").run(status, why, Date.now(), userId)
        : db.prepare("UPDATE launch_sell SET status = ?, reason = ?, updated_at = ? WHERE status = 'PENDING'").run(status, why, Date.now());
    return r.changes;
  }
  /** Bloqueo de la bóveda o arranque de la app: nada pendiente sobrevive (no se vende sin el operador delante). */
  dropAllSells(why: string, userId?: string) {
    const per = (userId
      ? this.db().prepare("SELECT l.user_id, COUNT(*) AS n FROM launch_sell s JOIN launch l ON l.id = s.launch_id WHERE s.status = 'PENDING' AND l.user_id = ? GROUP BY l.user_id").all(userId)
      : // owner: recuento global por dueño, para dejar el aviso en la actividad de cada uno
        this.db().prepare("SELECT l.user_id, COUNT(*) AS n FROM launch_sell s JOIN launch l ON l.id = s.launch_id WHERE s.status = 'PENDING' GROUP BY l.user_id").all()) as { user_id: string; n: number }[];
    const n = this.dropSells(why, undefined, "SKIPPED", userId);
    for (const u of per) logActivity(this.db(), u.user_id, "launch.sell", `${u.n} venta${u.n === 1 ? "" : "s"} programada${u.n === 1 ? "" : "s"} omitida${u.n === 1 ? "" : "s"}: ${why}`);
    return n;
  }
  /** El operador cancela las ventas programadas que aún no han salido (todas o la de una wallet). */
  cancelSells(userId: string, id: string, walletId?: string) {
    this.mine(userId, id);
    if (walletId) ownedWallet(this.db(), userId, walletId);
    const db = this.db();
    const why = "Cancelada por el operador.";
    const n = walletId
      ? db.prepare("UPDATE launch_sell SET status = 'CANCELLED', reason = ?, updated_at = ? WHERE launch_id = ? AND wallet_id = ? AND status = 'PENDING'").run(why, Date.now(), id, walletId).changes
      : this.dropSells(why, id, "CANCELLED");
    if (n) logActivity(db, userId, "launch.sell", `${n} venta${n === 1 ? "" : "s"} programada${n === 1 ? "" : "s"} cancelada${n === 1 ? "" : "s"} a mano`);
    return this.show(id);
  }
  /** Ventas programadas del lanzamiento para la vista; el resultado de las que ya salieron se lee de su orden. */
  private sellsOf(id: string, owner: string) {
    const db = this.db();
    const raw = db.prepare("SELECT s.wallet_id AS walletId, w.label, s.after_ms AS afterMs, s.mc_usd AS mcUsd, s.pct, s.status, s.due_at AS dueAt, s.order_id AS orderId, s.reason FROM launch_sell s LEFT JOIN wallet w ON w.id = s.wallet_id AND w.user_id = ? WHERE s.launch_id = ? ORDER BY s.mc_usd IS NOT NULL, s.after_ms, s.mc_usd, s.rowid").all(owner, id) as { walletId: string; label: string | null; afterMs: number | null; mcUsd: number | null; pct: number; status: string; dueAt: number | null; orderId: string | null; reason: string | null }[];
    // por market cap no hay hora: `afterMs` y `dueAt` van a null
    const rows = raw.map((r) => (r.mcUsd !== null ? { ...r, afterMs: null, dueAt: null } : r));
    const row = raw.length ? this.row(id) : undefined;
    const cfg = row ? (JSON.parse(row.config) as Stored) : null;
    const roleOf = (walletId: string): "dev" | "bundle" | "snipe" => (walletId === cfg?.devWalletId ? "dev" : (cfg?.bundle ?? []).some((b) => b.walletId === walletId) ? "bundle" : "snipe");
    return rows.map((r) => {
      let out = { ...r, role: roleOf(r.walletId), signature: null as string | null, lamportsOut: null as string | null };
      if (r.status === "SENT" && r.orderId && this.seller) {
        try {
          const it = this.seller.view(r.orderId).items[0];
          if (it && it.status !== "PENDING") {
            const status = it.status === "OK" ? "OK" : it.status === "SKIPPED" ? "SKIPPED" : "FAILED";
            db.prepare("UPDATE launch_sell SET status = ?, reason = ?, updated_at = ? WHERE launch_id = ? AND wallet_id = ? AND status = 'SENT'").run(status, it.reason, Date.now(), id, r.walletId);
            out = { ...out, status, reason: it.reason };
          }
          if (it) out = { ...out, signature: it.signature, lamportsOut: it.status === "OK" ? it.result : null };
        } catch {}
      } else if (r.orderId && this.seller) {
        try {
          const it = this.seller.view(r.orderId).items[0];
          if (it) out = { ...out, signature: it.signature, lamportsOut: it.status === "OK" ? it.result : null };
        } catch {}
      }
      return out;
    });
  }

  /**
   * Snipe anticipado (Ajustes, modo Pro, sin Launch Guard): en cuanto la creación se ve en un bloque, las compras
   * preparadas salen a su hora sin esperar a la confirmación (~0,3–0,5 s menos). Al confirmarse, el bucle normal las
   * adopta (no las reenvía) y sigue con las que falten. Riesgo asumido: si ese bloque se descarta, la compra falla
   * en la cadena y se paga su fee; si la creación acaba confirmándose, se rehace una vez por el camino normal.
   */
  private early = new Map<string, { stopped: boolean; adopted: boolean; sends: Map<string, { at: number; tx: PreparedTx; quotedAt: number; prepareMs: number | null; res: Promise<SendResult> }>; loop: Promise<void> }>();
  private startEarly(id: string, cfg: Stored, at: number) {
    try {
      if (this.early.has(id) || cfg.mode !== "pro" || cfg.guard || !cfg.holders.length) return;
      if (storedSettings(this.db()).snipeEarly === false) return;
      const job = this.prepared.get(id);
      if (!job) return;
      const chain = this.chain.get();
      const landedAt = at <= Date.now() && Date.now() - at < LANDED_MAX_AGE_MS ? at : Date.now();
      const owner = this.row(id)!.user_id;
      const st = { stopped: false, adopted: false, sends: new Map<string, { at: number; tx: PreparedTx; quotedAt: number; prepareMs: number | null; res: Promise<SendResult> }>(), loop: Promise.resolve() };
      const live = () => !st.stopped && this.vault.isUnlocked() && this.row(id)?.status === "CREATING";
      st.loop = (async () => {
        const ready = await job;
        if (!ready) return;
        let last = landedAt;
        for (const h of cfg.holders) {
          const pre = ready.get(h.walletId);
          if (!pre) return;
          const until = last + (h.delayMs ?? 0);
          while (Date.now() < until) {
            if (!live()) return;
            await new Promise((ok) => setTimeout(ok, Math.min(20, Math.max(1, until - Date.now()))));
          }
          // justo antes de enviar, sin ningún await en medio: el bucle normal no puede adoptar a la vez
          if (!live() || Date.now() - pre.pre.at >= PRESIGN_TTL_MS) return;
          last = Date.now();
          const res = chain.sender.send(pre.tx, { idempotencyKey: `launch:${id}:buy:${h.walletId}`, owner, gen: this.genOf(id), presigned: pre.pre }).catch((e): SendResult => ({ status: "pending", message: (e as Error).message }));
          st.sends.set(h.walletId, { at: last, tx: pre.tx, quotedAt: pre.pre.at, prepareMs: pre.prepareMs, res });
        }
      })().catch((e) => this.log(`Snipe anticipado de ${id}: ${(e as Error).message}`));
      this.early.set(id, st);
    } catch (e) {
      this.log(`Snipe anticipado de ${id}: ${(e as Error).message}`);
    }
  }
  /**
   * Compras anticipadas que el bucle normal no llegó a adoptar (la creación no se confirmó, o el lanzamiento se
   * pausó): se espera su resultado y se deja escrito lo que pasó de verdad (conciliando por firma, no saldo total).
   */
  private async settleEarly(id: string) {
    const st = this.early.get(id);
    if (!st) return;
    st.stopped = true;
    this.early.delete(id);
    if (st.adopted || !st.sends.size) return;
    const row = this.row(id);
    const cfg = row ? (JSON.parse(row.config) as Stored) : null;
    const upd = this.db().prepare("UPDATE launch_buy SET status = ?, tokens = ?, signature = ?, reason = ? WHERE launch_id = ? AND wallet_id = ? AND role = 'snipe' AND status IN ('PENDING','SKIPPED')");
    let failed = 0;
    for (const [walletId, s] of st.sends) {
      const res = await s.res;
      if (res.status === "confirmed" && row) {
        const w = this.wallet(row.user_id, walletId);
        if (this.reports) {
          upd.run("OK", null, res.signature, null, id, walletId);
          const ordRow = this.db().prepare("SELECT ord FROM launch_buy WHERE launch_id = ? AND wallet_id = ? AND role = 'snipe'").get(id, walletId) as { ord: number } | undefined;
          const buyTip = this.chain.tipFor("buy", row.user_id);
          this.tryReport(() => {
            this.reports!.recordLaunchItem(
              row.user_id,
              id,
              row.mint,
              `snipe:${walletId}`,
              {
                role: "snipe",
                walletId,
                side: "buy",
                quote: res.reused ? undefined : this.quoteOf(s.tx, s.quotedAt),
                timings: res.reused
                  ? undefined
                  : {
                      prepareMs: s.prepareMs,
                      sendMs: res.timings?.sendMs ?? null,
                      confirmMs: res.timings?.confirmMs ?? null,
                    },
                presigned: true,
                early: true,
                signature: res.signature,
                expectedTipLamports: (res.tipLamports ?? buyTip).toString(),
                fill: { reconciliation: "pending" },
              },
              { preserveExistingQuote: Boolean(res.reused) },
            );
            this.reports!.scheduleLaunchReconcile({
              userId: row.user_id,
              launchId: id,
              itemKey: `snipe:${walletId}`,
              role: "snipe",
              ord: ordRow?.ord,
              mint: row.mint,
              walletId,
              walletAddress: w.address,
              signature: res.signature,
              expectedTipLamports: res.tipLamports ?? buyTip,
            });
          });
        } else {
          upd.run("OK", (await this.chain.get().reader.tokenBalance(row.mint, w.address).catch(() => 0n)).toString(), res.signature, null, id, walletId);
        }
        this.nudge(row.mint);
      } else if (this.row(id)?.status === "PAUSED") {
        // en pausa: sigue pendiente; al reanudar, el sender la reconcilia por su idempotency key
        continue;
      } else {
        failed++;
        const sig = "signature" in res ? (res.signature ?? null) : null;
        const reason = `Salió antes de que la creación se confirmara y la creación no llegó a confirmarse. ${res.status === "failed" ? res.message : "No se sabe si entró."}`;
        upd.run("FAILED", null, sig, reason, id, walletId);
        if (row && this.reports) {
          const w = this.wallet(row.user_id, walletId);
          this.tryReport(() => {
            this.reports!.recordLaunchItem(row.user_id, id, row.mint, `snipe:${walletId}`, {
              role: "snipe",
              walletId,
              side: "buy",
              quote: this.quoteOf(s.tx, s.quotedAt),
              timings: {
                prepareMs: s.prepareMs,
                sendMs: "timings" in res ? (res.timings?.sendMs ?? null) : null,
                confirmMs: null,
              },
              presigned: true,
              early: true,
              code: res.status === "failed" ? res.code : "PENDING",
              reason,
              signature: sig,
            });
            if (sig) {
              this.reports!.scheduleLaunchReconcile({
                userId: row.user_id,
                launchId: id,
                itemKey: `snipe:${walletId}`,
                role: "snipe",
                mint: row.mint,
                walletId,
                walletAddress: w.address,
                signature: sig,
                expectedTipLamports: 0n,
              });
            }
          });
        }
      }
    }
    if (failed && cfg && row) logActivity(this.db(), row.user_id, "launch.snipe", `Snipe anticipado de $${cfg.symbol}: ${failed} de ${st.sends.size} compras salieron antes de la confirmación y la creación no se confirmó. Una compra así, si entra, falla y solo paga su fee.`);
  }

  /**
   * Snipe preparado: mientras viaja la creación (o el bundle) se arman las compras con la curva prevista y se firman
   * con un blockhash fresco. Al aterrizar, cada una sale tras su espera sin construir ni simular (~1 s menos).
   */
  private prepared = new Map<string, Promise<Map<string, { tx: PreparedTx; pre: Presigned; prepareMs: number }> | null>>();
  private prepareSnipes(id: string, cfg: Stored, devAddress: string, mint: string) {
    const chain = this.chain.get();
    const snipes = buysAfterCreate(cfg.mode) ? cfg.holders : [];
    if (!snipes.length || !chain.sender.presign || this.prepared.has(id)) return;
    const bundle = cfg.bundle ?? [];
    const owner = this.row(id)!.user_id;
    const job = (async () => {
      const tPrep = Date.now();
      const txs = await chain.adapter.buildLaunchBundleBuys({
        mint,
        creator: devAddress,
        devBuyLamports: BigInt(cfg.devBuyLamports),
        slippagePct: cfg.slippagePct,
        mayhem: cfg.mayhem,
        holderReward: cfg.feeMode === "holders",
        // en orden: primero el bundle (entra con la creación) y luego el snipe, para prever bien la curva
        buys: [...bundle, ...snipes].map((b) => ({ user: this.wallet(owner, b.walletId).address, lamports: BigInt(b.lamports) })),
      });
      const mine = txs.slice(bundle.length);
      const pres = await chain.sender.presign!(owner, mine.map((tx, i) => ({ tx, idempotencyKey: `launch:${id}:buy:${snipes[i].walletId}` })));
      const batchPrepareMs = Math.max(0, Date.now() - tPrep);
      return new Map(snipes.map((sn, i) => [sn.walletId, { tx: mine[i], pre: pres[i], prepareMs: batchPrepareMs }]));
    })().catch((e) => {
      this.log(`Snipe preparado de ${id}: ${(e as Error).message}`);
      return null;
    });
    this.prepared.set(id, job);
  }

  /** Si la curva confirmada ya se salió del margen previsto, prepara un reemplazo sin emitirlo.
   * La decisión de envío sigue en el bucle Pro. Un RPC lento o sin curva deja intacta la firma original. */
  private async refreshSnipe(id: string, owner: string, gen: number, walletId: string, original: PreparedTx, until: number) {
    const chain = this.chain.get();
    const q = original.quote;
    if (!chain.sender.presign || !original.mint || !q || q.venue !== "curve" || q.amountIn <= 0n) return;
    const tPrep = Date.now();
    const tx = await chain.adapter.buildBuyTx({ mint: original.mint, user: original.payer, lamports: q.amountIn, slippagePct: q.slippagePct });
    const now = tx.quote;
    // Con el máximo autorizado, ¿todavía alcanzarían los tokens de la orden original?
    if (!now || now.venue !== "curve" || now.amountOut <= 0n || now.amountOut * q.limit >= q.amountOut * q.amountIn) return;
    if (Date.now() >= until || this.row(id)?.status !== "BUYING" || !isActive(this.db(), owner, gen)) return;
    const [pre] = await chain.sender.presign(owner, [{ tx, idempotencyKey: `launch:${id}:buy:${walletId}` }]);
    if (pre && Date.now() <= until) return { tx, pre, prepareMs: Math.max(0, Date.now() - tPrep) };
  }

  /** Borradores con «comprobar y lanzar» en curso: un doble clic nunca prepara ni lanza dos veces. */
  private launching = new Set<string>();

  /**
   * El mint de un borrador, decidido ANTES de comprobar nada: el asistente lo pide al llegar a «Revisar» para abrir el
   * Live del token en el mismo clic de «Lanzar», sin esperar a la comprobación. Mismo orden de siempre: el vanity ligado
   * al borrador mientras la creación no se haya enviado nunca; si no, el del lanzamiento ya preparado; si no, el
   * reservado (kv `launchMint:<borrador>`); y si no hay ninguno se genera, se sella en la bóveda y queda reservado.
   */
  private minting = new Map<string, Promise<string>>();
  private mintFor(userId: string, draftId: string): Promise<string> {
    this.claim(userId, draftId);
    const slot = `${userId}:${draftId}`;
    const busy = this.minting.get(slot);
    if (busy) return busy;
    const job = (async () => {
      const db = this.db();
      const existing = this.row(draftId);
      const vanity = (JSON.parse(kvGet(db, `vanityMint:${userId}:${draftId}`) ?? "null") as { address: string } | null)?.address ?? null;
      // owner: la clave sale de un id de lanzamiento que claim() ya comprobó que es de este usuario
      const neverSent = !db.prepare("SELECT 1 FROM tx WHERE idempotency_key = ?").get(`launch:${draftId}:create`) && (!existing || existing.status === "PREPARED");
      if (vanity && neverSent) return vanity;
      if (existing?.mint) return existing.mint;
      const kept = kvGet(db, `launchMint:${userId}:${draftId}`);
      if (kept) return kept;
      const mint = await this.vault.createMintKey(userId);
      kvSet(db, `launchMint:${userId}:${draftId}`, mint);
      return mint;
    })().finally(() => this.minting.delete(slot));
    this.minting.set(slot, job);
    return job;
  }
  /**
   * El id del borrador lo elige el cliente y es también el del lanzamiento: si ya es de otra cuenta (borrador o
   * lanzamiento), 404 sin decir de quién. Un id libre se puede usar.
   */
  private claim(userId: string, draftId: string) {
    claimId(this.db(), "launch", draftId, userId, "Lanzamiento no encontrado.");
    // owner: comprobación de que el id no es de otra cuenta
    const other = this.db().prepare("SELECT 1 FROM launch WHERE id = ? AND user_id != ? UNION ALL SELECT 1 FROM launch_draft WHERE id = ? AND user_id != ?").get(draftId, userId, draftId, userId);
    if (other) throw notFound("Lanzamiento no encontrado.");
  }
  /** Reserva (o devuelve) el mint del borrador. No prepara ni envía nada. */
  async reserveMint(userId: string, draftId: string) {
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    return { mint: await this.mintFor(userId, draftId) };
  }

  /**
   * Un solo paso: comprueba (saldos, metadatos, simulación de la creación) y, si todo está en verde, lanza.
   * Si algo falla devuelve la vista con las comprobaciones (no se envía nada). Sustituye al dry-run manual.
   */
  async launchNow(userId: string, input: unknown) {
    const cfg = LaunchConfig.parse(input);
    this.claim(userId, cfg.draftId);
    const existing = this.row(cfg.draftId);
    if (existing && !["PREPARED", "FAILED"].includes(existing.status)) return this.view(userId, cfg.draftId);
    const slot = `${userId}:${cfg.draftId}`;
    if (this.launching.has(slot)) throw Object.assign(new Error("Este lanzamiento ya se está comprobando."), { statusCode: 409 });
    this.launching.add(slot);
    const gen = generation(userId);
    try {
      const v = await this.preflight(userId, cfg);
      if (!v.preflight?.ok) return v;
      // si desactivaron la cuenta durante la comprobación (aunque ya la hayan reactivado), no se lanza
      return await this.execute(userId, cfg.draftId, gen);
    } finally {
      this.launching.delete(slot);
    }
  }

  /** Igual que `launchNow`, pero programa a una hora (a su hora se vuelve a comprobar todo). */
  async scheduleNow(userId: string, input: unknown, at: number) {
    const cfg = LaunchConfig.parse(input);
    const gen = generation(userId);
    const v = await this.preflight(userId, cfg);
    if (!v.preflight?.ok) return v;
    // desactivada (y quizá reactivada) durante la comprobación: no se programa nada
    assertActive(this.db(), userId, gen);
    return this.schedule(userId, cfg.draftId, at);
  }

  /** Compras externas (ni wallets propias ni lista blanca) desde la creación, en lamports. */
  private async externalBuys(owner: string, mint: string, whitelist: string[]) {
    if (!this.trades) return 0n;
    // «externo» = ni las wallets del dueño del lanzamiento ni su lista blanca (otra cuenta de Nox también es externa)
    const own = ownAddresses(this.db(), owner);
    const allow = new Set(whitelist);
    let sum = 0n;
    for (const t of await this.trades(mint)) if (t.side === "buy" && !own.has(t.user) && !allow.has(t.user)) sum += BigInt(t.lamports);
    return sum;
  }
  private firing = new Set<string>();

  /** Fila por id, sin comprobar el dueño: solo para el motor (el id ya viene de una fila o de `mine`). */
  private row(id: string) {
    // owner: uso interno del motor; las rutas pasan antes por mine()
    return this.db().prepare("SELECT * FROM launch WHERE id = ?").get(id) as Row | undefined;
  }
  /** El lanzamiento del usuario, o 404 (igual si no existe que si es de otra cuenta). */
  private mine(userId: string, id: string) {
    const r = this.db().prepare("SELECT * FROM launch WHERE id = ? AND user_id = ?").get(id, userId) as Row | undefined;
    if (!r) throw notFound("Lanzamiento no encontrado.");
    return r;
  }
  /** Una wallet del plan: tiene que ser del dueño del lanzamiento y no estar archivada. */
  private wallet(owner: string, id: string) {
    const w = this.db().prepare("SELECT id, label, address, kind, archived FROM wallet WHERE id = ? AND user_id = ?").get(id, owner) as { id: string; label: string; address: string; kind: string; archived: number } | undefined;
    // ajena o inexistente: 404 genérico; propia pero archivada: 400 con el motivo
    if (!w) throw notFound("Wallet no encontrada.");
    if (w.archived) throw Object.assign(new Error(`${w.label} está archivada.`), { statusCode: 400 });
    return w;
  }

  view(userId: string, id: string) {
    this.mine(userId, id);
    return this.show(id);
  }

  private show(id: string) {
    const r = this.row(id);
    if (!r) throw notFound("Lanzamiento no encontrado.");
    const cfg = JSON.parse(r.config) as Stored;
    // Momento real de cada envío (tabla tx, por su idempotency key), en ms desde que la creación entró en un bloque
    // (si no se llegó a ver ese momento, desde su confirmación)
    // owner: clave derivada del id del lanzamiento (ya comprobado)
    const confirmed = this.db().prepare("SELECT updated_at FROM tx WHERE idempotency_key = ? AND status = 'CONFIRMED'").get(`launch:${id}:create`) as { updated_at: number } | undefined;
    const landedAt = Number(kvGet(this.db(), `launch-landed:${id}`) ?? 0);
    // el mismo T+0 que usó el motor para las esperas del snipe y las horas de venta
    const created = confirmed ? { updated_at: landedAt > 0 ? landedAt : confirmed.updated_at } : undefined;
    const buys = (
      this.db()
        // owner: wallet del dueño; la tx por su clave, derivada del id del lanzamiento
        .prepare("SELECT b.ord, b.role, b.wallet_id AS walletId, w.label, b.lamports, b.status, b.tokens, b.signature, b.reason, t.created_at AS sentAt, t.status AS txStatus, t.updated_at AS txUpdatedAt FROM launch_buy b LEFT JOIN wallet w ON w.id = b.wallet_id AND w.user_id = ? LEFT JOIN tx t ON t.idempotency_key = 'launch:' || b.launch_id || ':buy:' || b.wallet_id WHERE b.launch_id = ? ORDER BY b.ord")
        .all(r.user_id, id) as { ord: number; role: string; walletId: string; label: string | null; lamports: number; status: string; tokens: string | null; signature: string | null; reason: string | null; sentAt: number | null; txStatus: string | null; txUpdatedAt: number | null }[]
    ).map(({ sentAt, txStatus, txUpdatedAt, ...b }) => ({
      ...b,
      delayMs: cfg.mode === "pro" && b.role !== "bundle" ? (cfg.holders.find((h) => h.walletId === b.walletId)?.delayMs ?? 0) : 0,
      // Envío y confirmación reales, en ms desde que la creación entró en un bloque; `sentAt` (epoch) para la cuenta en vivo
      sentAt: b.status === "PENDING" && txStatus === "SENT" ? sentAt : null,
      sentAfterMs: created && sentAt !== null ? Math.max(0, sentAt - created.updated_at) : null,
      confirmedAfterMs: created && txStatus === "CONFIRMED" && txUpdatedAt !== null ? Math.max(0, txUpdatedAt - created.updated_at) : null,
    }));
    const scheduled = r.scheduled_at !== null && (r.schedule_state === "WAITING" || r.schedule_state === "PAUSED" || r.schedule_state === "FAILED") && r.status === "PREPARED";
    const bundleResult = JSON.parse(kvGet(this.db(), `launch-bundle:${id}`) ?? "null") as { transport: "simulated" | "block-engine"; bundleId: string | null; status: string; message?: string } | null;
    const sells = this.sellsOf(id, r.user_id);
    // reparto de comisiones: los destinatarios y su estado (`fee-share.ts`)
    const feeShare = cfg.feeMode === "shared" ? { shares: cfg.feeShares ?? [], state: this.feeShares?.state(id) ?? null } : null;
    return { id: r.id, status: r.status, feeMode: cfg.feeMode, feeShare, pausedFrom: r.paused_from, mint: r.mint, createSignature: r.create_sig, error: r.error, name: cfg.name, symbol: cfg.symbol, uri: cfg.uri, mode: cfg.mode, preflight: cfg.preflight ?? null, buys, sells, landedAt: created?.updated_at ?? null, bundleResult, updatedAt: r.updated_at, schedule: scheduled ? { at: r.scheduled_at!, state: r.schedule_state!, error: r.schedule_error, cancellableUntil: r.scheduled_at! - SCHEDULE_CANCEL_CUTOFF_MS } : null };
  }

  /** Lanzamientos ya creados en cadena (para abrir su Live Workspace). */
  list(userId: string, limit = 50) {
    const rows = this.db().prepare("SELECT id, status, mint, config, created_at, updated_at FROM launch WHERE user_id = ? AND status IN ('DONE','BUYING','CREATED','PAUSED') ORDER BY created_at DESC LIMIT ?").all(userId, limit) as { id: string; status: string; mint: string; config: string; created_at: number }[];
    return rows.map((r) => {
      const c = JSON.parse(r.config) as Stored;
      return { id: r.id, status: r.status, mint: r.mint, name: c.name, symbol: c.symbol, mode: c.mode, createdAt: r.created_at };
    });
  }

  /** /launches: todos los lanzamientos (estado, progreso de compras y error); los archivados, aparte. */
  listAll(userId: string, archived = false) {
    const rows = this.db().prepare("SELECT * FROM launch WHERE user_id = ? AND archived = ? AND (status != 'PREPARED' OR schedule_state IN ('WAITING','PAUSED','FAILED')) ORDER BY COALESCE(scheduled_at, created_at) DESC LIMIT 500").all(userId, archived ? 1 : 0) as Row[];
    const buys = this.db().prepare("SELECT status, COUNT(*) AS n FROM launch_buy WHERE launch_id = ? GROUP BY status");
    return rows.map((r) => {
      const c = JSON.parse(r.config) as Stored;
      const counts = Object.fromEntries((buys.all(r.id) as { status: string; n: number }[]).map((b) => [b.status, b.n]));
      const sched = r.status === "PREPARED" && r.scheduled_at ? r.schedule_state : null;
      return { id: r.id, status: sched === "WAITING" ? "SCHEDULED" : sched === "PAUSED" ? "PAUSED" : sched === "FAILED" ? "FAILED" : r.status, pausedFrom: r.paused_from, mint: r.mint, name: c.name, symbol: c.symbol, mode: c.mode, devBuyLamports: c.devBuyLamports, holders: c.holders.length, buys: { ok: counts.OK ?? 0, failed: counts.FAILED ?? 0, skipped: counts.SKIPPED ?? 0, pending: counts.PENDING ?? 0 }, createSignature: r.create_sig, error: sched === "FAILED" ? r.schedule_error : r.error, createdAt: r.created_at, updatedAt: r.updated_at, scheduledAt: r.scheduled_at, scheduleState: sched };
    });
  }

  archive(userId: string, id: string, archived: boolean) {
    const r = this.mine(userId, id);
    if (["CREATING", "CREATED", "BUYING"].includes(r.status)) throw Object.assign(new Error("No se puede archivar un lanzamiento en curso."), { statusCode: 409 });
    this.db().prepare("UPDATE launch SET archived = ? WHERE id = ? AND user_id = ?").run(archived ? 1 : 0, id, userId);
    return { ok: true };
  }

  async uploadMedia(bytes: Buffer, contentType: string) {
    const img = ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(contentType);
    const vid = ["video/mp4", "video/webm"].includes(contentType);
    if (!img && !vid) throw Object.assign(new Error("Formato no admitido. Usa JPG, PNG, GIF, WebP, MP4 o WebM."), { statusCode: 400 });
    if (img && bytes.length > 2 * 1024 * 1024) throw Object.assign(new Error("La imagen supera 2 MB."), { statusCode: 400 });
    if (vid && bytes.length > 10 * 1024 * 1024) throw Object.assign(new Error("El vídeo supera 10 MB."), { statusCode: 400 });
    return this.store.putMedia(bytes, contentType);
  }

  /**
   * Crea la tabla de direcciones de lanzamiento pagada por una wallet del administrador (paso explícito). La tabla
   * solo guarda cuentas fijas del programa y es de lectura para todos: es infraestructura global (solo el admin la
   * crea, la desactiva y la cierra; las rutas lo exigen).
   */
  /** `stillAdmin`: se mira antes de cada emisión (y reenvío): si le quitan el rol mientras espera, no sale nada. */
  async ensureAlt(userId: string, payerWalletId: string, stillAdmin: () => boolean) {
    const gen = generation(userId);
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const w = this.wallet(userId, payerWalletId);
    const r = await this.chain.get().launchAlt.ensure(userId, w.address, gen, stillAdmin);
    if (r.created) logActivity(this.db(), userId, "launch.alt", `Tabla de direcciones de lanzamiento creada (${r.address}), pagada por ${w.label}`);
    return r;
  }

  // ── Cerrar la tabla de direcciones para recuperar su rent (F2 · restos Should) ─────────────────────────
  // Solo tiene sentido cuando ya no se va a lanzar más: el siguiente lanzamiento la vuelve a crear y paga el rent
  // otra vez. Se bloquea mientras haya un lanzamiento en curso, en pausa o programado.
  private altBlocker() {
    // owner: la tabla es global: cualquier lanzamiento en curso de cualquier cuenta impide cerrarla
    const busy = this.db().prepare("SELECT COUNT(*) AS n FROM launch WHERE status IN ('CREATING','CREATED','BUYING','PAUSED') OR (status = 'PREPARED' AND schedule_state IN ('WAITING','PAUSED'))").get() as { n: number };
    return busy.n ? "Hay un lanzamiento en curso, en pausa o programado: espera a que termine o cancélalo." : null;
  }
  private ownByAddress(userId: string, address: string | null) {
    return address ? ((this.db().prepare("SELECT id, label, address FROM wallet WHERE address = ? AND user_id = ? AND archived = 0").get(address, userId) as { id: string; label: string; address: string } | undefined) ?? null) : null;
  }

  async altInfo(userId: string) {
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const st = await this.chain.get().launchAlt.closing();
    const conv = <T extends { authority: string | null; lamports: bigint }>(x: T | null) => (x ? { ...x, lamports: x.lamports.toString(), authorityWallet: this.ownByAddress(userId, x.authority) } : null);
    return { current: conv(st.current), closing: conv(st.closing), blocker: this.altBlocker() };
  }

  async deactivateAlt(userId: string, stillAdmin: () => boolean) {
    const gen = generation(userId);
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const b = this.altBlocker();
    if (b) throw Object.assign(new Error(b), { statusCode: 409 });
    const info = await this.altInfo(userId);
    if (info.current && !info.current.authorityWallet) throw Object.assign(new Error("La autoridad de la tabla no es una wallet de la bóveda (o está archivada)."), { statusCode: 409 });
    const res = await this.chain.get().launchAlt.deactivate(userId, gen, stillAdmin);
    if (res.status !== "confirmed") throw Object.assign(new Error(res.status === "pending" ? "La desactivación está pendiente de confirmar; vuelve a mirar en unos segundos." : `No se pudo desactivar: ${"message" in res ? res.message : res.status}`), { statusCode: 409 });
    logActivity(this.db(), userId, "launch.alt.deactivate", `Tabla de direcciones ${info.current!.address} desactivada (se podrá cerrar en ~512 slots)`);
    return this.altInfo(userId);
  }

  async closeAlt(userId: string, recipientId: string, stillAdmin: () => boolean) {
    const gen = generation(userId);
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const to = this.wallet(userId, recipientId);
    const info = await this.altInfo(userId);
    if (info.closing && !info.closing.authorityWallet) throw Object.assign(new Error("La autoridad de la tabla no es una wallet de la bóveda (o está archivada)."), { statusCode: 409 });
    const res = await this.chain.get().launchAlt.close(userId, to.address, gen, stillAdmin);
    if (res.status !== "confirmed") throw Object.assign(new Error(res.status === "pending" ? "El cierre está pendiente de confirmar; vuelve a mirar en unos segundos." : `No se pudo cerrar: ${"message" in res ? res.message : res.status}`), { statusCode: 409 });
    logActivity(this.db(), userId, "launch.alt.close", `Tabla de direcciones ${info.closing!.address} cerrada: ${(Number(info.closing!.lamports) / 1e9).toFixed(6)} SOL de rent a ${to.label}`);
    return { ...(await this.altInfo(userId)), recovered: info.closing!.lamports, to: to.label };
  }

  quote(devBuyLamports: bigint, buys: bigint[]) {
    return this.chain.get().adapter.quoteLaunch({ devBuyLamports, buys });
  }

  /**
   * Gráfico del plan (Parámetros y Revisar): el market cap que dejaría el plan sobre una curva nueva, sin otros
   * compradores. El dev buy va en T+0 (`id: "dev"`); compras y ventas por tiempo, por orden de `at` (a igual hora,
   * en el orden recibido); una venta por market cap sale tras el primer evento que deja la curva en su valor o por
   * encima, y si nunca llega queda en `skipped`. Una venta vende el `pct` de lo que esa compra dejó en la wallet.
   */
  async simulate(devBuyLamports: bigint, events: SimEvent[]) {
    const sim = await this.chain.get().adapter.launchSim();
    const start = sim.marketCapLamports();
    const held = new Map<string, bigint>();
    const points: { id: string; kind: "buy" | "sell"; at: number; lamports: string; tokens: string; mcLamports: string }[] = [];
    const skipped: { id: string; reason: "not_reached" | "nothing_to_sell" | "unknown_buy" }[] = [];
    const sell = (e: Extract<SimEvent, { kind: "sell" }>, at: number) => {
      if (!held.has(e.of)) return skipped.push({ id: e.id, reason: "unknown_buy" });
      const have = held.get(e.of)!;
      const tokens = (have * BigInt(Math.round(e.pct * 100))) / 10_000n;
      if (tokens <= 0n) return skipped.push({ id: e.id, reason: "nothing_to_sell" });
      const out = sim.sell(tokens);
      held.set(e.of, have - tokens);
      points.push({ id: e.id, kind: "sell", at, lamports: out.toString(), tokens: tokens.toString(), mcLamports: sim.marketCapLamports().toString() });
    };
    const buy = (id: string, lamports: bigint, at: number) => {
      const tokens = sim.buy(lamports);
      held.set(id, (held.get(id) ?? 0n) + tokens);
      points.push({ id, kind: "buy", at, lamports: lamports.toString(), tokens: tokens.toString(), mcLamports: sim.marketCapLamports().toString() });
    };
    // ventas por market cap pendientes: tras cada evento se miran todas, en el orden recibido
    let byMc = events.filter((e): e is Extract<SimEvent, { kind: "sell" }> => e.kind === "sell" && e.at === undefined);
    const checkMc = (at: number) => {
      for (let fired = true; fired; ) {
        fired = false;
        for (const e of byMc) {
          if (sim.marketCapLamports() >= BigInt(e.mcLamports!)) {
            byMc = byMc.filter((x) => x !== e);
            sell(e, at);
            fired = true;
            break;
          }
        }
      }
    };
    if (devBuyLamports > 0n) buy("dev", devBuyLamports, 0);
    checkMc(0);
    const timed = events.map((e, i) => ({ e, i })).filter(({ e }) => e.at !== undefined).sort((a, b) => a.e.at! - b.e.at! || a.i - b.i);
    for (const { e } of timed) {
      if (e.kind === "buy") buy(e.id, BigInt(e.lamports), e.at);
      else sell(e, e.at!);
      checkMc(e.at!);
    }
    for (const e of byMc) skipped.push({ id: e.id, reason: "not_reached" });
    return { start: { mcLamports: start.toString() }, points, skipped, final: { mcLamports: sim.marketCapLamports().toString(), graduationPct: sim.graduationPct() } };
  }

  /** REQ-LAUNCH-017: dry-run honesto. Simula create + dev buy; las compras de holders se comprueban (aún no hay curva que simular). */
  /** `guard`: se mira justo antes de guardar el resultado (sin esperas en medio); si ya no se cumple, no se toca la fila (409 STALE). */
  async preflight(userId: string, input: unknown, guard?: () => boolean) {
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const cfg = LaunchConfig.parse(input);
    this.claim(userId, cfg.draftId);
    const existing = this.row(cfg.draftId);
    // Ya lanzado o en curso: el dry-run no vuelve a preparar nada
    if (existing && !["PREPARED", "FAILED"].includes(existing.status)) return this.view(userId, cfg.draftId);
    const chain = this.chain.get();
    if (cfg.feeMode === "shared") {
      const recipients = toFeeShares(cfg.feeShares).map((s) => chain.adapter.feeRecipientAddress(s.recipient));
      if (new Set(recipients).size !== recipients.length) throw Object.assign(new Error("Dos destinatarios tienen la misma dirección de cobro."), { statusCode: 400 });
      for (const x of cfg.feeShares) {
        if (x.kind === "github" && x.login && (await this.feeShares!.github(x.login)).id !== x.value)
          throw Object.assign(new Error("El id de GitHub ha cambiado. Comprueba otra vez el destinatario."), { statusCode: 409 });
      }
    }
    const dev = this.wallet(userId, cfg.devWalletId);
    const bundle = (cfg.bundle ?? []).map((h) => ({ ...h, w: this.wallet(userId, h.walletId) }));
    const holders = buysAfterCreate(cfg.mode) ? cfg.holders.map((h) => ({ ...h, w: this.wallet(userId, h.walletId) })) : [];
    for (const h of [...bundle, ...holders]) if (h.w.kind !== "wallet") throw Object.assign(new Error(`${h.w.label} no es una wallet operativa.`), { statusCode: 400 });

    // Mint: se genera una sola vez por borrador y se sella antes de enviar nada (REQ-LAUNCH-006). Un mint vanity
    // ligado al borrador (vanity.ts) manda mientras la creación no se haya enviado nunca.
    const mint = await this.mintFor(userId, cfg.draftId);
    // URI pública de la imagen ya subida: local en pruebas, pasarela + CID en mainnet
    const image = this.store.mediaUri(cfg.imageCid);
    const spenders = [
      ...bundle.map((h, i) => ({ ...h, role: "bundle" as const, tip: i === bundle.length - 1 })),
      ...holders.map((h) => ({ ...h, role: "snipe" as const, tip: true })),
    ];
    // Metadatos, tabla de direcciones y saldos no dependen entre sí: a la vez (antes, uno tras otro). Cada etapa
    // queda medida en el log para saber qué pesa en mainnet.
    const t0 = Date.now();
    const ms: Record<string, number> = {};
    const timed = <T>(k: string, p: Promise<T>) => p.finally(() => (ms[k] = Date.now() - t0));
    const [meta, alt, bal] = await Promise.all([
      timed("metadatos", this.store.putJson({ name: cfg.name, symbol: cfg.symbol, description: cfg.description, image, showName: true, createdOn: "nebula", twitter: cfg.links.x || undefined, telegram: cfg.links.telegram || undefined, website: cfg.links.web || undefined })),
      timed("tabla", chain.launchAlt.status()),
      spenders.length ? timed("saldos", chain.reader.balances(spenders.map((h) => h.w.address))) : Promise.resolve(null),
    ]);
    assertUriForProfile(this.profile, meta.uri);

    const checks: Check[] = [];
    // create_v2 + dev buy con una URI normal no cabe en 1.232 bytes sin la tabla de direcciones
    if (!alt.ready) {
      // la tabla es global: solo el administrador la crea
      // owner: rol de la cuenta
      const admin = (this.db().prepare("SELECT role FROM app_user WHERE id = ?").get(userId) as { role: string } | undefined)?.role === "admin";
      checks.push(
        admin
          ? { label: "Tabla de direcciones propia (una sola vez)", kind: "setup", ok: false, action: "create-alt", reason: `Falta crearla. Cuesta ~${(Number(alt.rentLamports) / 1e9).toFixed(4)} SOL de rent y la paga la wallet dev; se recupera cerrándola en Ajustes cuando ya no vayas a lanzar más.` }
          : { label: "Tabla de direcciones (una sola vez)", kind: "setup", ok: false, reason: "Falta la tabla de direcciones de lanzamiento. La crea el administrador una sola vez y sirve para todas las cuentas: avísale." },
      );
    }
    const tx = await timed("armar", chain.adapter.buildCreateTx({ name: cfg.name, symbol: cfg.symbol, uri: meta.uri, creator: dev.address, mint, devBuyLamports: BigInt(cfg.devBuyLamports), slippagePct: cfg.slippagePct, mayhem: cfg.mayhem, holderReward: cfg.feeMode === "holders" }));
    const transport = bundleTransport(this.chain.jito(userId), chain.kind === "mock" ? "mock" : "rpc");
    // Con compras en el bundle la propina única va en la última de esas compras, no en la creación.
    const sim = alt.ready ? await timed("simular", chain.sender.send(tx, { idempotencyKey: `launch:${cfg.draftId}:preflight:${Date.now()}`, owner: userId, gen: generation(userId), simulateOnly: true, watch: dev.address, ...(bundle.length ? { tipLamports: 0n } : {}) })) : { status: "failed" as const, code: "SIMULATION_FAILED" as const, message: "Se simulará cuando exista la tabla de direcciones." };
    const wantTip = this.chain.tipFor("create", userId);
    const tipNote = bundle.length
      ? undefined
      : wantTip === 0n || sim.status !== "simulated"
        ? undefined
        : (sim.tipLamports ?? 0n) > 0n
          ? `Lleva la propina de Jito (${(Number(sim.tipLamports) / 1e9).toLocaleString("es-ES", { maximumFractionDigits: 9 })} SOL) y sale también por el Block Engine.`
          : "La propina de Jito no cabe en esta transacción (1.232 bytes): la creación sale sin propina y solo por el RPC. Las compras sí la llevan.";
    checks.push(
      sim.status === "simulated"
        ? { label: "Crear token + dev buy (una sola transacción)", kind: "simulated", ok: true, units: sim.unitsConsumed, ...(tipNote ? { note: tipNote } : {}) }
        : { label: "Crear token + dev buy (una sola transacción)", kind: "simulated", ok: false, reason: sim.status === "failed" || sim.status === "pending" ? sim.message : "La simulación no devolvió resultado" },
    );
    if (bundle.length) {
      const blocked = transport === "unavailable";
      checks.push({
        label: `Bundle de lanzamiento (${bundle.length} compras + creación)`,
        kind: "checked",
        ok: !blocked,
        ...(blocked
          ? { reason: this.chain.jito(userId).enabled ? "Este perfil no llama al Block Engine. Un envío por el RPC no sería un bundle atómico, así que no se envía nada." : "El bundle necesita Jito activado en Ajustes, con propina de al menos 1.000 lamports. Sin Block Engine no hay envío atómico y no se lanza por el RPC como si lo fuera." }
          : { note: `${transport === "mock" ? "Se aplica atómico en el simulador local. No se llama a sendBundle y no hay bundle_id." : "sendBundle al Block Engine. El bundle_id solo significa que lo recibió; el aterrizaje se comprueba en la cadena."} Propina del bundle: ${(Number(this.chain.bundleTip(userId)) / 1e9).toLocaleString("es-ES", { maximumFractionDigits: 9 })} SOL (la paga la última compra del bundle, solo si aterriza).` }),
      });
    }
    if (spenders.length && bal) {
      const fee = txFee(1, 400_000, this.priority(userId));
      const tip = this.chain.tipFor("buy", userId);
      const bTip = this.chain.bundleTip(userId);
      for (const h of spenders) {
        // la última del bundle paga la propina del bundle; cada snipe, la general
        const hisTip = h.role === "bundle" ? bTip : tip;
        const paysTip = h.tip && hisTip > 0n;
        // una venta programada es otra transacción de esa wallet: su fee y su propina tienen que quedar en saldo
        const sellsToo = (cfg.sells ?? []).some((x) => x.walletId === h.walletId);
        const need = BigInt(h.lamports) + fee + (paysTip ? hisTip : 0n) + ATA_BUFFER + (sellsToo ? fee + this.chain.tipFor("sell", userId) : 0n);
        const have = bal.get(h.w.address) ?? 0n;
        const name = h.role === "bundle" ? "Bundle" : "Snipe";
        checks.push(have >= need ? { label: `${name} · ${h.w.label}`, kind: "checked", ok: true } : { label: `${name} · ${h.w.label}`, kind: "checked", ok: false, reason: `Saldo insuficiente: tiene ${(Number(have) / 1e9).toFixed(4)} SOL y necesita ${(Number(need) / 1e9).toFixed(4)} (compra + fees${paysTip ? " + propina Jito" : ""} + cuenta de token)` });
      }
    }
    // La venta programada de la dev es otra transacción suya: tras la creación tiene que quedarle su fee (y propina)
    const devSells = (cfg.sells ?? []).some((x) => x.walletId === cfg.devWalletId);
    if (devSells && sim.status === "simulated" && sim.postLamports !== undefined && sim.postLamports > 0n) {
      const need = txFee(1, 400_000, this.priority(userId)) + this.chain.tipFor("sell", userId);
      checks.push(sim.postLamports >= need ? { label: `Dev · ${dev.label} · venta programada`, kind: "checked", ok: true } : { label: `Dev · ${dev.label} · venta programada`, kind: "checked", ok: false, reason: `Saldo insuficiente: tras crear el token le quedarían ${(Number(sim.postLamports) / 1e9).toFixed(6)} SOL y la venta programada necesita ${(Number(need) / 1e9).toFixed(6)} (fee${this.chain.tipFor("sell", userId) > 0n ? " + propina Jito" : ""}).` });
    }
    // Reparto de comisiones: lo fija la dev al terminar las compras, pagando el rent de la configuración y de las
    // cuentas de GitHub nuevas más sus fees (tras la venta programada de la dev, si la hay)
    if (cfg.feeMode === "shared") {
      const cost = await chain.adapter.feeShareCost({ shares: toFeeShares(cfg.feeShares) });
      const need = cost.rentLamports + txFee(1, 200_000, this.priority(userId)) * BigInt(cost.txs) + (devSells ? txFee(1, 400_000, this.priority(userId)) + this.chain.tipFor("sell", userId) : 0n);
      const label = `Reparto de comisiones (${cfg.feeShares.length} destinatario${cfg.feeShares.length === 1 ? "" : "s"})`;
      const sol = (v: bigint) => (Number(v) / 1e9).toLocaleString("es-ES", { maximumFractionDigits: 6 });
      const note = `Lo fija la wallet dev al terminar las compras: ${cost.txs} transacciones y ~${sol(cost.rentLamports)} SOL de rent (configuración${cost.txs > 2 ? " y cuentas de GitHub nuevas" : ""}). Hasta entonces las comisiones son de la dev. Queda fijo para siempre.`;
      if (sim.status !== "simulated" || sim.postLamports === undefined) checks.push({ label, kind: "checked", ok: true, note });
      else checks.push(sim.postLamports >= need ? { label, kind: "checked", ok: true, note } : { label, kind: "checked", ok: false, reason: `Saldo insuficiente en la dev: tras crear el token le quedarían ${sol(sim.postLamports)} SOL y el reparto necesita ${sol(need)}${devSells ? " (con su venta programada)" : ""}.` });
    }
    if (cfg.sells?.length) {
      const times = cfg.sells.flatMap((x) => (x.afterMs !== undefined ? [x.afterMs] : []));
      const mcs = cfg.sells.flatMap((x) => (x.mcUsd !== undefined ? [x.mcUsd] : []));
      const ms = (v: number) => `${v.toLocaleString("es-ES")} ms`;
      const usd = (v: number) => `$${v.toLocaleString("es-ES", { maximumFractionDigits: 0 })}`;
      const parts = [
        times.length ? `${times.length} por tiempo (de T+${ms(Math.min(...times))} a T+${ms(Math.max(...times))})` : "",
        mcs.length ? `${mcs.length} por market cap (de ${usd(Math.min(...mcs))} a ${usd(Math.max(...mcs))}, armadas hasta 24 h)` : "",
      ].filter(Boolean);
      checks.push({ label: `Ventas programadas (${cfg.sells.length})`, kind: "checked", ok: true, note: `${parts.join(" y ")}. Salen solas con el slippage de venta de Ajustes; se omiten si el lanzamiento se pausa o la bóveda se bloquea, y se pueden cancelar desde el Live.` });
    }
    const ok = checks.every((c) => c.ok);
    // el log del servidor es de todas las cuentas: el id del borrador, no el símbolo del token
    this.log(`Comprobación del lanzamiento ${cfg.draftId} en ${Date.now() - t0} ms (ms desde el inicio: ${Object.entries(ms).map(([k, v]) => `${k} ${v}`).join(", ")})`);
    const stored: Stored = { ...cfg, uri: meta.uri, preflight: { ok, checks, at: Date.now() } };
    if (guard && !guard()) throw Object.assign(new Error("El lanzamiento cambió mientras se comprobaba."), { statusCode: 409, code: "STALE" });
    const now = Date.now();
    this.db()
      .prepare(
        `INSERT INTO launch(id, status, config, preflight_fp, mint, created_at, updated_at, user_id) VALUES(?, 'PREPARED', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = 'PREPARED', config = excluded.config, preflight_fp = excluded.preflight_fp, error = NULL, updated_at = excluded.updated_at,
           mint = CASE WHEN launch.status = 'PREPARED' AND launch.create_sig IS NULL THEN excluded.mint ELSE launch.mint END,
           scheduled_at = CASE WHEN launch.preflight_fp IS excluded.preflight_fp THEN launch.scheduled_at ELSE NULL END,
           schedule_state = CASE WHEN launch.preflight_fp IS excluded.preflight_fp THEN launch.schedule_state ELSE NULL END
         WHERE launch.status IN ('PREPARED', 'FAILED') AND launch.user_id = excluded.user_id`,
      )
      .run(cfg.draftId, JSON.stringify(stored), ok ? fp(cfg, mint, this.chain.tipFor("create", userId), this.chain.bundleTip(userId)) : null, mint, now, now, userId);
    // 0 filas: o es de otra cuenta (`view` da 404, sin nada suyo) o ya no está PREPARED/FAILED (se lanzó entre tanto)
    return this.view(userId, cfg.draftId);
  }

  /** REQ-LAUNCH-016: pulsar «Lanzar» dos veces nunca produce dos tokens. */
  /** Como mucho un lanzamiento en curso (creando o comprando) por cuenta (`LAUNCHES_PER_USER`). */
  private assertLaunchSlot(userId: string, id: string) {
    if (this.db().prepare("SELECT 1 FROM launch WHERE user_id = ? AND id <> ? AND status IN ('CREATING','CREATED','BUYING') LIMIT 1").get(userId, id)) {
      throw Object.assign(new Error("Ya tienes un lanzamiento en curso: espera a que termine sus compras para lanzar otro."), { statusCode: 429, code: "LIMIT" });
    }
  }

  async execute(userId: string, id: string, gen = generation(userId)) {
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const r = this.mine(userId, id);
    if (r.status !== "PREPARED") return this.show(id);
    assertActive(this.db(), userId, gen);
    const cfg = JSON.parse(r.config) as Stored;
    if (!cfg.preflight?.ok || r.preflight_fp !== fp(LaunchConfig.parse(cfg), r.mint, this.chain.tipFor("create", r.user_id), this.chain.bundleTip(r.user_id))) throw Object.assign(new Error("El dry-run no está en verde para esta configuración (o cambió la propina de Jito). Vuelve a simular."), { statusCode: 409 });
    assertUriForProfile(this.profile, cfg.uri);
    const db = this.db();
    const bundle = cfg.bundle ?? [];
    const snipes = buysAfterCreate(cfg.mode) ? cfg.holders : [];
    db.transaction(() => {
      // la fila sigue PREPARED y con la misma comprobación: si algo la cambió entre tanto, no se lanza
      if (!db.prepare("SELECT 1 FROM launch WHERE id = ? AND user_id = ? AND status = 'PREPARED' AND preflight_fp IS ?").get(id, userId, r.preflight_fp)) {
        throw Object.assign(new Error("El lanzamiento cambió mientras se comprobaba. Vuelve a Revisar."), { statusCode: 409 });
      }
      // Multiusuario: el cupo del RPC y de Jito es de todos; como mucho un lanzamiento en curso por cuenta
      this.assertLaunchSlot(userId, id);
      // la cuenta sigue activa con la generación de cuando se autorizó «Lanzar»
      assertActive(db, userId, gen);
      db.prepare("DELETE FROM launch_buy WHERE launch_id = ?").run(id);
      const ins = db.prepare("INSERT INTO launch_buy(launch_id, ord, wallet_id, lamports, status, role) VALUES(?, ?, ?, ?, 'PENDING', ?)");
      bundle.forEach((h, i) => ins.run(id, i, h.walletId, Number(h.lamports), "bundle"));
      snipes.forEach((h, i) => ins.run(id, bundle.length + i, h.walletId, Number(h.lamports), "snipe"));
      // Ventas programadas: sin hora hasta que la creación entre en un bloque
      db.prepare("DELETE FROM launch_sell WHERE launch_id = ?").run(id);
      const insSell = db.prepare("INSERT INTO launch_sell(launch_id, wallet_id, after_ms, mc_usd, pct, status, updated_at) VALUES(?, ?, ?, ?, ?, 'PENDING', ?)");
      for (const x of cfg.sells ?? []) insSell.run(id, x.walletId, x.afterMs ?? 0, x.mcUsd ?? null, x.pct, Date.now());
      // lanzar a mano un programado lo da por disparado (no vuelve a lanzarse a su hora)
      db.prepare("UPDATE launch SET status = 'CREATING', schedule_state = CASE WHEN schedule_state IS NULL THEN NULL ELSE 'FIRED' END, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'PREPARED'").run(Date.now(), id, userId);
    })();
    try {
      this.prewatch?.(r.mint);
    } catch {}
    logActivity(db, userId, "launch.start", `Lanzamiento de $${cfg.symbol} (${buysAfterCreate(cfg.mode) ? `${MODE_LABEL[cfg.mode]}, ${bundle.length} en el bundle, ${snipes.length} en snipe` : "Manual"}) · mint ${r.mint}`);
    void this.run(id, gen);
    return this.show(id);
  }

  async resume(userId: string, id: string) {
    assertUnambiguousPauses(this.db(), userId, [id]);
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const r = this.mine(userId, id);
    // Programado en pausa: si su hora aún no ha llegado vuelve a esperar; si ya pasó, confirmar = lanzar ahora
    if (r.status === "PREPARED" && r.schedule_state === "PAUSED") {
      const gen = generation(userId);
      assertActive(this.db(), userId, gen);
      if ((r.scheduled_at ?? 0) > this.clock()) {
        clearPaused(this.db(), userId, [id], "lanzamiento");
        this.db().prepare("UPDATE launch SET schedule_state = 'WAITING', schedule_error = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND schedule_state = 'PAUSED'").run(this.clock(), id, userId);
        return this.view(userId, id);
      }
      // ya vencido: confirmar = lanzar ahora, así que antes se mira el cupo (si no cabe, sigue en pausa y 429)
      this.assertLaunchSlot(userId, id);
      clearPaused(this.db(), userId, [id], "lanzamiento");
      await this.fire({ id, state: "PAUSED", at: r.scheduled_at, fp: r.preflight_fp, gen });
      return this.view(userId, id);
    }
    if (r.status !== "PAUSED") return this.show(id);
    const gen = generation(userId);
    assertActive(this.db(), userId, gen);
    const db = this.db();
    const resumed = db.transaction(() => {
      // reanudar también cuenta para «un lanzamiento en curso por cuenta»
      this.assertLaunchSlot(userId, id);
      return db.prepare("UPDATE launch SET status = ?, paused_from = NULL, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'PAUSED'").run(r.paused_from ?? "CREATING", Date.now(), id, userId).changes;
    })();
    if (resumed) void this.run(id, gen);
    return this.show(id);
  }

  async waitIdle(id: string, timeoutMs = 120_000) {
    const t = Date.now();
    while ((this.running.has(id) || ["CREATING", "CREATED", "BUYING"].includes(this.row(id)?.status ?? "")) && Date.now() - t < timeoutMs) await new Promise((r) => setTimeout(r, 50));
    await this.reports?.waitPending(`launch:${id}:`, Math.min(5_000, Math.max(200, timeoutMs - (Date.now() - t))));
    return this.show(id);
  }

  private set(id: string, status: Status, extra: Partial<Pick<Row, "create_sig" | "error">> = {}) {
    // owner: transición interna del motor, por id. La firma de la creación se guarda siempre; el estado, no si
    // alguien lo pausó mientras esperábamos (bloqueo, cuenta desactivada): al reanudar se rehace con las mismas keys
    if (extra.create_sig) this.db().prepare("UPDATE launch SET create_sig = COALESCE(?, create_sig), updated_at = ? WHERE id = ?").run(extra.create_sig, Date.now(), id); // owner: ídem
    // owner: ídem
    const r = this.db().prepare("UPDATE launch SET status = ?, error = ?, updated_at = ? WHERE id = ? AND status <> 'PAUSED'").run(status, extra.error ?? null, Date.now(), id);
    if (r.changes && status === "FAILED") this.failSells(id);
  }

  private pause(id: string, from: Status) {
    // owner: transición interna del motor, por id
    const r = this.db().prepare("UPDATE launch SET status = 'PAUSED', paused_from = ?, updated_at = ? WHERE id = ? AND status IN ('CREATING','CREATED','BUYING')").run(from, Date.now(), id);
    if (!r.changes) return;
    // Pausar nunca vende: las ventas programadas que quedaban se omiten (no vuelven al reanudar)
    const dropped = this.dropSells("El lanzamiento se pausó. Pausar nunca vende: esta venta no se ejecuta sola.", id);
    const owner = this.row(id)!.user_id;
    if (dropped) logActivity(this.db(), owner, "launch.sell", `${dropped} venta${dropped === 1 ? "" : "s"} programada${dropped === 1 ? "" : "s"} omitida${dropped === 1 ? "" : "s"} al pausarse el lanzamiento`);
    const v = this.show(id);
    addPaused(this.db(), owner, { id, kind: "lanzamiento", label: `Lanzamiento de $${v.symbol}` });
  }

  // ── REQ-LAUNCH-015: lanzamiento programado ─────────────────────────
  /** Programa un lanzamiento con el dry-run en verde. Persiste en SQLite: sobrevive a un reinicio. */
  schedule(userId: string, id: string, at: number) {
    if (!this.vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    const r = this.mine(userId, id);
    if (r.status !== "PREPARED") throw Object.assign(new Error("Este lanzamiento ya no se puede programar."), { statusCode: 409 });
    const cfg = JSON.parse(r.config) as Stored;
    if (!cfg.preflight?.ok || r.preflight_fp !== fp(LaunchConfig.parse(cfg), r.mint, this.chain.tipFor("create", r.user_id), this.chain.bundleTip(r.user_id))) throw Object.assign(new Error("El dry-run no está en verde para esta configuración (o cambió la propina de Jito). Vuelve a simular."), { statusCode: 409 });
    const now = this.clock();
    if (at < now + SCHEDULE_MIN_LEAD_MS) throw Object.assign(new Error("Programa con al menos 20 s de margen (se puede cancelar hasta 10 s antes)."), { statusCode: 400 });
    if (at > now + SCHEDULE_MAX_LEAD_MS) throw Object.assign(new Error("Como mucho, 30 días vista."), { statusCode: 400 });
    this.db().prepare("UPDATE launch SET scheduled_at = ?, schedule_state = 'WAITING', schedule_error = NULL, updated_at = ? WHERE id = ? AND user_id = ?").run(at, now, id, userId);
    logActivity(this.db(), userId, "launch.schedule", `Lanzamiento de $${cfg.symbol} programado para ${new Date(at).toISOString()}`);
    return this.show(id);
  }

  /** Cancelar hasta T−10 s (comprobado aquí, no solo en la interfaz). */
  cancelSchedule(userId: string, id: string) {
    const r = this.mine(userId, id);
    if (r.status !== "PREPARED" || !r.scheduled_at || !["WAITING", "PAUSED", "FAILED"].includes(r.schedule_state ?? "")) throw Object.assign(new Error("No hay un lanzamiento programado que cancelar."), { statusCode: 409 });
    if (r.schedule_state === "WAITING" && this.clock() > r.scheduled_at - SCHEDULE_CANCEL_CUTOFF_MS) throw Object.assign(new Error("Faltan menos de 10 s: ya no se puede cancelar."), { statusCode: 409 });
    this.db().prepare("UPDATE launch SET scheduled_at = NULL, schedule_state = NULL, schedule_error = NULL, updated_at = ? WHERE id = ? AND user_id = ?").run(this.clock(), id, userId);
    clearPaused(this.db(), userId, [id], "lanzamiento");
    logActivity(this.db(), userId, "launch.unschedule", `Lanzamiento de $${(JSON.parse(r.config) as Stored).symbol} desprogramado`);
    return this.show(id);
  }

  /** Al bloquear (REQ-VAULT-003) los programados pasan a PAUSED y se listan para confirmar al desbloquear. */
  pauseScheduled(reason: "lock" | "due-locked" | "late" | "disabled", userId?: string) {
    const now = this.clock();
    const cond = (reason === "due-locked" ? "AND scheduled_at <= ?" : reason === "late" ? "AND scheduled_at <= ?" : "") + (userId ? " AND user_id = ?" : "");
    const args: (number | string)[] = [...(reason === "due-locked" ? [now] : reason === "late" ? [now - SCHEDULE_GRACE_MS] : []), ...(userId ? [userId] : [])];
    // owner: recorrido global del programador; cada fila se apunta en la lista de su dueño
    const rows = this.db().prepare(`SELECT id, user_id, config, scheduled_at FROM launch WHERE status = 'PREPARED' AND schedule_state = 'WAITING' ${cond}`).all(...args) as { id: string; user_id: string; config: string; scheduled_at: number }[];
    if (!rows.length) return 0;
    const per = new Map<string, number>();
    for (const r of rows) {
      const why = reason === "disabled" ? "La cuenta se desactivó." : reason === "late" ? `Llegó con ${Math.round((now - r.scheduled_at) / 60_000)} min de retraso (app cerrada o suspendida, o RPC caído). No se lanza sin confirmar.` : reason === "due-locked" ? "La bóveda estaba bloqueada a la hora programada." : "La bóveda se bloqueó antes de la hora programada.";
      this.db().prepare("UPDATE launch SET schedule_state = 'PAUSED', schedule_error = ?, updated_at = ? WHERE id = ? AND user_id = ?").run(why, now, r.id, r.user_id);
      const symbol = (JSON.parse(r.config) as Stored).symbol;
      addPaused(this.db(), r.user_id, { id: r.id, kind: "lanzamiento", label: `Lanzamiento programado de $${symbol}${reason === "late" ? " (llegó tarde)" : ""}` });
      per.set(r.user_id, (per.get(r.user_id) ?? 0) + 1);
    }
    for (const [userId, n] of per) logActivity(this.db(), userId, "launch.schedule.paused", `${n} lanzamientos programados en pausa (${reason === "lock" ? "bloqueo" : reason === "disabled" ? "cuenta desactivada" : reason === "late" ? "llegaron con más de 2 min de retraso" : "llegó la hora con la bóveda bloqueada"})`);
    return rows.length;
  }

  startScheduler(intervalMs = 1000) {
    this.scheduler ??= setInterval(() => void this.tickSchedule().catch((e) => this.log(`Programador: ${(e as Error).message}`)), intervalMs);
    this.scheduler.unref?.();
  }

  stopScheduler() {
    if (this.scheduler) clearInterval(this.scheduler);
    this.scheduler = null;
  }

  /** Dispara los programados vencidos: con la bóveda bloqueada no se lanza nada y quedan en pausa. */
  async tickSchedule() {
    // Los que llegan tarde (más de SCHEDULE_GRACE_MS) nunca se lanzan solos, esté la bóveda como esté
    const late = this.pauseScheduled("late");
    // owner: recorrido global del programador; cada disparo usa el dueño de su fila
    const due = this.db().prepare("SELECT id, user_id, scheduled_at, preflight_fp FROM launch WHERE status = 'PREPARED' AND schedule_state = 'WAITING' AND scheduled_at <= ? ORDER BY scheduled_at, rowid").all(this.clock()) as { id: string; user_id: string; scheduled_at: number; preflight_fp: string | null }[];
    if (!due.length) return late;
    if (!this.vault.isUnlocked()) return this.pauseScheduled("due-locked");
    // la foto de cada uno, ANTES de cualquier espera: un disparo solo sigue si su fila y su cuenta no cambiaron
    // mientras se comprobaban los anteriores (ni pausa, ni otra hora, ni otra huella, ni cuenta desactivada)
    const snaps = due.map((d) => ({ id: d.id, state: "WAITING" as const, at: d.scheduled_at, fp: d.preflight_fp, gen: generation(d.user_id) }));
    for (const s of snaps) await this.fire(s);
    return due.length;
  }

  /** Vuelve a hacer el dry-run con la configuración guardada y solo lanza si sigue en verde. */
  private async fire(snap: FireSnap) {
    const { id, gen } = snap;
    const confirmed = snap.state === "PAUSED";
    if (this.firing.has(id)) return;
    this.firing.add(id);
    try {
      const r = this.row(id);
      if (!r) return;
      // sigue siendo la misma programación, con su cuenta activa (la misma generación que cuando se autorizó)
      const same = () => {
        const cur = this.row(id);
        return !!cur && cur.status === "PREPARED" && cur.schedule_state === snap.state && cur.scheduled_at === snap.at && cur.preflight_fp === snap.fp && isActive(this.db(), cur.user_id, gen);
      };
      if (!same()) return;
      const cfg = JSON.parse(r.config) as Stored;
      // REVIEW-F1 P1-1: la fila sigue WAITING mientras se rehace el dry-run; solo pasa a FIRED justo antes
      // de ejecutar. Cualquier fallo deja un estado visible (PAUSED o FAILED), nunca un «disparado» huérfano.
      const { uri: _uri, preflight: _pf, ...plain } = cfg;
      void _uri;
      void _pf;
      let v;
      try {
        // la pausaron, la desprogramaron o desactivaron la cuenta mientras se comprobaba: el resultado no se guarda
        v = await this.preflight(r.user_id, plain, same);
      } catch (e) {
        if (e instanceof VaultError && e.code === "LOCKED") return this.pauseScheduled("due-locked");
        if ((e as { code?: string }).code === "STALE" || !same()) return;
        return this.failSchedule(id, cfg.symbol, (e as Error).message, r.scheduled_at);
      }
      // El resultado ya está guardado (con la programación intacta cuando se guardó). Un dry-run en rojo o con otra
      // huella borra la programación al guardarse: se deja FAILED y visible, salvo que entre tanto pararan la cuenta.
      const still = () => this.row(id)?.status === "PREPARED" && isActive(this.db(), r.user_id, gen);
      if (!v.preflight?.ok) {
        if (!still()) return;
        const why = (v.preflight?.checks ?? []).filter((c) => !c.ok).map((c) => `${c.label}: ${c.reason ?? "falló"}`).join(" · ");
        return this.failSchedule(id, cfg.symbol, `El dry-run a la hora programada no está en verde: ${why}`, r.scheduled_at);
      }
      // F2 · bloque 5: misma configuración y mint, pero otra huella = cambió la propina de Jito desde que se programó.
      // No se lanza con costes que no se vieron.
      if (snap.fp && this.row(id)?.preflight_fp !== snap.fp) {
        if (!still()) return;
        return this.failSchedule(id, cfg.symbol, "La propina de Jito cambió en Ajustes desde que se programó. Revisa los costes, vuelve a simular y programa de nuevo.", r.scheduled_at);
      }
      if (!same()) return;
      const fired = this.db().prepare("UPDATE launch SET schedule_state = 'FIRED', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'PREPARED' AND schedule_state = ? AND scheduled_at IS ? AND preflight_fp IS ?").run(this.clock(), id, r.user_id, snap.state, snap.at, snap.fp);
      if (!fired.changes) return;
      logActivity(this.db(), r.user_id, "launch.schedule.fire", `Lanzamiento programado de $${cfg.symbol}${confirmed ? " (confirmado tras la pausa)" : ""}`);
      try {
        await this.execute(r.user_id, id, gen);
      } catch (e) {
        // execute falla antes de enviar nada (comprobaciones): la programación vuelve a un estado visible
        this.db().prepare("UPDATE launch SET schedule_state = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'PREPARED'").run(snap.state, this.clock(), id, r.user_id);
        if (e instanceof VaultError && e.code === "LOCKED") return this.pauseScheduled("due-locked");
        // al confirmar uno en pausa con otro lanzamiento en curso: sigue en pausa y se responde el 429
        if (confirmed && (e as { code?: string }).code === "LIMIT") {
          addPaused(this.db(), r.user_id, { id, kind: "lanzamiento", label: `Lanzamiento programado de $${cfg.symbol}` });
          throw e;
        }
        return this.failSchedule(id, cfg.symbol, `No se pudo lanzar a su hora: ${(e as Error).message}`, r.scheduled_at);
      }
    } finally {
      this.firing.delete(id);
    }
  }

  /**
   * Al arrancar: una fila PREPARED con la programación FIRED quedó interrumpida (cierre entre el disparo y
   * el envío, o datos de una versión anterior). Pasa a FAILED con el motivo para que el operador la vea.
   */
  recoverInterrupted() {
    // owner: recorrido global del arranque
    const rows = this.db().prepare("SELECT id, config, scheduled_at FROM launch WHERE status = 'PREPARED' AND schedule_state = 'FIRED'").all() as { id: string; config: string; scheduled_at: number | null }[];
    for (const r of rows) this.failSchedule(r.id, (JSON.parse(r.config) as Stored).symbol, "La ejecución programada se interrumpió (cierre de la app o error). No se envió nada: revisa y vuelve a programar o lanza a mano.", r.scheduled_at);
    return rows.length;
  }

  private failSchedule(id: string, symbol: string, msg: string, at: number | null) {
    // owner: transición interna del motor, por id
    this.db().prepare("UPDATE launch SET schedule_state = 'FAILED', schedule_error = ?, scheduled_at = COALESCE(scheduled_at, ?), updated_at = ? WHERE id = ?").run(msg, at, this.clock(), id);
    logActivity(this.db(), this.row(id)!.user_id, "launch.schedule.failed", `Lanzamiento programado de $${symbol} no ejecutado: ${msg}`);
  }

  pauseAllRunning(userId?: string) {
    const rows = (userId
      ? this.db().prepare("SELECT id, status FROM launch WHERE status IN ('CREATING','CREATED','BUYING') AND user_id = ?").all(userId)
      : // owner: recorrido global (reinicio)
        this.db().prepare("SELECT id, status FROM launch WHERE status IN ('CREATING','CREATED','BUYING')").all()) as { id: string; status: Status }[];
    for (const r of rows) this.pause(r.id, r.status);
    return rows.length;
  }

  /** Bundle atómico (creación + compras marcadas). El snipe no corre si esto no aterriza entero. */
  private async submitBundle(id: string, cfg: Stored, devAddress: string): Promise<boolean> {
    const chain = this.chain.get();
    const r = this.row(id)!;
    const owner = r.user_id;
    const transport = bundleTransport(this.chain.jito(owner), chain.kind === "mock" ? "mock" : "rpc");
    const remember = (status: string, bundleId: string | null, message?: string) => kvSet(this.db(), `launch-bundle:${id}`, JSON.stringify({ transport: transport === "mock" ? "simulated" : "block-engine", bundleId, status, message }));
    if (transport === "unavailable") {
      const message = "No se puede enviar el bundle con la configuración actual de Jito. No se ha lanzado nada.";
      remember("failed", null, message);
      this.set(id, "FAILED", { error: message });
      this.skipSnipes(id, "El bundle no se envió: el snipe no se dispara.");
      logActivity(this.db(), owner, "launch.failed", `Lanzamiento de $${cfg.symbol} fallido: ${message}`);
      return true;
    }
    const tBuild = Date.now();
    const tx = await chain.adapter.buildCreateTx({ name: cfg.name, symbol: cfg.symbol, uri: cfg.uri, creator: devAddress, mint: r.mint, devBuyLamports: BigInt(cfg.devBuyLamports), slippagePct: cfg.slippagePct, mayhem: cfg.mayhem, holderReward: cfg.feeMode === "holders" });
    const built = await chain.adapter.buildLaunchBundleBuys({ mint: r.mint, creator: devAddress, devBuyLamports: BigInt(cfg.devBuyLamports), slippagePct: cfg.slippagePct, mayhem: cfg.mayhem, holderReward: cfg.feeMode === "holders", buys: cfg.bundle.map((b) => ({ user: this.wallet(owner, b.walletId).address, lamports: BigInt(b.lamports) })) });
    const builtAt = Date.now();
    const adapterBuildMs = Math.max(0, builtAt - tBuild);
    const prevCreate = this.priorTxRow(`launch:${id}:create`);
    const res = await chain.sender.sendBundle(
      [{ tx, idempotencyKey: `launch:${id}:create` }, ...cfg.bundle.map((b, i) => ({ tx: built[i], idempotencyKey: `launch:${id}:buy:${b.walletId}` }))],
      { owner, gen: this.genOf(id), bundleKey: `launch:${id}:bundle`, onLanded: (at) => this.startEarly(id, cfg, at) },
    );
    const devBuyZero = BigInt(cfg.devBuyLamports) === 0n;
    const bundleTip = this.chain.bundleTip(owner);
    const firstSig = "signatures" in res ? res.signatures?.[0] : undefined;
    const isOldBundle = Boolean((res.status === "confirmed" && res.reused) || (prevCreate?.signature && firstSig === prevCreate.signature));
    const bundleTimings: StoredTimings | undefined = isOldBundle
      ? undefined
      : {
          prepareMs: adapterBuildMs + (res.timings?.prepareMs ?? 0),
          sendMs: res.timings?.sendMs ?? null,
          confirmMs: res.status === "confirmed" ? (res.timings?.confirmMs ?? null) : null,
          sentAfterCreateMs: 0,
        };
    if (res.status === "confirmed") {
      remember("confirmed", res.bundleId);
      this.markLanded(id, res.landedAt);
      this.set(id, "CREATED", { create_sig: res.signatures[0] });
      this.nudge(r.mint);
      this.tryReport(() => {
        this.reports?.recordLaunchItem(owner, id, r.mint, "dev", {
          role: "dev",
          walletId: cfg.devWalletId,
          side: "buy",
          quote: isOldBundle ? undefined : this.quoteOf(tx, builtAt),
          timings: bundleTimings,
          signature: res.signatures[0] ?? null,
          expectedTipLamports: "0",
          fill: { reconciliation: "pending" },
        }, { preserveExistingQuote: isOldBundle });
        if (res.signatures[0]) {
          this.reports?.scheduleLaunchReconcile({
            userId: owner,
            launchId: id,
            itemKey: "dev",
            role: "dev",
            mint: r.mint,
            walletId: cfg.devWalletId,
            walletAddress: devAddress,
            signature: res.signatures[0],
            devBuyZero,
            expectedTipLamports: 0n,
          });
        }
      });
      // Medido en mainnet: leer aquí los saldos retrasaba el snipe ~0,4 s. Ahora corre aparte y concilia por firma.
      this.marks.set(
        id,
        this.markBundleBuys(id, r.mint, res.signatures, res.signatures.map(() => true), {
          built,
          builtAt,
          timings: bundleTimings,
          bundleTip,
          reused: isOldBundle,
        }).catch((e) => this.log(`Saldos del bundle de ${id}: ${(e as Error).message}`)),
      );
      logActivity(this.db(), owner, "launch.bundle", res.simulated ? `Bundle de $${cfg.symbol} simulado en local: atómico, sin Block Engine y sin bundle_id.` : `Bundle de $${cfg.symbol} aterrizado (${res.bundleId}).`);
      return false;
    }
    if (res.status === "pending") {
      remember("pending", res.bundleId, res.message);
      this.tryReport(() => {
        this.reports?.recordLaunchItem(owner, id, r.mint, "dev", {
          role: "dev",
          walletId: cfg.devWalletId,
          side: "buy",
          quote: isOldBundle ? undefined : this.quoteOf(tx, builtAt),
          timings: bundleTimings,
          code: "PENDING",
          reason: res.message,
          signature: res.signatures[0] ?? null,
          fill: { reconciliation: "pending" },
        }, { preserveExistingQuote: isOldBundle });
        cfg.bundle.forEach((b, i) => {
          this.reports?.recordLaunchItem(owner, id, r.mint, `bundle:${b.walletId}`, {
            role: "bundle",
            walletId: b.walletId,
            side: "buy",
            quote: isOldBundle ? undefined : this.quoteOf(built[i], builtAt),
            timings: bundleTimings,
            code: "PENDING",
            reason: res.message,
            signature: res.signatures[i + 1] ?? null,
            fill: { reconciliation: "pending" },
          }, { preserveExistingQuote: isOldBundle });
        });
      });
      this.pause(id, "CREATING");
      logActivity(this.db(), owner, "launch.bundle", `Bundle de $${cfg.symbol} pendiente: ${res.message}`);
      return true;
    }
    if (res.status === "partial") {
      remember("partial", res.bundleId, res.message);
      this.set(id, "FAILED", { create_sig: res.ok[0] ? res.signatures[0] : undefined, error: res.message });
      this.tryReport(() => {
        this.reports?.recordLaunchItem(owner, id, r.mint, "dev", {
          role: "dev",
          walletId: cfg.devWalletId,
          side: "buy",
          quote: isOldBundle ? undefined : this.quoteOf(tx, builtAt),
          timings: bundleTimings,
          signature: res.signatures[0] ?? null,
          code: res.ok[0] ? null : "SIMULATION_FAILED",
          reason: res.ok[0] ? null : res.message,
          fill: { reconciliation: res.signatures[0] ? "pending" : "unavailable" },
        }, { preserveExistingQuote: isOldBundle });
        if (res.signatures[0]) {
          this.reports?.scheduleLaunchReconcile({
            userId: owner,
            launchId: id,
            itemKey: "dev",
            role: "dev",
            mint: r.mint,
            walletId: cfg.devWalletId,
            walletAddress: devAddress,
            signature: res.signatures[0],
            devBuyZero,
            expectedTipLamports: 0n,
          });
        }
      });
      await this.markBundleBuys(id, r.mint, res.signatures, res.ok, { built, builtAt, timings: bundleTimings, bundleTip, reused: isOldBundle });
      this.skipSnipes(id, "El bundle no aterrizó completo: el snipe no se dispara.");
      logActivity(this.db(), owner, "launch.failed", `Bundle de $${cfg.symbol} a medias: ${res.message}`);
      return true;
    }
    remember("failed", null, res.message);
    const progCode = extractProgramCode(res.message);
    this.tryReport(() => {
      this.reports?.recordLaunchItem(owner, id, r.mint, "dev", {
        role: "dev",
        walletId: cfg.devWalletId,
        side: "buy",
        quote: isOldBundle ? undefined : this.quoteOf(tx, builtAt),
        timings: bundleTimings,
        code: res.code,
        programCode: progCode ?? null,
        reason: res.message,
      }, { preserveExistingQuote: isOldBundle });
      cfg.bundle.forEach((b, i) => {
        this.reports?.recordLaunchItem(owner, id, r.mint, `bundle:${b.walletId}`, {
          role: "bundle",
          walletId: b.walletId,
          side: "buy",
          quote: isOldBundle ? undefined : this.quoteOf(built[i], builtAt),
          timings: bundleTimings,
          code: res.code,
          programCode: progCode ?? null,
          reason: res.message,
        }, { preserveExistingQuote: isOldBundle });
      });
    });
    this.set(id, "FAILED", { error: res.message });
    this.db().prepare("UPDATE launch_buy SET status = 'FAILED', reason = ? WHERE launch_id = ? AND role = 'bundle' AND status = 'PENDING'").run(res.message, id);
    this.skipSnipes(id, "El bundle no se envió: el snipe no se dispara.");
    logActivity(this.db(), owner, "launch.failed", `Bundle de $${cfg.symbol} rechazado: ${res.message}`);
    return true;
  }

  private async markBundleBuys(
    id: string,
    mint: string,
    signatures: string[],
    ok: boolean[],
    meta?: { built: PreparedTx[]; builtAt: number; timings?: StoredTimings; bundleTip: bigint; reused: boolean },
  ) {
    const rows = this.db().prepare("SELECT ord, wallet_id FROM launch_buy WHERE launch_id = ? AND role = 'bundle' ORDER BY ord").all(id) as { ord: number; wallet_id: string }[];
    const upd = this.db().prepare("UPDATE launch_buy SET status = ?, tokens = ?, signature = ?, reason = ? WHERE launch_id = ? AND ord = ?");
    const owner = this.row(id)!.user_id;
    if (this.reports) {
      for (let i = 0; i < rows.length; i++) {
        const good = ok[i + 1] === true;
        const sig = signatures[i + 1] ?? null;
        const row = rows[i];
        const w = this.wallet(owner, row.wallet_id);
        const last = i === rows.length - 1;
        upd.run(good ? "OK" : "FAILED", null, sig, good ? null : "Esta compra del bundle no se confirmó.", id, row.ord);
        this.tryReport(() => {
          this.reports!.recordLaunchItem(
            owner,
            id,
            mint,
            `bundle:${row.wallet_id}`,
            {
              role: "bundle",
              walletId: row.wallet_id,
              side: "buy",
              quote: meta && !meta.reused && meta.built[i] ? this.quoteOf(meta.built[i], meta.builtAt) : undefined,
              timings: meta && !meta.reused ? meta.timings : undefined,
              signature: sig,
              code: good ? null : "SIMULATION_FAILED",
              reason: good ? null : "Esta compra del bundle no se confirmó.",
              expectedTipLamports: last && good && meta ? meta.bundleTip.toString() : "0",
              fill: { reconciliation: sig ? "pending" : "unavailable" },
            },
            { preserveExistingQuote: Boolean(meta?.reused) },
          );
          if (sig) {
            this.reports!.scheduleLaunchReconcile({
              userId: owner,
              launchId: id,
              itemKey: `bundle:${row.wallet_id}`,
              role: "bundle",
              ord: row.ord,
              mint,
              walletId: row.wallet_id,
              walletAddress: w.address,
              signature: sig,
              expectedTipLamports: last && good && meta ? meta.bundleTip : 0n,
            });
          }
        });
      }
      return;
    }
    const reader = this.chain.get().reader;
    const tokens = await Promise.all(rows.map((row, i) => (ok[i + 1] === true ? reader.tokenBalance(mint, this.wallet(owner, row.wallet_id).address).catch(() => 0n) : Promise.resolve(null))));
    for (let i = 0; i < rows.length; i++) {
      const good = ok[i + 1] === true;
      upd.run(good ? "OK" : "FAILED", good ? String(tokens[i] ?? 0n) : null, signatures[i + 1] ?? null, good ? null : "Esta compra del bundle no se confirmó.", id, rows[i].ord);
    }
  }

  /** El lanzamiento falló: sus ventas programadas no tienen sentido. */
  private failSells(id: string) {
    this.dropSells("El lanzamiento no se completó.", id);
  }

  private skipSnipes(id: string, why: string) {
    this.db().prepare("UPDATE launch_buy SET status = 'SKIPPED', reason = ? WHERE launch_id = ? AND role = 'snipe' AND status = 'PENDING'").run(why, id);
  }

  /** Generación con la que se autorizó cada lanzamiento en marcha: la llevan todos sus envíos. */
  private gens = new Map<string, number>();
  private genOf(id: string) {
    return this.gens.get(id) ?? -1; // sin autorización registrada, nada sale
  }

  private async run(id: string, gen: number) {
    if (this.running.has(id)) return;
    this.running.add(id);
    this.gens.set(id, gen);
    try {
      const chain = this.chain.get();
      let r = this.row(id)!;
      const owner = r.user_id;
      const cfg = JSON.parse(r.config) as Stored;
      const dev = this.wallet(owner, cfg.devWalletId);

      if (r.status === "CREATING") {
        try {
          this.prepareSnipes(id, cfg, dev.address, r.mint);
        } catch {}
        const bundle = cfg.bundle ?? [];
        if (bundle.length) {
          const stopped = await this.submitBundle(id, cfg, dev.address);
          if (stopped) return;
        } else if (await chain.reader.accountExists(r.mint)) this.set(id, "CREATED");
        else {
          await chain.launchAlt.status(); // carga la tabla de direcciones (p. ej. tras un reinicio)
          const createKey = `launch:${id}:create`;
          const prevCreate = this.priorTxRow(createKey);
          const tBuild = Date.now();
          const tx = await chain.adapter.buildCreateTx({ name: cfg.name, symbol: cfg.symbol, uri: cfg.uri, creator: dev.address, mint: r.mint, devBuyLamports: BigInt(cfg.devBuyLamports), slippagePct: cfg.slippagePct, mayhem: cfg.mayhem, holderReward: cfg.feeMode === "holders" });
          const builtAt = Date.now();
          const adapterBuildMs = Math.max(0, builtAt - tBuild);
          const res = await chain.sender.send(tx, { idempotencyKey: createKey, owner, gen, onLanded: (at) => this.startEarly(id, cfg, at) });
          const devBuyZero = BigInt(cfg.devBuyLamports) === 0n;
          const createTip = this.chain.tipFor("create", owner);
          const resSig = "signature" in res ? res.signature : undefined;
          const isOldCreate = Boolean((res.status === "confirmed" && res.reused) || (prevCreate?.signature && resSig === prevCreate.signature));
          const devTimings: StoredTimings | undefined = isOldCreate
            ? undefined
            : {
                prepareMs: adapterBuildMs + (res.timings?.prepareMs ?? 0),
                sendMs: res.timings?.sendMs ?? null,
                confirmMs: res.status === "confirmed" ? (res.timings?.confirmMs ?? null) : null,
                sentAfterCreateMs: 0,
              };
          if (res.status === "confirmed") {
            if (!isOldCreate) this.markLanded(id, res.landedAt);
            this.set(id, "CREATED", { create_sig: res.signature });
            this.nudge(r.mint);
            this.tryReport(() => {
              this.reports?.recordLaunchItem(
                owner,
                id,
                r.mint,
                "dev",
                {
                  role: "dev",
                  walletId: cfg.devWalletId,
                  side: "buy",
                  quote: isOldCreate ? undefined : this.quoteOf(tx, builtAt),
                  timings: devTimings,
                  signature: res.signature,
                  expectedTipLamports: (res.tipLamports ?? createTip).toString(),
                  fill: { reconciliation: "pending" },
                },
                { preserveExistingQuote: isOldCreate },
              );
              this.reports?.scheduleLaunchReconcile({
                userId: owner,
                launchId: id,
                itemKey: "dev",
                role: "dev",
                mint: r.mint,
                walletId: cfg.devWalletId,
                walletAddress: dev.address,
                signature: res.signature,
                devBuyZero,
                expectedTipLamports: res.tipLamports ?? createTip,
              });
            });
          } else if (res.status === "pending") {
            this.tryReport(() =>
              this.reports?.recordLaunchItem(
                owner,
                id,
                r.mint,
                "dev",
                {
                  role: "dev",
                  walletId: cfg.devWalletId,
                  side: "buy",
                  quote: isOldCreate ? undefined : this.quoteOf(tx, builtAt),
                  timings: devTimings,
                  code: "PENDING",
                  reason: res.message,
                  signature: res.signature ?? null,
                  fill: { reconciliation: "pending" },
                },
                { preserveExistingQuote: isOldCreate },
              ),
            );
            return this.pause(id, "CREATING");
          } else if (res.status === "failed") {
            const progCode = extractProgramCode(res.message);
            this.tryReport(() => {
              this.reports?.recordLaunchItem(
                owner,
                id,
                r.mint,
                "dev",
                {
                  role: "dev",
                  walletId: cfg.devWalletId,
                  side: "buy",
                  quote: isOldCreate ? undefined : this.quoteOf(tx, builtAt),
                  timings: devTimings,
                  code: res.code,
                  programCode: progCode ?? null,
                  reason: res.message,
                  signature: res.signature ?? null,
                },
                { preserveExistingQuote: isOldCreate },
              );
              if (res.signature) {
                this.reports?.scheduleLaunchReconcile({
                  userId: owner,
                  launchId: id,
                  itemKey: "dev",
                  role: "dev",
                  mint: r.mint,
                  walletId: cfg.devWalletId,
                  walletAddress: dev.address,
                  signature: res.signature,
                  devBuyZero,
                  expectedTipLamports: 0n,
                });
              }
            });
            this.set(id, "FAILED", { error: res.message });
            logActivity(this.db(), owner, "launch.failed", `Lanzamiento de $${cfg.symbol} fallido: ${res.message}`);
            return;
          }
        }
        r = this.row(id)!;
      }
      if (r.status === "CREATED") {
        this.set(id, buysAfterCreate(cfg.mode) ? "BUYING" : "DONE");
        r = this.row(id)!;
      }
      if (r.status === "BUYING") {
        const buys = this.db().prepare("SELECT ord, wallet_id, lamports FROM launch_buy WHERE launch_id = ? AND status = 'PENDING' AND role = 'snipe' ORDER BY ord").all(id) as { ord: number; wallet_id: string; lamports: number }[];
        const upd = this.db().prepare("UPDATE launch_buy SET status = ?, tokens = ?, signature = ?, reason = ? WHERE launch_id = ? AND ord = ?");
        const guard = cfg.guard ?? null;
        // la ventana del guard empieza al pasar a las compras (justo tras la creación confirmada)
        const guardStart = this.clock();
        // Pro: cada compra SALE a su hora (espera contada desde que salió la anterior; la primera, desde la
        // creación confirmada) y las confirmaciones corren a la vez. Quick: una tras otra, esperando cada una.
        const pro = cfg.mode === "pro";
        // El snipe preparado (si llegó a tiempo y sigue fresco): sin construir ni simular al enviar
        const prepJob = this.prepared.get(id);
        this.prepared.delete(id);
        const ready = prepJob ? await Promise.race([prepJob, new Promise<null>((res) => setTimeout(() => res(null), PRESIGN_WAIT_MS))]) : null;
        let usedPrepared = 0;
        let refreshed = 0;
        const inflight: Promise<void>[] = [];
        let unknownLanding = false;
        let retried = 0;
        // La primera espera cuenta desde que la creación entró en un bloque (si se acaba de ver); al reanudar una
        // pausa, desde ahora. Solo vale una vez.
        const landedAt = this.landed.get(id);
        this.landed.delete(id);
        let lastStart = landedAt && Date.now() - landedAt < LANDED_MAX_AGE_MS ? landedAt : Date.now();
        // Las que ya salieron antes de la confirmación (snipe anticipado): se adoptan, no se reenvían. Síncrono:
        // desde aquí el anticipado ya no envía ninguna más.
        const earlyState = this.early.get(id);
        if (earlyState) {
          earlyState.stopped = true;
          earlyState.adopted = true;
        }
        const earlySends = earlyState?.sends ?? new Map<string, { at: number; tx: PreparedTx; quotedAt: number; prepareMs: number | null; res: Promise<SendResult> }>();
        const buyTip = this.chain.tipFor("buy", owner);
        let usedEarly = 0;
        for (const b of buys) {
          if (this.row(id)!.status !== "BUYING") break;
          const sentEarly = earlySends.get(b.wallet_id);
          if (sentEarly) {
            usedEarly++;
            usedPrepared++;
            lastStart = sentEarly.at;
            const w = this.wallet(owner, b.wallet_id);
            const mint = r.mint;
            inflight.push(
              (async () => {
                const key = `launch:${id}:buy:${b.wallet_id}`;
                let usedTx = sentEarly.tx;
                let usedQuoteAt = sentEarly.quotedAt;
                let usedAdapterPrepareMs: number | null = sentEarly.prepareMs;
                let itemRetries = 0;
                let itemSendStart = sentEarly.at;
                const priorAttempts: StoredPriorAttempt[] = [];
                let res = await sentEarly.res;
                // Falló (p. ej. entró en un bloque que se descartó, o el precio se salió): conservar intento fallido y rehacer una vez
                if (res.status === "failed" && this.row(id)?.status === "BUYING") {
                  const firstProg = extractProgramCode(res.message);
                  priorAttempts.push({
                    signature: res.signature ?? null,
                    quote: this.quoteOf(usedTx, usedQuoteAt),
                    timings: {
                      prepareMs: usedAdapterPrepareMs,
                      sendMs: res.timings?.sendMs ?? null,
                      confirmMs: null,
                      sentAfterCreateMs: landedAt ? Math.max(0, itemSendStart - landedAt) : null,
                    },
                    presigned: true,
                    early: true,
                    code: res.code,
                    programCode: firstProg ?? null,
                    errorCategory: classifyErrorCategory(res.code, firstProg, res.message),
                    reason: res.message,
                    fill: res.signature ? { reconciliation: "pending" } : null,
                    at: Date.now(),
                  });
                  try {
                    const tRebuild = Date.now();
                    const fresh = await chain.adapter.buildBuyTx({ mint, user: w.address, lamports: BigInt(b.lamports), slippagePct: cfg.slippagePct });
                    usedQuoteAt = Date.now();
                    usedAdapterPrepareMs = Math.max(0, usedQuoteAt - tRebuild);
                    usedTx = fresh;
                    itemRetries = 1;
                    retried++;
                    itemSendStart = Date.now();
                    res = await chain.sender.send(fresh, { idempotencyKey: key, owner, gen });
                  } catch (e) {
                    res = { status: "failed", code: "SIMULATION_FAILED", message: (e as Error).message };
                  }
                }
                const sentAfterCreateMs = landedAt ? Math.max(0, itemSendStart - landedAt) : null;
                const isOldSnipe = Boolean(res.status === "confirmed" && res.reused);
                const prepTotal =
                  usedAdapterPrepareMs !== null
                    ? usedAdapterPrepareMs + (res.timings?.prepareMs ?? 0)
                    : res.timings?.prepareMs ?? null;
                const itemTimings: StoredTimings | undefined = isOldSnipe
                  ? undefined
                  : {
                      prepareMs: prepTotal,
                      sendMs: res.timings?.sendMs ?? null,
                      confirmMs: res.status === "confirmed" ? (res.timings?.confirmMs ?? null) : null,
                      sentAfterCreateMs,
                    };
                if (res.status === "confirmed") {
                  this.nudge(mint);
                  if (this.reports) {
                    upd.run("OK", null, res.signature, null, id, b.ord);
                    this.tryReport(() => {
                      this.reports!.recordLaunchItem(
                        owner,
                        id,
                        mint,
                        `snipe:${b.wallet_id}`,
                        {
                          role: "snipe",
                          walletId: b.wallet_id,
                          side: "buy",
                          quote: isOldSnipe ? undefined : this.quoteOf(usedTx, usedQuoteAt),
                          timings: itemTimings,
                          retries: itemRetries,
                          presigned: itemRetries === 0,
                          early: true,
                          signature: res.signature,
                          expectedTipLamports: (res.tipLamports ?? buyTip).toString(),
                          fill: { reconciliation: "pending" },
                          ...(priorAttempts.length ? { priorAttempts } : {}),
                        },
                        { preserveExistingQuote: isOldSnipe },
                      );
                      this.reports!.scheduleLaunchReconcile({
                        userId: owner,
                        launchId: id,
                        itemKey: `snipe:${b.wallet_id}`,
                        role: "snipe",
                        ord: b.ord,
                        mint,
                        walletId: b.wallet_id,
                        walletAddress: w.address,
                        signature: res.signature,
                        expectedTipLamports: res.tipLamports ?? buyTip,
                      });
                      for (const p of priorAttempts) {
                        if (p.signature) {
                          this.reports!.scheduleLaunchReconcile({
                            userId: owner,
                            launchId: id,
                            itemKey: `snipe:${b.wallet_id}`,
                            role: "snipe",
                            mint,
                            walletId: b.wallet_id,
                            walletAddress: w.address,
                            signature: p.signature,
                            expectedTipLamports: 0n,
                            priorOnly: true,
                          });
                        }
                      }
                    });
                  } else {
                    upd.run("OK", (await chain.reader.tokenBalance(mint, w.address).catch(() => 0n)).toString(), res.signature, null, id, b.ord);
                  }
                } else if (res.status === "pending") {
                  this.tryReport(() =>
                    this.reports?.recordLaunchItem(owner, id, mint, `snipe:${b.wallet_id}`, {
                      role: "snipe",
                      walletId: b.wallet_id,
                      side: "buy",
                      quote: this.quoteOf(usedTx, usedQuoteAt),
                      timings: itemTimings,
                      retries: itemRetries,
                      presigned: itemRetries === 0,
                      early: true,
                      code: "PENDING",
                      reason: res.message,
                      signature: res.signature ?? null,
                      fill: { reconciliation: "pending" },
                      ...(priorAttempts.length ? { priorAttempts } : {}),
                    }),
                  );
                  unknownLanding = true;
                } else if (res.status === "failed") {
                  const progCode = extractProgramCode(res.message);
                  this.tryReport(() => {
                    this.reports?.recordLaunchItem(owner, id, mint, `snipe:${b.wallet_id}`, {
                      role: "snipe",
                      walletId: b.wallet_id,
                      side: "buy",
                      quote: this.quoteOf(usedTx, usedQuoteAt),
                      timings: itemTimings,
                      retries: itemRetries,
                      presigned: itemRetries === 0,
                      early: true,
                      code: res.code,
                      programCode: progCode ?? null,
                      reason: res.message,
                      signature: res.signature ?? null,
                      ...(priorAttempts.length ? { priorAttempts } : {}),
                    });
                    if (res.signature) {
                      this.reports?.scheduleLaunchReconcile({
                        userId: owner,
                        launchId: id,
                        itemKey: `snipe:${b.wallet_id}`,
                        role: "snipe",
                        ord: b.ord,
                        mint,
                        walletId: b.wallet_id,
                        walletAddress: w.address,
                        signature: res.signature,
                        expectedTipLamports: 0n,
                      });
                    }
                    for (const p of priorAttempts) {
                      if (p.signature) {
                        this.reports?.scheduleLaunchReconcile({
                          userId: owner,
                          launchId: id,
                          itemKey: `snipe:${b.wallet_id}`,
                          role: "snipe",
                          mint,
                          walletId: b.wallet_id,
                          walletAddress: w.address,
                          signature: p.signature,
                          expectedTipLamports: 0n,
                          priorOnly: true,
                        });
                      }
                    }
                  });
                  upd.run("FAILED", null, res.signature ?? null, res.message, id, b.ord);
                }
              })().catch((e) => {
                unknownLanding = true;
                this.log(`Compra ${b.ord} de ${id}: ${(e as Error).message}`);
              }),
            );
            continue;
          }
          await this.testHooks.beforeBuy?.(id, b.ord);
          // Espera fija (sin aleatoriedad). Se corta si el lanzamiento deja de estar en BUYING (pausa, bloqueo);
          // al reanudar, la espera de la wallet en curso cuenta de nuevo desde ese momento.
          const delayMs = pro ? (cfg.holders.find((h) => h.walletId === b.wallet_id)?.delayMs ?? 0) : 0;
          const original = ready?.get(b.wallet_id);
          let replacement: { tx: PreparedTx; pre: Presigned; prepareMs: number } | undefined;
          let refreshing = false;
          if (delayMs > 0) {
            const until = lastStart + delayMs;
            while (Date.now() < until) {
              if (this.row(id)!.status !== "BUYING") break;
              if (original && !refreshing && until - Date.now() <= REFRESH_LEAD_MS) {
                refreshing = true;
                void this.refreshSnipe(id, owner, gen, b.wallet_id, original.tx, until)
                  .then((fresh) => { replacement = fresh; })
                  .catch(() => {}); // la compra ya estaba firmada
              }
              await new Promise((res) => setTimeout(res, Math.min(50, Math.max(1, until - Date.now()))));
            }
            if (this.row(id)!.status !== "BUYING") break;
          }
          lastStart = Date.now();
          // REQ-LAUNCH-014: dentro de la ventana, si las compras externas superan el umbral se completa antes
          if (guard && this.clock() - guardStart <= guard.windowSec * 1000) {
            // Falla cerrado: sin datos de la cadena (429, timeout) no se compra a ciegas (REVIEW-F1 P1-3)
            let ext: bigint | null = null;
            let readError = "";
            for (let attempt = 0; attempt < 2 && ext === null; attempt++) {
              try {
                ext = await this.externalBuys(owner, r.mint, guard.whitelist);
              } catch (e) {
                readError = (e as Error).message;
                if (attempt === 0) await new Promise((res) => setTimeout(res, 1500));
              }
            }
            if (ext === null) {
              const why = `Launch Guard sin datos de la cadena (${readError.slice(0, 120)}): no se compra a ciegas`;
              const n = this.db().prepare("UPDATE launch_buy SET status = 'SKIPPED', reason = ? WHERE launch_id = ? AND status = 'PENDING'").run(why, id).changes;
              logActivity(this.db(), owner, "launch.guard", `${why}: ${n} compras planificadas omitidas en $${cfg.symbol} (no se vende nada)`);
              break;
            }
            if (ext > BigInt(guard.thresholdLamports)) {
              const why = `Launch Guard: compras externas de ${(Number(ext) / 1e9).toFixed(4)} SOL superan el umbral de ${(Number(guard.thresholdLamports) / 1e9).toFixed(4)} SOL`;
              const n = this.db().prepare("UPDATE launch_buy SET status = 'SKIPPED', reason = ? WHERE launch_id = ? AND status = 'PENDING'").run(why, id).changes;
              logActivity(this.db(), owner, "launch.guard", `${why}: ${n} compras planificadas omitidas en $${cfg.symbol} (no se vende nada)`);
              break;
            }
          }
          const w = this.wallet(owner, b.wallet_id);
          let tx: PreparedTx;
          let quoteAt = 0;
          let itemPrepareMs: number | null = null;
          // Preparada de antemano y fresca (su blockhash vive ~30–60 s): sale ya. Si no, se arma con la curva real.
          const pre = replacement ?? original;
          const presigned = pre && Date.now() - pre.pre.at < PRESIGN_TTL_MS ? pre.pre : undefined;
          if (pre && presigned) {
            tx = pre.tx;
            quoteAt = pre.pre.at;
            itemPrepareMs = pre.prepareMs;
            usedPrepared++;
            if (replacement) refreshed++;
          } else {
            const tBuild = Date.now();
            try {
              tx = await chain.adapter.buildBuyTx({ mint: r.mint, user: w.address, lamports: BigInt(b.lamports), slippagePct: cfg.slippagePct });
              quoteAt = Date.now();
              itemPrepareMs = Math.max(0, quoteAt - tBuild);
            } catch (e) {
              this.tryReport(() =>
                this.reports?.recordLaunchItem(owner, id, r.mint, `snipe:${b.wallet_id}`, {
                  role: "snipe",
                  walletId: b.wallet_id,
                  side: "buy",
                  timings: { prepareMs: Math.max(0, Date.now() - tBuild), sendMs: null, confirmMs: null },
                  code: (e as { code?: string }).code ?? "SIMULATION_FAILED",
                  reason: (e as Error).message,
                }),
              );
              upd.run("FAILED", null, null, (e as Error).message, id, b.ord);
              continue;
            }
          }
          const mint = r.mint;
          const settle = async () => {
            const key = `launch:${id}:buy:${b.wallet_id}`;
            const prevSnipeTx = this.priorTxRow(key);
            let usedTx = tx;
            let usedQuoteAt = quoteAt;
            let usedAdapterPrepareMs: number | null = itemPrepareMs;
            let itemRetries = 0;
            let tSendStart = Date.now();
            const priorAttempts: StoredPriorAttempt[] = [];
            let res = await chain.sender.send(tx, { idempotencyKey: key, owner, gen, ...(presigned ? { presigned } : {}) });
            // La preparada se armó con la curva prevista. Si otros compraron antes y el precio se salió de la
            // tolerancia, falla sin comprar: conservar el intento fallido y rehacer UNA vez con la curva real.
            if (presigned && res.status === "failed" && res.code === "SLIPPAGE" && this.row(id)?.status === "BUYING") {
              const firstProg = extractProgramCode(res.message);
              priorAttempts.push({
                signature: res.signature ?? null,
                quote: this.quoteOf(usedTx, usedQuoteAt),
                timings: {
                  prepareMs: usedAdapterPrepareMs,
                  sendMs: res.timings?.sendMs ?? null,
                  confirmMs: null,
                  sentAfterCreateMs: landedAt ? Math.max(0, tSendStart - landedAt) : null,
                },
                presigned: true,
                early: false,
                code: res.code,
                programCode: firstProg ?? null,
                errorCategory: classifyErrorCategory(res.code, firstProg, res.message),
                reason: res.message,
                fill: res.signature ? { reconciliation: "pending" } : null,
                at: Date.now(),
              });
              try {
                const tRebuild = Date.now();
                const fresh = await chain.adapter.buildBuyTx({ mint, user: w.address, lamports: BigInt(b.lamports), slippagePct: cfg.slippagePct });
                usedQuoteAt = Date.now();
                usedAdapterPrepareMs = Math.max(0, usedQuoteAt - tRebuild);
                usedTx = fresh;
                itemRetries = 1;
                retried++;
                tSendStart = Date.now();
                res = await chain.sender.send(fresh, { idempotencyKey: key, owner, gen });
              } catch (e) {
                res = { status: "failed", code: "SIMULATION_FAILED", message: (e as Error).message };
              }
            }
            const sentAfterCreateMs = landedAt ? Math.max(0, tSendStart - landedAt) : null;
            const resSig = "signature" in res ? res.signature : undefined;
            const isOldSnipe = Boolean((res.status === "confirmed" && res.reused) || (prevSnipeTx?.signature && resSig === prevSnipeTx.signature));
            const prepTotal =
              usedAdapterPrepareMs !== null
                ? usedAdapterPrepareMs + (res.timings?.prepareMs ?? 0)
                : res.timings?.prepareMs ?? null;
            const itemTimings: StoredTimings | undefined = isOldSnipe
              ? undefined
              : {
                  prepareMs: prepTotal,
                  sendMs: res.timings?.sendMs ?? null,
                  confirmMs: res.status === "confirmed" ? (res.timings?.confirmMs ?? null) : null,
                  sentAfterCreateMs,
                };
            if (res.status === "confirmed") {
              this.nudge(mint);
              if (this.reports) {
                upd.run("OK", null, res.signature, null, id, b.ord);
                this.tryReport(() => {
                  this.reports!.recordLaunchItem(
                    owner,
                    id,
                    mint,
                    `snipe:${b.wallet_id}`,
                    {
                      role: "snipe",
                      walletId: b.wallet_id,
                      side: "buy",
                      quote: isOldSnipe ? undefined : this.quoteOf(usedTx, usedQuoteAt),
                      timings: itemTimings,
                      retries: itemRetries,
                      presigned: Boolean(presigned) && itemRetries === 0,
                      early: false,
                      signature: res.signature,
                      expectedTipLamports: (res.tipLamports ?? buyTip).toString(),
                      fill: { reconciliation: "pending" },
                      ...(priorAttempts.length ? { priorAttempts } : {}),
                    },
                    { preserveExistingQuote: isOldSnipe },
                  );
                  this.reports!.scheduleLaunchReconcile({
                    userId: owner,
                    launchId: id,
                    itemKey: `snipe:${b.wallet_id}`,
                    role: "snipe",
                    ord: b.ord,
                    mint,
                    walletId: b.wallet_id,
                    walletAddress: w.address,
                    signature: res.signature,
                    expectedTipLamports: res.tipLamports ?? buyTip,
                  });
                  for (const p of priorAttempts) {
                    if (p.signature) {
                      this.reports!.scheduleLaunchReconcile({
                        userId: owner,
                        launchId: id,
                        itemKey: `snipe:${b.wallet_id}`,
                        role: "snipe",
                        mint,
                        walletId: b.wallet_id,
                        walletAddress: w.address,
                        signature: p.signature,
                        expectedTipLamports: 0n,
                        priorOnly: true,
                      });
                    }
                  }
                });
              } else {
                upd.run("OK", (await chain.reader.tokenBalance(mint, w.address).catch(() => 0n)).toString(), res.signature, null, id, b.ord);
              }
            } else if (res.status === "pending") {
              this.tryReport(() =>
                this.reports?.recordLaunchItem(
                  owner,
                  id,
                  mint,
                  `snipe:${b.wallet_id}`,
                  {
                    role: "snipe",
                    walletId: b.wallet_id,
                    side: "buy",
                    quote: isOldSnipe ? undefined : this.quoteOf(usedTx, usedQuoteAt),
                    timings: itemTimings,
                    retries: itemRetries,
                    presigned: Boolean(presigned) && itemRetries === 0,
                    early: false,
                    code: "PENDING",
                    reason: res.message,
                    signature: res.signature ?? null,
                    fill: { reconciliation: "pending" },
                    ...(priorAttempts.length ? { priorAttempts } : {}),
                  },
                  { preserveExistingQuote: isOldSnipe },
                ),
              );
              unknownLanding = true;
            } else if (res.status === "failed") {
              const progCode = extractProgramCode(res.message);
              this.tryReport(() => {
                this.reports?.recordLaunchItem(
                  owner,
                  id,
                  mint,
                  `snipe:${b.wallet_id}`,
                  {
                    role: "snipe",
                    walletId: b.wallet_id,
                    side: "buy",
                    quote: isOldSnipe ? undefined : this.quoteOf(usedTx, usedQuoteAt),
                    timings: itemTimings,
                    retries: itemRetries,
                    presigned: Boolean(presigned) && itemRetries === 0,
                    early: false,
                    code: res.code,
                    programCode: progCode ?? null,
                    reason: res.message,
                    signature: res.signature ?? null,
                    ...(priorAttempts.length ? { priorAttempts } : {}),
                  },
                  { preserveExistingQuote: isOldSnipe },
                );
                if (res.signature) {
                  this.reports?.scheduleLaunchReconcile({
                    userId: owner,
                    launchId: id,
                    itemKey: `snipe:${b.wallet_id}`,
                    role: "snipe",
                    ord: b.ord,
                    mint,
                    walletId: b.wallet_id,
                    walletAddress: w.address,
                    signature: res.signature,
                    expectedTipLamports: 0n,
                  });
                }
                for (const p of priorAttempts) {
                  if (p.signature) {
                    this.reports?.scheduleLaunchReconcile({
                      userId: owner,
                      launchId: id,
                      itemKey: `snipe:${b.wallet_id}`,
                      role: "snipe",
                      mint,
                      walletId: b.wallet_id,
                      walletAddress: w.address,
                      signature: p.signature,
                      expectedTipLamports: 0n,
                      priorOnly: true,
                    });
                  }
                }
              });
              upd.run("FAILED", null, res.signature ?? null, res.message, id, b.ord);
            }
          };
          if (!pro) {
            await settle();
            if (unknownLanding) return this.pause(id, "BUYING");
            continue;
          }
          // En Pro la confirmación no frena la siguiente compra; un error inesperado no dice si se emitió: pausa
          inflight.push(
            settle().catch((e) => {
              unknownLanding = true;
              this.log(`Compra ${b.ord} de ${id}: ${(e as Error).message}`);
            }),
          );
        }
        await Promise.all(inflight);
        if (usedPrepared) logActivity(this.db(), owner, "launch.snipe", `Snipe de $${cfg.symbol}: ${usedPrepared} de ${buys.length} compras salieron preparadas de antemano (sin construir ni simular al enviar)${usedEarly ? `; ${usedEarly} salieron antes de la confirmación de la creación` : ""}${refreshed ? `; ${refreshed} actualizadas durante la espera` : ""}${retried ? `; ${retried} se rehicieron con la curva real porque la preparada falló` : ""}`);
        if (unknownLanding) return this.pause(id, "BUYING");
        if (this.row(id)!.status !== "BUYING") return;
        this.set(id, "DONE");
      }
      await this.marks.get(id);
      const v = this.show(id);
      if (v.status === "DONE") logActivity(this.db(), owner, "launch.done", `Lanzado $${cfg.symbol} · mint ${r.mint}${v.buys.length ? ` · ${v.buys.filter((b) => b.status === "OK").length}/${v.buys.length} compras` : ""}`);
      // Con el lanzamiento DONE ya no queda ninguna compra del plan preparada ni en vuelo: ahora se puede fijar el
      // reparto (cambia el creador de la curva; una compra armada antes con la dev como creadora fallaría)
      if (v.status === "DONE" && cfg.feeMode === "shared") {
        try {
          if (isActive(this.db(), owner, gen)) this.feeShares?.apply(owner, id);
        } catch (e) {
          this.log(`Reparto de comisiones de ${id}: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      const cur = this.row(id);
      if (e instanceof VaultError && e.code === "LOCKED" && cur) this.pause(id, cur.status === "PAUSED" ? "CREATING" : cur.status);
      else if (cur && ["CREATING", "CREATED", "BUYING"].includes(cur.status)) {
        this.log(`Lanzamiento ${id} interrumpido: ${(e as Error).message}`);
        this.pause(id, cur.status);
      }
    } finally {
      // Lo que salió antes de la confirmación y nadie adoptó (la creación no se confirmó, o hubo pausa). Aparte:
      // su resultado puede tardar hasta que caduque el blockhash y no debe retener el lanzamiento.
      void this.settleEarly(id).catch((e) => this.log(`Snipe anticipado de ${id}: ${(e as Error).message}`));
      // los saldos del bundle terminan antes de dar el lanzamiento por parado (también si se pausó o falló)
      await this.marks.get(id)?.catch(() => {});
      this.marks.delete(id);
      this.landed.delete(id);
      this.running.delete(id);
    }
  }
}
