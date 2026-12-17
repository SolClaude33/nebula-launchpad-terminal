// tx-sender (§5.3): compila v0, firma con la bóveda, simula, registra ANTES de emitir y confirma.
// NFR-TX-001: idempotency key → nunca duplica el efecto. NFR-TX-003: blockhash nuevo si caduca.
// NFR-TX-005: `reconcile()` al arrancar compara con la cadena lo que quedó en SENT.
import { assertActive, isActive } from "../active";
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { firstSignature } from "./sig";
import { txFee } from "./fees";
import { kvGet, kvSet, type DB } from "../db";
import { VaultError } from "../signer";
import { notFound } from "../owner";
import type { RpcPool } from "./rpc";
import { isNetworkError, isRateLimited } from "./rpc";
import type { BundleSendResult, MessageSigner, PreparedTx, Presigned, SendErrorCode, SendResult, TxSender } from "./types";
import type { PumpPayload } from "./pumpfun";
import { JITO_MAX_BUNDLE_TXS, JITO_OFF, JitoClient, MAX_TX_BYTES, bundleTipFor, bundleTransport, otherJitoRegions, tipFor, tipInstruction, type JitoConfig } from "./jito";
import type { YellowstoneGrpc } from "./grpc";

/**
 * `rebroadcastMs`: cada cuánto se reenvía la MISMA transacción firmada mientras se espera la confirmación (0 = nunca).
 * `jito`: configuración de Jito, leída en cada envío (Ajustes la cambia sin reconectar). `fetch`: el del Block Engine (tests).
 */
export type SenderOpts = {
  computeUnitLimit: number;
  /** Por cuenta: cada envío usa la priority fee y la propina de su dueño (sus Ajustes). */
  priorityMicroLamports: (owner?: string) => number;
  rebroadcastMs?: number;
  jito?: (owner?: string) => JitoConfig;
  fetch?: typeof fetch;
  /** pruebas: el límite documentado es 1/s; no lo subas en producción */ jitoRps?: number;
  /** Bundle: cada cuánto se mira la cadena (y Jito) hasta un resultado, y cuánto como mucho (0 = una sola mirada). */
  bundlePollMs?: number;
  bundleWaitMs?: number;
  /** pruebas: false salta `simulateBundle` (Surfpool lo implementa con su regla de rent antigua); por defecto, true */
  simulateBundle?: boolean;
  /** Bundle: cada cuánto toca la mirada completa (altura de bloque, Jito) y desde cuándo se pregunta a Jito. */
  bundleFullEveryMs?: number;
  bundleJitoAfterMs?: number;
  /** A cuántas regiones más de Jito sale cada compra, venta o creación suelta (0 = solo la configurada). */
  jitoFanout?: number;
  /** Yellowstone gRPC opcional: acelera `watchSignature` / `onLanded` en paralelo con el WebSocket. */
  grpc?: YellowstoneGrpc | null;
};

/** Por defecto, un reenvío cada 2 s: con Helius Free (1 envío/s) deja cupo a los envíos nuevos. */
export const REBROADCAST_MS = 2000;
/**
 * El blockhash vive 150 bloques. Medido en mainnet el 2026-11-07 (~215 ms por bloque): ~30–35 s. El tope de 100 s
 * deja margen; en la práctica manda la caducidad, que es lo que decide el resultado.
 */
export const BUNDLE_POLL_MS = 150;
/** El estado de Jito no decide nada (ver settleBundle) y su límite es 1 petición/s: se pregunta como mucho cada 3 s. */
export const JITO_STATUS_EVERY_MS = 3000;
/**
 * Medido en mainnet el 2026-11-08 ($DACITY): el bundle aterrizó ~0,5 s después de enviarlo y Nébula tardó 1,4 s más
 * en verlo, porque cada mirada esperaba a Jito (cupo de 1 petición/s, ya gastado por sendBundle) y a la altura de
 * bloque. Ahora la mirada rápida es UNA petición de estados; la completa va cada 1,5 s y a Jito no se le pregunta
 * hasta los 2 s (un bundle que aterriza bien nunca llega a preguntar, y su cupo queda libre para el snipe).
 */
export const BUNDLE_FULL_EVERY_MS = 1500;
export const JITO_FIRST_ASK_MS = 2000;
export const BUNDLE_WAIT_MS = 100_000;
/** Primer reenvío de una tx suelta, antes del ciclo normal: si el primer envío se perdió, no espera 2 s. */
export const EARLY_REBROADCAST_MS = 600;

export function extractProgramCode(text: string): number | undefined {
  if (/0x1772|"Custom":6002\b|\b6002\b|TooMuchSolRequired/i.test(text)) return 6002;
  if (/0x1773|"Custom":6003\b|\b6003\b|TooLittleSolReceived/i.test(text)) return 6003;
  const dec = /"Custom":(\d+)\b/.exec(text);
  if (dec) return Number(dec[1]);
  const hex = /custom program error:\s*0x([0-9a-f]+)/i.exec(text);
  if (hex) return parseInt(hex[1], 16);
  return undefined;
}

export function classify(logs: string[] | null | undefined, err: unknown): { code: SendErrorCode; message: string } {
  // Un Error de JS se serializa como «{}»: su nombre y su mensaje se añaden aparte (p. ej. «block height exceeded»)
  const errText = err instanceof Error ? `${err.name}: ${err.message}` : "";
  const text = `${JSON.stringify(err ?? "")} ${errText} ${(logs ?? []).join("\n")}`;
  // 6002/6003 = 0x1772/0x1773: así llega el error de una tx que falló YA en la cadena (sin logs, solo el código)
  if (/0x1772|"Custom":6002\b|TooMuchSolRequired/i.test(text)) {
    return { code: "SLIPPAGE", message: "Slippage excedido (6002 · TooMuchSolRequired): la compra exigió más SOL que el máximo configurado." };
  }
  if (/0x1773|"Custom":6003\b|TooLittleSolReceived/i.test(text)) {
    return { code: "SLIPPAGE", message: "Slippage excedido (6003 · TooLittleSolReceived): la venta devolvió menos SOL que el mínimo configurado." };
  }
  if (/slippage/i.test(text)) return { code: "SLIPPAGE", message: "Slippage excedido: el precio se movió más que la tolerancia configurada." };
  if (/0x1775|BondingCurveComplete/i.test(text)) return { code: "CURVE_COMPLETE", message: "La curva está completa; el token se opera en PumpSwap." };
  if (/InsufficientFundsForRent|insufficient funds for rent/i.test(text)) return { code: "RENT", message: "Una cuenta quedaría por debajo del mínimo exento de rent (≈ 0,00089 SOL)." };
  if (/insufficient lamports|insufficient funds|no record of a prior credit|"Custom":1\b/i.test(text)) return { code: "INSUFFICIENT_FUNDS", message: "Saldo insuficiente para el monto, las fees o el rent." };
  if (/BlockhashNotFound|blockhash not found|block height exceeded/i.test(text)) return { code: "BLOCKHASH_EXPIRED", message: "El blockhash caducó antes de confirmar." };
  if (isNetworkError(err)) return { code: "RPC_DOWN", message: "El RPC no responde." };
  return { code: "SIMULATION_FAILED", message: (logs ?? []).filter((l) => /Error|failed/i.test(l)).slice(-2).join(" · ") || "La simulación falló." };
}

