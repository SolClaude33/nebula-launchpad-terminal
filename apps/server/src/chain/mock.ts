// TEST-ENV-002: adaptador mock con el mismo contrato que el real y fallos inyectables.
// Curva de constante producto con los parámetros iniciales de Pump.fun (30 SOL / 1.073 M tokens virtuales).
// Al completarse la curva, la migración crea un pool de constante producto con las reservas reales (PumpSwap).
// Cada envío confirmado queda como una "transacción" con eventos codificados en sus logs, para que
// el indexer en vivo funcione igual que contra el RPC (firmas, transacciones y suscripción a logs).
import type { DB } from "../db";
import { notFound } from "../owner";
import { assertActive } from "../active";
import { VaultError } from "../signer";
import type { ChainEnv, ChainEvent, ChainReader, CurveQuote, LaunchQuote, LaunchpadAdapter, MessageSigner, PreparedTx, RawTx, SendErrorCode, SendResult, TokenInfo, TransferBuilder, TxSender } from "./types";
import { RENT_EXEMPT_MIN_DEFAULT, transferCuLimit, txFee } from "./fees";
import { chunkTransfers } from "./transfers";
import { JITO_OFF, bundleTipFor, tipAccountFor, tipFor, type JitoConfig } from "./jito";
import { extractJitoTipLamports } from "./tx-meta";

const INIT = { vSol: 30_000_000_000n, vTok: 1_073_000_000_000_000n, realTok: 793_100_000_000_000n, supply: 1_000_000_000_000_000n };
const FEE_BPS = 100n; // total; de ello CREATOR_BPS va a la bóveda del creador
const CREATOR_BPS = 30n;
const TX_FEE = 5_000n;
export const MOCK_ATA_RENT = 2_039_280n;
const MINT_RENT = 21_800_000n;
const MIGRATION_FEE = 15_000_000n;
export const MOCK_SOL_USD = 150;
const LOG_PREFIX = "Program data: mock:";

type Curve = { vSol: bigint; vTok: bigint; realSol: bigint; realTok: bigint; complete: boolean; creator: string; creatorVault: bigint; name: string; symbol: string; mayhem: boolean };
type Pool = { base: bigint; quote: bigint };
type Op =
  | { op: "create"; mint: string; creator: string; devBuy: bigint; tokens: bigint; maxSol: bigint; name: string; symbol: string; uri?: string; mayhem: boolean }
  | { op: "buy"; mint: string; user: string; tokens: bigint; maxSol: bigint }
  | { op: "sell"; mint: string; user: string; tokens: bigint; minSol: bigint }
  | { op: "claim"; creator: string }
  | { op: "close"; owner: string; dest: string; mints: string[] }
  | { op: "migrate"; mint: string; payer: string }
  | { op: "transfer"; from: string; items: { to: string; lamports: bigint }[] }
  | { op: "token-transfer"; mint: string; from: string; to: string; tokens: bigint }
  | { op: "burn"; mint: string; owner: string; tokens: bigint }
  | { op: "social"; payer: string; ids: string[] }
  | { op: "share-config"; mint: string; payer: string }
  | { op: "share-update"; mint: string; payer: string; shares: { address: string; bps: number }[] }
  | { op: "distribute"; mint: string; payer: string };

/** Evento tal y como lo emite el mock (se serializa en los logs de la transacción). */
type MockEvent = ChainEvent extends infer E ? (E extends ChainEvent ? Omit<E, "index"> : never) : never;

const bpsOf = (v: bigint, bps: bigint) => (v * bps) / 10_000n;
const withSlip = (v: bigint, pct: number, up: boolean) => (up ? v + (v * BigInt(Math.floor(pct * 10 + 1e-9))) / 1000n : v - (v * BigInt(Math.floor(pct * 10 + 1e-9))) / 1000n);
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const unjson = (s: string) => JSON.parse(s, (_k, x) => (typeof x === "string" && /^-?\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x));
const mcOf = (quote: bigint, token: bigint) => (token > 0n ? (quote * INIT.supply) / token : 0n);
export const mockCurveAccount = (mint: string) => `curve-${mint}`;
export const mockPoolAccount = (mint: string) => `pool-${mint}`;
export const mockTokenAccount = (mint: string, owner: string) => `ata-${mint.slice(0, 8)}-${owner}`;
/** Reparto de comisiones en el mock: la cuenta social de GitHub y la configuración del reparto de un mint. */
export const mockSocialAccount = (userId: string) => `social-github-${userId}`;
export const mockShareConfig = (mint: string) => `share-${mint}`;
export const MOCK_SHARE_CONFIG_RENT = 8_017_920n;
export const MOCK_SOCIAL_RENT = 2_136_720n;
/** Mínimo distribuible (en la cadena lo da `getMinimumDistributableFee`) */
export const MOCK_MIN_DISTRIBUTE = 40_000n;

export class MockLedger {
  sol = new Map<string, bigint>();
  tokens = new Map<string, Map<string, bigint>>();
  curves = new Map<string, Curve>();
  pools = new Map<string, Pool>();
  /** URI de metadatos de cada token creado */
  uris = new Map<string, string>();
  /** cuentas sociales de Pump.fun creadas (id de GitHub) */
  socials = new Set<string>();
  /** configuración del reparto por mint */
  sharing = new Map<string, { admin: string; revoked: boolean; shares: { address: string; bps: number }[] }>();
  /** comisiones barridas al vault de un creador que ya no es el de la curva (al pasar a reparto) */
  swept = new Map<string, bigint>();
  /** tokens quemados por mint (la supply baja) */
  burned = new Map<string, bigint>();
  /** fallos a devolver en los próximos envíos, en orden */
  failures: SendErrorCode[] = [];
  /** movimiento de precio (en %) aplicado justo antes de ejecutar el siguiente envío */
  priceShockPct = 0;
  /** retardo artificial por envío (para pausar operaciones a mitad en los tests) */
  sendDelayMs = 0;
  /** Si está puesto, el bundle falla en esa posición (0 = creación) y se revierte entero. */
  failBundleAt: number | null = null;
  sent = new Map<string, SendResult>();
  /** Resultado de un bundle ya aplicado (la misma clave no se vuelve a aplicar). */
  bundles = new Map<string, { status: "confirmed"; signatures: string[]; bundleId: null; simulated: boolean; tipLamports: bigint }>();
  seq = 0;
  /** transacciones confirmadas, de la más antigua a la más nueva */
  txs: (RawTx & { mentions: Set<string> })[] = [];
  listeners = new Map<string, Set<(tx: RawTx) => void>>();
  private events: MockEvent[] = [];

