// Yellowstone gRPC (Geyser streaming): canal principal opcional de baja latencia sobre el RPC estándar (p. ej. Shyft Build).
// - Multiplexa TODOS los tokens abiertos del Live en un único stream CONFIRMED (transactions.accountInclude),
//   traduciendo cada mensaje Protobuf a un `RawTx` completo (logs, innerInstructions con ALT, fee y deltas) sin
//   llamadas extra de `getTransaction`.
// - Usa un segundo stream ligero PROCESSED (transactionsStatus) solo mientras hay firmas vigiladas para el snipe
//   anticipado (`watchSignature` / `onLanded`).
// - Si gRPC no está configurado, se desconecta o estamos en pruebas (Surfpool), Nox cae de forma transparente al
//   WebSocket y al sondeo actual sin perder eventos ni duplicarlos.
import Client, { CommitmentLevel, type SubscribeRequest, type SubscribeUpdate, type SubscribeUpdateTransaction } from "@triton-one/yellowstone-grpc";
import type { Profile } from "@nebula/shared";
import { b58encode } from "../base58";
import { remember, scrub, splitRpcKey } from "../settings";
import { isLoopback } from "./rpc";
import type { RawTx } from "./types";

export type GrpcStatus = {
  configured: boolean;
  connected: boolean;
  host: string | null;
  latencyMs: number | null;
  streams: number;
  watchedMints: number;
  watchedSigs: number;
  lastEventAt: number | null;
  error: string | null;
};

/** Vista reducida de gRPC para cuentas no-admin en /chain/status: sin host, sin errores ni actividad global. */
export type PublicGrpcStatus = Pick<GrpcStatus, "configured" | "connected" | "latencyMs">;