type Row = { idempotency_key: string; user_id: string; kind: string; status: string; signature: string | null; last_valid_block_height: number | null; error_code: string | null; error: string | null; fee_lamports: number | null; tip_lamports: number | null; chain_fee: number | null; own_delta: number | null; block_time: number | null; indexed_at: number | null; payer: string | null; mint: string | null; created_at: number; updated_at: number };

export class SolanaSender implements TxSender {
  constructor(
    private pool: RpcPool,
    private db: () => DB,
    private sign: MessageSigner,
    private opts: SenderOpts,
  ) {}

  private row(key: string) {
    return this.db().prepare("SELECT * FROM tx WHERE idempotency_key = ?").get(key) as Row | undefined; // owner: por clave, la fila que este envío creó
  }

  /** La fila de esa clave, solo si es de `owner`: una clave de otra cuenta es «No encontrado» (ni se reutiliza ni se pisa). */
  private ownRow(key: string, owner: string) {
    const r = this.row(key);
    if (r && r.user_id !== owner) throw notFound();
    return r;
  }

  private jitoClient: JitoClient | null = null;
  /** Envíos al Block Engine simulados (perfil `test`): la propina va en la tx, pero no sale nada hacia Jito. */
  readonly jitoSimulated = { count: 0 };

  /** Fee exacta de una tx: la misma que se muestra en la vista previa. */
  feeOf(tx: PreparedTx, owner?: string) {
    return txFee(tx.signers.length, tx.cuLimit ?? this.opts.computeUnitLimit, this.opts.priorityMicroLamports(owner));
  }

  jitoConfig(owner?: string): JitoConfig {
    return this.opts.jito?.(owner) ?? JITO_OFF;
  }

  /** Cliente del Block Engine; null si Jito está apagado o simulado (en `test` nunca se llama a Jito). */
  jito(owner?: string): JitoClient | null {
    const cfg = this.jitoConfig(owner);
    if (!cfg.enabled || cfg.simulated || !cfg.endpoint) return null;
    if (this.jitoClient?.endpoint !== cfg.endpoint) this.jitoClient = new JitoClient(cfg.endpoint, this.opts.fetch ?? fetch, this.opts.jitoRps ?? 1);
    return this.jitoClient;
  }

  /** Clientes de las otras regiones oficiales de Jito (cada una con su propio cupo de 1 petición/s). */
  private jitoOthers: { for: string; clients: JitoClient[] } = { for: "", clients: [] };
  private jitoRegions(primary: JitoClient): JitoClient[] {
    if (!(this.opts.jitoFanout ?? 0)) return [];
    if (this.jitoOthers.for !== primary.endpoint) this.jitoOthers = { for: primary.endpoint, clients: otherJitoRegions(primary.endpoint).map((u) => new JitoClient(u, this.opts.fetch ?? fetch, this.opts.jitoRps ?? 1)) };
    return this.jitoOthers.clients;
  }
  /** Los mismos bytes por hasta `jitoFanout` regiones más con cupo libre ahora (sin esperar). Devuelve cuántas. */
  private fanOut(primary: JitoClient, raw: Uint8Array) {
    let n = 0;
    for (const c of this.jitoRegions(primary)) {
      if (n >= (this.opts.jitoFanout ?? 0)) break;
      if (c.trySend(raw)) n++;
    }
    return n;
  }
  /**
   * Observa una firma por Yellowstone gRPC (si está activo) y por WebSocket: `landedAt()` es cuándo se vio por
   * primera vez en un bloque (processed) y `sleep(ms)` se corta en cuanto llega una notificación. Si ninguno está
   * disponible (pruebas, RPC sin ws) no hace nada: quien la usa sigue sondeando igual.
   */
  private watchSignature(signature: string, levels: ("processed" | "confirmed")[] = ["processed", "confirmed"], onOk?: (at: number) => void) {
    let landed: number | undefined;
    let fresh = false;
    let wake: (() => void) | null = null;
    const subs: { id: number; fired: boolean }[] = [];
    const grpcUnsubs: (() => void)[] = [];
    let conn: import("@solana/web3.js").Connection | null = null;
    const onNotify = (err: unknown) => {
      // una tx que falla también «aterriza»; el resultado lo decide quien consulta el estado
      const first = landed === undefined;
      landed ??= Date.now();
      fresh = true;
      wake?.();
      // solo si entró sin error: es la señal para el snipe anticipado
      if (first && !err) {
        try {
          onOk?.(landed);
        } catch {}
      }
    };
    try {
      if (this.opts.grpc) {
        for (const level of levels) {
          grpcUnsubs.push(this.opts.grpc.watchSignature(signature, level, (res) => onNotify(res.err)));
        }
      }
    } catch {}
    // El WebSocket corre como red de seguridad en paralelo durante el envío: si el stream gRPC cae tras el alta
    // o el filtro nuevo todavía viaja al servidor, no se pierde el aviso; el primero en llegar dispara `onOk` una sola vez.
    try {
      conn = (this.pool as unknown as { current?: () => import("@solana/web3.js").Connection }).current?.() ?? null;
      if (conn && typeof conn.onSignature === "function") {
        for (const level of levels) {
          const sub = { id: -1, fired: false };
          sub.id = conn.onSignature(
            signature,
            (res) => {
              sub.fired = true;
              onNotify(res?.err);
            },
            level,
          );
          subs.push(sub);
        }
      }
    } catch {}
    return {
      landedAt: () => landed,
      sleep: (ms: number) =>
        new Promise<void>((ok) => {
          if (fresh) {
            fresh = false;
            return ok();
          }
          const t = setTimeout(done, ms);
          function done() {
            clearTimeout(t);
            wake = null;
            fresh = false;
            ok();
          }
          wake = done;
        }),
      stop: () => {
        for (const u of grpcUnsubs.splice(0)) {
          try {
            u();
          } catch {}
        }
        // Una suscripción de firma se da de baja sola al notificar: solo se quitan las que no llegaron (una vez), y
        // con 2 s de margen. Si el aviso venía de camino, el nodo ya la dio de baja y pedirle la baja otra vez da
        // error (web3.js lo reintenta): esperando, el aviso llega y no hay nada que pedir.
        const mine = subs.splice(0);
        const t = setTimeout(() => {
          for (const s of mine) if (!s.fired) void conn?.removeSignatureListener(s.id).catch(() => {});
        }, 2000);
        t.unref?.();
      },
    };
  }