  balance(a: string) {
    return this.sol.get(a) ?? 0n;
  }
  tokenOf(mint: string, owner: string) {
    return this.tokens.get(mint)?.get(owner) ?? 0n;
  }
  private addTokens(mint: string, owner: string, d: bigint) {
    const m = this.tokens.get(mint) ?? new Map();
    m.set(owner, (m.get(owner) ?? 0n) + d);
    this.tokens.set(mint, m);
  }

  static buyOut(c: Pick<Curve, "vSol" | "vTok" | "realTok">, lamports: bigint) {
    const net = lamports - bpsOf(lamports, FEE_BPS);
    const k = c.vSol * c.vTok;
    let out = c.vTok - k / (c.vSol + net);
    if (out > c.realTok) out = c.realTok;
    return out;
  }
  static costFor(c: Pick<Curve, "vSol" | "vTok">, tokens: bigint) {
    const k = c.vSol * c.vTok;
    const net = k / (c.vTok - tokens) - c.vSol + 1n;
    return (net * 10_000n) / (10_000n - FEE_BPS) + 1n;
  }
  static sellOut(c: Pick<Curve, "vSol" | "vTok">, tokens: bigint) {
    const k = c.vSol * c.vTok;
    const gross = c.vSol - k / (c.vTok + tokens);
    return gross - bpsOf(gross, FEE_BPS);
  }

  discardEvents() {
    this.events = [];
  }
  /** Aparta los eventos del último apply para publicarlos solo si un bundle entero entra. */
  detachEvents() {
    return this.events.splice(0);
  }
  attachEvents(events: MockEvent[]) {
    this.events = events;
  }

  snapshotTokens(): Map<string, Map<string, bigint>> {
    const out = new Map<string, Map<string, bigint>>();
    for (const [mint, owners] of this.tokens) out.set(mint, new Map(owners));
    return out;
  }

  /** Tras un envío confirmado (o fallido en cadena): lo registra como transacción y avisa a los suscriptores de logs. */
  record(
    signature: string,
    payer: string,
    extra: {
      fee?: bigint;
      pre?: Map<string, bigint>;
      post?: Map<string, bigint>;
      preTokens?: Map<string, Map<string, bigint>>;
      postTokens?: Map<string, Map<string, bigint>>;
      err?: unknown;
    } = {},
  ): RawTx {
    const events = this.events.splice(0);
    const err = extra.err ?? null;
    const mentions = new Set<string>([payer, ...events.flatMap((e) => [e.mint, ...(e.kind === "trade" ? [e.user] : [])])]);
    const postSol = extra.post ?? this.sol;
    const deltas: Record<string, bigint> = {};
    if (extra.pre) for (const a of new Set([...extra.pre.keys(), ...postSol.keys()])) {
      const d = (postSol.get(a) ?? 0n) - (extra.pre.get(a) ?? 0n);
      if (d !== 0n) deltas[a] = d;
    }
    const tokenDeltas: Record<string, Record<string, bigint>> = {};
    if (extra.preTokens) {
      const postTok = extra.postTokens ?? this.tokens;
      for (const mint of new Set([...extra.preTokens.keys(), ...postTok.keys()])) {
        const preM = extra.preTokens.get(mint);
        const postM = postTok.get(mint);
        for (const owner of new Set([...(preM?.keys() ?? []), ...(postM?.keys() ?? [])])) {
          const d = (postM?.get(owner) ?? 0n) - (preM?.get(owner) ?? 0n);
          if (d !== 0n) (tokenDeltas[owner] ??= {})[mint] = d;
        }
      }
    }
    const jitoTipLamports = extra.pre ? extractJitoTipLamports(deltas, err) : undefined;
    const tx: RawTx & { mentions: Set<string> } = {
      signature,
      slot: this.txs.length + 1,
      blockTime: Math.floor(Date.now() / 1000),
      err,
      logs: events.map((e) => LOG_PREFIX + json(e)),
      mentions,
      fee: extra.fee,
      deltas: extra.pre ? deltas : undefined,
      tokenDeltas: extra.preTokens ? tokenDeltas : undefined,
      jitoTipLamports,
    };
    this.txs.push(tx);
    for (const m of mentions) for (const cb of this.listeners.get(m) ?? []) cb(tx);
    return tx;
  }

