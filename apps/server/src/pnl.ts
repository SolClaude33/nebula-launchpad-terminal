// REQ-DASH-001/002: dashboard y P&L locales.
// - `indexOwn()` lee de la cadena cada envío propio confirmado (tabla `tx`): la fee real (meta.fee) y la
//   variación de SOL de las wallets propias (post − pre). Si el envío es de un token, sus trades se
//   indexan con el decodificador del Live aunque nunca se haya abierto su Live Workspace.
// - `summary()` calcula el P&L con coste medio sobre la posición conjunta de las wallets propias:
//   realizado (ventas − coste base de lo vendido) − fees de red − propinas Jito + comisiones reclamadas.
//   Las fees de Pump.fun y PumpSwap ya van dentro de cada compra y venta. La propina de Jito de cada envío se guarda
//   en tx.tip_lamports (F2 · bloque 5) y se resta aparte. El rent de las cuentas que
//   crean las compras y la creación del token se informa aparte (rent = flujo de trades − fee − propina − Δ SOL).
//   La posición abierta se valora al precio actual y no entra en el P&L del período.
import type { DB } from "./db";
import type { ChainManager } from "./chain-manager";
import type { Live } from "./live";
import type { Vault } from "./signer";
import type { TokenInfo } from "./chain/types";
import { Drafts } from "./drafts";
import { ownAddresses, notFound } from "./owner";

export type Period = "24h" | "7d" | "30d" | "1y" | "all";
const PERIOD_MS: Record<Period, number> = { "24h": 24 * 3600_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, "1y": 365 * 86_400_000, all: Infinity };
const HOUR = 3600_000;
const DAY = 86_400_000;

type TxRow = { signature: string; status: string; kind: string; mint: string | null; fee: number; tip: number; own_delta: number | null; at: number };
type TradeRow = { mint: string; signature: string; side: "buy" | "sell"; lamports: string; tokens: string; fee: string; ts: number };

export class Pnl {
  private indexing: Promise<number> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private prices = new Map<string, { at: number; v: TokenInfo | null; p: Promise<TokenInfo | null> | null }>();
  /** saldos por usuario (multiusuario: cada cuenta ve solo los de sus wallets) */
  private bal = new Map<string, { at: number; key: string; v: Map<string, bigint> }>();
  /** Backoff por firma para tx sin metadatos en RPC (evita inanición y bucles RPC sin inventar fee 0). */
  private sigBackoff = new Map<string, { attempts: number; nextAt: number }>();
  /** Cursores rotativos de paginación justa para no atascarse en los primeros N pendientes. */
  private confirmedOffset = 0;
  private failedOffset = 0;

  constructor(
    private db: () => DB,
    private chain: ChainManager,
    private live: Live,
    private vault: Vault,
    private log: (m: string) => void,
    private clock: () => number = Date.now,
  ) {}

