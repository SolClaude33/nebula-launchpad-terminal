// indexer (§5.3) del Live Workspace (REQ-LIVE-001): un vigilante por mint mientras la interfaz lo mira.
// - WebSocket de logs del RPC para la latencia (≤ 2 s) y sondeo de firmas cada 2 s como red de seguridad.
// - Todo se guarda en SQLite; el navegador solo lee la API local con un cursor (nunca toca el RPC).
// - El coste base propio sale de los trades indexados de las wallets propias, incluidas sus firmas
//   de la tabla `tx`, así que no depende de cuánto historial público se haya rellenado.
import type { DB } from "./db";
import type { ChainManager } from "./chain-manager";
import type { Chain } from "./chain";
import type { ChainEvent, RawTx, TokenInfo } from "./chain/types";
import { ownedWallets } from "./owner";

const POLL_MS = 2000;
/** Con Yellowstone gRPC conectado como canal principal, el sondeo HTTP de respaldo pasa a cada 15 s. */
const GRPC_SYNC_MS = 15_000;
const IDLE_MS = 60_000;
const PAGE_SIZE = 100;
const INFO_TTL_MS = 1000;
const HOLDERS_TTL_MS = 10_000;
const SOL_USD_TTL_MS = 15_000;
const POSITION_TTL_MS = 2000;
const HOLDERS_VIEW_TTL_MS = 3000;

/**
 * Valor cacheado con «stale-while-revalidate» (§7.3, p95 ≤ 50 ms con un RPC remoto): las lecturas que la
 * interfaz sondea cada segundo nunca esperan al RPC si ya hay un valor; el refresco va en segundo plano
 * (y `tokenInfo` además en el tick del vigilante). Solo la primera lectura, o tras una orden propia, espera.
 */
type Swr<T> = { at: number; v: T | undefined; p: Promise<T> | null; g: number };
const swr = <T>(): Swr<T> => ({ at: 0, v: undefined, p: null, g: 0 });
/** Descarta el valor y cualquier carga en vuelo (sus datos serían anteriores a una orden propia). */
const invalidate = (c: Swr<unknown>) => {
  c.v = undefined;
  c.at = 0;
  c.p = null;
  c.g++;
};

async function cached<T>(c: Swr<T>, ttl: number, load: () => Promise<T>): Promise<T> {
  const refresh = () => {
    const g = c.g;
    return (c.p ??= load().then(
      (v) => {
        if (c.g === g) (c.v = v), (c.at = Date.now()), (c.p = null);
        return v;
      },
      (e) => {
        if (c.g === g) c.p = null;
        throw e;
      },
    ));
  };
  if (c.v === undefined) return refresh();
  if (Date.now() - c.at >= ttl) refresh().catch(() => {});
  return c.v;
}

type Watcher = {
  chain: Chain;
  lastAccess: number;
  unsub: (() => void) | null;
  timer: NodeJS.Timeout;
  busy: boolean;
  /** Se pidió un repaso mientras otro corría (kick): se repite al terminar, no se pierde. */
  again: boolean;
  againForceSync: boolean;
  lastSyncAt: number;
  historyTimer?: NodeJS.Timeout;
  historyBusy?: boolean;
  historyError?: boolean;
  totals?: { latest: number; n: number; vol: number; buys: number; buyVol: number; first: number | null };
  info: Swr<TokenInfo>;
  solUsd: Swr<{ usd: number; publishedAt: number } | null>;
  holders: { at: number; v: Awaited<ReturnType<Chain["reader"]["holders"]>> } | null;
  /** Por usuario: la marca de «propio» y la posición dependen de sus wallets (los datos de la cadena se comparten). */
  holdersView: Map<string, Swr<unknown>>;
  position: Map<string, Swr<unknown>>;
  error: string | null;
};

const per = (m: Map<string, Swr<unknown>>, userId: string) => {
  let c = m.get(userId);
  if (!c) m.set(userId, (c = swr()));
  return c;
};

