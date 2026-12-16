// Yellowstone gRPC (Geyser streaming): una capa de baja latencia opcional sobre el RPC estándar (p. ej. Shyft Build).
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
import { remember, scrub } from "../settings";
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

export type GrpcStream = {
  write(req: SubscribeRequest, cb?: (err?: Error | null) => void): boolean | void;
  on(event: "data", listener: (data: SubscribeUpdate) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  end(): void;
  cancel?: () => void;
};

export type GrpcClientLike = {
  subscribe(): Promise<GrpcStream>;
  ping(count: number): Promise<number>;
  getVersion(): Promise<string>;
  getLatestBlockhash?: (commitment?: CommitmentLevel) => Promise<{ blockhash: string; lastValidBlockHeight: string }>;
  _client?: { close?: () => void };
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

  const inner = (meta.innerInstructions ?? []).flatMap((ii) =>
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
    tx: { signature, slot, blockTime: null, err, logs, inner, fee, deltas },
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

  /** Comprueba conectividad inicial con `ping(1)` sin abrir un stream innecesario. */
  async probe(): Promise<boolean> {
    if (this.stopped) return false;
    const t = Date.now();
    try {
      await Promise.race([
        this.client.ping(1),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 5_000).unref?.()),
      ]);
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

  /** ¿El transporte gRPC está sano para recibir eventos en vivo ahora mismo? */
  isConnected(): boolean {
    if (this.stopped) return false;
    const needsConfirmed = this.hasDemand("confirmed");
    if (needsConfirmed) {
      if (this.confirmedStream.connected) return true;
      // Mientras abre el primer stream (y el probe inicial fue OK sin errores), no abrir WS de respaldo antes de tiempo
      if (this.probeOk && !this.lastError && (this.confirmedStream.connecting || this.confirmedStream.debounceTimer !== null)) return true;
      return false;
    }
    return this.probeOk || this.confirmedStream.connected || this.processedStream.connected;
  }

  /**
   * Obtiene el blockhash reciente directo por Yellowstone gRPC (evita un viaje JSON-RPC HTTP al firmar/lanzar).
   * Devuelve null si el cliente no lo soporta o si gRPC está caído, para caer al RPC HTTP.
   */
  async getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number } | null> {
    if (this.stopped || !this.client.getLatestBlockhash || (!this.probeOk && !this.confirmedStream.connected && !this.processedStream.connected)) return null;
    try {
      const r = await Promise.race([
        this.client.getLatestBlockhash(CommitmentLevel.CONFIRMED),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2_000).unref?.()),
      ]);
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
    this.scheduleSync(target);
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
    this.writeRequest(m, this.buildRequest(m.level));
  }

  private async openStream(m: ManagedStream) {
    if (this.stopped || m.connecting || m.stream) return;
    m.connecting = true;
    try {
      const stream = await this.client.subscribe();
      if (this.stopped || !this.hasDemand(m.level)) {
        try {
          stream.end();
        } catch {}
        return;
      }
      m.stream = stream;
      m.connected = true;
      m.backoffMs = this.reconnectBaseMs;
      this.lastError = null;
      this.emitStatus();

      stream.on("data", (data) => this.handleData(m, data));
      stream.on("error", (err) => this.handleDrop(m, err));
      stream.on("end", () => this.handleDrop(m, new Error("Stream gRPC cerrado por el servidor")));
      stream.on("close", () => this.handleDrop(m));

      this.writeRequest(m, this.buildRequest(m.level));
      this.startKeepalive(m);
    } catch (e) {
      this.handleDrop(m, e instanceof Error ? e : new Error(String(e)));
    } finally {
      m.connecting = false;
    }
  }

  private writeRequest(m: ManagedStream, req: SubscribeRequest) {
    if (!m.stream) return;
    try {
      m.stream.write(req, (err) => {
        if (err) this.handleDrop(m, err);
      });
    } catch (e) {
      this.handleDrop(m, e instanceof Error ? e : new Error(String(e)));
    }
  }

  private startKeepalive(m: ManagedStream) {
    if (m.pingTimer) clearInterval(m.pingTimer);
    m.pingTimer = setInterval(() => {
      if (!m.stream || this.stopped) return;
      m.pingId = (m.pingId + 1) % 1_000_000;
      m.pingSentAt = Date.now();
      this.writeRequest(m, pingRequest(m.pingId));
      if (!m.pongTimer) {
        m.pongTimer = setTimeout(() => {
          m.pongTimer = null;
          this.handleDrop(m, new Error("Timeout de keepalive gRPC (sin pong)"));
        }, this.pongTimeoutMs);
        m.pongTimer.unref?.();
      }
    }, this.pingMs);
    m.pingTimer.unref?.();
  }

  private handleData(m: ManagedStream, data: SubscribeUpdate) {
    if (this.stopped) return;
    this.lastEventAt = Date.now();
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
      // Responder al ping del servidor para mantener el stream vivo
      this.writeRequest(m, pingRequest(1));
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
      // Un evento confirmed también satisface a quien esperaba processed
      if (m.level === "confirmed") notify("processed");
    }
  }

  private handleDrop(m: ManagedStream, err?: Error) {
    if (this.stopped) return;
    const wasOpen = !!m.stream || m.connecting;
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
    if (err) this.lastError = scrub(err.message);
    this.emitStatus();

    if (!this.hasDemand(m.level)) return;
    if (m.reconnectTimer || (!wasOpen && !err)) return;
    const delay = m.backoffMs;
    m.backoffMs = Math.min(m.backoffMs * 2, this.reconnectMaxMs);
    m.reconnectTimer = setTimeout(() => {
      m.reconnectTimer = null;
      void this.openStream(m);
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
  const endpoint = opts.endpoint.trim();
  const token = opts.token?.trim() || undefined;
  if (token) remember(token);
  if (!endpoint) return { ok: false, message: "Indica el endpoint de Yellowstone gRPC antes de probar." };
  if (!/^https?:\/\/\S+$/.test(endpoint)) return { ok: false, message: "El endpoint gRPC debe ser una URL http:// o https:// válida." };
  if (opts.profile === "test" && !isLoopback(endpoint)) {
    return { ok: false, message: "En el perfil de pruebas, gRPC solo admite direcciones locales (127.0.0.1)." };
  }
  const factory = opts.clientFactory ?? defaultGrpcClientFactory;
  const client = factory(endpoint, token);
  const t = Date.now();
  try {
    await Promise.race([
      client.ping(1),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Sin respuesta tras 5 s.")), 5_000).unref?.()),
    ]);
    const latencyMs = Date.now() - t;
    let version: string | undefined;
    try {
      const raw = await Promise.race([
        client.getVersion(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2_000).unref?.()),
      ]);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { version?: { package?: string; version?: string } };
          version = parsed.version?.version ?? raw.slice(0, 48);
        } catch {
          version = raw.slice(0, 48);
        }
      }
    } catch {}
    return { ok: true, latencyMs, version, message: version ? `Conectado · ${latencyMs} ms (${version})` : `Conectado · ${latencyMs} ms` };
  } catch (e) {
    return { ok: false, message: scrub(`No se pudo conectar a gRPC: ${(e as Error)?.message ?? String(e)}`) };
  } finally {
    try {
      client._client?.close?.();
    } catch {}
  }
}