  start(intervalMs = 20_000) {
    this.timer ??= setInterval(() => {
      if (this.vault.isUnlocked()) void this.indexOwn().catch(() => {});
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Envíos confirmados sin indexar; con `userId`, solo los de esa cuenta. */
  pending(userId?: string) {
    if (userId) return (this.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE status = 'CONFIRMED' AND signature IS NOT NULL AND indexed_at IS NULL AND user_id = ?").get(userId) as { n: number }).n;
    // owner: recuento global del indexador (no devuelve datos de ninguna cuenta)
    return (this.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE status = 'CONFIRMED' AND signature IS NOT NULL AND indexed_at IS NULL").get() as { n: number }).n;
  }

  /** Envíos fallidos con firma cuya fee real en cadena aún no se ha podido verificar. */
  pendingFailed(userId?: string) {
    if (userId) return (this.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE status = 'FAILED' AND signature IS NOT NULL AND indexed_at IS NULL AND user_id = ?").get(userId) as { n: number }).n;
    // owner: recuento global del indexador (no devuelve datos de ninguna cuenta)
    return (this.db().prepare("SELECT COUNT(*) AS n FROM tx WHERE status = 'FAILED' AND signature IS NOT NULL AND indexed_at IS NULL").get() as { n: number }).n;
  }

  private bumpBackoff(sig: string, now: number, isFailed: boolean) {
    const prev = this.sigBackoff.get(sig) ?? { attempts: 0, nextAt: 0 };
    const attempts = Math.min(10, prev.attempts + 1);
    const base = isFailed ? 15_000 : 10_000;
    const cap = isFailed ? 1_800_000 : 300_000;
    const delay = Math.min(cap, base * 2 ** (attempts - 1));
    this.sigBackoff.set(sig, { attempts, nextAt: now + delay });
  }

  /** Selección justa y acotada por páginas con rotación determinista, saltando filas en backoff. */
  private selectDueTxRows(
    db: DB,
    status: "CONFIRMED" | "FAILED",
    cap: number,
    now: number,
  ): { k: string; status: string; kind: string; signature: string; mint: string | null; user_id: string; updated_at: number }[] {
    type PendingTxRow = { k: string; status: string; kind: string; signature: string; mint: string | null; user_id: string; updated_at: number };
    const pageSize = 200;
    const maxScan = Math.max(1000, cap * 10);
    // owner: indexador interno sobre todas las cuentas; cada fila se indexa únicamente con las wallets de su propio user_id
    const sql =
      status === "CONFIRMED"
        ? "SELECT idempotency_key AS k, status, kind, signature, mint, user_id, updated_at FROM tx WHERE status = 'CONFIRMED' AND signature IS NOT NULL AND indexed_at IS NULL ORDER BY created_at ASC, idempotency_key ASC LIMIT ? OFFSET ?"
        : "SELECT idempotency_key AS k, status, kind, signature, mint, user_id, updated_at FROM tx WHERE status = 'FAILED' AND signature IS NOT NULL AND indexed_at IS NULL ORDER BY updated_at DESC, idempotency_key DESC LIMIT ? OFFSET ?";
    const stmt = db.prepare(sql);
    const startOffset = status === "CONFIRMED" ? this.confirmedOffset : this.failedOffset;
    const picked: PendingTxRow[] = [];
    const seenKeys = new Set<string>();
    let offset = startOffset;
    let scanned = 0;
    let wrapped = false;
    let nextOffset = startOffset;

    while (picked.length < cap && scanned < maxScan) {
      const page = stmt.all(pageSize, offset) as PendingTxRow[];
      if (page.length === 0) {
        if (offset === 0 || wrapped) {
          nextOffset = 0;
          break;
        }
        offset = 0;
        wrapped = true;
        nextOffset = 0;
        continue;
      }
      let consumedInPage = 0;
      for (const r of page) {
        consumedInPage++;
        scanned++;
        if (wrapped && offset + consumedInPage > startOffset) {
          nextOffset = 0;
          scanned = maxScan;
          break;
        }
        if (seenKeys.has(r.k)) continue;
        seenKeys.add(r.k);
        const b = this.sigBackoff.get(r.signature);
        if (!b || b.nextAt <= now) {
          picked.push(r);
          if (picked.length >= cap) {
            nextOffset = offset + consumedInPage;
            break;
          }
        }
        if (scanned >= maxScan) {
          nextOffset = offset + consumedInPage;
          break;
        }
      }
      if (picked.length >= cap || scanned >= maxScan) break;
      if (page.length < pageSize) {
        if (startOffset > 0 && !wrapped) {
          offset = 0;
          wrapped = true;
          nextOffset = 0;
        } else {
          nextOffset = 0;
          break;
        }
      } else {
        offset += page.length;
        nextOffset = offset;
      }
    }

    if (status === "CONFIRMED") this.confirmedOffset = nextOffset;
    else this.failedOffset = nextOffset;
    return picked;
  }

  /** Lee de la cadena los envíos propios confirmados (y fallidos con firma) que aún no tienen fee real ni Δ SOL. Devuelve los confirmados pendientes. */
  indexOwn(max = 500): Promise<number> {
    this.indexing ??= this.doIndex(max).finally(() => (this.indexing = null));
    return this.indexing;
  }

  private async doIndex(max: number) {
    const db = this.db();
    const now = this.clock();
    // Priorizar CONFIRMED (nunca bloqueados por FAILED sin metadatos) y avanzar con paginación justa en ambos conjuntos
    const confirmedRows = this.selectDueTxRows(db, "CONFIRMED", max, now);
    const failedCap = Math.min(50, max);
    const failedRows = this.selectDueTxRows(db, "FAILED", failedCap, now);
    const rows = [...confirmedRows, ...failedRows];
    if (rows.length === 0) return this.pending();
    const chain = this.chain.get();
    const owners = new Map<string, Set<string>>();
    const ownOf = (uid: string) => owners.get(uid) ?? (owners.set(uid, new Set(ownAddresses(db, uid))), owners.get(uid)!);
    // owner: actualiza por clave + firma exacta solo si aún no estaba indexada (evita duplicación y sobrescritura tardía)
    const updConfirmed = db.prepare("UPDATE tx SET chain_fee = ?, own_delta = ?, block_time = ?, tip_lamports = COALESCE(?, tip_lamports), indexed_at = ? WHERE idempotency_key = ? AND signature = ? AND indexed_at IS NULL");
    // owner: actualiza por clave + firma exacta la fila fallida en cadena solo cuando llega evidencia real
    const updFailed = db.prepare("UPDATE tx SET chain_fee = ?, own_delta = ?, block_time = ?, tip_lamports = 0, indexed_at = ? WHERE idempotency_key = ? AND signature = ? AND indexed_at IS NULL");
    // owner: comprobación sobre tabla pública live_trade / live_sig por mint y firma
    const hasLiveTrade = db.prepare("SELECT 1 FROM live_trade WHERE mint = ? AND signature = ? LIMIT 1");
    const clearLiveSig = db.prepare("DELETE FROM live_sig WHERE mint = ? AND signature = ?");
    for (let i = 0; i < rows.length; i += 50) {
      const chunk = rows.slice(i, i + 50);
      const txs = await chain.reader.transactions(chunk.map((r) => r.signature));
      const bySig = new Map(txs.map((t) => [t.signature, t]));
      for (const r of chunk) {
        const t = bySig.get(r.signature);
        if (!t || t.fee === undefined || !t.deltas) {
          // La ausencia temporal de metadatos en el RPC NO prueba que la tx no aterrizó ni que la fee sea 0:
          // mantener `indexed_at = NULL` y `chain_fee = NULL` (desconocido) con backoff exponencial acotado.
          this.bumpBackoff(r.signature, now, r.status === "FAILED");
          continue;
        }
        let delta = 0n;
        const own = ownOf(r.user_id);
        for (const [a, d] of Object.entries(t.deltas)) if (own.has(a)) delta += d;
        if (t.err || r.status === "FAILED") {
          this.sigBackoff.delete(r.signature);
          updFailed.run(Number(t.fee), Number(delta), t.blockTime, now, r.k, r.signature);
        } else {
          // Logs truncados sin instrucciones internas: evidencia incompleta para decodificar el swap; reintentar con backoff
          if (r.mint && t.logs.some((l) => l.startsWith("Log truncated")) && !t.inner?.length) {
            this.bumpBackoff(r.signature, now, false);
            continue;
          }
          // Ingerir eventos en `live_trade` SIEMPRE ANTES de declarar `tx.indexed_at` (ruta única e idempotente)
          if (r.mint) this.live.ingest(r.mint, [t]);
          // Si hubo movimiento comprobado de tokens del mint en una compra/venta pero no se decodificó el evento en live_trade,
          // no marcar como indexada completa ni permitir que su bruto se clasifique como rent: liberar live_sig y aplicar backoff
          if (r.mint && (r.kind === "buy" || r.kind === "sell") && !hasLiveTrade.get(r.mint, r.signature)) {
            const movedMintTokens = Boolean(
              t.tokenDeltas && Object.values(t.tokenDeltas).some((byMint) => (byMint[r.mint!] ?? 0n) !== 0n),
            );
            if (movedMintTokens) {
              clearLiveSig.run(r.mint, r.signature);
              this.bumpBackoff(r.signature, now, false);
              continue;
            }
          }
          this.sigBackoff.delete(r.signature);
          const verifiedTip = t.jitoTipLamports !== undefined ? Number(t.jitoTipLamports) : null;
          updConfirmed.run(Number(t.fee), Number(delta), t.blockTime, verifiedTip, now, r.k, r.signature);
        }
      }
    }
    return this.pending();
  }

  private price(mint: string): Promise<TokenInfo | null> {
    const c = this.prices.get(mint) ?? { at: 0, v: null, p: null };
    this.prices.set(mint, c);
    const load = () =>
      (c.p ??= this.chain
        .get()
        .adapter.tokenInfo(mint)
        .then(
          (v) => ((c.v = v), (c.at = Date.now()), (c.p = null), v),
          () => ((c.p = null), c.v),
        ));
    if (c.at === 0) return load();
    if (Date.now() - c.at > 30_000) void load();
    return Promise.resolve(c.v);
  }

  private async balances(userId: string) {
    const addrs = (this.db().prepare("SELECT address FROM wallet WHERE archived = 0 AND user_id = ?").all(userId) as { address: string }[]).map((r) => r.address);
    const key = addrs.join(",");
    const c = this.bal.get(userId);
    if (!c || c.key !== key || Date.now() - c.at > 5_000) {
      const v = await this.chain.get().reader.balances(addrs);
      this.bal.set(userId, { at: Date.now(), key, v });
      return v;
    }
    return c.v;
  }

  /** Tras una orden o un movimiento propio: la siguiente lectura pide saldos y precios nuevos. */
  invalidate() {
    this.bal.clear();
    this.prices.clear();
  }

  /** Repaso de trades propios (coste medio) y envíos propios: posiciones, totales del período y movimientos fechados. */
  private core(userId: string, start: number) {
    const db = this.db();
    const ownList = [...ownAddresses(db, userId)];

    const trades: TradeRow[] = ownList.length
      ? (db.prepare(`SELECT mint, signature, side, lamports, tokens, fee, ts FROM live_trade WHERE user IN (${ownList.map(() => "?").join(",")}) ORDER BY ts, seq`).all(...ownList) as TradeRow[])
      : [];
    const txs = db.prepare("SELECT signature, status, kind, mint, COALESCE(chain_fee, CASE WHEN status = 'CONFIRMED' THEN fee_lamports ELSE 0 END, 0) AS fee, CASE WHEN status = 'CONFIRMED' THEN COALESCE(tip_lamports, 0) ELSE 0 END AS tip, own_delta, COALESCE(block_time * 1000, created_at) AS at FROM tx WHERE (status = 'CONFIRMED' OR (status = 'FAILED' AND chain_fee IS NOT NULL AND chain_fee > 0)) AND signature IS NOT NULL AND user_id = ?").all(userId) as TxRow[];

    // Movimientos de P&L con su fecha, de TODO el historial (los cortes por período los hace quien llama)
    const events: { ts: number; v: number }[] = [];
    const addB = (ts: number, v: number) => void events.push({ ts, v });

    // Posición conjunta por token con coste medio (acumulados enteros en bigint para evitar errores de redondeo)
    type Pos = { cost: number; tok: number; realizedAll: number; realizedP: number; buysAll: bigint; feesAll: bigint; feesP: bigint; sharingAll: bigint; sharingP: bigint; soldInP: boolean };
    const pos = new Map<string, Pos>();
    const P = (m: string) => pos.get(m) ?? (pos.set(m, { cost: 0, tok: 0, realizedAll: 0, realizedP: 0, buysAll: 0n, feesAll: 0n, feesP: 0n, sharingAll: 0n, sharingP: 0n, soldInP: false }), pos.get(m)!);
    const tradeNet = new Map<string, bigint>(); // por firma: ventas − compras propias (para el rent)
    let buys = 0n;
    let sells = 0n;
    let padFees = 0n;
    let nTrades = 0;
    for (const t of trades) {
      const p = P(t.mint);
      const lBig = BigInt(t.lamports);
      const l = Number(lBig);
      const k = Number(t.tokens);
      const inP = t.ts >= start;
      tradeNet.set(t.signature, (tradeNet.get(t.signature) ?? 0n) + (t.side === "sell" ? lBig : -lBig));
      if (t.side === "buy") {
        p.cost += l;
        p.tok += k;
        p.buysAll += lBig;
        if (inP) buys += lBig;
      } else {
        const part = p.tok > 0 ? p.cost * Math.min(1, k / p.tok) : 0;
        const r = l - part;
        p.cost -= part;
        p.tok = Math.max(0, p.tok - k);
        p.realizedAll += r;
        addB(t.ts, r);
        if (inP) {
          sells += lBig;
          p.realizedP += r;
          p.soldInP = true;
        }
      }
      if (inP) {
        padFees += BigInt(t.fee);
        nTrades++;
      }
    }

    let networkFees = 0n;
    let jito = 0n; // REQ-DASH-001 · F2 bloque 5: propinas de Jito efectivas (nunca de tx fallidas)
    let claims = 0n;
    let rent = 0n;
    for (const x of txs) {
      const inP = x.at >= start;
      const feeBig = BigInt(Math.round(x.fee));
      const tipBig = x.status === "CONFIRMED" ? BigInt(Math.round(x.tip)) : 0n;
      const deltaBig = x.own_delta !== null ? BigInt(Math.round(x.own_delta)) : null;
      if (x.mint) {
        const p = P(x.mint);
        p.feesAll += feeBig + tipBig;
        if (inP) p.feesP += feeBig + tipBig;
      }
      addB(x.at, -Number(feeBig + tipBig));
      // Comisiones: solo en transacciones confirmadas (reclamo, distribución, fee-share)
      const gross = x.status === "CONFIRMED" && ["claim", "distribute", "fee-share"].includes(x.kind) && deltaBig !== null ? deltaBig + feeBig : null;
      if (gross !== null && x.mint && x.kind !== "claim") {
        const p = P(x.mint);
        p.sharingAll += gross;
        if (inP) p.sharingP += gross;
      }
      if (gross !== null) addB(x.at, Number(gross));
      if (!inP) continue;
      networkFees += feeBig;
      jito += tipBig;
      if (x.status !== "CONFIRMED") continue;
      if (gross !== null) {
        claims += gross;
      } else if (x.kind === "close-accounts" && deltaBig !== null) {
        // REQ-WAL-010: rent recuperado al cerrar cuentas vacías: vuelve del rent «en cuentas», no es beneficio
        rent -= deltaBig + feeBig + tipBig;
      } else if (x.mint && deltaBig !== null && (x.kind === "create" || (["buy", "sell"].includes(x.kind) && tradeNet.has(x.signature)))) {
        // la propina sale de la wallet (está en own_delta): no es rent; en buy/sell exige evento de trade para no imputar bruto como rent
        rent += (tradeNet.get(x.signature) ?? 0n) - feeBig - tipBig - deltaBig;
      }
    }

    return {
      trades,
      txs,
      pos,
      events,
      buys: Number(buys),
      sells: Number(sells),
      padFees: Number(padFees),
      nTrades,
      networkFees: Number(networkFees),
      jito: Number(jito),
      claims: Number(claims),
      rent: Number(rent),
    };
  }

  /** `tzOffsetMin`: Date.getTimezoneOffset() del navegador, para que los días empiecen a medianoche local. */
  async summary(userId: string, period: Period, tzOffsetMin = 0) {
    // Hasta 5 s esperando a indexar lo propio; si tarda más, se informa como pendiente
    await Promise.race([this.indexOwn().catch(() => 0), new Promise((r) => setTimeout(r, 5000))]);
    const db = this.db();
    const now = this.clock();
    const start = period === "all" ? 0 : now - PERIOD_MS[period];
    const bucketMs = period === "24h" ? HOUR : DAY;
    const local = -tzOffsetMin * 60_000;
    const floorB = (ts: number) => Math.floor((ts + local) / bucketMs) * bucketMs - local;
    const { trades, txs, pos, events, buys, sells, padFees, nTrades, networkFees, jito, claims, rent } = this.core(userId, start);
    const buckets = new Map<number, number>();
    for (const e of events) {
      if (e.ts < start) continue;
      const b = floorB(e.ts);
      buckets.set(b, (buckets.get(b) ?? 0) + e.v);
    }

    // Posición abierta al precio actual (no entra en el P&L del período)
    let unrealized = 0;
    const open = [...pos].filter(([, p]) => p.tok > 0);
    const infos = await Promise.all(open.map(([m]) => this.price(m).catch(() => null)));
    const unrealByMint = new Map<string, number>();
    open.forEach(([m, p], i) => {
      const info = infos[i];
      if (!info) return;
      const unit = 10 ** info.decimals;
      const price = info.priceLamports || (Number(info.marketCapLamports) / Number(info.supply)) * unit;
      const u = (p.tok / unit) * price - p.cost;
      unrealByMint.set(m, u);
      unrealized += u;
    });

    const realized = [...pos.values()].reduce((a, p) => a + p.realizedP, 0);
    const pnl = realized - networkFees - jito + claims;

    // Serie: intervalos sin huecos desde el inicio del período (o el primer movimiento en «Todo»)
    const firstTs = Math.min(...trades.map((t) => t.ts), ...txs.map((t) => t.at), now);
    const from = floorB(Math.max(start, period === "all" ? firstTs : start));
    const series: { t: number; pnlLamports: number; cumLamports: number }[] = [];
    const step = Math.max(bucketMs, Math.ceil((now - from) / bucketMs / 400) * bucketMs);
    let cum = 0;
    for (let b = from; b <= now; b += step) {
      let v = 0;
      for (let x = b; x < b + step; x += bucketMs) v += buckets.get(x) ?? 0;
      cum += v;
      series.push({ t: b, pnlLamports: Math.round(v), cumLamports: Math.round(cum) });
    }

    const sold = [...pos.values()].filter((p) => p.soldInP);
    const wins = sold.filter((p) => p.realizedP + Number(p.sharingP) - Number(p.feesP) > 0).length;

    const launchRows = db.prepare("SELECT id, status, mint, config, created_at FROM launch WHERE status IN ('DONE','BUYING','CREATED','PAUSED') AND user_id = ? ORDER BY created_at DESC").all(userId) as { id: string; status: string; mint: string; config: string; created_at: number }[];
    const launches = launchRows.map((r) => {
      const c = JSON.parse(r.config) as { name: string; symbol: string };
      const p = pos.get(r.mint);
      const u = unrealByMint.get(r.mint) ?? 0;
      return { id: r.id, mint: r.mint, name: c.name, symbol: c.symbol, status: r.status, createdAt: r.created_at, pnlLamports: Math.round((p?.realizedAll ?? 0) + Number(p?.sharingAll ?? 0n) + u - Number(p?.feesAll ?? 0n)), realizedLamports: Math.round(p?.realizedAll ?? 0), unrealizedLamports: Math.round(u), feesLamports: Number(p?.feesAll ?? 0n), investedLamports: Number(p?.buysAll ?? 0n) };
    });

    const wallets = db.prepare("SELECT address, kind FROM wallet WHERE archived = 0 AND user_id = ?").all(userId) as { address: string; kind: string }[];
    let funderL = 0n;
    let walletsL = 0n;
    try {
      const b = await this.balances(userId);
      for (const w of wallets) (w.kind === "funder" ? (funderL += b.get(w.address) ?? 0n) : (walletsL += b.get(w.address) ?? 0n));
    } catch {}
    const solUsd = await this.chain
      .get()
      .reader.solUsd()
      .catch(() => null);
    const drafts = new Drafts(this.db).count(userId);

    const pendingConfirmed = this.pending(userId);
    const pendingUnverified = this.pendingFailed(userId);

    return {
      period,
      solUsd,
      balances: { totalLamports: (funderL + walletsL).toString(), funderLamports: funderL.toString(), walletsLamports: walletsL.toString(), wallets: wallets.filter((w) => w.kind === "wallet").length },
      totals: { pnlLamports: Math.round(pnl), realizedLamports: Math.round(realized), unrealizedLamports: Math.round(unrealized), buysLamports: buys, sellsLamports: sells, padFeesLamports: padFees, networkFeesLamports: networkFees, jitoLamports: jito, rentLamports: Math.round(rent), claimsLamports: claims, trades: nTrades },
      winRate: { wins, total: sold.length },
      avgPerLaunchLamports: launches.length ? Math.round(launches.reduce((a, l) => a + l.pnlLamports, 0) / launches.length) : null,
      series,
      bucket: bucketMs === HOUR ? ("hour" as const) : ("day" as const),
      launches,
      counts: { wallets: wallets.filter((w) => w.kind === "wallet").length, funders: wallets.filter((w) => w.kind === "funder").length, launches: launches.length, drafts },
      indexing: { pending: pendingConfirmed, partial: pendingConfirmed > 0 || pendingUnverified > 0 },
      at: now,
    };
  }
  /**
   * REQ-WAL-009: actividad de UNA wallet, solo con datos locales (trades indexados, envíos propios y movimientos).
   * - P&L realizado con coste medio de lo que compró ESTA wallet. Regla: los tokens que recibe de otra wallet (envío
   *   de tokens) entran a coste 0 y los que envía salen sin realizar; por eso la suma por wallet puede diferir del
   *   P&L conjunto del dashboard, que cuenta la posición de todas las wallets propias juntas.
   * - Rent = lo que sus compras, ventas y creaciones dejaron en cuentas (flujo de trades − fee − propina − Δ SOL).
   */
  async activity(userId: string, walletId: string) {
    await Promise.race([this.indexOwn().catch(() => 0), new Promise((r) => setTimeout(r, 5000))]);
    const db = this.db();
    const w = db.prepare("SELECT id, label, address, created_at FROM wallet WHERE id = ? AND user_id = ?").get(walletId, userId) as { id: string; label: string; address: string; created_at: number } | undefined;
    if (!w) throw notFound("Wallet no encontrada");
    const trades = db.prepare("SELECT mint, signature, side, lamports, tokens, fee, ts FROM live_trade WHERE user = ? ORDER BY ts, seq").all(w.address) as TradeRow[];
    const pos = new Map<string, { cost: number; tok: number }>();
    const net = new Map<string, number>();
    let buys = 0;
    let sells = 0;
    let realized = 0;
    let padFees = 0;
    for (const t of trades) {
      const p = pos.get(t.mint) ?? { cost: 0, tok: 0 };
      pos.set(t.mint, p);
      const l = Number(t.lamports);
      const k = Number(t.tokens);
      net.set(t.signature, (net.get(t.signature) ?? 0) + (t.side === "sell" ? l : -l));
      padFees += Number(t.fee);
      if (t.side === "buy") {
        p.cost += l;
        p.tok += k;
        buys += l;
      } else {
        const part = p.tok > 0 ? p.cost * Math.min(1, k / p.tok) : 0;
        p.cost -= part;
        p.tok = Math.max(0, p.tok - k);
        realized += l - part;
        sells += l;
      }
    }
    const txs = db.prepare("SELECT signature, status, kind, mint, COALESCE(chain_fee, CASE WHEN status = 'CONFIRMED' THEN fee_lamports ELSE 0 END, 0) AS fee, CASE WHEN status = 'CONFIRMED' THEN COALESCE(tip_lamports, 0) ELSE 0 END AS tip, own_delta, COALESCE(block_time * 1000, created_at) AS at FROM tx WHERE (status = 'CONFIRMED' OR (status = 'FAILED' AND chain_fee IS NOT NULL AND chain_fee > 0)) AND signature IS NOT NULL AND payer = ? AND user_id = ?").all(w.address, userId) as TxRow[];
    let networkFees = 0n;
    let jito = 0n;
    let rent = 0n;
    for (const x of txs) {
      const feeBig = BigInt(Math.round(x.fee));
      const tipBig = x.status === "CONFIRMED" ? BigInt(Math.round(x.tip)) : 0n;
      networkFees += feeBig;
      jito += tipBig;
      if (x.status === "CONFIRMED" && x.own_delta !== null && (x.kind === "create" || (["buy", "sell"].includes(x.kind) && net.has(x.signature)))) {
        rent += BigInt(Math.round(net.get(x.signature) ?? 0)) - feeBig - tipBig - BigInt(Math.round(x.own_delta));
      }
    }
    // Movimientos de SOL hechos con Nébula (operaciones confirmadas), comisiones cobradas y rent recuperado
    // solo las operaciones de esta cuenta: un envío que otra cuenta hizo a esta wallet no es «hecho con Nox» aquí
    const ops = db.prepare("SELECT i.from_addr, i.to_addr, i.lamports FROM operation_item i JOIN operation o ON o.id = i.op_id WHERE i.status = 'OK' AND o.user_id = ? AND (i.from_addr = ? OR i.to_addr = ?)").all(userId, w.address, w.address) as { from_addr: string; to_addr: string; lamports: number }[];
    const inL = ops.filter((o) => o.to_addr === w.address).reduce((a, o) => a + o.lamports, 0);
    const outL = ops.filter((o) => o.from_addr === w.address).reduce((a, o) => a + o.lamports, 0);
    const claims = (db.prepare("SELECT COALESCE(SUM(CAST(received AS INTEGER)), 0) AS s FROM claim_item WHERE status = 'OK' AND wallet_id = ?").get(w.id) as { s: number }).s;
    const reclaimed = (db.prepare("SELECT COALESCE(SUM(CAST(i.received AS INTEGER)), 0) AS s FROM reclaim_item i JOIN reclaim r ON r.id = i.reclaim_id WHERE i.status = 'OK' AND r.to_wallet_id = ?").get(w.id) as { s: number }).s; // owner: la wallet ya es de la cuenta
    const firstAt = Math.min(...trades.map((t) => t.ts), ...txs.map((t) => t.at), Infinity);
    const open = [...pos].filter(([, p]) => p.tok > 0).map(([mint, p]) => ({ mint, tokens: Math.round(p.tok), costLamports: Math.round(p.cost) }));
    return {
      walletId: w.id,
      label: w.label,
      address: w.address,
      inNebulaSince: w.created_at,
      firstActivityAt: Number.isFinite(firstAt) ? firstAt : null,
      trades: trades.length,
      tokens: new Set(trades.map((t) => t.mint)).size,
      buysLamports: buys,
      sellsLamports: sells,
      realizedLamports: Math.round(realized),
      padFeesLamports: padFees,
      networkFeesLamports: Number(networkFees),
      jitoLamports: Number(jito),
      rentLamports: Number(rent),
      transfersInLamports: inL,
      transfersOutLamports: outL,
      claimsLamports: claims,
      reclaimedLamports: reclaimed,
      sends: txs.length,
      open,
    };
  }

  /**
   * REQ-DASH-003: calendario de P&L. Con `month` (1–12), una celda por día de ese mes; sin él, una por mes del
   * año. Usa los mismos movimientos que `summary()` (realizado − fees de red − Jito + comisiones), en hora local.
   */
  async calendar(userId: string, year: number, month: number | null, tzOffsetMin = 0) {
    await Promise.race([this.indexOwn().catch(() => 0), new Promise((r) => setTimeout(r, 5000))]);
    const local = -tzOffsetMin * 60_000;
    const { events } = this.core(userId, 0);
    const n = month ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 12;
    const cells = Array.from({ length: n }, (_, i) => ({ index: i + 1, pnlLamports: 0, moves: 0 }));
    let first: number | null = null;
    for (const e of events) {
      const d = new Date(e.ts + local); // fecha local leída con los getters UTC
      first = first === null ? e.ts : Math.min(first, e.ts);
      if (d.getUTCFullYear() !== year || (month && d.getUTCMonth() + 1 !== month)) continue;
      const c = cells[(month ? d.getUTCDate() : d.getUTCMonth() + 1) - 1];
      c.pnlLamports += e.v;
      c.moves++;
    }
    for (const c of cells) c.pnlLamports = Math.round(c.pnlLamports);
    const active = cells.filter((c) => c.moves > 0);
    const solUsd = await this.chain
      .get()
      .reader.solUsd()
      .catch(() => null);
    return {
      year,
      month,
      // día de la semana del 1 del mes (0 = lunes), para colocar la rejilla
      firstWeekday: month ? (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7 : null,
      cells,
      totalLamports: active.reduce((a, c) => a + c.pnlLamports, 0),
      positive: active.filter((c) => c.pnlLamports > 0).length,
      negative: active.filter((c) => c.pnlLamports < 0).length,
      firstMoveAt: first,
      solUsd,
    };
  }
}