export type TradeRow = { seq: number; slot: number; signature: string; venue: "curve" | "pumpswap"; side: "buy" | "sell"; lamports: string; tokens: string; user: string; ts: number; mc: string };

const ser = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));

export class Live {
  private watchers = new Map<string, Watcher>();

  constructor(
    private db: () => DB,
    private chain: ChainManager,
    private log: (m: string) => void,
  ) {}

  /** Mints con indexer en marcha (el panel de admin, carga del sistema). */
  watching() {
    return this.watchers.size;
  }

  private wallets(userId: string) {
    return this.db().prepare("SELECT id, label, address, role, kind FROM wallet WHERE user_id = ? AND archived = 0").all(userId) as { id: string; label: string; address: string; role: string | null; kind: string }[];
  }

  /** Wallets del lanzamiento propio de ese mint (dev, bundle y snipe). */
  private launchOf(userId: string, mint: string) {
    const launch = this.db().prepare("SELECT id, config, created_at FROM launch WHERE mint = ? AND user_id = ? LIMIT 1").get(mint, userId) as { id: string; config: string; created_at: number } | undefined;
    const cfg = launch ? (JSON.parse(launch.config) as { name: string; symbol: string; mayhem: boolean; feeMode: string; links?: { x: string; telegram: string; web: string }; devWalletId?: string; holders?: { walletId: string }[]; bundle?: { walletId: string }[] }) : null;
    const wallets = cfg ? [...new Set([cfg.devWalletId, ...(cfg.bundle ?? []).map((b) => b.walletId), ...(cfg.holders ?? []).map((h) => h.walletId)].filter((x): x is string => !!x))] : [];
    return { launch, cfg, wallets };
  }

  /**
   * Wallets del proyecto (Nicol, 2026-12-19): las que salen en el Live. `fixed` tienen un papel (lanzamiento, creadora o
   * ya operaron el token) y `added` las añadió el usuario y se pueden quitar. Las que solo tienen tokens (recibidos)
   * las suma la posición, que es quien lee los saldos. Solo decide lo que se ve: ninguna orden se valida con esto.
   */
  private project(userId: string, mint: string, creator: string, launchWallets: string[]) {
    const db = this.db();
    const inLaunch = new Set(launchWallets);
    const traded = new Set((db.prepare("SELECT DISTINCT user FROM live_trade WHERE mint = ? AND user IN (SELECT address FROM wallet WHERE user_id = ? AND archived = 0)").all(mint, userId) as { user: string }[]).map((r) => r.user));
    const assigned = new Set((db.prepare("SELECT wallet_id FROM project_wallet WHERE user_id = ? AND mint = ?").all(userId, mint) as { wallet_id: string }[]).map((r) => r.wallet_id));
    const fixed: string[] = [];
    const added: string[] = [];
    for (const w of this.wallets(userId)) {
      if (w.kind !== "wallet") continue;
      if (inLaunch.has(w.id) || traded.has(w.address) || w.address === creator) fixed.push(w.id);
      else if (assigned.has(w.id)) added.push(w.id);
    }
    return { fixed, added };
  }

  /** Añade o quita wallets del proyecto. Las de `add` tienen que ser del usuario, activas y no funders. */
  setProjectWallets(userId: string, mint: string, add: string[], remove: string[]) {
    const db = this.db();
    for (const w of ownedWallets(db, userId, add)) {
      if (w.archived) throw Object.assign(new Error(`${w.label} está archivada.`), { statusCode: 400 });
      if (w.kind !== "wallet") throw Object.assign(new Error(`${w.label} es un funder: no opera tokens.`), { statusCode: 400 });
    }
    db.transaction(() => {
      const ins = db.prepare("INSERT OR IGNORE INTO project_wallet(user_id, mint, wallet_id, added_at) VALUES(?, ?, ?, ?)");
      const del = db.prepare("DELETE FROM project_wallet WHERE user_id = ? AND mint = ? AND wallet_id = ?");
      for (const id of add) ins.run(userId, mint, id, Date.now());
      for (const id of remove) del.run(userId, mint, id);
    })();
    // la posición guardada ya no vale: la siguiente lectura la rehace con la lista nueva
    this.watchers.get(mint)?.position.delete(userId);
  }