  apply(o: Op, TX_FEE: bigint): { ok: true; fee: bigint } | { ok: false; code: SendErrorCode; message: string } {
    if (this.priceShockPct) {
      for (const c of this.curves.values()) c.vSol = c.vSol + (c.vSol * BigInt(Math.round(this.priceShockPct * 100))) / 10_000n;
      for (const p of this.pools.values()) p.quote = p.quote + (p.quote * BigInt(Math.round(this.priceShockPct * 100))) / 10_000n;
      this.priceShockPct = 0;
    }
    this.events = [];
    const fail = (code: SendErrorCode, message: string) => ({ ok: false as const, code, message });
    const now = Date.now();
    if (o.op === "transfer") {
      // Misma regla que Solana: cada cuenta acaba en 0 o en ≥ mínimo exento de rent
      const total = o.items.reduce((a, i) => a + i.lamports, 0n);
      const left = this.balance(o.from) - total - TX_FEE;
      if (left < 0n) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para el monto y la fee de red");
      if (left > 0n && left < RENT_EXEMPT_MIN_DEFAULT) return fail("RENT", "El origen quedaría con menos del mínimo exento de rent");
      for (const i of o.items) {
        const after = this.balance(i.to) + i.lamports;
        if (after > 0n && after < RENT_EXEMPT_MIN_DEFAULT) return fail("RENT", "Un destino quedaría por debajo del mínimo exento de rent");
      }
      this.sol.set(o.from, left);
      for (const i of o.items) this.sol.set(i.to, this.balance(i.to) + i.lamports);
      return { ok: true, fee: TX_FEE };
    }
    if (o.op === "create") {
      if (this.curves.has(o.mint)) return fail("SIMULATION_FAILED", "El mint ya existe");
      const curve: Curve = { vSol: INIT.vSol, vTok: INIT.vTok, realSol: 0n, realTok: INIT.realTok, complete: false, creator: o.creator, creatorVault: 0n, name: o.name, symbol: o.symbol, mayhem: o.mayhem };
      const cost = o.devBuy > 0n ? MockLedger.costFor(curve, o.tokens) : 0n;
      if (cost > o.maxSol) return fail("SLIPPAGE", "Slippage excedido (6002 · TooMuchSolRequired): la compra exigió más SOL que el máximo configurado.");
      const need = cost + MINT_RENT + MOCK_ATA_RENT + TX_FEE;
      if (this.balance(o.creator) < need) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para crear el token");
      this.curves.set(o.mint, curve);
      if (o.uri) this.uris.set(o.mint, o.uri);
      if (o.devBuy > 0n) this.fill(o.mint, curve, o.creator, o.tokens, cost, now);
      this.sol.set(o.creator, this.balance(o.creator) - MINT_RENT - MOCK_ATA_RENT - TX_FEE);
      return { ok: true, fee: TX_FEE };
    }
    if (o.op === "token-transfer" || o.op === "burn") {
      const owner = o.op === "burn" ? o.owner : o.from;
      if (!this.curves.has(o.mint)) return fail("SIMULATION_FAILED", "El mint no existe");
      if (o.tokens <= 0n) return fail("SIMULATION_FAILED", "Cantidad inválida");
      if (this.tokenOf(o.mint, owner) < o.tokens) return fail("SIMULATION_FAILED", "No hay tokens suficientes");
      const rent = o.op === "token-transfer" && this.tokenOf(o.mint, o.to) === 0n ? MOCK_ATA_RENT : 0n;
      if (this.balance(owner) < TX_FEE + rent) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para la fee de red y la cuenta de destino");
      this.addTokens(o.mint, owner, -o.tokens);
      if (o.op === "token-transfer") this.addTokens(o.mint, o.to, o.tokens);
      else this.burned.set(o.mint, (this.burned.get(o.mint) ?? 0n) + o.tokens);
      this.sol.set(owner, this.balance(owner) - TX_FEE - rent);
      return { ok: true, fee: TX_FEE };
    }
    if (o.op === "close") {
      // REQ-WAL-010: en el mock una cuenta de token existe si hay entrada (mint, owner), aunque esté a 0
      for (const m of o.mints) if (!this.tokens.get(m)?.has(o.owner) || this.tokenOf(m, o.owner) !== 0n) return fail("SIMULATION_FAILED", "La cuenta no existe o no está vacía");
      if (this.balance(o.dest) < TX_FEE) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para la fee de red");
      for (const m of o.mints) this.tokens.get(m)!.delete(o.owner);
      this.sol.set(o.dest, this.balance(o.dest) - TX_FEE + MOCK_ATA_RENT * BigInt(o.mints.length));
      return { ok: true, fee: TX_FEE };
    }
    if (o.op === "social") {
      if (o.ids.some((id) => this.socials.has(id))) return fail("SIMULATION_FAILED", "La cuenta social ya existe");
      const cost = MOCK_SOCIAL_RENT * BigInt(o.ids.length);
      if (this.balance(o.payer) < cost + TX_FEE) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para crear las cuentas sociales");
      for (const id of o.ids) this.socials.add(id);
      this.sol.set(o.payer, this.balance(o.payer) - cost - TX_FEE);
      return { ok: true, fee: TX_FEE };
    }
    if (o.op === "share-config" || o.op === "share-update" || o.op === "distribute") {
      const c = this.curves.get(o.mint);
      if (!c) return fail("SIMULATION_FAILED", "La curva no existe");
      if (this.balance(o.payer) < TX_FEE) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para la fee de red");
      const cfg = this.sharing.get(o.mint);
      if (o.op === "share-config") {
        if (cfg) return fail("SIMULATION_FAILED", "La configuración del reparto ya existe");
        if (c.creator !== o.payer) return fail("SIMULATION_FAILED", "Solo el creador configura el reparto");
        if (this.balance(o.payer) < MOCK_SHARE_CONFIG_RENT + TX_FEE) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para la configuración del reparto");
        // el sweep: lo acumulado hasta ahora sigue siendo del creador; desde aquí cobra la configuración
        this.swept.set(o.payer, (this.swept.get(o.payer) ?? 0n) + c.creatorVault);
        c.creatorVault = 0n;
        c.creator = mockShareConfig(o.mint);
        this.sharing.set(o.mint, { admin: o.payer, revoked: false, shares: [{ address: o.payer, bps: 10_000 }] });
        this.sol.set(o.payer, this.balance(o.payer) - MOCK_SHARE_CONFIG_RENT - TX_FEE);
        return { ok: true, fee: TX_FEE };
      }
      if (!cfg) return fail("SIMULATION_FAILED", "Sharing config not found");
      if (o.op === "share-update") {
        if (cfg.revoked || cfg.admin !== o.payer) return fail("SIMULATION_FAILED", "Sin permiso para cambiar el reparto");
        if (o.shares.reduce((a, x) => a + x.bps, 0) !== 10_000 || o.shares.length > 10) return fail("SIMULATION_FAILED", "El reparto tiene que sumar 10.000 bps");
        for (const x of o.shares) if (x.address.startsWith("social-github-") && !this.socials.has(x.address.slice(14))) return fail("SIMULATION_FAILED", "Falta la cuenta social");
        cfg.shares = o.shares;
        cfg.revoked = true;
        this.sol.set(o.payer, this.balance(o.payer) - TX_FEE);
        return { ok: true, fee: TX_FEE };
      }
      const total = c.creatorVault;
      if (total < MOCK_MIN_DISTRIBUTE) return fail("SIMULATION_FAILED", "No hay comisiones suficientes para distribuir");
      c.creatorVault = 0n;
      this.sol.set(o.payer, this.balance(o.payer) - TX_FEE);
      let left = total;
      cfg.shares.forEach((x, i) => {
        const part = i === cfg.shares.length - 1 ? left : (total * BigInt(x.bps)) / 10_000n;
        left -= part;
        this.sol.set(x.address, this.balance(x.address) + part);
      });
      return { ok: true, fee: TX_FEE };
    }
    if (o.op === "claim") {
      let total = this.swept.get(o.creator) ?? 0n;
      if (this.balance(o.creator) < TX_FEE) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para la fee de red");
      this.swept.delete(o.creator);
      for (const c of this.curves.values()) if (c.creator === o.creator) (total += c.creatorVault), (c.creatorVault = 0n);
      if (total === 0n) return fail("SIMULATION_FAILED", "No hay comisiones que reclamar");
      this.sol.set(o.creator, this.balance(o.creator) + total - TX_FEE);
      return { ok: true, fee: TX_FEE };
    }
    const c = this.curves.get(o.mint);
    if (!c) return fail("SIMULATION_FAILED", "La curva no existe");
    if (o.op === "migrate") {
      if (!c.complete) return fail("SIMULATION_FAILED", "La curva aún no está completa");
      if (this.pools.has(o.mint)) return fail("SIMULATION_FAILED", "El pool ya existe");
      if (this.balance(o.payer) < TX_FEE) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para la fee de red");
      // Al pool van los tokens que quedan en la curva y el SOL real menos la fee de migración
      const sold = [...(this.tokens.get(o.mint)?.values() ?? [])].reduce((a, b) => a + b, 0n);
      this.pools.set(o.mint, { base: INIT.supply - sold, quote: c.realSol - MIGRATION_FEE });
      this.sol.set(o.payer, this.balance(o.payer) - TX_FEE);
      this.events.push({ kind: "migrate", mint: o.mint, pool: mockPoolAccount(o.mint), ts: now });
      return { ok: true, fee: TX_FEE };
    }
    const pool = this.pools.get(o.mint);
    if (c.complete && !pool) return fail("MIGRATING", "La curva está completa y la migración a PumpSwap aún no ha ocurrido");
    // En PumpSwap la "curva" son las reservas reales del pool
    const venue = pool ? { vSol: pool.quote, vTok: pool.base } : c;
    if (o.op === "buy") {
      const cost = MockLedger.costFor(venue, o.tokens);
      if (cost > o.maxSol) return fail("SLIPPAGE", "Slippage excedido (6002 · TooMuchSolRequired): la compra exigió más SOL que el máximo configurado.");
      const rent = this.tokenOf(o.mint, o.user) === 0n ? MOCK_ATA_RENT : 0n;
      if (this.balance(o.user) < cost + rent + TX_FEE) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente: monto + fees + rent");
      if (pool) {
        const net = cost - bpsOf(cost, FEE_BPS);
        pool.quote += net;
        pool.base -= o.tokens;
        c.creatorVault += bpsOf(cost, CREATOR_BPS);
        this.addTokens(o.mint, o.user, o.tokens);
        this.sol.set(o.user, this.balance(o.user) - cost);
        this.events.push({ kind: "trade", venue: "pumpswap", mint: o.mint, side: "buy", lamports: cost, feeLamports: bpsOf(cost, FEE_BPS), tokens: o.tokens, user: o.user, ts: now, marketCapLamports: mcOf(pool.quote, pool.base) });
      } else this.fill(o.mint, c, o.user, o.tokens, cost, now);
      this.sol.set(o.user, this.balance(o.user) - rent - TX_FEE);
      return { ok: true, fee: TX_FEE };
    }
    // sell
    if (this.tokenOf(o.mint, o.user) < o.tokens) return fail("SIMULATION_FAILED", "No hay tokens suficientes para vender");
    const out = MockLedger.sellOut(venue, o.tokens);
    if (out < o.minSol) return fail("SLIPPAGE", "Slippage excedido (6003 · TooLittleSolReceived): la venta devolvió menos SOL que el mínimo configurado.");
    if (this.balance(o.user) < TX_FEE) return fail("INSUFFICIENT_FUNDS", "Saldo insuficiente para la fee de red");
    const gross = out + bpsOf(out, FEE_BPS);
    if (pool) {
      pool.quote -= gross;
      pool.base += o.tokens;
    } else {
      c.vSol -= gross;
      c.vTok += o.tokens;
      c.realSol -= gross;
      c.realTok += o.tokens;
    }
    c.creatorVault += bpsOf(gross, CREATOR_BPS);
    this.addTokens(o.mint, o.user, -o.tokens);
    this.sol.set(o.user, this.balance(o.user) + out - TX_FEE);
    const mc = pool ? mcOf(pool.quote, pool.base) : mcOf(c.vSol, c.vTok);
    this.events.push({ kind: "trade", venue: pool ? "pumpswap" : "curve", mint: o.mint, side: "sell", lamports: out, feeLamports: bpsOf(out, FEE_BPS), tokens: o.tokens, user: o.user, ts: now, marketCapLamports: mc });
    return { ok: true, fee: TX_FEE };
  }