export type GrpcStream = {
  write(req: SubscribeRequest, cb?: (err?: Error | null) => void): boolean | void;
  on(event: "data", listener: (data: SubscribeUpdate) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  end(): void;
  cancel?: () => void;
};

type RawGeyserClient = {
  close?: () => void;
  ping?: (req: { count: number }, meta: unknown, opts: { deadline: Date }, cb: (err: Error | null, res?: { count: number }) => void) => { cancel?: () => void };
  getLatestBlockhash?: (
    req: { commitment?: CommitmentLevel },
    meta: unknown,
    opts: { deadline: Date },
    cb: (err: Error | null, res?: { blockhash: string; lastValidBlockHeight: string }) => void,
  ) => { cancel?: () => void };
};

export type GrpcClientLike = {
  subscribe(): Promise<GrpcStream>;
  ping(count: number): Promise<number>;
  getVersion(): Promise<string>;
  getLatestBlockhash?: (commitment?: CommitmentLevel) => Promise<{ blockhash: string; lastValidBlockHeight: string }>;
  _client?: RawGeyserClient;
  _getInsecureMetadata?: () => unknown;
};

export type GrpcClientFactory = (endpoint: string, token?: string) => GrpcClientLike;

export type GrpcOptions = {
  endpoint: string;
  token?: string | null;
  clientFactory?: GrpcClientFactory;
  pingMs?: number;
  pongTimeoutMs?: number;
  idleCloseMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  debounceMs?: number;
  onStatusChange?: (connected: boolean) => void;
};

const CHANNEL_OPTIONS = {
  "grpc.max_receive_message_length": 64 * 1024 * 1024,
  "grpc.keepalive_time_ms": 20_000,
  "grpc.keepalive_timeout_ms": 10_000,
  "grpc.keepalive_permit_without_calls": 1,
};

export const defaultGrpcClientFactory: GrpcClientFactory = (endpoint, token) =>
  new Client(endpoint, token || undefined, CHANNEL_OPTIONS) as unknown as GrpcClientLike;

function safeHost(endpoint: string): string | null {
  try {
    return scrub(new URL(endpoint).host);
  } catch {
    return null;
  }
}

export function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

const GRPC_QUERY_TOKEN_KEYS = /^(api[-_]?key|apikey|key|token|x[-_]?token|access[-_]?token|auth)$/i;

/**
 * Valida y normaliza un endpoint de Yellowstone gRPC:
 * - Solo acepta el origen (`https://host[:puerto]`, o `http://127.0.0.1[:puerto]` en `test`), sin ruta ni userinfo.
 * - Rechaza credenciales en userinfo, cualquier ruta no vacía, subdominios con token o parámetros desconocidos.
 * - Si el usuario pegó una query con un único parámetro de token conocido (`api_key`, `x-token`, `token`, etc.),
 *   extrae el token y devuelve únicamente `u.origin` limpio.
 */
export function normalizeGrpcEndpoint(raw: string, profile: Profile, knownToken?: string | null): { url: string; token: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { url: "", token: null };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw Object.assign(new Error("El endpoint gRPC debe ser una URL válida (p. ej. https://grpc.ny.shyft.to)."), { statusCode: 400 });
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw Object.assign(new Error("El endpoint gRPC debe usar https:// (o http:// solo en local de pruebas)."), { statusCode: 400 });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error("El endpoint gRPC no puede incluir usuario ni contraseña en la URL; usa el campo Token gRPC (x-token)."), { statusCode: 400 });
  }
  if (profile === "test" && !isLoopback(trimmed)) {
    throw Object.assign(new Error("En el perfil de pruebas, Yellowstone gRPC solo admite direcciones locales (127.0.0.1)."), { statusCode: 400 });
  }
  if (profile === "mainnet" && u.protocol !== "https:") {
    throw Object.assign(new Error("En mainnet, el endpoint gRPC debe usar https:// para proteger el x-token."), { statusCode: 400 });
  }
  if (u.pathname && u.pathname !== "/") {
    throw Object.assign(new Error("El endpoint gRPC debe ser solo el origen sin ruta (p. ej. https://grpc.ny.shyft.to); pega el token en el campo Token gRPC (x-token)."), { statusCode: 400 });
  }
  if (u.hash) {
    throw Object.assign(new Error("El endpoint gRPC no debe incluir fragmentos (#)."), { statusCode: 400 });
  }
  // Comprobar si el subdominio parece una credencial o contiene el token conocido
  const tokCheck = knownToken?.trim();
  if (splitRpcKey(u.origin).key || (tokCheck && tokCheck.length >= 4 && u.hostname.toLowerCase().includes(tokCheck.toLowerCase()))) {
    throw Object.assign(new Error("La URL de gRPC lleva un token en el subdominio o host. Escribe solo el host base (p. ej. https://grpc.ny.shyft.to) y pega el token en el campo Token gRPC (x-token)."), { statusCode: 400 });
  }
  const params = [...u.searchParams];
  let extractedToken: string | null = null;
  if (params.length > 0) {
    if (params.length === 1 && GRPC_QUERY_TOKEN_KEYS.test(params[0][0]) && params[0][1].trim().length > 0) {
      extractedToken = params[0][1].trim();
      remember(extractedToken);
      if (extractedToken.length >= 4 && u.hostname.toLowerCase().includes(extractedToken.toLowerCase())) {
        throw Object.assign(new Error("La URL de gRPC lleva el token también en el host. Escribe solo el host base (p. ej. https://grpc.ny.shyft.to)."), { statusCode: 400 });
      }
    } else {
      throw Object.assign(new Error("El endpoint gRPC no admite parámetros en la URL; escribe solo el origen (p. ej. https://grpc.ny.shyft.to) y pega el token en su campo."), { statusCode: 400 });
    }
  }
  return { url: u.origin, token: extractedToken };
}

/** Ejecuta una promesa con plazo máximo y limpia siempre el timer (opcionalmente cancela la llamada en vuelo). */
async function withTimeout<T>(fn: () => Promise<T>, ms: number, msg: string, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          try {
            onTimeout?.();
          } catch {}
          rej(new Error(msg));
        }, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Traduce un `SubscribeUpdateTransaction` de Yellowstone gRPC al `RawTx` completo que usa Nox (`parsePumpEvents`). */