  /** Arranca (o mantiene vivo) el vigilante del mint. Si la cadena se recreó, lo rehace. */
  private watch(mint: string) {
    const chain = this.chain.get();
    let w = this.watchers.get(mint);
    if (w && w.chain !== chain) {
      this.stop(mint);
      w = undefined;
    }
    if (!w) {
      const timer = setInterval(() => void this.tick(mint), POLL_MS);
      timer.unref?.();
      w = { chain, lastAccess: Date.now(), unsub: null, timer, busy: false, again: false, againForceSync: false, lastSyncAt: 0, info: swr(), solUsd: swr(), holders: null, holdersView: new Map(), position: new Map(), error: null };
      this.watchers.set(mint, w);
      const ww = w;
      if (chain.reader.onLogs) {
        ww.unsub = chain.reader.onLogs(mint, (tx) => {
          // Logs truncados sin instrucciones internas: pedir la transacción completa al RPC.
          // Con Yellowstone gRPC, `tx.inner` ya llega poblado en el evento cuando hay instrucciones internas.
          if (tx.logs.some((l) => l.startsWith("Log truncated")) && !tx.inner?.length) void chain.reader.transactions([tx.signature]).then((t) => this.ingest(mint, t), () => {});
          else this.ingest(mint, [tx]);
        });
      }
      void this.tick(mint);
    }
    w.lastAccess = Date.now();
    return w;
  }

  /** Arranca el vigilante sin esperar a que la interfaz lo pida (al lanzar: escucha desde antes de la creación). */
  prewatch(mint: string) {
    try {
      this.watch(mint);
    } catch {}
  }

  /**
   * La creación o una compra propia acaban de confirmarse: estado del token y trades al momento, sin esperar al
   * sondeo de 2 s. Se repite a los 0,5 s y 1,5 s porque el RPC puede tardar un poco en servir la transacción.
   */
  kick(mint: string) {
    this.prewatch(mint);
    const w = this.watchers.get(mint);
    if (!w) return;
    // sin valor aún (p. ej. una carga de antes de la creación que daría 404): se descarta la que esté en vuelo
    if (w.info.v === undefined) invalidate(w.info);
    else w.info.at = 0;
    w.holders = null;
    for (const c of [...w.holdersView.values(), ...w.position.values()]) c.at = 0;
    void this.info(mint, w).catch(() => {});
    void this.tick(mint, true);
    for (const ms of [500, 1500]) setTimeout(() => void this.tick(mint, true), ms).unref?.();
  }

  stop(mint: string) {
    const w = this.watchers.get(mint);
    if (!w) return;
    clearInterval(w.timer);
    clearTimeout(w.historyTimer);
    w.unsub?.();
    this.watchers.delete(mint);
  }

  stopAll() {
    for (const m of [...this.watchers.keys()]) this.stop(m);
  }

  private async tick(mint: string, forceSync = false) {
    const w = this.watchers.get(mint);
    if (!w) return;
    if (w.busy) {
      w.again = true;
      if (forceSync) w.againForceSync = true;
      return;
    }
    if (Date.now() - w.lastAccess > IDLE_MS) return this.stop(mint);
    w.busy = true;
    try {
      // el estado del token se refresca aquí, fuera de las peticiones de la interfaz
      if (Date.now() - w.info.at >= INFO_TTL_MS) await this.info(mint, w).catch(() => {});
      // Cuando Yellowstone gRPC está conectado como canal principal, los trades llegan por streaming:
      // el sondeo de firmas por RPC HTTP queda como red de seguridad cada 15 s (o al instante tras un kick).
      const grpcLive = !!w.chain.grpcStatus?.()?.connected;
      const syncDue = forceSync || w.lastSyncAt === 0 || !grpcLive || Date.now() - w.lastSyncAt >= GRPC_SYNC_MS;
      if (syncDue) {
        await this.sync(mint, w.chain);
        w.lastSyncAt = Date.now();
      }
      w.error = null;
    } catch (e) {
      w.error = (e as Error).message;
    } finally {
      w.busy = false;
      if (w.again && this.watchers.get(mint) === w) {
        const force = w.againForceSync;
        w.again = false;
        w.againForceSync = false;
        void this.tick(mint, force);
      }
    }
  }