  private fill(mint: string, c: Curve, user: string, tokens: bigint, cost: bigint, now: number) {
    const net = cost - bpsOf(cost, FEE_BPS);
    c.vSol += net;
    c.vTok -= tokens;
    c.realSol += net;
    c.realTok -= tokens;
    c.creatorVault += bpsOf(cost, CREATOR_BPS);
    this.addTokens(mint, user, tokens);
    this.sol.set(user, this.balance(user) - cost);
    this.events.push({ kind: "trade", venue: "curve", mint, side: "buy", lamports: cost, feeLamports: bpsOf(cost, FEE_BPS), tokens, user, ts: now, marketCapLamports: mcOf(c.vSol, c.vTok) });
    if (c.realTok === 0n) {
      c.complete = true;
      this.events.push({ kind: "complete", mint, ts: now });
    }
  }
}

function quoteOf(c: Curve, pool: Pool | undefined, side: "buy" | "sell", amount: bigint, slippagePct: number): CurveQuote {
  const v = pool ? { vSol: pool.quote, vTok: pool.base, realTok: pool.base } : c;
  const before = mcOf(v.vSol, v.vTok);
  let out: bigint, limit: bigint, after: { vSol: bigint; vTok: bigint; realTok: bigint };
  if (side === "buy") {
    out = MockLedger.buyOut(v, amount);
    // Igual que el SDK: máximo de SOL = monto enviado × (1 + slippage %)
    limit = withSlip(amount, slippagePct, true);
    after = { vSol: v.vSol + (amount - bpsOf(amount, FEE_BPS)), vTok: v.vTok - out, realTok: v.realTok - out };
  } else {
    out = MockLedger.sellOut(v, amount);
    limit = withSlip(out, slippagePct, false);
    after = { vSol: v.vSol - out, vTok: v.vTok + amount, realTok: v.realTok + amount };
  }
  const mc = mcOf(after.vSol, after.vTok);
  return {
    side,
    venue: pool ? "pumpswap" : "curve",
    amountIn: amount,
    amountOut: out,
    limit,
    slippagePct,
    priceImpactPct: Number(((mc - before) * 10_000n) / before) / 100,
    marketCapLamports: mc,
    graduationPct: pool ? 100 : Number(((INIT.realTok - after.realTok) * 10_000n) / INIT.realTok) / 100,
    complete: pool ? true : after.realTok === 0n,
  };
}

const migratingError = () => Object.assign(new Error("La curva está completa y la migración a PumpSwap aún no ha ocurrido. Espera a que exista el pool."), { code: "MIGRATING" });