export function grpcTxToRawTx(update: SubscribeUpdateTransaction): { tx: RawTx; keys: Set<string> } | null {
  const info = update.transaction;
  const meta = info?.meta;
  const msg = info?.transaction?.message;
  if (!info || !meta || !msg || !info.signature?.length) return null;

  const signature = b58encode(info.signature);
  const slot = Number(update.slot);
  const keyBytes = [...(msg.accountKeys ?? []), ...(meta.loadedWritableAddresses ?? []), ...(meta.loadedReadonlyAddresses ?? [])];
  const keysList = keyBytes.map((b) => b58encode(b));

  const innerList = meta.innerInstructionsNone
    ? []
    : (meta.innerInstructions ?? []).flatMap((ii) =>
        (ii.instructions ?? []).map((ix) => ({
          program: keysList[ix.programIdIndex] ?? "",
          data: ix.data instanceof Uint8Array ? ix.data : new Uint8Array(ix.data),
        })),
      );

  const deltas: Record<string, bigint> = {};
  (meta.preBalances ?? []).forEach((preStr, j) => {
    const pre = BigInt(preStr);
    const post = BigInt(meta.postBalances?.[j] ?? preStr);
    const d = post - pre;
    const k = keysList[j];
    if (k && d !== 0n) deltas[k] = (deltas[k] ?? 0n) + d;
  });

  const err = meta.err ? { err: Buffer.from(meta.err.err ?? []).toString("hex") } : null;
  const fee = meta.fee !== undefined && meta.fee !== "" ? BigInt(meta.fee) : undefined;
  const logs = meta.logMessages ?? [];

  return {
    // Si no llegaron instrucciones internas, dejar `inner: undefined` para que `live.ts` haga fallback ante `Log truncated`.
    tx: { signature, slot, blockTime: null, err, logs, inner: innerList.length > 0 ? innerList : undefined, fee, deltas },
    keys: new Set(keysList),
  };
}

function emptyRequest(commitment?: CommitmentLevel): SubscribeRequest {
  return {
    accounts: {},
    slots: {},
    transactions: {},
    transactionsStatus: {},
    blocks: {},
    blocksMeta: {},
    entry: {},
    accountsDataSlice: [],
    commitment,
  };
}

function pingRequest(id: number): SubscribeRequest {
  return { ...emptyRequest(), ping: { id } };
}

type SigListener = (res: { err: unknown; slot: number }) => void;

type ManagedStream = {
  level: "confirmed" | "processed";
  stream: GrpcStream | null;
  connecting: boolean;
  connected: boolean;
  pingTimer: NodeJS.Timeout | null;
  pongTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  reconnectTimer: NodeJS.Timeout | null;
  debounceTimer: NodeJS.Timeout | null;
  backoffMs: number;
  pingId: number;
  pingSentAt: number | null;
};

/**
 * Gestor multiplexado de Yellowstone gRPC para todo el proceso.
 * Abre como mucho 2 streams (CONFIRMED para el Live y confirmaciones; PROCESSED solo mientras se vigilan firmas
 * para el snipe anticipado) y los cierra tras un margen de inactividad cuando no hay suscripciones.
 */
export class YellowstoneGrpc {
  private client: GrpcClientLike;
  private stopped = false;
  private host: string | null;
  private probeOk = false;
  private latencyMs: number | null = null;
  private lastEventAt: number | null = null;
  private lastError: string | null = null;
  private lastNotifiedConnected: boolean | null = null;

  private addressSubs = new Map<string, Set<(tx: RawTx) => void>>();
  private sigSubs = {
    processed: new Map<string, Set<SigListener>>(),
    confirmed: new Map<string, Set<SigListener>>(),
  };

  private confirmedStream: ManagedStream;
  private processedStream: ManagedStream;