  /** Blockhash reciente: primero por Yellowstone gRPC si está sano; si no, por el RPC HTTP. */
  private async latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
    const viaGrpc = await this.opts.grpc?.getLatestBlockhash().catch(() => null);
    if (viaGrpc) return viaGrpc;
    return this.pool.run((c) => c.getLatestBlockhash("confirmed"));
  }

  private async build(tx: PreparedTx, key: string, owner: string, opts?: { tipLamports?: bigint; price?: number; blockhash?: { blockhash: string; lastValidBlockHeight: number }; requireTip?: boolean }) {
    // fijada al construir (o antes, por quien pidió el blockhash): un cambio de Ajustes a mitad no cambia una tx ya armada
    const price = opts?.price ?? this.opts.priorityMicroLamports(owner);
    // la propina también, antes de esperar el blockhash: precio y propina salen de los mismos Ajustes
    let tipLamports = opts?.tipLamports ?? tipFor(tx.kind, this.jitoConfig(owner));
    const { instructions } = tx.payload as PumpPayload;
    const { blockhash, lastValidBlockHeight } = opts?.blockhash ?? (await this.latestBlockhash());
    const compile = (tip: bigint) =>
      new TransactionMessage({
        payerKey: new PublicKey(tx.payer),
        recentBlockhash: blockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: tx.cuLimit ?? this.opts.computeUnitLimit }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price }),
          ...instructions,
          // Propina al final de la MISMA tx: si la operación falla, no se paga (lo que recomienda Jito)
          ...(tip > 0n ? [tipInstruction(tx.payer, tip, key)] : []),
        ],
      }).compileToV0Message(tx.lookupTables);
    let vtx = new VersionedTransaction(compile(tipLamports));
    // La creación con dev buy va justa: si la propina no cabe en 1.232 bytes, esa tx sale sin propina y solo por el
    // RPC normal. Nunca se parte la creación del dev buy ni se paga una propina en una tx aparte. Es determinista:
    // con la misma configuración, el dry-run y el envío deciden lo mismo.
    // web3.js serializa el mensaje en un búfer fijo de 1.232 bytes y LANZA si se pasa: eso también es «no cabe».
    const fits = (v: VersionedTransaction) => {
      try {
        return v.serialize().length <= MAX_TX_BYTES;
      } catch {
        return false;
      }
    };
    if (tipLamports > 0n && !fits(vtx)) {
      if (opts?.requireTip) throw new Error("La propina de Jito no cabe en la última transacción del bundle (1.232 bytes). No se envía una propina aparte: si el bundle fallara, se pagaría igual.");
      tipLamports = 0n;
      vtx = new VersionedTransaction(compile(0n));
    }
    if (opts?.requireTip && tipLamports <= 0n) throw new Error("El bundle necesita una propina de Jito dentro de la última transacción. No se ha enviado nada.");
    const bytes = vtx.message.serialize();
    for (const s of tx.signers) vtx.addSignature(new PublicKey(s), this.sign(owner, s, bytes));
    const signature = firstSignature(vtx);
    return { vtx, blockhash, lastValidBlockHeight, signature, tipLamports, price };
  }

  /**
   * Arma y firma varias transacciones con UN blockhash, sin enviarlas ni simularlas (aún no existe la curva: se
   * arman con la curva prevista, como las del bundle). Las emite `send({ presigned })` en cuanto toca.
   */
  async presign(owner: string, items: { tx: PreparedTx; idempotencyKey: string }[]): Promise<Presigned[]> {
    // Precio y propina de cada tipo salen de los mismos ajustes, antes de esperar el blockhash.
    const price = this.opts.priorityMicroLamports(owner);
    const jito = this.jitoConfig(owner);
    const tips = items.map(({ tx }) => tipFor(tx.kind, jito));
    const block = await this.latestBlockhash();
    const out: Presigned[] = [];
    for (const [i, it] of items.entries()) {
      const built = await this.build(it.tx, it.idempotencyKey, owner, { blockhash: block, price, tipLamports: tips[i] });
      out.push({ at: Date.now(), signature: built.signature, raw: built });
    }
    return out;
  }

  /**
   * Conserva en `tx` un intento previo fallido con firma distinta antes de reemplazar la fila activa de `idempotencyKey`,
   * para no perder su fee real en cadena ni atribuirla al reintento (ni duplicar firmas).
   */
  private archivePreviousFailedAttempt(idempotencyKey: string, owner: string, nextSignature: string) {
    const prev = this.ownRow(idempotencyKey, owner);
    if (!prev || prev.status !== "FAILED" || !prev.signature || prev.signature === nextSignature) return;
    const archiveKey = `${idempotencyKey}:attempt:${prev.signature.slice(0, 16)}`;
    // owner: copia perteneciente al mismo owner antes de reutilizar idempotency_key en reintento
    this.db()
      .prepare(
        `INSERT OR IGNORE INTO tx(idempotency_key, kind, signature, last_valid_block_height, status, fee_lamports, tip_lamports, chain_fee, own_delta, block_time, indexed_at, payer, mint, error_code, error, created_at, updated_at, user_id)
         VALUES(?, ?, ?, ?, 'FAILED', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        archiveKey,
        prev.kind,
        prev.signature,
        prev.last_valid_block_height,
        prev.fee_lamports,
        prev.chain_fee,
        prev.own_delta,
        prev.block_time,
        prev.indexed_at,
        prev.payer,
        prev.mint,
        prev.error_code,
        prev.error,
        prev.created_at,
        prev.updated_at,
        owner,
      );
  }

  async send(tx: PreparedTx, { idempotencyKey, owner, gen, guard, simulateOnly, watch, tipLamports, presigned, onLanded }: { idempotencyKey: string; owner: string; gen: number; guard?: () => boolean; simulateOnly?: boolean; watch?: string; tipLamports?: bigint; presigned?: Presigned; onLanded?: (at: number) => void }): Promise<SendResult> {
    // Multiusuario: la generación es la de cuando se autorizó el trabajo (la pasa quien lo autorizó). Si la cuenta se
    // desactiva mientras esperamos (cupo, blockhash, simulación, reintentos), no sale nada aunque la reactiven.
    const alive = () => isActive(this.db(), owner, gen) && (guard?.() ?? true);
    const prev = this.ownRow(idempotencyKey, owner);
    if (prev?.status === "CONFIRMED") return { status: "confirmed", signature: prev.signature!, reused: true, feeLamports: prev.fee_lamports != null ? BigInt(prev.fee_lamports) : undefined, tipLamports: BigInt(prev.tip_lamports ?? 0) };
    if (prev?.status === "FAILED" && prev.signature && (await this.statusOf(prev.signature).catch(() => "unknown" as const)) === "confirmed") {
      return { ...this.markConfirmed(idempotencyKey, prev.signature), reused: true } as SendResult;
    }
    if (prev?.status === "SENT" && prev.signature) {
      const landed = await this.statusOf(prev.signature);
      if (landed === "confirmed") return { ...this.markConfirmed(idempotencyKey, prev.signature), reused: true } as SendResult;
      if (landed === "failed") return this.markFailed(idempotencyKey, "SIMULATION_FAILED", "La transacción anterior falló en la cadena.", prev.signature);
      const height = await this.pool.run((c) => c.getBlockHeight("confirmed"));
      if (prev.last_valid_block_height && height <= prev.last_valid_block_height) return { status: "pending", message: "Confirmación pendiente del envío anterior.", signature: prev.signature };
      // caducó sin aterrizar: se puede volver a firmar con un blockhash nuevo
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      let built: Awaited<ReturnType<SolanaSender["build"]>>;
      // Preparada de antemano: sale tal cual, sin construir ni simular (lo que más tarda). Solo en el primer intento.
      const pre = attempt === 0 && presigned && !simulateOnly ? (presigned.raw as Awaited<ReturnType<SolanaSender["build"]>>) : null;
      const tPrepStart = Date.now();
      try {
        built = pre ?? (await this.build(tx, idempotencyKey, owner, tipLamports !== undefined ? { tipLamports } : undefined));
      } catch (e) {
        // Bóveda bloqueada o clave ausente: no se ha emitido nada; quien llama decide (pausar)
        if (e instanceof VaultError) throw e;
        const c = classify(null, e);
        if (c.code === "RPC_DOWN") return { status: "pending", message: "El RPC no responde; no se ha enviado nada todavía." };
        return { status: "failed", code: c.code, message: c.code === "SIMULATION_FAILED" ? String((e as Error).message) : c.message, timings: pre ? undefined : { prepareMs: Math.max(0, Date.now() - tPrepStart) } };
      }
      // REQ-LAUNCH-017 / TEST-ENV-003: simular siempre antes de enviar (salvo la preparada de antemano: su curva aún
      // no existía al armarla y simularla ahora costaría la ida y vuelta que se quiere ahorrar)
      const sim = pre
        ? { value: { err: null, logs: [] as string[], unitsConsumed: undefined, accounts: undefined } }
        : await this.pool
            .run((c) => c.simulateTransaction(built.vtx, { sigVerify: true, commitment: "confirmed", ...(watch ? { accounts: { encoding: "base64" as const, addresses: [watch] } } : {}) }))
            .catch((e) => ({ value: { err: e, logs: [] as string[], unitsConsumed: undefined, accounts: undefined } }));
      const senderPrepMs = pre ? undefined : Math.max(0, Date.now() - tPrepStart);
      if (sim.value.err) {
        const c = classify(sim.value.logs, sim.value.err);
        if (c.code === "BLOCKHASH_EXPIRED" && attempt === 0) continue;
        if (c.code === "RPC_DOWN") return { status: "pending", message: "El RPC no responde; no se ha enviado nada todavía.", timings: senderPrepMs !== undefined ? { prepareMs: senderPrepMs } : undefined };
        return { status: "failed", code: c.code, message: c.message, timings: senderPrepMs !== undefined ? { prepareMs: senderPrepMs } : undefined };
      }
      if (simulateOnly) {
        const acc = sim.value.accounts?.[0];
        return { status: "simulated", unitsConsumed: sim.value.unitsConsumed ?? undefined, logs: sim.value.logs ?? undefined, tipLamports: built.tipLamports, ...(watch ? { postLamports: BigInt(acc?.lamports ?? 0) } : {}) };
      }

      // Multiusuario: una cuenta desactivada no emite nada (tampoco lo preparado de antemano), ni quien perdió el permiso
      assertActive(this.db(), owner, gen);
      if (guard && !guard()) throw new VaultError("ACCOUNT_DISABLED", "La cuenta ya no tiene permiso para esto: no se envía nada.");
      // Registrar antes de emitir: archivar intento previo fallido si tenía otra firma y limpiar metadatos indexados
      const now = Date.now();
      this.archivePreviousFailedAttempt(idempotencyKey, owner, built.signature);
      const reg = this.db()
        .prepare(
          `INSERT INTO tx(idempotency_key, kind, signature, last_valid_block_height, status, payer, mint, tip_lamports, created_at, updated_at, user_id) VALUES(?, ?, ?, ?, 'SENT', ?, ?, ?, ?, ?, ?)
           ON CONFLICT(idempotency_key) DO UPDATE SET signature = excluded.signature, last_valid_block_height = excluded.last_valid_block_height, status = 'SENT', tip_lamports = excluded.tip_lamports, fee_lamports = NULL, chain_fee = NULL, own_delta = NULL, block_time = NULL, indexed_at = NULL, error_code = NULL, error = NULL, updated_at = excluded.updated_at WHERE tx.user_id = excluded.user_id`,
        )
        .run(idempotencyKey, tx.kind, built.signature, built.lastValidBlockHeight, tx.payer, tx.mint ?? null, Number(built.tipLamports), now, now, owner);
      // la clave la tomó otra cuenta mientras esperábamos: no se emite nada ni se toca su fila
      if (!reg.changes) throw notFound();

      // Jito: los MISMOS bytes firmados (misma firma) salen también por el Block Engine, sin esperar ni tocar el resultado
      const live = { done: false };
      const jito = built.tipLamports > 0n ? this.jito(owner) : null;
      if (jito) {
        const raw = built.vtx.serialize();
        // Primero las regiones con cupo libre (salen ya); la configurada espera su turno si hace falta
        const others = this.fanOut(jito, raw);
        // Si otra región ya la lleva y la configurada no tiene cupo, no se le hace cola: llegaría tarde
        void jito.send(raw, { wait: others === 0, alive: () => !live.done && alive() });
      } else if (built.tipLamports > 0n) this.jitoSimulated.count++;

      // La creación: cuándo entra en un bloque (el snipe cuenta su espera desde ahí, no desde la confirmación)
      const seen = tx.kind === "create" ? this.watchSignature(built.signature, ["processed"], onLanded) : null;
      // ¿llegó a salir algún intento por el RPC? (antes de cada uno se mira `alive`)
      let tried = false;
      const tSendStart = Date.now();
      let sendMs: number | undefined;
      try {
        await this.broadcast(built.vtx, alive, () => (tried = true));
        const tSent = Date.now();
        sendMs = Math.max(0, tSent - tSendStart);
        const stopRebroadcast = this.rebroadcast(built.vtx, jito, () => (live.done = true), alive);
        let conf: Awaited<ReturnType<import("@solana/web3.js").Connection["confirmTransaction"]>>;
        try {
          conf = await this.pool.run((c) => c.confirmTransaction({ signature: built.signature, blockhash: built.blockhash, lastValidBlockHeight: built.lastValidBlockHeight }, "confirmed"));
        } finally {
          stopRebroadcast();
          seen?.stop();
        }
        const confirmMs = Math.max(0, Date.now() - tSent);
        if (conf.value.err) {
          const c = classify(null, conf.value.err);
          const fail = this.markFailed(idempotencyKey, c.code, c.message, built.signature);
          return { ...fail, timings: { ...(senderPrepMs !== undefined ? { prepareMs: senderPrepMs } : {}), sendMs } } as SendResult;
        }
        const done = this.markConfirmed(idempotencyKey, built.signature, txFee(tx.signers.length, tx.cuLimit ?? this.opts.computeUnitLimit, built.price), sim.value.unitsConsumed ?? undefined, built.tipLamports);
        const landedAt = seen?.landedAt();
        const timings = { ...(senderPrepMs !== undefined ? { prepareMs: senderPrepMs } : {}), sendMs, confirmMs };
        return done.status === "confirmed" ? { ...done, ...(landedAt ? { landedAt } : {}), timings } : done;
      } catch (e) {
        seen?.stop();
        if (e instanceof VaultError && e.code === "ACCOUNT_DISABLED" && !tried && !jito) {
          this.db().prepare("UPDATE tx SET status = 'EXPIRED', error_code = 'ACCOUNT_DISABLED', error = ?, updated_at = ? WHERE idempotency_key = ? AND status = 'SENT'").run("No se emitió: la cuenta se desactivó antes del envío.", Date.now(), idempotencyKey); // owner: por clave
          throw e;
        }
        const c = classify(null, e);
        const landed = await this.statusOf(built.signature).catch(() => "unknown" as const);
        const partialTimings = { ...(senderPrepMs !== undefined ? { prepareMs: senderPrepMs } : {}), ...(sendMs !== undefined ? { sendMs } : {}) };
        if (landed === "confirmed") {
          const confirmMs = sendMs !== undefined ? Math.max(0, Date.now() - (tSendStart + sendMs)) : undefined;
          return { ...this.markConfirmed(idempotencyKey, built.signature), timings: { ...partialTimings, ...(confirmMs !== undefined ? { confirmMs } : {}) } } as SendResult;
        }
        if (landed === "failed") return { ...this.markFailed(idempotencyKey, "SIMULATION_FAILED", "La transacción falló en la cadena.", built.signature), timings: partialTimings } as SendResult;
        if (c.code === "BLOCKHASH_EXPIRED") {
          this.db().prepare("UPDATE tx SET status = 'EXPIRED', updated_at = ? WHERE idempotency_key = ?").run(Date.now(), idempotencyKey); // owner: por clave
          if (attempt === 0) continue;
          return { status: "failed", code: "BLOCKHASH_EXPIRED", message: "La red no incluyó la transacción y su blockhash caducó dos veces. No se cobró nada.", signature: built.signature, timings: partialTimings };
        }
        const why = c.code === "SIMULATION_FAILED" ? (e instanceof Error ? e.name : "error desconocido") : `${c.code}: ${c.message.replace(/\.$/, "")}`;
        return { status: "pending", message: `Confirmación pendiente: no se sabe aún si la transacción aterrizó (${why}).`, signature: built.signature, timings: partialTimings };
      }
    }
    return { status: "failed", code: "BLOCKHASH_EXPIRED", message: "El blockhash caducó dos veces seguidas." };
  }

  /**
   * Reenvía los MISMOS bytes firmados (misma firma: nunca duplica) cada `rebroadcastMs` hasta que se llame a la
   * función devuelta. Solo usa cupo sobrante del limitador, así que nunca retrasa un envío nuevo.
   */
  private rebroadcast(vtx: VersionedTransaction, jito: JitoClient | null = null, onStop: () => void = () => {}, alive: () => boolean = () => true) {
    const every = this.opts.rebroadcastMs ?? REBROADCAST_MS;
    if (every <= 0 || typeof this.pool.tryRun !== "function") return onStop;
    const raw = vtx.serialize();
    let done = false;
    const again = () => {
      if (done) return;
      // una cuenta desactivada deja de reenviar para siempre (aunque la reactiven): lo emitido solo se concilia
      if (!alive()) return stop();
      void this.pool.tryRun((c) => (alive() ? c.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }) : Promise.resolve(undefined)), { send: true }).catch(() => {});
      // también al Block Engine, solo con cupo sobrante de su propio limitador (y de las otras regiones)
      if (jito) {
        void jito.send(raw, { wait: false, alive: () => !done && alive() });
        this.fanOut(jito, raw);
      }
    };
    const timer = setInterval(again, every);
    timer.unref?.();
    // un primer reenvío temprano: una compra que no entró a la primera no espera el ciclo entero
    const early = every > EARLY_REBROADCAST_MS ? setTimeout(again, EARLY_REBROADCAST_MS) : null;
    early?.unref?.();
    const stop = () => {
      if (done) return;
      done = true;
      onStop();
      clearInterval(timer);
      if (early) clearTimeout(early);
    };
    return stop;
  }

  /** Emite la tx por el RPC. `alive` se mira justo antes de cada intento, ya con el cupo concedido. */
  private async broadcast(vtx: VersionedTransaction, alive: () => boolean = () => true, onTry: () => void = () => {}) {
    for (let i = 0; ; i++) {
      try {
        return await this.pool.run(
          (c) => {
            if (!alive()) throw new VaultError("ACCOUNT_DISABLED", "La cuenta está desactivada: no se envía nada.");
            onTry();
            return c.sendRawTransaction(vtx.serialize(), { skipPreflight: true, maxRetries: 3 });
          },
          { send: true },
        );
      } catch (e) {
        // REVIEW-F1 P1-4: un 429 significa que el RPC no aceptó la transacción: se reenvía la MISMA
        // transacción firmada (misma firma: nunca duplica) en vez de dejar la orden pendiente y en pausa
        if (i < 5 && isRateLimited(e)) {
          await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
          continue;
        }
        // Surfpool trae cuentas de mainnet bajo demanda y a veces el RPC público corta la petición
        if (i < 5 && /Failed to fetch accounts from remote/.test(String((e as Error).message))) {
          await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
          continue;
        }
        throw e;
      }
    }
  }

  private async statusOf(sig: string): Promise<"confirmed" | "failed" | "unknown"> {
    const r = await this.pool.run((c) => c.getSignatureStatuses([sig], { searchTransactionHistory: true }));
    const s = r.value[0];
    if (!s) return "unknown";
    if (s.err) return "failed";
    return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "confirmed" : "unknown";
  }

  /**
   * Estado de varias firmas en UNA petición (un solo nodo contesta: nunca ve «una sí y otra no» de un bundle por ir
   * cada firma a un nodo distinto). `history: false` solo mira la caché reciente, que es lo rápido.
   */
  private async statuses(sigs: string[], history: boolean): Promise<("processed" | "confirmed" | "failed" | "unknown")[]> {
    const r = await this.pool.run((c) => c.getSignatureStatuses(sigs, { searchTransactionHistory: history }));
    return sigs.map((_s, i) => {
      const s = r.value[i];
      if (!s) return "unknown";
      if (s.err) return "failed";
      return s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized" ? "confirmed" : "processed";
    });
  }

  private markConfirmed(key: string, signature: string, fee?: bigint, units?: number, tip?: bigint): SendResult {
    this.db().prepare("UPDATE tx SET status = 'CONFIRMED', signature = ?, fee_lamports = COALESCE(?, fee_lamports), updated_at = ? WHERE idempotency_key = ?").run(signature, fee != null ? Number(fee) : null, Date.now(), key); // owner: por clave
    return { status: "confirmed", signature, feeLamports: fee, unitsConsumed: units, ...(tip !== undefined ? { tipLamports: tip } : {}) };
  }

  private markFailed(key: string, code: SendErrorCode, message: string, signature?: string): SendResult {
    this.db().prepare("UPDATE tx SET status = 'FAILED', error_code = ?, error = ?, updated_at = ? WHERE idempotency_key = ?").run(code, message, Date.now(), key); // owner: por clave
    return { status: "failed", code, message, signature };
  }

  /**
   * Bundle de lanzamiento: mismas firmas, un solo blockhash, propina solo en la última tx, y SOLO `sendBundle`.
   * No se reenvía por el RPC (eso rompería el todo-o-nada). Si Jito está simulado o apagado, no se llama a nadie.
   */
  async sendBundle(items: { tx: PreparedTx; idempotencyKey: string }[], { owner, gen, bundleKey, onLanded }: { owner: string; gen: number; bundleKey: string; onLanded?: (at: number) => void }): Promise<BundleSendResult> {
    if (items.length < 1 || items.length > JITO_MAX_BUNDLE_TXS) return { status: "failed", code: "SIMULATION_FAILED", message: `Un bundle admite de 1 a ${JITO_MAX_BUNDLE_TXS} transacciones.` };
    const transport = bundleTransport(this.jitoConfig(owner), "rpc");
    if (transport !== "block-engine") return { status: "failed", code: "SIMULATION_FAILED", message: "No se envía el bundle: Jito no está en el Block Engine. No se ha llamado a sendBundle ni al RPC." };

    for (const it of items) this.ownRow(it.idempotencyKey, owner);
    const prev = this.readBundle(bundleKey);
    if (prev) {
      for (const k of prev.keys) this.ownRow(k, owner);
      const again = await this.settleBundle(prev, true, undefined, owner);
      // Confirmado, a medias o aún en vuelo: no se firma otro. Un rechazo o un blockhash caducado sí se puede rehacer.
      if (again.status !== "failed") return again;
    }

    const client = this.jito(owner);
    if (!client) return { status: "failed", code: "SIMULATION_FAILED", message: "No hay cliente del Block Engine. No se ha enviado el bundle." };
    // La propina del bundle de lanzamiento (Ajustes) va solo en su última tx; compras y ventas sueltas usan la general
    const tBundlePrep = Date.now();
    const tip = bundleTipFor(this.jitoConfig(owner));
    // la priority fee, con la propina y antes de esperar el blockhash: las dos salen de los mismos Ajustes
    const price = this.opts.priorityMicroLamports(owner);
    let block: { blockhash: string; lastValidBlockHeight: number };
    try {
      block = await this.latestBlockhash();
    } catch {
      return { status: "pending", signatures: [], bundleId: null, message: "El RPC no responde; no se ha enviado el bundle." };
    }
    const built: { vtx: VersionedTransaction; signature: string; key: string; tip: bigint }[] = [];
    try {
      for (let i = 0; i < items.length; i++) {
        const last = i === items.length - 1;
        const one = await this.build(items[i].tx, last ? bundleKey : items[i].idempotencyKey, owner, { tipLamports: last ? tip : 0n, price, blockhash: block, requireTip: last });
        built.push({ vtx: one.vtx, signature: one.signature, key: items[i].idempotencyKey, tip: one.tipLamports });
      }
    } catch (e) {
      if (e instanceof VaultError) throw e;
      return { status: "failed", code: "SIMULATION_FAILED", message: String((e as Error).message ?? e), timings: { prepareMs: Math.max(0, Date.now() - tBundlePrep) } };
    }
    // El bundle entero y en orden con `simulateBundle`
    const whole = this.opts.simulateBundle === false ? ({ kind: "unsupported", reason: "desactivado" } as const) : await this.simulateBundle(built.map((b) => b.vtx));
    const bundlePrepMs = Math.max(0, Date.now() - tBundlePrep);
    if (whole.kind === "failed") {
      const i = whole.signature ? built.findIndex((b) => b.signature === whole.signature) : -1;
      const which = i === 0 ? "la creación" : i > 0 ? `la compra ${i} del bundle` : "una transacción del bundle";
      const c = classify(whole.logs, whole.error);
      const detail = c.code === "SIMULATION_FAILED" ? `${JSON.stringify(whole.error)}${whole.logs.length ? ` · ${whole.logs.filter((l) => /error|failed|insufficient/i.test(l)).slice(-2).join(" · ")}` : ""}` : c.message;
      return { status: "failed", code: c.code, message: `La simulación del bundle completo falló en ${which}: ${detail.replace(/\.$/, "")}. No se ha enviado nada.`, timings: { prepareMs: bundlePrepMs } };
    }
    if (whole.kind === "unsupported") {
      const sim = await this.pool.run((c) => c.simulateTransaction(built[0].vtx, { sigVerify: true, commitment: "confirmed" })).catch((e) => ({ value: { err: e, logs: [] as string[] } }));
      if (sim.value.err) {
        const c = classify(sim.value.logs, sim.value.err);
        return { status: "failed", code: c.code, message: c.message, timings: { prepareMs: Math.max(0, Date.now() - tBundlePrep) } };
      }
    }
    const now = Date.now();
    assertActive(this.db(), owner, gen);
    const insert = this.db().prepare(
      `INSERT INTO tx(idempotency_key, kind, signature, last_valid_block_height, status, payer, mint, tip_lamports, created_at, updated_at, user_id) VALUES(?, ?, ?, ?, 'SENT', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO UPDATE SET signature = excluded.signature, last_valid_block_height = excluded.last_valid_block_height, status = 'SENT', tip_lamports = excluded.tip_lamports, fee_lamports = NULL, chain_fee = NULL, own_delta = NULL, block_time = NULL, indexed_at = NULL, error_code = NULL, error = NULL, updated_at = excluded.updated_at WHERE tx.user_id = excluded.user_id`,
    );
    // todas o ninguna: archivar fallidas previas con otra firma y registrar las nuevas
    this.db().transaction(() => {
      built.forEach((b, i) => {
        this.archivePreviousFailedAttempt(b.key, owner, b.signature);
        if (!insert.run(b.key, items[i].tx.kind, b.signature, block.lastValidBlockHeight, items[i].tx.payer, items[i].tx.mint ?? null, Number(b.tip), now, now, owner).changes) throw notFound();
      });
    })();
    const raws = built.map((b) => b.vtx.serialize());
    const signatures = built.map((b) => b.signature);
    const stored = { bundleId: null as string | null, signatures, keys: built.map((b) => b.key), lastValidBlockHeight: block.lastValidBlockHeight, tipLamports: tip.toString(), raws: raws.map((r) => Buffer.from(r).toString("base64")), sim: whole.kind === "ok" ? "La simulación del bundle completo (simulateBundle) fue correcta." : `simulateBundle no disponible en el RPC (${whole.kind === "unsupported" ? whole.reason : "?"}); solo se simuló la creación.` };
    this.writeBundle(bundleKey, stored);
    const tSendStart = Date.now();
    const sent = await client.sendBundle(raws, () => isActive(this.db(), owner, gen));
    const tSent = Date.now();
    const bundleSendMs = Math.max(0, tSent - tSendStart);
    if (!sent.ok) {
      // Un corte de red no dice si el Block Engine lo recibió: no se reenvía mientras el blockhash viva.
      if (sent.transport) return { status: "pending", signatures, bundleId: null, message: `No se sabe si el Block Engine recibió el bundle (${sent.error}). No se reenvía para no duplicarlo.`, timings: { prepareMs: bundlePrepMs, sendMs: bundleSendMs } };
      built.forEach((b) => this.markFailed(b.key, "SIMULATION_FAILED", sent.error, b.signature));
      return { status: "failed", code: "SIMULATION_FAILED", message: sent.error, signatures, timings: { prepareMs: bundlePrepMs, sendMs: bundleSendMs } };
    }
    this.writeBundle(bundleKey, { ...stored, bundleId: sent.bundleId });
    const settled = await this.settleBundle({ ...stored, bundleId: sent.bundleId }, false, onLanded, owner);
    const bundleConfirmMs = settled.status === "confirmed" ? Math.max(0, Date.now() - tSent) : undefined;
    return { ...settled, timings: { prepareMs: bundlePrepMs, sendMs: bundleSendMs, ...(bundleConfirmMs !== undefined ? { confirmMs: bundleConfirmMs } : {}) } };
  }

  /**
   * `simulateBundle` (método de Jito-Solana; Helius lo documenta en mainnet.helius-rpc.com). Simula las transacciones
   * en orden, con las firmas y el blockhash reales. `unsupported` si el RPC no lo ofrece o no contesta algo legible.
   */
  private async simulateBundle(vtxs: VersionedTransaction[]): Promise<{ kind: "ok" } | { kind: "unsupported"; reason: string } | { kind: "failed"; error: unknown; signature: string | null; logs: string[] }> {
    type Res = { error?: { message?: string }; result?: { value?: { summary?: "succeeded" | { failed?: { error?: unknown; tx_signature?: string | null } }; transactionResults?: { err?: unknown; logs?: string[] | null }[] } } };
    let res: Res;
    try {
      res = await this.pool.run((c) => {
        const rpc = (c as unknown as { _rpcRequest?: (m: string, a: unknown[]) => Promise<Res> })._rpcRequest;
        if (typeof rpc !== "function") throw new Error("sin _rpcRequest");
        return rpc.call(c, "simulateBundle", [
          { encodedTransactions: vtxs.map((v) => Buffer.from(v.serialize()).toString("base64")) },
          { transactionEncoding: "base64", skipSigVerify: false, replaceRecentBlockhash: false, preExecutionAccountsConfigs: vtxs.map(() => null), postExecutionAccountsConfigs: vtxs.map(() => null) },
        ]);
      });
    } catch (e) {
      return { kind: "unsupported", reason: String((e as Error)?.message ?? e).slice(0, 200) };
    }
    const summary = res?.result?.value?.summary;
    if (res?.error || summary === undefined) return { kind: "unsupported", reason: res?.error?.message ?? "respuesta sin summary" };
    if (summary === "succeeded") return { kind: "ok" };
    const failed = summary.failed ?? {};
    const results = res.result?.value?.transactionResults ?? [];
    const bad = results.find((r) => r.err) ?? results[results.length - 1];
    return { kind: "failed", error: failed.error ?? bad?.err ?? summary, signature: failed.tx_signature ?? null, logs: bad?.logs ?? [] };
  }

  private readBundle(key: string) {
    const raw = kvGet(this.db(), `jito-bundle:${key}`);
    if (!raw) return null;
    return JSON.parse(raw) as { bundleId: string | null; signatures: string[]; keys: string[]; lastValidBlockHeight: number; tipLamports: string; raws: string[]; sim?: string };
  }
  private writeBundle(key: string, value: { bundleId: string | null; signatures: string[]; keys: string[]; lastValidBlockHeight: number; tipLamports: string; raws: string[]; sim?: string }) {
    kvSet(this.db(), `jito-bundle:${key}`, JSON.stringify(value));
  }

  /**
   * Sondea hasta que la cadena decide: todas las firmas confirmadas, alguna en la cadena (a medias) o el blockhash
   * caducado sin firmas. Lo que diga Jito (Pending, Failed, Invalid…) solo se informa: «Invalid» significa «este
   * bundle_id no está en nuestro sistema» (docs.jito.wtf), algo normal justo después de enviarlo o si contesta otra
   * región, así que nunca da el bundle por perdido mientras su blockhash siga vivo.
   */
  private async settleBundle(stored: { bundleId: string | null; signatures: string[]; keys: string[]; lastValidBlockHeight: number; tipLamports: string; sim?: string }, reused: boolean, onLanded?: (at: number) => void, owner?: string): Promise<BundleSendResult> {
    const every = this.opts.bundlePollMs ?? BUNDLE_POLL_MS;
    const wait = this.opts.bundleWaitMs ?? BUNDLE_WAIT_MS;
    const until = Date.now() + wait;
    const fullEvery = this.opts.bundleFullEveryMs ?? BUNDLE_FULL_EVERY_MS;
    // Sin prisa (se retoma un bundle anterior, o una sola mirada): completa y esperando la respuesta de Jito.
    let slow = reused || wait <= 0;
    let lastFull = slow ? 0 : Date.now();
    let nextJito = slow ? 0 : Date.now() + (this.opts.bundleJitoAfterMs ?? JITO_FIRST_ASK_MS);
    let landedAt: number | undefined;
    // Aviso de «el bundle entero está en un bloque» (una sola vez; nunca al retomar un bundle anterior)
    let told = reused || !onLanded;
    const tell = (at: number) => {
      if (told) return;
      told = true;
      try {
        onLanded!(at);
      } catch {}
    };
    // El WebSocket despierta el bucle en cuanto el nodo ve la última tx del bundle; el sondeo es la red de seguridad.
    const watch = this.watchSignature(stored.signatures[stored.signatures.length - 1], undefined, tell);
    const out = (r: BundleSendResult): BundleSendResult => (r.status === "confirmed" && !reused ? { ...r, landedAt: watch.landedAt() ?? landedAt } : r);
    try {
      for (;;) {
        // Mirada rápida: una sola petición con todas las firmas
        const quick = slow ? null : await this.statuses(stored.signatures, false).catch(() => null);
        if (quick?.some((q) => q !== "unknown")) landedAt ??= Date.now();
        // todas las firmas en un bloque y ninguna con error (un bundle entra entero o no entra)
        if (quick && quick.every((q) => q === "processed" || q === "confirmed")) tell(watch.landedAt() ?? landedAt ?? Date.now());
        const landed = !!quick && quick.every((q) => q === "confirmed");
        const decisive = landed || !!quick?.some((q) => q === "failed");
        const last = Date.now() + every > until;
        if (slow || decisive || last || Date.now() - lastFull >= fullEvery) {
          const jitoDue = !decisive && Date.now() >= nextJito;
          if (jitoDue) nextJito = Date.now() + JITO_STATUS_EVERY_MS;
          const r = await this.settleBundleOnce(stored, reused, !jitoDue ? "skip" : slow ? "await" : "background", landed ? quick! : undefined, owner);
          lastFull = Date.now();
          slow = false;
          if (r.status !== "pending" || last) return out(r);
        }
        await watch.sleep(every);
      }
    } finally {
      watch.stop();
    }
  }

  /** Una mirada a la cadena (y a Jito). No convierte un bundle_id ni un estado de Jito en éxito o en fracaso. */
  private lastInflight = new Map<string, "Pending" | "Landed" | "Failed" | "Invalid" | "unknown">();
  private async settleBundleOnce(
    stored: { bundleId: string | null; signatures: string[]; keys: string[]; lastValidBlockHeight: number; tipLamports: string; sim?: string },
    reused: boolean,
    /** `await`: se espera la respuesta de Jito; `background`: se pide sin esperar (la lee la siguiente mirada) */
    jito: "await" | "background" | "skip" = "await",
    known?: ("processed" | "confirmed" | "failed" | "unknown")[],
    owner?: string,
  ): Promise<BundleSendResult> {
    // «processed» aún no cuenta: solo lo confirmado decide
    const read = async () => (await this.statuses(stored.signatures, true).catch(() => stored.signatures.map(() => "unknown" as const))).map((x) => (x === "processed" ? "unknown" : x));
    let states = known ? known.map((x) => (x === "processed" ? "unknown" : x)) : await read();
    // Un bundle entra entero en un bloque. Si se ve «una sí y otra no», se vuelve a mirar antes de darlo por roto.
    if (states.some((x) => x === "confirmed") && states.some((x) => x === "unknown")) {
      await new Promise((ok) => setTimeout(ok, 400));
      states = await read();
    }
    const tip = BigInt(stored.tipLamports);
    const rows = stored.keys.map((k) => this.row(k));
    if (rows.every((r) => r?.status === "FAILED") && states.every((s) => s !== "confirmed")) {
      return { status: "failed", code: "SIMULATION_FAILED", message: "El intento anterior fue rechazado y no está confirmado en la cadena.", signatures: stored.signatures };
    }
    if (states.every((s) => s === "confirmed")) {
      stored.keys.forEach((key, i) => this.markConfirmed(key, stored.signatures[i], undefined, undefined, i === stored.keys.length - 1 ? tip : 0n));
      return { status: "confirmed", signatures: stored.signatures, bundleId: stored.bundleId, simulated: false, tipLamports: tip, reused };
    }
    if (states.some((s) => s === "confirmed" || s === "failed")) {
      const ok = states.map((s) => s === "confirmed");
      stored.keys.forEach((key, i) => (ok[i] ? this.markConfirmed(key, stored.signatures[i]) : this.markFailed(key, "SIMULATION_FAILED", "La transacción del bundle no se confirmó.", stored.signatures[i])));
      return { status: "partial", signatures: stored.signatures, ok, bundleId: stored.bundleId, simulated: false, message: "El bundle no aterrizó entero: alguna firma está en la cadena y otra no. No se da por bueno." };
    }
    const client = this.jito(owner);
    let inflight: "Pending" | "Landed" | "Failed" | "Invalid" | "unknown" = stored.bundleId ? (this.lastInflight.get(stored.bundleId) ?? "unknown") : "unknown";
    let inflightError: string | undefined;
    if (stored.bundleId && client && jito === "await") {
      const got = await client.inflight(stored.bundleId);
      inflight = got.status;
      inflightError = got.error;
      this.lastInflight.set(stored.bundleId, inflight);
    } else if (stored.bundleId && client && jito === "background") {
      // Lo que diga Jito solo se informa: no se espera su respuesta (ni su cupo de 1 petición/s)
      const id = stored.bundleId;
      void client.inflight(id).then((got) => this.lastInflight.set(id, got.status), () => {});
    }
    if (inflight === "Landed") {
      const again = await read();
      if (again.every((s) => s === "confirmed")) {
        stored.keys.forEach((key, i) => this.markConfirmed(key, stored.signatures[i], undefined, undefined, i === stored.keys.length - 1 ? tip : 0n));
        return { status: "confirmed", signatures: stored.signatures, bundleId: stored.bundleId, simulated: false, tipLamports: tip };
      }
      return { status: "pending", signatures: stored.signatures, bundleId: stored.bundleId, message: "Jito marca el bundle como Landed, pero el RPC aún no confirma las firmas. No se da por lanzado." };
    }
    const height = await this.pool.run((c) => c.getBlockHeight("confirmed")).catch(() => 0);
    if (height > stored.lastValidBlockHeight) {
      // Una última mirada: pudo aterrizar justo antes de caducar
      const last = await read();
      if (last.some((s) => s !== "unknown")) return this.settleBundleOnce(stored, reused);
      stored.keys.forEach((key) => this.db().prepare("UPDATE tx SET status = 'EXPIRED', updated_at = ? WHERE idempotency_key = ? AND status = 'SENT'").run(Date.now(), key)); // owner: por clave
      const jitoSaid = stored.bundleId && inflight !== "unknown" ? ` Jito decía: ${inflight}.` : "";
      return { status: "failed", code: "BLOCKHASH_EXPIRED", message: `El bundle no aterrizó: su blockhash caducó y ninguna firma está en la cadena. No se cobró nada (ni la propina).${jitoSaid}${stored.sim ? ` ${stored.sim}` : ""}`, signatures: stored.signatures };
    }
    const why = stored.bundleId ? `El Block Engine recibió el bundle ${stored.bundleId} (${inflight}${inflightError ? `: ${inflightError}` : ""}). Aún no ha aterrizado y su blockhash sigue vivo.` : "El bundle se firmó pero no hay bundle_id. No se reenvía mientras el blockhash siga vivo.";
    return { status: "pending", signatures: stored.signatures, bundleId: stored.bundleId, message: why };
  }

  /** NFR-TX-005: al arrancar, resuelve los envíos que quedaron en SENT. Devuelve cuántos cambiaron. */
  async reconcile(key?: string) {
    const rows = (key
      ? this.db().prepare("SELECT * FROM tx WHERE status = 'SENT' AND idempotency_key = ?").all(key) // owner: clave propia previamente comprobada
      : this.db().prepare("SELECT * FROM tx WHERE status = 'SENT'").all()) as Row[]; // owner: reconciliación al arrancar, de todas las cuentas
    let changed = 0;
    for (const r of rows) {
      if (!r.signature) continue;
      const s = await this.statusOf(r.signature).catch(() => "unknown" as const);
      if (s === "confirmed") (this.markConfirmed(r.idempotency_key, r.signature), changed++);
      else if (s === "failed") (this.markFailed(r.idempotency_key, "SIMULATION_FAILED", "Falló en la cadena (conciliación).", r.signature), changed++);
      else {
        const h = await this.pool.run((c) => c.getBlockHeight("confirmed")).catch(() => 0);
        if (h && r.last_valid_block_height && h > r.last_valid_block_height) {
          this.db().prepare("UPDATE tx SET status = 'EXPIRED', updated_at = ? WHERE idempotency_key = ?").run(Date.now(), r.idempotency_key); // owner: por clave
          changed++;
        }
      }
    }
    return changed;
  }
}