export function createMockEnv(sign: MessageSigner, ledger = new MockLedger(), priority: (owner?: string) => number = () => 0, db?: () => DB, jito: (owner?: string) => JitoConfig = () => JITO_OFF): ChainEnv & { ledger: MockLedger } {
  const feeOf = (tx: PreparedTx, owner?: string) => txFee(tx.signers.length, tx.cuLimit ?? 400_000, priority(owner));
  const fresh = (): Curve => ({ vSol: INIT.vSol, vTok: INIT.vTok, realSol: 0n, realTok: INIT.realTok, complete: false, creator: "", creatorVault: 0n, name: "", symbol: "", mayhem: false });
  const curve = (mint: string) => {
    const c = ledger.curves.get(mint);
    if (!c) throw Object.assign(new Error("Este token no es de Pump.fun: no tiene bonding curve."), { statusCode: 404 });
    return c;
  };
  const tradable = (mint: string) => {
    const c = curve(mint);
    const pool = ledger.pools.get(mint);
    if (c.complete && !pool) throw migratingError();
    return { c, pool };
  };
  const vTokEnd = INIT.vTok - INIT.realTok;
  const gradMc = (((INIT.vSol * INIT.vTok) / vTokEnd) * INIT.supply) / vTokEnd;

  const adapter: LaunchpadAdapter = {
    capabilities: () => ({ id: "mock", name: "Pump.fun (mock)", chain: "solana", modes: ["classic", "mayhem"], quotes: ["SOL"], bundleInSameTx: true, customMint: true, tokenDecimals: 6, graduatesTo: "PumpSwap" }),
    quoteCreate: async ({ devBuyLamports, slippagePct }) => quoteOf(fresh(), undefined, "buy", devBuyLamports, slippagePct),
    quote: async ({ mint, side, amount, slippagePct }) => {
      const { c, pool } = tradable(mint);
      return quoteOf(c, pool, side, amount, slippagePct);
    },
    quoteLaunch: async ({ devBuyLamports, buys }): Promise<LaunchQuote> => {
      const c = fresh();
      const step = (l: bigint) => {
        if (l <= 0n) return 0n;
        const out = MockLedger.buyOut(c, l);
        const net = l - bpsOf(l, FEE_BPS);
        c.vSol += net;
        c.vTok -= out;
        c.realTok -= out;
        return out;
      };
      const devTokens = step(devBuyLamports);
      const buyTokens = buys.map(step);
      return { devTokens, buyTokens, supply: INIT.supply, marketCapLamports: mcOf(c.vSol, c.vTok), graduationPct: Number(((INIT.realTok - c.realTok) * 10_000n) / INIT.realTok) / 100, padFeeBps: Number(FEE_BPS) };
    },
    launchSim: async () => {
      const c = fresh();
      return {
        buy: (l) => {
          if (l <= 0n || c.realTok <= 0n) return 0n;
          const out = MockLedger.buyOut(c, l);
          c.vSol += l - bpsOf(l, FEE_BPS);
          c.vTok -= out;
          c.realTok -= out;
          return out;
        },
        sell: (tokens) => {
          if (tokens <= 0n) return 0n;
          const k = c.vSol * c.vTok;
          const gross = c.vSol - k / (c.vTok + tokens);
          const out = MockLedger.sellOut(c, tokens);
          c.vSol -= gross;
          c.vTok += tokens;
          c.realTok += tokens;
          return out;
        },
        marketCapLamports: () => mcOf(c.vSol, c.vTok),
        graduationPct: () => Number(((INIT.realTok - c.realTok) * 10_000n) / INIT.realTok) / 100,
      };
    },
    buildCreateTx: async (p) => {
      const q = quoteOf(fresh(), undefined, "buy", p.devBuyLamports, p.slippagePct);
      return { kind: "create", payer: p.creator, signers: [p.creator, p.mint], mint: p.mint, quote: q, payload: { op: "create", mint: p.mint, creator: p.creator, devBuy: p.devBuyLamports, tokens: q.amountOut, maxSol: q.limit, name: p.name, symbol: p.symbol, uri: p.uri, mayhem: p.mayhem } satisfies Op };
    },
    buildBuyTx: async (p) => {
      const { c, pool } = tradable(p.mint);
      const q = quoteOf(c, pool, "buy", p.lamports, p.slippagePct);
      return { kind: "buy", payer: p.user, signers: [p.user], mint: p.mint, quote: q, payload: { op: "buy", mint: p.mint, user: p.user, tokens: q.amountOut, maxSol: q.limit } satisfies Op };
    },
    // La curva todavía no existe: se cotiza en una copia, en el mismo orden en que el bundle las aplicará.
    buildLaunchBundleBuys: async (p) => {
      const curve: Curve = { ...fresh(), creator: p.creator, mayhem: p.mayhem };
      const take = (lamports: bigint) => {
        if (lamports <= 0n) return 0n;
        const q = quoteOf(curve, undefined, "buy", lamports, p.slippagePct);
        const cost = MockLedger.costFor(curve, q.amountOut);
        const net = cost - bpsOf(cost, FEE_BPS);
        curve.vSol += net;
        curve.vTok -= q.amountOut;
        curve.realSol += net;
        curve.realTok -= q.amountOut;
        return q;
      };
      take(p.devBuyLamports);
      return p.buys.map((b) => {
        const q = quoteOf(curve, undefined, "buy", b.lamports, p.slippagePct);
        const cost = MockLedger.costFor(curve, q.amountOut);
        const net = cost - bpsOf(cost, FEE_BPS);
        curve.vSol += net;
        curve.vTok -= q.amountOut;
        curve.realSol += net;
        curve.realTok -= q.amountOut;
        return { kind: "buy" as const, payer: b.user, signers: [b.user], mint: p.mint, quote: q, payload: { op: "buy", mint: p.mint, user: b.user, tokens: q.amountOut, maxSol: q.limit } satisfies Op };
      });
    },
    buildSellTx: async (p) => {
      const { c, pool } = tradable(p.mint);
      const q = quoteOf(c, pool, "sell", p.tokens, p.slippagePct);
      return { kind: "sell", payer: p.user, signers: [p.user], mint: p.mint, quote: q, payload: { op: "sell", mint: p.mint, user: p.user, tokens: p.tokens, minSol: q.limit } satisfies Op };
    },
    claimableFees: async (creators) => {
      const out = new Map<string, bigint>();
      for (const cr of creators) out.set(cr, (ledger.swept.get(cr) ?? 0n) + [...ledger.curves.values()].filter((c) => c.creator === cr).reduce((a, c) => a + c.creatorVault, 0n));
      return out;
    },
    buildTokenTransferTx: async ({ mint, from, to, tokens }) => {
      curve(mint);
      const rentLamports = ledger.tokenOf(mint, to) === 0n ? MOCK_ATA_RENT : 0n;
      return { kind: "token-transfer", payer: from, signers: [from], mint, cuLimit: 60_000, payload: { op: "token-transfer", mint, from, to, tokens } satisfies Op, rentLamports };
    },
    buildBurnTx: async ({ mint, owner, tokens }) => {
      curve(mint);
      return { kind: "burn", payer: owner, signers: [owner], mint, cuLimit: 30_000, payload: { op: "burn", mint, owner, tokens } satisfies Op };
    },
    buildClaimTx: async ({ creator }) => ({ kind: "claim", payer: creator, signers: [creator], payload: { op: "claim", creator } satisfies Op }),
    claimRent: async () => ({ upfront: 0n, kept: 0n }),
    buildCloseAccountsTx: async ({ owner, dest, accounts }) => ({ kind: "close-accounts", payer: dest, signers: dest === owner ? [owner] : [dest, owner], cuLimit: 5_000 + 6_000 * accounts.length, payload: { op: "close", owner, dest, mints: accounts.map((a) => a.mint) } satisfies Op }),
    tokenInfo: async (mint): Promise<TokenInfo> => {
      const c = curve(mint);
      const pool = ledger.pools.get(mint);
      const venue = pool ? "pumpswap" : c.complete ? "migrating" : "curve";
      const [q, t] = pool ? [pool.quote, pool.base] : [c.vSol, c.vTok];
      return {
        mint,
        venue,
        tokenProgram: "mock-token-2022",
        decimals: 6,
        supply: INIT.supply - (ledger.burned.get(mint) ?? 0n),
        creator: c.creator,
        mayhem: c.mayhem,
        priceLamports: venue === "migrating" ? 0 : (Number(q) / Number(t)) * 1e6,
        marketCapLamports: venue === "migrating" ? gradMc : mcOf(q, t),
        graduationPct: c.complete ? 100 : Number(((INIT.realTok - c.realTok) * 10_000n) / INIT.realTok) / 100,
        graduationMcLamports: gradMc,
        reserves: { quote: q, token: t },
        systemOwners: [{ owner: mockCurveAccount(mint), label: "Bonding curve" }, ...(pool ? [{ owner: mockPoolAccount(mint), label: "Pool de PumpSwap" }] : [])],
        curveAccount: mockCurveAccount(mint),
        pool: pool ? mockPoolAccount(mint) : null,
        padFeeBps: venue === "migrating" ? 0 : Number(FEE_BPS),
        metadata: { name: c.name, symbol: c.symbol, uri: "" },
      };
    },
    parseEvents: (tx, ctx) => {
      if (tx.err) return [];
      const out: ChainEvent[] = [];
      tx.logs.forEach((l) => {
        if (!l.startsWith(LOG_PREFIX)) return;
        const e = unjson(l.slice(LOG_PREFIX.length)) as MockEvent;
        if (ctx?.mint && e.mint !== ctx.mint) return;
        out.push({ ...e, index: out.length } as ChainEvent);
      });
      return out;
    },
    tradeAccountsRent: async ({ mint, user, side }) => (side === "buy" && ledger.tokenOf(mint, user) === 0n ? MOCK_ATA_RENT : 0n),
    buildMigrateTx: async ({ mint, payer }) => ({ kind: "migrate", payer, signers: [payer], mint, cuLimit: 600_000, payload: { op: "migrate", mint, payer } satisfies Op }),
    feeRecipientAddress: (r) => (r.kind === "wallet" ? r.address : mockSocialAccount(r.userId)),
    feeShareNext: async ({ mint, creator, shares }) => {
      const tx = (step: "social" | "config" | "shares", payload: Op, rentLamports: bigint) => ({ step, rentLamports, tx: { kind: "fee-share" as const, payer: creator, signers: [creator], mint, cuLimit: 200_000, payload } });
      const missing = [...new Set(shares.flatMap((x) => (x.recipient.kind === "github" ? [x.recipient.userId] : [])))].filter((id) => !ledger.socials.has(id));
      if (missing.length) return tx("social", { op: "social", payer: creator, ids: missing.slice(0, 5) }, MOCK_SOCIAL_RENT * BigInt(Math.min(5, missing.length)));
      const want = shares.map((x) => ({ address: x.recipient.kind === "wallet" ? x.recipient.address : mockSocialAccount(x.recipient.userId), bps: x.bps }));
      const cfg = ledger.sharing.get(mint);
      if (cfg?.revoked) {
        const same = cfg.shares.length === want.length && want.every((w) => cfg.shares.some((h) => h.address === w.address && h.bps === w.bps));
        return { step: same ? "done" : "mismatch", shareholders: cfg.shares };
      }
      if (!cfg) return tx("config", { op: "share-config", mint, payer: creator }, MOCK_SHARE_CONFIG_RENT);
      return tx("shares", { op: "share-update", mint, payer: creator, shares: want }, 0n);
    },
    feeShareCost: async ({ shares }) => {
      const missing = [...new Set(shares.flatMap((x) => (x.recipient.kind === "github" ? [x.recipient.userId] : [])))].filter((id) => !ledger.socials.has(id)).length;
      return { rentLamports: MOCK_SHARE_CONFIG_RENT + MOCK_SOCIAL_RENT * BigInt(missing), txs: Math.ceil(missing / 5) + 2 };
    },
    feeShareVault: async (mint) => {
      if (!ledger.sharing.has(mint)) return null;
      const v = ledger.curves.get(mint)?.creatorVault ?? 0n;
      return { distributable: v, minimum: MOCK_MIN_DISTRIBUTE, canDistribute: v >= MOCK_MIN_DISTRIBUTE };
    },
    buildDistributeTx: async ({ mint, payer }) => ({ kind: "distribute", payer, signers: [payer], mint, cuLimit: 300_000, payload: { op: "distribute", mint, payer } satisfies Op }),
  };

  // Como el sender real: una clave de envío de otra cuenta es «No encontrado».
  const ownKey = (key: string, owner: string) => {
    const r = db?.().prepare("SELECT user_id FROM tx WHERE idempotency_key = ?").get(key) as { user_id: string } | undefined; // owner: por clave
    if (r && r.user_id !== owner) throw notFound();
  };

  const sender: TxSender = {
    send: async (tx: PreparedTx, { idempotencyKey, owner, gen, guard, simulateOnly, watch, tipLamports: tipOverride }) => {
      // como el sender real: si la cuenta se desactivó desde que se autorizó el trabajo, no sale nada
      if (ledger.sendDelayMs) await new Promise((r) => setTimeout(r, ledger.sendDelayMs));
      if (db && !simulateOnly) assertActive(db(), owner, gen);
      if (!simulateOnly && guard && !guard()) throw new VaultError("ACCOUNT_DISABLED", "La cuenta ya no tiene permiso para esto: no se envía nada.");
      ownKey(idempotencyKey, owner);
      const prev = ledger.sent.get(idempotencyKey);
      if (prev && prev.status === "confirmed") return { ...prev, reused: true };
      // Firmar con la bóveda igual que el sender real (falla si alguna clave no está)
      const msg = new TextEncoder().encode(`${idempotencyKey}:${json(tx.payload)}`);
      for (const s of tx.signers) sign(owner, s, msg);
      let f = ledger.failures.shift();
      if (f === "BLOCKHASH_EXPIRED") f = ledger.failures.shift(); // el sender re-firma con un blockhash nuevo y reintenta
      if (f === "RPC_DOWN") return { status: "pending", message: "Fallo inyectado: RPC caído (no se envió nada)" };
      if (f) return { status: "failed", code: f, message: `Fallo inyectado: ${f}` };
      // Jito (F2 · bloque 5): la propina va en la misma «tx» que la operación: o entran las dos o ninguna
      const tip = tipOverride ?? tipFor(tx.kind, jito(owner));
      const snap = () => structuredClone({ sol: ledger.sol, tokens: ledger.tokens, curves: ledger.curves, pools: ledger.pools, burned: ledger.burned, swept: ledger.swept, socials: ledger.socials, sharing: ledger.sharing });
      const applyWithTip = (): ReturnType<MockLedger["apply"]> => {
        const before = tip > 0n ? snap() : null;
        const r = ledger.apply(tx.payload as Op, feeOf(tx, owner));
        if (!r.ok || tip === 0n) return r;
        if (ledger.balance(tx.payer) < tip) {
          Object.assign(ledger, before);
          ledger.discardEvents();
          return { ok: false, code: "INSUFFICIENT_FUNDS", message: "Saldo insuficiente para el monto, las fees y la propina de Jito." };
        }
        const to = tipAccountFor(idempotencyKey).toBase58();
        ledger.sol.set(tx.payer, ledger.balance(tx.payer) - tip);
        ledger.sol.set(to, ledger.balance(to) + tip);
        return r;
      };
      if (simulateOnly) {
        const snapshot = snap();
        const r = applyWithTip();
        const post = watch ? ledger.balance(watch) : undefined;
        Object.assign(ledger, snapshot);
        ledger.discardEvents(); // una simulación no emite nada
        return r.ok ? { status: "simulated", tipLamports: tip, ...(post !== undefined ? { postLamports: post } : {}) } : { status: "failed", code: r.code, message: r.message };
      }
      const tSend0 = Date.now();
      const pre = new Map(ledger.sol);
      const preTokens = ledger.snapshotTokens();
      const r = applyWithTip();
      const sendMs = Math.max(0, Date.now() - tSend0);
      const res: SendResult = r.ok
        ? { status: "confirmed", signature: `mock${++ledger.seq}`, feeLamports: r.fee, tipLamports: tip, timings: { sendMs, confirmMs: 0 } }
        : { status: "failed", code: r.code, message: r.message, timings: { sendMs } };
      if (res.status === "confirmed") {
        ledger.record(res.signature, tx.payer, { fee: r.ok ? r.fee : undefined, pre, preTokens });
        // Igual que el sender real: archivar intento previo fallido si tenía otra firma y limpiar metadatos indexados
        const now = Date.now();
        const prevRow = db?.().prepare("SELECT * FROM tx WHERE idempotency_key = ? AND user_id = ?").get(idempotencyKey, owner) as
          | { kind: string; signature: string | null; status: string; fee_lamports: number | null; chain_fee: number | null; own_delta: number | null; block_time: number | null; indexed_at: number | null; payer: string | null; mint: string | null; error_code: string | null; error: string | null; created_at: number; updated_at: number }
          | undefined;
        if (prevRow && prevRow.status === "FAILED" && prevRow.signature && prevRow.signature !== res.signature) {
          // owner: copia del mismo owner antes de sobrescribir en reintento
          db?.()
            .prepare(
              `INSERT OR IGNORE INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, chain_fee, own_delta, block_time, indexed_at, payer, mint, error_code, error, created_at, updated_at, user_id)
               VALUES(?, ?, ?, 'FAILED', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(`${idempotencyKey}:attempt:${prevRow.signature.slice(0, 16)}`, prevRow.kind, prevRow.signature, prevRow.fee_lamports, prevRow.chain_fee, prevRow.own_delta, prevRow.block_time, prevRow.indexed_at, prevRow.payer, prevRow.mint, prevRow.error_code, prevRow.error, prevRow.created_at, prevRow.updated_at, owner);
        }
        db?.()
          .prepare(
            `INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(idempotency_key) DO UPDATE SET signature = excluded.signature, status = 'CONFIRMED', fee_lamports = excluded.fee_lamports, tip_lamports = excluded.tip_lamports, chain_fee = NULL, own_delta = NULL, block_time = NULL, indexed_at = NULL, error_code = NULL, error = NULL, updated_at = excluded.updated_at WHERE tx.user_id = excluded.user_id`,
          )
          .run(idempotencyKey, tx.kind, res.signature, Number(res.feeLamports ?? 0n), Number(tip), tx.payer, tx.mint ?? null, now, now, owner);
      }
      ledger.sent.set(idempotencyKey, res);
      return res;
    },
    sendBundle: async (items, { owner, gen, bundleKey }) => {
      if (db) assertActive(db(), owner, gen);
      for (const it of items) ownKey(it.idempotencyKey, owner);
      const prev = ledger.bundles.get(bundleKey);
      if (prev?.status === "confirmed") return { ...prev, reused: true };
      if (items.length < 1 || items.length > 5) return { status: "failed", code: "SIMULATION_FAILED", message: "Un bundle admite de 1 a 5 transacciones." };
      const cfg = jito(owner);
      if (!cfg.enabled || cfg.tipLamports < 1000n) return { status: "failed", code: "SIMULATION_FAILED", message: "Sin Jito activo no se simula el bundle. No se ha aplicado nada." };
      for (const it of items) {
        const msg = new TextEncoder().encode(`${it.idempotencyKey}:${json(it.tx.payload)}`);
        for (const s of it.tx.signers) sign(owner, s, msg);
      }
      const snap = () => structuredClone({ sol: ledger.sol, tokens: ledger.tokens, curves: ledger.curves, pools: ledger.pools, burned: ledger.burned, swept: ledger.swept, socials: ledger.socials, sharing: ledger.sharing });
      const before = snap();
      const tip = bundleTipFor(cfg);
      const signatures: string[] = [];
      const staged: {
        signature: string;
        payer: string;
        fee: bigint;
        pre: Map<string, bigint>;
        post: Map<string, bigint>;
        preTokens: Map<string, Map<string, bigint>>;
        postTokens: Map<string, Map<string, bigint>>;
        tip: bigint;
        key: string;
        kind: PreparedTx["kind"];
        mint: string | undefined;
        held: ReturnType<MockLedger["detachEvents"]>;
      }[] = [];
      const restore = () => {
        Object.assign(ledger, before);
        ledger.discardEvents();
      };
      for (let i = 0; i < items.length; i++) {
        if (ledger.failBundleAt === i) {
          ledger.failBundleAt = null;
          restore();
          return { status: "failed", code: "SIMULATION_FAILED", message: `Fallo inyectado en la transacción ${i} del bundle. No se aplicó ninguna.` };
        }
        const last = i === items.length - 1;
        const payer = items[i].tx.payer;
        const pre = new Map(ledger.sol);
        const preTokens = ledger.snapshotTokens();
        const r = ledger.apply(items[i].tx.payload as Op, feeOf(items[i].tx, owner));
        if (!r.ok) {
          restore();
          return { status: "failed", code: r.code, message: r.message };
        }
        if (last) {
          if (ledger.balance(payer) < tip) {
            restore();
            return { status: "failed", code: "INSUFFICIENT_FUNDS", message: "Saldo insuficiente para la propina única del bundle." };
          }
          const to = tipAccountFor(bundleKey).toBase58();
          ledger.sol.set(payer, ledger.balance(payer) - tip);
          ledger.sol.set(to, ledger.balance(to) + tip);
        }
        const signature = `mock${++ledger.seq}`;
        signatures.push(signature);
        staged.push({
          signature,
          payer,
          fee: r.fee,
          pre,
          post: new Map(ledger.sol),
          preTokens,
          postTokens: ledger.snapshotTokens(),
          tip: last ? tip : 0n,
          key: items[i].idempotencyKey,
          kind: items[i].tx.kind,
          mint: items[i].tx.mint,
          held: ledger.detachEvents(),
        });
      }
      const now = Date.now();
      const tBundleSend = Date.now();
      for (const s of staged) {
        ledger.attachEvents(s.held);
        ledger.record(s.signature, s.payer, { fee: s.fee, pre: s.pre, post: s.post, preTokens: s.preTokens, postTokens: s.postTokens });
        db?.()
          .prepare(
            `INSERT INTO tx(idempotency_key, kind, signature, status, fee_lamports, tip_lamports, payer, mint, created_at, updated_at, user_id) VALUES(?, ?, ?, 'CONFIRMED', ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(idempotency_key) DO UPDATE SET signature = excluded.signature, status = 'CONFIRMED', fee_lamports = excluded.fee_lamports, tip_lamports = excluded.tip_lamports, chain_fee = NULL, own_delta = NULL, block_time = NULL, indexed_at = NULL, error_code = NULL, error = NULL, updated_at = excluded.updated_at WHERE tx.user_id = excluded.user_id`,
          )
          .run(s.key, s.kind, s.signature, Number(s.fee), Number(s.tip), s.payer, s.mint ?? null, now, now, owner);
      }
      const res = { status: "confirmed" as const, signatures, bundleId: null, simulated: true, tipLamports: tip, timings: { sendMs: Math.max(0, Date.now() - tBundleSend), confirmMs: 0 } };
      ledger.bundles.set(bundleKey, res);
      return res;
    },
  };

  const holdersOf = (mint: string) => {
    curve(mint);
    const own = [...(ledger.tokens.get(mint) ?? new Map<string, bigint>())].map(([owner, amount]) => ({ owner, amount })).filter((h) => h.amount > 0n);
    const held = own.reduce((a, h) => a + h.amount, 0n);
    const pool = ledger.pools.get(mint);
    const sys = pool ? [{ owner: mockPoolAccount(mint), amount: pool.base }] : [{ owner: mockCurveAccount(mint), amount: INIT.supply - held }];
    return [...own, ...sys].filter((h) => h.amount > 0n);
  };

  const reader: ChainReader = {
    balances: async (addrs) => new Map(addrs.map((a) => [a, ledger.balance(a)])),
    tokenBalance: async (mint, owner) => ledger.tokenOf(mint, owner),
    emptyTokenAccounts: async (owner) =>
      [...ledger.tokens]
        .filter(([, m]) => m.has(owner) && m.get(owner) === 0n)
        .map(([mint]) => ({ address: mockTokenAccount(mint, owner), mint, program: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", lamports: MOCK_ATA_RENT })),
    tokenBalances: async (mint, owners) => new Map(owners.map((o) => [o, ledger.tokenOf(mint, o)])),
    holders: async (mint) => ({ complete: true, items: holdersOf(mint) }),
    accountExists: async (a) => ledger.curves.has(a) || ledger.balance(a) > 0n,
    tokenMetadata: async (mint) => {
      const c = ledger.curves.get(mint);
      return c ? { name: c.name, symbol: c.symbol, uri: ledger.uris.get(mint) ?? "" } : null;
    },
    airdrop: async (a, l) => void ledger.sol.set(a, ledger.balance(a) + l),
    signatures: async (address, { until, before, limit }) => {
      const list = ledger.txs.filter((t) => t.mentions.has(address)).reverse();
      let start = 0;
      if (before) start = list.findIndex((t) => t.signature === before) + 1;
      const out = [];
      for (const t of list.slice(start)) {
        if (t.signature === until || out.length >= limit) break;
        out.push({ signature: t.signature, slot: t.slot, blockTime: t.blockTime, err: null });
      }
      return out;
    },
    transactions: async (sigs) => sigs.map((s) => ledger.txs.find((t) => t.signature === s)).filter((t): t is NonNullable<typeof t> => !!t),
    onLogs: (address, cb) => {
      const set = ledger.listeners.get(address) ?? new Set();
      set.add(cb);
      ledger.listeners.set(address, set);
      return () => void set.delete(cb);
    },
    solUsd: async () => ({ usd: MOCK_SOL_USD, publishedAt: Date.now() }),
    tokenAccountRent: async () => MOCK_ATA_RENT,
  };
  const transfers: TransferBuilder = {
    build: async (from, items) =>
      chunkTransfers(from, items).map((chunk) => ({ kind: "transfer", payer: from, signers: [from], cuLimit: transferCuLimit(chunk.length), payload: { op: "transfer", from, items: chunk } satisfies Op })),
    feeOf,
    rentExemptMin: async () => RENT_EXEMPT_MIN_DEFAULT,
  };
  const launchAlt = {
    status: async () => ({ ready: true, address: null, keys: 0, rentLamports: 0n }),
    ensure: async () => ({ address: "mock", created: false }),
    // el mock no necesita tabla de direcciones: no hay nada que cerrar
    closing: async () => ({ current: null, closing: null }),
    deactivate: async (): Promise<SendResult> => ({ status: "failed", code: "SIMULATION_FAILED", message: "El mock no usa tabla de direcciones." }),
    close: async (): Promise<SendResult> => ({ status: "failed", code: "SIMULATION_FAILED", message: "El mock no usa tabla de direcciones." }),
  };
  return { adapter, sender, reader, ledger, transfers, launchAlt };
}