  private pingMs: number;
  private pongTimeoutMs: number;
  private idleCloseMs: number;
  private reconnectBaseMs: number;
  private reconnectMaxMs: number;
  private debounceMs: number;
  private onStatusChange?: (connected: boolean) => void;

  constructor(private opts: GrpcOptions) {
    if (opts.token) remember(opts.token);
    this.host = safeHost(opts.endpoint);
    this.pingMs = opts.pingMs ?? 15_000;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? 30_000;
    this.idleCloseMs = opts.idleCloseMs ?? 15_000;
    this.reconnectBaseMs = opts.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = opts.reconnectMaxMs ?? 15_000;
    this.debounceMs = opts.debounceMs ?? 30;
    this.onStatusChange = opts.onStatusChange;
    const factory = opts.clientFactory ?? defaultGrpcClientFactory;
    this.client = factory(opts.endpoint, opts.token ?? undefined);
    this.confirmedStream = this.makeManaged("confirmed");
    this.processedStream = this.makeManaged("processed");
  }

  private makeManaged(level: "confirmed" | "processed"): ManagedStream {
    return {
      level,
      stream: null,
      connecting: false,
      connected: false,
      pingTimer: null,
      pongTimer: null,
      idleTimer: null,
      reconnectTimer: null,
      debounceTimer: null,
      backoffMs: this.reconnectBaseMs,
      pingId: 0,
      pingSentAt: null,
    };
  }

  private metaForUnary(): unknown {
    return this.client._getInsecureMetadata?.();
  }

  /** Comprueba conectividad inicial con `ping(1)` sin abrir un stream innecesario. */
  async probe(): Promise<boolean> {
    if (this.stopped) return false;
    const t = Date.now();
    try {
      const raw = this.client._client;
      const meta = this.metaForUnary();
      if (raw?.ping && meta !== undefined) {
        let call: { cancel?: () => void } | undefined;
        await withTimeout(
          () =>
            new Promise<number>((res, rej) => {
              call = raw.ping!({ count: 1 }, meta, { deadline: new Date(Date.now() + 5_000) }, (err, r) => (err ? rej(err) : res(r?.count ?? 1)));
            }),
          5_000,
          "timeout",
          () => call?.cancel?.(),
        );
      } else {
        await withTimeout(() => this.client.ping(1), 5_000, "timeout");
      }
      if (this.stopped) return false;
      this.probeOk = true;
      this.latencyMs = Date.now() - t;
      this.lastError = null;
      this.emitStatus();
      return true;
    } catch (e) {
      if (this.stopped) return false;
      this.probeOk = false;
      this.lastError = scrub((e as Error)?.message ?? String(e));
      this.emitStatus();
      return false;
    }
  }

  /** ¿El stream específico (`confirmed` o `processed`) recibió confirmación real del servidor y está sano? */
  isStreamReady(level: "confirmed" | "processed"): boolean {
    if (this.stopped) return false;
    return level === "processed" ? this.processedStream.connected : this.confirmedStream.connected;
  }

  /** ¿El transporte gRPC está sano ahora mismo? Solo es true si el stream demandado ya respondió o, sin demanda, si `probe` pasó. */
  isConnected(): boolean {
    if (this.stopped) return false;
    if (this.hasDemand("confirmed")) return this.confirmedStream.connected;
    if (this.hasDemand("processed")) return this.processedStream.connected;
    return this.probeOk;
  }