  /** La cola del RPC puede devolver null para una firma confirmada. Se reintenta sin bloquear las demás páginas. */
  private async readSignatures(mint: string, w: Watcher, signatures: string[], historical = false) {
    const db = this.db();
    const seen = db.prepare("SELECT 1 FROM live_sig WHERE mint = ? AND signature = ?");
    const fresh = [...new Set(signatures)].filter((sig) => !seen.get(mint, sig));
    for (let i = 0; i < fresh.length; i += 10) {
      if (this.watchers.get(mint) !== w) return;
      const batch = fresh.slice(i, i + 10);
      const rows = await w.chain.reader.transactions(batch);
      if (this.watchers.get(mint) !== w) return;
      this.ingest(mint, rows, historical);
      for (const sig of batch) {
        if (!seen.get(mint, sig)) db.prepare("INSERT OR REPLACE INTO live_missing VALUES(?, ?, ?)").run(mint, sig, Date.now() + 30_000);
      }
    }
  }

  /** El cursor de novedades se mueve solo al cubrir todo el intervalo, incluso tras mucho tiempo sin abrir el Live. */
  private async sync(mint: string, chain: Chain) {
    const w = this.watchers.get(mint);
    if (!w || w.chain !== chain) return;
    const db = this.db();
    const st = db.prepare("SELECT newest FROM live_mint WHERE mint = ?").get(mint) as { newest: string | null } | undefined;
    const until = st?.newest ?? undefined;
    // owner: firmas de la cadena de cualquier cuenta; solo alimentan el índice público del mint
    const own = db.prepare("SELECT signature FROM tx WHERE mint = ? AND status = 'CONFIRMED' AND signature IS NOT NULL").all(mint) as { signature: string }[];
    let newest: string | undefined;
    let before: string | undefined;
    do {
      const page = await chain.reader.signatures(mint, { until, before, limit: PAGE_SIZE });
      if (this.watchers.get(mint) !== w) return;
      newest ??= page[0]?.signature;
      const signatures = page.filter((s) => !s.err).map((s) => s.signature).reverse();
      if (!before) signatures.push(...own.map((o) => o.signature));
      await this.readSignatures(mint, w, signatures);
      if (this.watchers.get(mint) !== w) return;
      const last = page.at(-1)?.signature;
      if (last && last === before) throw new Error("El RPC no avanzó en el historial.");
      before = last;
      if (!until || page.length < PAGE_SIZE) break;
    } while (before);
    // Puede haber otra sincronización en curso (Launch Guard). No atrasar el cursor que guardó.
    if (newest) db.prepare(
      `INSERT INTO live_mint(mint, newest, oldest, backfilled, updated_at) VALUES(?, ?, ?, 0, ?)
       ON CONFLICT(mint) DO UPDATE SET newest = excluded.newest, oldest = COALESCE(live_mint.oldest, excluded.oldest),
       updated_at = excluded.updated_at WHERE live_mint.newest IS ?`,
    ).run(mint, newest, before ?? null, Date.now(), until ?? null);
  }