  /**
   * Obtiene el blockhash reciente directo por Yellowstone gRPC con deadline/cancelación real.
   * Devuelve null si el cliente no lo soporta o si gRPC está caído, para caer al RPC HTTP.
   */
  async getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number } | null> {
    if (this.stopped || (!this.probeOk && !this.confirmedStream.connected && !this.processedStream.connected)) return null;
    try {
      const raw = this.client._client;
      const meta = this.metaForUnary();
      let r: { blockhash: string; lastValidBlockHeight: string };
      if (raw?.getLatestBlockhash && (meta !== undefined || !this.client.getLatestBlockhash)) {
        let call: { cancel?: () => void } | undefined;
        r = await withTimeout(
          () =>
            new Promise<{ blockhash: string; lastValidBlockHeight: string }>((res, rej) => {
              call = raw.getLatestBlockhash!(
                { commitment: CommitmentLevel.CONFIRMED },
                meta,
                { deadline: new Date(Date.now() + 2_000) },
                (err, resp) => (err || !resp ? rej(err ?? new Error("Sin respuesta")) : res(resp)),
              );
            }),
          2_000,
          "timeout",
          () => call?.cancel?.(),
        );
      } else if (this.client.getLatestBlockhash) {
        r = await withTimeout(() => this.client.getLatestBlockhash!(CommitmentLevel.CONFIRMED), 2_000, "timeout");
      } else {
        return null;
      }
      const height = Number(r.lastValidBlockHeight);
      if (!r.blockhash || !Number.isFinite(height)) return null;
      return { blockhash: r.blockhash, lastValidBlockHeight: height };
    } catch {
      return null;
    }
  }

  status(): GrpcStatus {
    const streams = (this.confirmedStream.stream ? 1 : 0) + (this.processedStream.stream ? 1 : 0);
    return {
      configured: true,
      connected: this.isConnected(),
      host: this.host,
      latencyMs: this.latencyMs,
      streams,
      watchedMints: this.addressSubs.size,
      watchedSigs: this.sigSubs.processed.size + this.sigSubs.confirmed.size,
      lastEventAt: this.lastEventAt,
      error: this.lastError,
    };
  }

  /** Suscribe una dirección (mint o cuenta) en el stream CONFIRMED compartido. */
  watchAddress(address: string, cb: (tx: RawTx) => void): () => void {
    let set = this.addressSubs.get(address);
    if (!set) this.addressSubs.set(address, (set = new Set()));
    set.add(cb);
    this.scheduleSync(this.confirmedStream);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const cur = this.addressSubs.get(address);
      if (cur) {
        cur.delete(cb);
        if (cur.size === 0) this.addressSubs.delete(address);
      }
      this.scheduleSync(this.confirmedStream);
    };
  }

  /** Vigila el estado de una firma (para `watchSignature` / `onLanded` en creación y bundles). */
  watchSignature(signature: string, level: "processed" | "confirmed", cb: SigListener): () => void {
    const map = this.sigSubs[level];
    let set = map.get(signature);
    if (!set) map.set(signature, (set = new Set()));
    set.add(cb);
    const target = level === "processed" ? this.processedStream : this.confirmedStream;
    // Las firmas en PROCESSED (snipe anticipado / bundles) se sincronizan al instante, sin debounce
    if (level === "processed") {
      if (target.idleTimer) (clearTimeout(target.idleTimer), (target.idleTimer = null));
      void this.syncStream(target);
    } else {
      this.scheduleSync(target);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const cur = map.get(signature);
      if (cur) {
        cur.delete(cb);
        if (cur.size === 0) map.delete(signature);
      }
      this.scheduleSync(target);
    };
  }

  stop() {
    this.stopped = true;
    this.probeOk = false;
    this.addressSubs.clear();
    this.sigSubs.processed.clear();
    this.sigSubs.confirmed.clear();
    this.closeStream(this.confirmedStream);
    this.closeStream(this.processedStream);
    try {
      this.client._client?.close?.();
    } catch {}
    this.emitStatus();
  }

  private emitStatus() {
    const cur = this.isConnected();
    if (this.lastNotifiedConnected !== cur) {
      this.lastNotifiedConnected = cur;
      try {
        this.onStatusChange?.(cur);
      } catch {}
    }
  }

  private hasDemand(level: "confirmed" | "processed"): boolean {
    if (level === "processed") return this.sigSubs.processed.size > 0;
    return this.addressSubs.size > 0 || this.sigSubs.confirmed.size > 0;
  }

  private buildRequest(level: "confirmed" | "processed"): SubscribeRequest {
    const req = emptyRequest(level === "processed" ? CommitmentLevel.PROCESSED : CommitmentLevel.CONFIRMED);
    if (level === "confirmed" && this.addressSubs.size > 0) {
      req.transactions = {
        live: {
          vote: false,
          failed: false,
          accountInclude: [...this.addressSubs.keys()],
          accountExclude: [],
          accountRequired: [],
        },
      };
    }
    const sigs = [...this.sigSubs[level].keys()];
    if (sigs.length > 0) {
      req.transactionsStatus = Object.fromEntries(
        sigs.map((sig, i) => [
          `sig_${i}`,
          { vote: false, signature: sig, accountInclude: [], accountExclude: [], accountRequired: [] },
        ]),
      );
    }
    return req;
  }

  private scheduleSync(m: ManagedStream) {
    if (this.stopped) return;
    if (m.idleTimer) {
      clearTimeout(m.idleTimer);
      m.idleTimer = null;
    }
    if (!this.hasDemand(m.level)) {
      if (m.debounceTimer) {
        clearTimeout(m.debounceTimer);
        m.debounceTimer = null;
      }
      if (m.reconnectTimer) {
        clearTimeout(m.reconnectTimer);
        m.reconnectTimer = null;
      }
      if (m.stream) {
        m.idleTimer = setTimeout(() => {
          m.idleTimer = null;
          if (!this.hasDemand(m.level)) this.closeStream(m);
        }, this.idleCloseMs);
        m.idleTimer.unref?.();
      }
      return;
    }
    if (m.debounceTimer) return;
    m.debounceTimer = setTimeout(() => {
      m.debounceTimer = null;
      void this.syncStream(m);
    }, this.debounceMs);
    m.debounceTimer.unref?.();
  }

  private async syncStream(m: ManagedStream) {
    if (this.stopped || !this.hasDemand(m.level)) return;
    if (!m.stream) {
      if (m.connecting || m.reconnectTimer) return;
      await this.openStream(m);
      return;
    }
    this.writeRequest(m, m.stream, this.buildRequest(m.level));
  }

  private async openStream(m: ManagedStream) {
    if (this.stopped || !this.hasDemand(m.level) || m.connecting || m.stream) return;
    m.connecting = true;
    let stream: GrpcStream | null = null;
    try {
      stream = await this.client.subscribe();
      // Registrar siempre un listener de `error` antes de cualquier cierre/retorno: si el servidor rechaza
      // (p. ej. UNAUTHENTICATED) tras retirar la última suscripción, nunca se lanza un uncaughtException.
      const s = stream;
      s.on("error", (err) => {
        if (m.stream === s) this.handleDrop(m, s, err);
      });
      if (this.stopped || !this.hasDemand(m.level)) {
        try {
          s.cancel?.();
        } catch {}
        try {
          s.end();
        } catch {}
        return;
      }
      m.stream = s;
      // No se marca `connected = true` ni se reinicia `backoffMs` hasta recibir el primer dato/pong real del servidor.
      m.connected = false;
      this.emitStatus();

      s.on("data", (data) => {
        if (m.stream === s) this.handleData(m, data);
      });
      s.on("end", () => {
        if (m.stream === s) this.handleDrop(m, s, new Error("Stream gRPC cerrado por el servidor"));
      });
      s.on("close", () => {
        if (m.stream === s) this.handleDrop(m, s);
      });

      this.writeRequest(m, s, this.buildRequest(m.level));
      this.sendPing(m, s);
      this.startKeepalive(m, s);
    } catch (e) {
      this.handleDrop(m, stream, e instanceof Error ? e : new Error(String(e)));
    } finally {
      m.connecting = false;
    }
  }

  private writeRequest(m: ManagedStream, s: GrpcStream, req: SubscribeRequest) {
    if (m.stream !== s) return;
    try {
      s.write(req, (err) => {
        if (err && m.stream === s) this.handleDrop(m, s, err);
      });
    } catch (e) {
      if (m.stream === s) this.handleDrop(m, s, e instanceof Error ? e : new Error(String(e)));
    }
  }

  private sendPing(m: ManagedStream, s: GrpcStream) {
    if (m.stream !== s || this.stopped) return;
    m.pingId = (m.pingId + 1) % 1_000_000 || 1;
    m.pingSentAt = Date.now();
    this.writeRequest(m, s, pingRequest(m.pingId));
    if (!m.pongTimer) {
      m.pongTimer = setTimeout(() => {
        m.pongTimer = null;
        if (m.stream === s) this.handleDrop(m, s, new Error("Timeout de keepalive gRPC (sin pong)"));
      }, this.pongTimeoutMs);
      m.pongTimer.unref?.();
    }
  }

  private startKeepalive(m: ManagedStream, s: GrpcStream) {
    if (m.pingTimer) clearInterval(m.pingTimer);
    m.pingTimer = setInterval(() => {
      if (m.stream !== s || this.stopped) return;
      this.sendPing(m, s);
    }, this.pingMs);
    m.pingTimer.unref?.();
  }

  private handleData(m: ManagedStream, data: SubscribeUpdate) {
    if (this.stopped) return;
    this.lastEventAt = Date.now();
    // El servidor respondió de verdad: ahora sí está conectado y se restablece el backoff
    m.backoffMs = this.reconnectBaseMs;
    this.probeOk = true;
    if (!m.connected) {
      m.connected = true;
      this.lastError = null;
      this.emitStatus();
    }
    if (data.pong) {
      if (m.pongTimer) {
        clearTimeout(m.pongTimer);
        m.pongTimer = null;
      }
      if (m.pingSentAt !== null) {
        this.latencyMs = Math.max(0, Date.now() - m.pingSentAt);
        m.pingSentAt = null;
      }
      return;
    }
    if (data.ping) {
      if (m.stream) this.writeRequest(m, m.stream, pingRequest(1));
      return;
    }
    if (data.transaction) {
      const parsed = grpcTxToRawTx(data.transaction);
      if (parsed) {
        for (const [addr, listeners] of this.addressSubs) {
          if (!parsed.keys.has(addr)) continue;
          for (const cb of [...listeners]) {
            try {
              cb(parsed.tx);
            } catch {}
          }
        }
      }
    }
    if (data.transactionStatus) {
      const ts = data.transactionStatus;
      if (!ts.signature?.length) return;
      const sig = b58encode(ts.signature);
      const slot = Number(ts.slot);
      const err = ts.err ? { err: Buffer.from(ts.err.err ?? []).toString("hex") } : null;
      const notify = (level: "processed" | "confirmed") => {
        const listeners = this.sigSubs[level].get(sig);
        if (!listeners) return;
        for (const cb of [...listeners]) {
          try {
            cb({ err, slot });
          } catch {}
        }
      };
      notify(m.level);
      if (m.level === "confirmed") notify("processed");
    }
  }

  private handleDrop(m: ManagedStream, source: GrpcStream | null, err?: Error) {
    if (this.stopped) return;
    if (source && m.stream && m.stream !== source) return;
    const wasActive = !!m.stream || m.connecting;
    this.clearTimers(m, false);
    if (m.stream) {
      const old = m.stream;
      m.stream = null;
      try {
        old.cancel?.();
      } catch {}
      try {
        old.end();
      } catch {}
    }
    m.connected = false;
    // Un fallo del stream invalida el probe optimista anterior
    if (err) {
      this.probeOk = false;
      this.lastError = scrub(err.message);
    }
    this.emitStatus();

    if (!this.hasDemand(m.level)) return;
    if (m.reconnectTimer || (!wasActive && !err)) return;
    const delay = m.backoffMs;
    m.backoffMs = Math.min(m.backoffMs * 2, this.reconnectMaxMs);
    m.reconnectTimer = setTimeout(() => {
      m.reconnectTimer = null;
      if (this.hasDemand(m.level)) void this.openStream(m);
    }, delay);
    m.reconnectTimer.unref?.();
  }

  private closeStream(m: ManagedStream) {
    this.clearTimers(m, true);
    if (m.stream) {
      const old = m.stream;
      m.stream = null;
      try {
        old.cancel?.();
      } catch {}
      try {
        old.end();
      } catch {}
    }
    m.connected = false;
    this.emitStatus();
  }

  private clearTimers(m: ManagedStream, includeReconnect: boolean) {
    if (m.pingTimer) (clearInterval(m.pingTimer), (m.pingTimer = null));
    if (m.pongTimer) (clearTimeout(m.pongTimer), (m.pongTimer = null));
    if (m.idleTimer) (clearTimeout(m.idleTimer), (m.idleTimer = null));
    if (m.debounceTimer) (clearTimeout(m.debounceTimer), (m.debounceTimer = null));
    if (includeReconnect && m.reconnectTimer) (clearTimeout(m.reconnectTimer), (m.reconnectTimer = null));
  }
}