  /** Un lector histórico por mint. El sondeo en vivo y las órdenes nunca esperan a que termine el historial. */
  private backfill(mint: string, w: Watcher) {
    if (w.historyBusy || w.historyTimer || this.watchers.get(mint) !== w) return;
    const db = this.db();
    const state = db.prepare("SELECT oldest, backfilled FROM live_mint WHERE mint = ?").get(mint) as { oldest: string; backfilled: number } | undefined;
    const missing = db.prepare("SELECT signature FROM live_missing WHERE mint = ? AND retry_at <= ? LIMIT 10").all(mint, Date.now()) as { signature: string }[];
    if ((!state?.oldest || state.backfilled) && !missing.length) return;
    w.historyBusy = true;
    const read = async () => {
      if (missing.length) {
        await this.readSignatures(mint, w, missing.map((r) => r.signature), true);
        if (this.watchers.get(mint) !== w) return;
        db.prepare("DELETE FROM live_missing WHERE mint = ? AND signature IN (SELECT signature FROM live_sig WHERE mint = ?)").run(mint, mint);
      }
      if (!state?.oldest || state.backfilled) return;
      const page = await w.chain.reader.signatures(mint, { before: state.oldest, limit: PAGE_SIZE });
      if (this.watchers.get(mint) !== w) return;
      const last = page.at(-1)?.signature;
      if (last === state.oldest) throw new Error("El RPC no avanzó en el historial.");
      await this.readSignatures(mint, w, page.filter((s) => !s.err).map((s) => s.signature).reverse(), true);
      if (this.watchers.get(mint) !== w) return;
      db.prepare("UPDATE live_mint SET oldest = COALESCE(?, oldest), backfilled = ? WHERE mint = ? AND oldest = ?").run(last ?? null, last ? 0 : 1, mint, state.oldest);
    };
    void read().then(() => { w.historyError = false; }, () => { w.historyError = true; }).finally(() => {
      w.historyBusy = false;
      if (this.watchers.get(mint) !== w) return;
      w.historyTimer = setTimeout(() => {
        w.historyTimer = undefined;
        if (Date.now() - w.lastAccess < IDLE_MS) this.backfill(mint, w);
      }, w.historyError ? 4000 : 250);
      w.historyTimer.unref?.();
    });
  }