export type GrpcTestResult = { ok: boolean; latencyMs?: number; version?: string; message: string };

/** Comprueba un endpoint + x-token de Yellowstone gRPC (botón «Probar» en Ajustes, solo admin). */
export async function testGrpcConnection(opts: {
  endpoint: string;
  token?: string | null;
  profile: Profile;
  clientFactory?: GrpcClientFactory;
}): Promise<GrpcTestResult> {
  if (opts.token) remember(opts.token);
  let normalized: { url: string; token: string | null };
  try {
    normalized = normalizeGrpcEndpoint(opts.endpoint, opts.profile, opts.token);
  } catch (e) {
    return { ok: false, message: scrub((e as Error)?.message ?? String(e)) };
  }
  if (!normalized.url) return { ok: false, message: "Indica el endpoint de Yellowstone gRPC antes de probar." };
  const explicitToken = opts.token?.trim() || undefined;
  if (explicitToken && normalized.token && explicitToken !== normalized.token) {
    return { ok: false, message: "La URL de gRPC lleva un token distinto del indicado en el campo de token." };
  }
  const token = normalized.token ?? explicitToken;
  if (token) remember(token);
  const safeText = (s: string) => {
    // Redactar SIEMPRE antes de truncar (un token largo cortado a 48 chars no coincidiría después), y cubrir tokens cortos (<6 chars)
    let out = scrub(s);
    if (token && token.length >= 3) {
      out = out.split(token).join("[redactado]");
      out = out.split(encodeURIComponent(token)).join("[redactado]");
    }
    return out;
  };
  const factory = opts.clientFactory ?? defaultGrpcClientFactory;
  const client = factory(normalized.url, token);
  const t = Date.now();
  try {
    await withTimeout(() => client.ping(1), 5_000, "Sin respuesta tras 5 s.", () => client._client?.close?.());
    const latencyMs = Date.now() - t;
    let version: string | undefined;
    try {
      const raw = await withTimeout(() => client.getVersion(), 2_000, "timeout");
      if (raw) {
        let extracted = raw;
        try {
          const parsed = JSON.parse(raw) as { version?: { package?: string; version?: string } };
          if (parsed.version?.version) extracted = String(parsed.version.version);
        } catch {}
        version = safeText(extracted).slice(0, 48);
      }
    } catch {}
    return { ok: true, latencyMs, version, message: safeText(version ? `Conectado · ${latencyMs} ms (${version})` : `Conectado · ${latencyMs} ms`) };
  } catch (e) {
    return { ok: false, message: safeText(`No se pudo conectar a gRPC: ${(e as Error)?.message ?? String(e)}`) };
  } finally {
    try {
      client._client?.close?.();
    } catch {}
  }
}