  /** Decodifica e inserta (idempotente: una firma se procesa una sola vez por mint). */
  ingest(mint: string, txs: RawTx[], historical = false) {
    const w = this.watchers.get(mint);
    const chain = w?.chain ?? this.chain.get();
    const info = w?.info.v;
    const db = this.db();
    const mark = db.prepare("INSERT OR IGNORE INTO live_sig(mint, signature) VALUES(?, ?)");
    const ins = db.prepare("INSERT OR IGNORE INTO live_trade(mint, signature, idx, venue, side, lamports, tokens, user, ts, slot, mc, fee) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    let changed = false;
    db.transaction(() => {
      for (const tx of txs) {
        if (!mark.run(mint, tx.signature).changes) continue;
        const events: ChainEvent[] = chain.adapter.parseEvents(tx, { mint, supply: info?.supply, mayhem: info?.mayhem });
        for (const e of events) {
          if (e.kind === "trade") ins.run(mint, tx.signature, e.index, e.venue, e.side, e.lamports.toString(), e.tokens.toString(), e.user, e.ts || (tx.blockTime ?? 0) * 1000, tx.slot, e.marketCapLamports.toString(), (e.feeLamports ?? 0n).toString());
          else if (e.kind === "complete") db.prepare("UPDATE live_mint SET completed_at = ? WHERE mint = ?").run(e.ts, mint);
          else if (e.kind === "migrate") db.prepare("UPDATE live_mint SET migrated_pool = ? WHERE mint = ?").run(e.pool, mint);
          changed = true;
        }
      }
    })();
    // Un trade cambia reservas, venue y holders: se refrescan en segundo plano (la lectura no espera)
    if (changed && w && !historical) {
      w.info.at = 0;
      w.holders = null;
      for (const c of w.holdersView.values()) c.at = 0;
      void this.info(mint, w).catch(() => {});
    }
  }

  private info(mint: string, w: Watcher) {
    return cached(w.info, INFO_TTL_MS, () => w.chain.adapter.tokenInfo(mint));
  }

  private solUsd(w: Watcher) {
    return cached(w.solUsd, SOL_USD_TTL_MS, () => w.chain.reader.solUsd().catch(() => null));
  }

  /** Página compacta anterior al primer trade visible. El tope de secuencia separa esta foto del sondeo en vivo. */
  history(mint: string, before: number, through: number) {
    const rows = this.db().prepare(
      `SELECT ts, slot, seq, CAST(mc AS REAL), CAST(lamports AS REAL) FROM live_trade
       WHERE mint = ? AND seq <= ? AND (ts, slot, seq) < (SELECT ts, slot, seq FROM live_trade WHERE mint = ? AND seq = ?)
       ORDER BY ts DESC, slot DESC, seq DESC LIMIT 5000`,
    ).raw().all(mint, through, mint, before) as number[][];
    return { points: rows, before: rows.length === 5000 ? rows[rows.length - 1][2] : null };
  }

  /** Estado del token y trades nuevos desde el cursor `after` (seq). */
  async snapshot(userId: string, mint: string, after = 0) {
    const w = this.watch(mint);
    const info = await this.info(mint, w);
    const db = this.db();
    this.backfill(mint, w);
    // La secuencia es el cursor de inserción. Las páginas antiguas también entran por el sondeo.
    const rows = (
      after > 0
        ? db.prepare("SELECT seq, slot, signature, venue, side, lamports, tokens, user, ts, mc FROM live_trade WHERE mint = ? AND seq > ? ORDER BY seq LIMIT 500").all(mint, after)
        : db.prepare("SELECT * FROM (SELECT seq, slot, signature, venue, side, lamports, tokens, user, ts, mc FROM live_trade WHERE mint = ? ORDER BY ts DESC, slot DESC, seq DESC LIMIT 2000) ORDER BY ts, slot, seq").all(mint)
    ) as TradeRow[];
    const history = db.prepare("SELECT backfilled, EXISTS(SELECT 1 FROM live_missing WHERE mint = ?) AS missing FROM live_mint WHERE mint = ?").get(mint, mint) as { backfilled: number; missing: number } | undefined;
    // Sumar solo lo nuevo por cursor. El índice público es de solo inserción, incluso al recuperar páginas antiguas.
    const stats = (w.totals ??= { latest: 0, n: 0, vol: 0, buys: 0, buyVol: 0, first: null });
    const delta = db.prepare(
      `SELECT MAX(seq) AS latest, COUNT(*) AS n, SUM(CAST(lamports AS INTEGER)) AS vol,
       COUNT(*) FILTER (WHERE side = 'buy') AS buys, COALESCE(SUM(CAST(lamports AS INTEGER)) FILTER (WHERE side = 'buy'), 0) AS buyVol,
       MIN(ts) AS first FROM live_trade WHERE mint = ? AND seq > ?`,
    ).get(mint, stats.latest) as typeof stats;
    if (delta.n) {
      stats.latest = delta.latest;
      stats.n += delta.n;
      stats.vol += delta.vol;
      stats.buys += delta.buys;
      stats.buyVol += delta.buyVol;
      if (delta.first !== null) stats.first = Math.min(stats.first ?? delta.first, delta.first);
    }
    const own = new Map(this.wallets(userId).map((x) => [x.address, x]));
    // Wallets del lanzamiento propio (dev, bundle y snipe): la interfaz las deja seleccionadas para operar ya
    const { launch, cfg, wallets: launchWallets } = this.launchOf(userId, mint);
    const project = this.project(userId, mint, info.creator, launchWallets);
    // La dev del lanzamiento propio. `info.creator` no sirve: con Holder Rewards o con reparto de comisiones el
    // creador de la curva es una cuenta del programa, no la dev
    const devAddress = cfg?.devWalletId ? ([...own.values()].find((x) => x.id === cfg.devWalletId)?.address ?? null) : null;
    // Congelar el cursor antes de esperar al precio: otra petición podría haber avanzado el acumulado.
    const summary = { trades: stats.n, volumeLamports: String(stats.vol), buys: stats.buys, buyLamports: String(stats.buyVol) };
    const cursor = after === 0 ? stats.latest : rows.at(-1)?.seq ?? after;
    const solUsd = await this.solUsd(w);
    return ser({
      info,
      // nombre: el del lanzamiento propio; si no, la extensión de metadatos en cadena
      token: { name: cfg?.name ?? info.metadata?.name ?? null, symbol: cfg?.symbol ?? info.metadata?.symbol ?? null, own: !!cfg, feeMode: cfg?.feeMode ?? null, links: cfg?.links ?? null, createdAt: launch?.created_at ?? stats.first, launchWallets, projectWallets: [...project.fixed, ...project.added], addedWallets: project.added, launchId: launch?.id ?? null, devAddress },
      trades: rows.map((r) => ({ ...r, own: own.get(r.user) ? { id: own.get(r.user)!.id, label: own.get(r.user)!.label } : null })),
      cursor,
      historyBefore: after === 0 && summary.trades > rows.length ? rows[0].seq : null,
      stats: summary,
      solUsd,
      live: { ws: !!w.unsub, error: w.error, history: w.historyError || history?.missing ? "retrying" : history && !history.backfilled ? "loading" : "ready" },
      at: Date.now(),
    });
  }

  /** REQ-LIVE-001: holders marcando las wallets propias y las cuentas del sistema (curva, pool). */
  async holders(userId: string, mint: string) {
    const w = this.watch(mint);
    return cached(per(w.holdersView, userId), HOLDERS_VIEW_TTL_MS, () => this.loadHolders(userId, mint, w));
  }

  private async loadHolders(userId: string, mint: string, w: Watcher) {
    const info = await this.info(mint, w);
    if (!w.holders || Date.now() - w.holders.at > HOLDERS_TTL_MS) w.holders = { at: Date.now(), v: await w.chain.reader.holders(mint) };
    const wallets = this.wallets(userId);
    const own = new Map(wallets.map((x) => [x.address, x]));
    const sys = new Map(info.systemOwners.map((s) => [s.owner, s.label]));
    const list = new Map(w.holders.v.items.map((h) => [h.owner, h.amount]));
    // Las propias se leen siempre, aunque el RPC solo devuelva el top 20
    const mine = await w.chain.reader.tokenBalances(mint, wallets.map((x) => x.address));
    for (const [a, amt] of mine) if (amt > 0n) list.set(a, amt);
    const items = [...list]
      .filter(([, a]) => a > 0n)
      .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
      .map(([owner, amount]) => {
        const o = own.get(owner);
        return { owner, amount, system: sys.get(owner) ?? null, own: o ? { id: o.id, label: o.label, role: o.role } : null };
      });
    return ser({ supply: info.supply, complete: w.holders.v.complete, count: items.filter((i) => !i.system).length, items: items.slice(0, 100) });
  }

  /** Posición agregada y por wallet: saldo, tokens, coste base medio y P&L con el precio actual. */
  async position(userId: string, mint: string) {
    const w = this.watch(mint);
    return cached(per(w.position, userId), POSITION_TTL_MS, () => this.loadPosition(userId, mint, w));
  }

  private async loadPosition(userId: string, mint: string, w: Watcher) {
    const info = await this.info(mint, w);
    const active = this.wallets(userId).filter((x) => x.kind === "wallet");
    const project = this.project(userId, mint, info.creator, this.launchOf(userId, mint).wallets);
    const member = new Set([...project.fixed, ...project.added]);
    // Los tokens se leen de TODAS las activas: una con saldo sale siempre, aunque no sea del proyecto. Si no, «Nuke all»
    // y el total se la saltarían sin avisar. El SOL de las del proyecto se pide a la vez para no sumar un viaje.
    const inProject = active.filter((x) => member.has(x.id)).map((x) => x.address);
    const [tokens, sol] = await Promise.all([w.chain.reader.tokenBalances(mint, active.map((x) => x.address)), inProject.length ? w.chain.reader.balances(inProject) : new Map<string, bigint>()]);
    const wallets = active.filter((x) => member.has(x.id) || (tokens.get(x.address) ?? 0n) > 0n);
    const rest = wallets.filter((x) => !member.has(x.id)).map((x) => x.address);
    if (rest.length) for (const [a, l] of await w.chain.reader.balances(rest)) sol.set(a, l);
    const unit = 10 ** info.decimals;
    // en migración no hay precio de mercado: se usa el market cap de graduación
    const price = info.priceLamports || (Number(info.marketCapLamports) / Number(info.supply)) * unit;
    const rows = this.db().prepare("SELECT user, side, lamports, tokens FROM live_trade WHERE mint = ? AND user IN (SELECT address FROM wallet WHERE user_id = ? AND archived = 0) ORDER BY ts, slot, seq").all(mint, userId) as { user: string; side: string; lamports: string; tokens: string }[];
    const basis = new Map<string, { cost: number; tok: number; realized: number }>();
    for (const r of rows) {
      const b = basis.get(r.user) ?? { cost: 0, tok: 0, realized: 0 };
      const l = Number(r.lamports);
      const t = Number(r.tokens);
      if (r.side === "buy") (b.cost += l), (b.tok += t);
      else if (b.tok > 0) {
        const part = b.cost * Math.min(1, t / b.tok);
        b.realized += l - part;
        b.cost -= part;
        b.tok = Math.max(0, b.tok - t);
      }
      basis.set(r.user, b);
    }
    const items = wallets.map((x) => {
      const t = tokens.get(x.address) ?? 0n;
      const b = basis.get(x.address);
      const value = (Number(t) / unit) * price;
      // si hay tokens que no pasaron por trades indexados (p. ej. recibidos), el coste base es parcial
      const cost = b && b.tok > 0 ? b.cost * Math.min(1, Number(t) / b.tok) : 0;
      return { walletId: x.id, label: x.label, address: x.address, role: x.role, lamports: (sol.get(x.address) ?? 0n).toString(), tokens: t.toString(), costLamports: Math.round(cost), valueLamports: Math.round(value), realizedLamports: Math.round(b?.realized ?? 0) };
    });
    const sum = (k: "costLamports" | "valueLamports" | "realizedLamports") => items.reduce((a, i) => a + i[k], 0);
    const held = items.reduce((a, i) => a + BigInt(i.tokens), 0n);
    return ser({ supply: info.supply, decimals: info.decimals, priceLamports: price, items, total: { tokens: held, costLamports: sum("costLamports"), valueLamports: sum("valueLamports"), realizedLamports: sum("realizedLamports"), lamports: items.reduce((a, i) => a + BigInt(i.lamports), 0n) } });
  }

  /**
   * REQ-AUTO-002/005: market cap en USD para las automatizaciones, con el `tokenInfo` del vigilante (TTL 1 s)
   * y el precio SOL/USD de Pyth. Mantiene vivo el vigilante del mint mientras haya una tarea activa.
   * `mcUsd` es null si el oráculo no tiene un precio vigente: entonces no se dispara nada.
   */
  async market(mint: string) {
    const w = this.watch(mint);
    const info = await this.info(mint, w);
    const solUsd = await this.solUsd(w);
    const mcUsd = solUsd ? (Number(info.marketCapLamports) / 1e9) * solUsd.usd : null;
    return { info, solUsd, mcUsd };
  }

  /**
   * REQ-LAUNCH-014: trades del token leídos de la cadena en este momento (arranca el vigilante si hace
   * falta y espera a una pasada de sincronización), para que el Launch Guard decida con datos frescos.
   */
  async tradesNow(mint: string) {
    const w = this.watch(mint);
    await this.sync(mint, w.chain);
    return this.db().prepare("SELECT user, side, lamports, ts FROM live_trade WHERE mint = ? ORDER BY ts, slot, seq").all(mint) as { user: string; side: string; lamports: string; ts: number }[];
  }

  /** Tras una orden propia: indexa ya sus firmas sin esperar al siguiente sondeo. */
  async refresh(mint: string) {
    const w = this.watchers.get(mint);
    if (!w) return;
    // orden propia: la siguiente lectura espera al dato nuevo (saldos, reservas)
    for (const c of [w.info, ...w.holdersView.values(), ...w.position.values()] as Swr<unknown>[]) invalidate(c);
    w.holders = null;
    await this.tick(mint);
  }
}
