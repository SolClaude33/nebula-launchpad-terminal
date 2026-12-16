// Pruebas unitarias y de integración de Yellowstone gRPC (traducción Protobuf → RawTx, multiplexado, keepalive,
// reconexión, watchSignature para snipe anticipado, ajustes globales solo-admin, redacción, guardia de perfil test
// y regresiones de la revisión de Codex).
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { PUMP_PROGRAM_ID } from "@pump-fun/pump-sdk";
import type { SubscribeRequest, SubscribeUpdate, SubscribeUpdateTransaction } from "@triton-one/yellowstone-grpc";
import { YellowstoneGrpc, grpcTxToRawTx, normalizeGrpcEndpoint, testGrpcConnection, type GrpcClientFactory, type GrpcClientLike, type GrpcStream } from "../src/chain/grpc";
import { assertProfileRpc, createChain } from "../src/chain";
import { eventPayloads } from "../src/chain/events";
import { b58encode } from "../src/base58";
import { redact } from "../src/diagnostics";
import { Live } from "../src/live";
import { openDb } from "../src/db";
import { buildTestApp, HOST, ORIGIN, tmpDir } from "./helpers";

const open: { close: () => Promise<unknown> | void }[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

class FakeStream extends EventEmitter implements GrpcStream {
  written: SubscribeRequest[] = [];
  ended = false;
  canceled = false;
  write(req: SubscribeRequest, cb?: (err?: Error | null) => void) {
    this.written.push(req);
    cb?.(null);
    return true;
  }
  end() {
    this.ended = true;
  }
  cancel() {
    this.canceled = true;
  }
  emitUpdate(u: Partial<SubscribeUpdate>) {
    this.emit("data", { filters: [], createdAt: undefined, ...u });
  }
}

function makeFakeFactory(
  opts: {
    pingError?: Error;
    version?: string;
    failSubscribeOnce?: boolean;
    subscribeDelayMs?: number;
    autoPong?: boolean;
    blockhash?: { blockhash: string; lastValidBlockHeight: string };
    blockhashError?: Error;
    onRawBlockhashCancel?: () => void;
    hangRawBlockhash?: boolean;
  } = {},
) {
  const streams: FakeStream[] = [];
  const calls: { endpoint: string; token?: string }[] = [];
  let subAttempts = 0;
  const factory: GrpcClientFactory = (endpoint, token): GrpcClientLike => {
    calls.push({ endpoint, token });
    return {
      async subscribe() {
        subAttempts++;
        if (opts.subscribeDelayMs) await wait(opts.subscribeDelayMs);
        if (opts.failSubscribeOnce && subAttempts === 1) throw new Error("transient connect failure");
        const s = new FakeStream();
        if (opts.autoPong) {
          const origWrite = s.write.bind(s);
          s.write = (req, cb) => {
            origWrite(req, cb);
            if (req.ping) queueMicrotask(() => s.emitUpdate({ pong: { id: req.ping!.id } }));
            return true;
          };
        }
        streams.push(s);
        return s;
      },
      async ping(count: number) {
        if (opts.pingError) throw opts.pingError;
        return count;
      },
      async getVersion() {
        return opts.version ?? JSON.stringify({ version: { package: "yellowstone-grpc-geyser", version: "2.1.0" } });
      },
      async getLatestBlockhash() {
        if (opts.blockhashError) throw opts.blockhashError;
        return opts.blockhash ?? { blockhash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", lastValidBlockHeight: "321000" };
      },
      _client: opts.hangRawBlockhash
        ? {
            close() {},
            getLatestBlockhash(_req, _meta, _opts, _cb) {
              return { cancel: () => opts.onRawBlockhashCancel?.() };
            },
          }
        : { close() {} },
      _getInsecureMetadata: opts.hangRawBlockhash ? () => ({}) : undefined,
    };
  };
  return { factory, streams, calls };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Yellowstone gRPC · grpcTxToRawTx", () => {
  it("traduce una transacción Protobuf con ALT, instrucciones internas, fee y deltas", () => {
    const payer = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const loadedWritable = Keypair.generate().publicKey;
    const sigBytes = Uint8Array.from({ length: 64 }, (_, i) => (i + 7) & 0xff);
    // payload self-CPI válido (EMIT_CPI_TAG + 8 bytes discriminador + datos)
    const cpiData = Buffer.concat([Buffer.from("e445a52e51cb9a1d", "hex"), Buffer.alloc(16, 0xab)]);

    const update: SubscribeUpdateTransaction = {
      slot: "123456",
      transaction: {
        signature: sigBytes,
        isVote: false,
        index: "0",
        transaction: {
          signatures: [sigBytes],
          message: {
            header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
            accountKeys: [payer.toBytes(), mint.toBytes()],
            recentBlockhash: new Uint8Array(32),
            instructions: [],
            versioned: true,
            addressTableLookups: [],
          },
        },
        meta: {
          err: undefined,
          fee: "5000",
          preBalances: ["1000000000", "0", "2000000"],
          postBalances: ["999990000", "0", "2005000"],
          innerInstructions: [
            {
              index: 0,
              instructions: [
                // índice 3 → loadedReadonlyAddresses[0] = PUMP_PROGRAM_ID
                { programIdIndex: 3, accounts: new Uint8Array([0, 1]), data: cpiData },
              ],
            },
          ],
          innerInstructionsNone: false,
          logMessages: ["Program log: inicio", "Log truncated"],
          logMessagesNone: false,
          preTokenBalances: [],
          postTokenBalances: [],
          rewards: [],
          loadedWritableAddresses: [loadedWritable.toBytes()],
          loadedReadonlyAddresses: [PUMP_PROGRAM_ID.toBytes()],
          returnData: undefined,
          returnDataNone: true,
        },
      },
    };

    const parsed = grpcTxToRawTx(update);
    expect(parsed).not.toBeNull();
    expect(parsed!.tx.signature).toBe(b58encode(sigBytes));
    expect(parsed!.tx.slot).toBe(123456);
    expect(parsed!.tx.err).toBeNull();
    expect(parsed!.tx.fee).toBe(5000n);
    expect(parsed!.tx.deltas?.[payer.toBase58()]).toBe(-10_000n);
    expect(parsed!.tx.deltas?.[loadedWritable.toBase58()]).toBe(5_000n);
    expect(parsed!.tx.inner).toHaveLength(1);
    expect(parsed!.tx.inner![0].program).toBe(PUMP_PROGRAM_ID.toBase58());
    expect(parsed!.keys.has(mint.toBase58())).toBe(true);
    expect(parsed!.keys.has(PUMP_PROGRAM_ID.toBase58())).toBe(true);

    // Con logs truncados, eventPayloads extrae el evento directamente desde `tx.inner` sin otra llamada al RPC
    const payloads = eventPayloads(parsed!.tx);
    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toEqual(Buffer.alloc(16, 0xab));
  });

  it("deja inner undefined si no hay instrucciones internas para que live.ts haga fallback ante Log truncated", () => {
    const k = Keypair.generate().publicKey;
    const sig = new Uint8Array(64).fill(3);
    const parsed = grpcTxToRawTx({
      slot: "55",
      transaction: {
        signature: sig,
        isVote: false,
        index: "0",
        transaction: { signatures: [sig], message: { header: undefined, accountKeys: [k.toBytes()], recentBlockhash: new Uint8Array(32), instructions: [], versioned: false, addressTableLookups: [] } },
        meta: {
          err: undefined,
          fee: "5000",
          preBalances: ["100"],
          postBalances: ["100"],
          innerInstructions: [],
          innerInstructionsNone: true,
          logMessages: ["Program log: algo", "Log truncated"],
          logMessagesNone: false,
          preTokenBalances: [],
          postTokenBalances: [],
          rewards: [],
          loadedWritableAddresses: [],
          loadedReadonlyAddresses: [],
          returnData: undefined,
          returnDataNone: true,
        },
      },
    });
    expect(parsed!.tx.inner).toBeUndefined();
  });

  it("marca err cuando la transacción falló en cadena", () => {
    const k = Keypair.generate().publicKey;
    const sig = new Uint8Array(64).fill(2);
    const parsed = grpcTxToRawTx({
      slot: "42",
      transaction: {
        signature: sig,
        isVote: false,
        index: "0",
        transaction: { signatures: [sig], message: { header: undefined, accountKeys: [k.toBytes()], recentBlockhash: new Uint8Array(32), instructions: [], versioned: false, addressTableLookups: [] } },
        meta: {
          err: { err: new Uint8Array([1, 2, 3]) },
          fee: "5000",
          preBalances: ["100"],
          postBalances: ["100"],
          innerInstructions: [],
          innerInstructionsNone: true,
          logMessages: [],
          logMessagesNone: true,
          preTokenBalances: [],
          postTokenBalances: [],
          rewards: [],
          loadedWritableAddresses: [],
          loadedReadonlyAddresses: [],
          returnData: undefined,
          returnDataNone: true,
        },
      },
    });
    expect(parsed!.tx.err).toEqual({ err: "010203" });
  });
});

describe("Yellowstone gRPC · multiplexado, snipe, keepalive, reconexión y regresiones", () => {
  it("multiplexa múltiples mints en un solo stream CONFIRMED y no reporta salud hasta recibir datos/pong", async () => {
    const fake = makeFakeFactory();
    const grpc = new YellowstoneGrpc({ endpoint: "https://grpc.ny.shyft.to", token: "tok-secret-123456", clientFactory: fake.factory, debounceMs: 5, idleCloseMs: 40 });
    open.push({ close: () => grpc.stop() });

    const mintA = Keypair.generate().publicKey;
    const mintB = Keypair.generate().publicKey;
    const gotA: string[] = [];
    const gotB: string[] = [];

    const unsubA = grpc.watchAddress(mintA.toBase58(), (tx) => gotA.push(tx.signature));
    const unsubB = grpc.watchAddress(mintB.toBase58(), (tx) => gotB.push(tx.signature));
    await wait(25);

    expect(fake.streams).toHaveLength(1);
    const stream = fake.streams[0];
    // Sin pong/datos aún, no se declara conectado de forma prematura
    expect(grpc.isConnected()).toBe(false);
    expect(grpc.isStreamReady("confirmed")).toBe(false);

    // Al recibir el pong del ping inicial, pasa a conectado
    stream.emitUpdate({ pong: { id: 1 } });
    expect(grpc.isConnected()).toBe(true);
    expect(grpc.isStreamReady("confirmed")).toBe(true);
    expect(stream.written[0]?.transactions?.live?.accountInclude).toEqual([mintA.toBase58(), mintB.toBase58()]);
    expect(grpc.status().watchedMints).toBe(2);
    expect(grpc.status().streams).toBe(1);

    const sigBytes = new Uint8Array(64).fill(9);
    stream.emitUpdate({
      transaction: {
        slot: "99",
        transaction: {
          signature: sigBytes,
          isVote: false,
          index: "0",
          transaction: { signatures: [sigBytes], message: { header: undefined, accountKeys: [mintA.toBytes()], recentBlockhash: new Uint8Array(32), instructions: [], versioned: false, addressTableLookups: [] } },
          meta: {
            err: undefined,
            fee: "5000",
            preBalances: ["0"],
            postBalances: ["0"],
            innerInstructions: [],
            innerInstructionsNone: true,
            logMessages: [],
            logMessagesNone: true,
            preTokenBalances: [],
            postTokenBalances: [],
            rewards: [],
            loadedWritableAddresses: [],
            loadedReadonlyAddresses: [],
            returnData: undefined,
            returnDataNone: true,
          },
        },
      },
    });

    expect(gotA).toEqual([b58encode(sigBytes)]);
    expect(gotB).toEqual([]);

    // Desuscribir todo cierra el stream tras idleCloseMs
    unsubA();
    unsubB();
    await wait(65);
    expect(stream.ended).toBe(true);
    expect(grpc.status().streams).toBe(0);
  });

  it("no lanza uncaughtException si la última suscripción se retira mientras subscribe() está en vuelo y luego llega UNAUTHENTICATED", async () => {
    const fake = makeFakeFactory({ subscribeDelayMs: 30 });
    const grpc = new YellowstoneGrpc({ endpoint: "https://grpc.ny.shyft.to", token: "tok-bad-123456", clientFactory: fake.factory, debounceMs: 5, reconnectBaseMs: 20 });
    open.push({ close: () => grpc.stop() });

    const mint = Keypair.generate().publicKey.toBase58();
    const unsub = grpc.watchAddress(mint, () => {});
    // Esperar a que arranque subscribe() y retirar la suscripción antes de que resuelva
    await wait(15);
    unsub();
    await wait(35);

    expect(fake.streams).toHaveLength(1);
    expect(fake.streams[0].ended).toBe(true);
    // Emitir error en el stream cerrado no debe lanzar excepción sin capturar
    expect(() => fake.streams[0].emit("error", new Error("16 UNAUTHENTICATED"))).not.toThrow();
    await wait(40);
    // No debe haber reabierto otro stream sin demanda
    expect(fake.streams).toHaveLength(1);
  });

  it("notifica firmas en PROCESSED y mantiene backoff exponencial e ignora eventos de streams antiguos", async () => {
    const TOKEN = "shyft-grpc-x-token-ultra-secreto";
    const fake = makeFakeFactory({ autoPong: true });
    const grpc = new YellowstoneGrpc({
      endpoint: "https://grpc.ny.shyft.to",
      token: TOKEN,
      clientFactory: fake.factory,
      debounceMs: 5,
      pingMs: 30,
      pongTimeoutMs: 200,
      reconnectBaseMs: 25,
      reconnectMaxMs: 100,
    });
    open.push({ close: () => grpc.stop() });

    const sigBytes = new Uint8Array(64).fill(5);
    const sig = b58encode(sigBytes);
    const events: { err: unknown; slot: number }[] = [];
    const unsub = grpc.watchSignature(sig, "processed", (r) => events.push(r));
    await wait(25);

    expect(fake.streams).toHaveLength(1);
    expect(grpc.isStreamReady("processed")).toBe(true);
    expect(fake.streams[0].written[0]?.transactionsStatus?.sig_0?.signature).toBe(sig);

    // Caída con error que lleva el token → redactado + reconexión
    const first = fake.streams[0];
    first.emit("error", new Error(`UNAVAILABLE auth failed for ${TOKEN}`));
    expect(grpc.isStreamReady("processed")).toBe(false);
    expect(grpc.status().error).not.toContain(TOKEN);
    expect(grpc.status().error).toContain("[redactado]");

    await wait(50);
    expect(fake.streams.length).toBeGreaterThanOrEqual(2);
    expect(grpc.isStreamReady("processed")).toBe(true);

    // Eventos tardíos del stream antiguo se ignoran (no tiran el stream nuevo ni duplican eventos)
    first.emit("error", new Error("late old stream error"));
    first.emitUpdate({ transactionStatus: { slot: "1", signature: sigBytes, isVote: false, index: "0", err: undefined } });
    expect(grpc.isStreamReady("processed")).toBe(true);
    expect(events).toEqual([]);

    // Evento real en el stream activo sí llega
    fake.streams[1].emitUpdate({ transactionStatus: { slot: "777", signature: sigBytes, isVote: false, index: "0", err: undefined } });
    expect(events).toEqual([{ err: null, slot: 777 }]);
    unsub();
  });

  it("no reinicia backoff si el stream falla repetidamente antes de recibir datos", async () => {
    const fake = makeFakeFactory({ autoPong: false });
    const grpc = new YellowstoneGrpc({
      endpoint: "https://grpc.ny.shyft.to",
      token: "tok-bad-auth-1234",
      clientFactory: fake.factory,
      debounceMs: 5,
      reconnectBaseMs: 30,
      reconnectMaxMs: 240,
    });
    open.push({ close: () => grpc.stop() });

    grpc.watchAddress(Keypair.generate().publicKey.toBase58(), () => {});
    await wait(20);
    expect(fake.streams).toHaveLength(1);
    fake.streams[0].emit("error", new Error("16 UNAUTHENTICATED")); // programa reconexión a 30 ms, siguiente backoff 60 ms
    await wait(45);
    expect(fake.streams).toHaveLength(2);
    fake.streams[1].emit("error", new Error("16 UNAUTHENTICATED")); // programa reconexión a 60 ms (no 30 ms)
    await wait(35);
    // Todavía no debió reconectar porque el backoff creció a 60 ms
    expect(fake.streams).toHaveLength(2);
    await wait(45);
    expect(fake.streams).toHaveLength(3);
  });

  it("sirve getLatestBlockhash por gRPC cuando está sano, cae a null si falla y cancela la llamada en timeout", async () => {
    const okFake = makeFakeFactory();
    const okGrpc = new YellowstoneGrpc({ endpoint: "https://grpc.ny.shyft.to", token: "tok-bh-123456", clientFactory: okFake.factory });
    open.push({ close: () => okGrpc.stop() });
    expect(await okGrpc.getLatestBlockhash()).toBeNull();
    expect(await okGrpc.probe()).toBe(true);
    expect(await okGrpc.getLatestBlockhash()).toEqual({ blockhash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", lastValidBlockHeight: 321000 });

    const errFake = makeFakeFactory({ blockhashError: new Error("UNAVAILABLE") });
    const errGrpc = new YellowstoneGrpc({ endpoint: "https://grpc.ny.shyft.to", token: "tok-bh-123456", clientFactory: errFake.factory });
    open.push({ close: () => errGrpc.stop() });
    await errGrpc.probe();
    expect(await errGrpc.getLatestBlockhash()).toBeNull();

    let canceled = false;
    const hangFake = makeFakeFactory({ hangRawBlockhash: true, onRawBlockhashCancel: () => (canceled = true) });
    const hangGrpc = new YellowstoneGrpc({ endpoint: "https://grpc.ny.shyft.to", token: "tok-bh-123456", clientFactory: hangFake.factory });
    open.push({ close: () => hangGrpc.stop() });
    await hangGrpc.probe();
    expect(await hangGrpc.getLatestBlockhash()).toBeNull();
    expect(canceled).toBe(true);
  });

  it("live.ts conserva forceSync cuando llega un kick mientras tick está ocupado con gRPC conectado", async () => {
    const db = openDb(tmpDir());
    open.push({ close: () => { db.close(); } });
    let sigCalls = 0;
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((r) => (releaseFirst = r));
    const fakeChain = {
      kind: "rpc",
      grpcStatus: () => ({ configured: true, connected: true, host: "grpc.ny.shyft.to", latencyMs: 5, streams: 1, watchedMints: 1, watchedSigs: 0, lastEventAt: Date.now(), error: null }),
      adapter: { tokenInfo: async () => ({ mint: "M", venue: "curve", tokenProgram: "p", decimals: 6, supply: 1n, creator: "c", mayhem: false, priceLamports: 1, marketCapLamports: 1n, graduationPct: 0, graduationMcLamports: 1n, reserves: { quote: 1n, token: 1n }, systemOwners: [], curveAccount: "ca", pool: null, padFeeBps: 100, metadata: null }), parseEvents: () => [] },
      reader: {
        signatures: async () => {
          sigCalls++;
          if (sigCalls === 1) await firstDone;
          return [];
        },
        transactions: async () => [],
        solUsd: async () => null,
      },
    };
    const live = new Live(() => db, { get: () => fakeChain } as any, () => {});
    open.push({ close: () => live.stopAll() });

    live.prewatch("MintTest111111111111111111111111111111111");
    await wait(10);
    // El primer tick está ocupado en signatures(): entra un kick() que exige forceSync
    live.kick("MintTest111111111111111111111111111111111");
    releaseFirst();
    await wait(40);
    // Debe haberse ejecutado una segunda llamada a signatures() pese a que gRPC está conectado (< 15 s)
    expect(sigCalls).toBeGreaterThanOrEqual(2);
  });
});

describe("Yellowstone gRPC · ajustes globales, seguridad multiusuario y perfil test", () => {
  it("valida normalización de URL: rechaza userinfo, HTTP en mainnet, remotos en test, cualquier ruta, parámetros desconocidos y subdominios con token", async () => {
    expect(() => normalizeGrpcEndpoint("https://user:pass@grpc.ny.shyft.to", "mainnet")).toThrow(/usuario|contraseña/i);
    expect(() => normalizeGrpcEndpoint("http://grpc.ny.shyft.to", "mainnet")).toThrow(/https/i);
    expect(() => normalizeGrpcEndpoint("https://grpc.ny.shyft.to", "test")).toThrow(/local/i);
    expect(() => normalizeGrpcEndpoint("https://grpc.example.com/v1/abcdef0123456789abcdef", "mainnet")).toThrow(/ruta/i);
    expect(() => normalizeGrpcEndpoint("https://grpc.example.com/short", "mainnet")).toThrow(/ruta/i);
    expect(() => normalizeGrpcEndpoint("https://a1b2c3d4e5f6g7h8i9.grpc.example.com", "mainnet")).toThrow(/subdominio/i);
    expect(() => normalizeGrpcEndpoint("https://grpc.ny.shyft.to/?foo=bar", "mainnet")).toThrow(/parámetros/i);
    expect(normalizeGrpcEndpoint("http://127.0.0.1:10000", "test")).toEqual({ url: "http://127.0.0.1:10000", token: null });
    expect(normalizeGrpcEndpoint("https://grpc.ny.shyft.to/?api_key=my-secret-token-123", "mainnet")).toEqual({ url: "https://grpc.ny.shyft.to", token: "my-secret-token-123" });
    expect(normalizeGrpcEndpoint("https://grpc.ny.shyft.to/?x-token=my-x-token-999", "mainnet")).toEqual({ url: "https://grpc.ny.shyft.to", token: "my-x-token-999" });

    expect(() => assertProfileRpc("test", [{ http: "http://127.0.0.1:8899" }], "https://grpc.ny.shyft.to")).toThrow(/local/i);
    expect(() => assertProfileRpc("test", [{ http: "http://127.0.0.1:8899" }], "http://127.0.0.1:10000")).not.toThrow();

    const r = await testGrpcConnection({ endpoint: "https://grpc.ny.shyft.to", token: "abc123456", profile: "test" });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/local/i);

    // getVersion que refleja un token largo (>48 chars) o uno corto (5 chars) sale redactado en version y message
    const longToken = "a".repeat(70);
    const longFake = makeFakeFactory({ version: `${longToken}-tail` });
    const rl = await testGrpcConnection({ endpoint: "https://grpc.ny.shyft.to", token: longToken, profile: "mainnet", clientFactory: longFake.factory });
    expect(rl.ok).toBe(true);
    expect(rl.version).not.toContain("a".repeat(20));
    expect(rl.message).not.toContain("a".repeat(20));

    const shortToken = "tk987";
    const shortFake = makeFakeFactory({ version: `v-${shortToken}-ok` });
    const rs = await testGrpcConnection({ endpoint: "https://grpc.ny.shyft.to", token: shortToken, profile: "mainnet", clientFactory: shortFake.factory });
    expect(rs.ok).toBe(true);
    expect(rs.version).not.toContain(shortToken);
    expect(rs.message).not.toContain(shortToken);

    // Subdominio corto igual al token conocido se rechaza
    expect(() => normalizeGrpcEndpoint("https://tok123456789.grpc.example.com", "mainnet", "tok123456789")).toThrow(/subdominio|host/i);
  });

  it("un endpoint gRPC inválido en createChain no apaga el RPC principal", () => {
    const db = openDb(tmpDir());
    open.push({ close: () => { db.close(); } });
    const chain = createChain({
      profile: "test",
      mode: "rpc",
      endpoints: [{ http: "http://127.0.0.1:8899" }],
      grpc: { endpoint: "https://grpc.ny.shyft.to" },
      db: () => db,
      sign: () => new Uint8Array(64),
      priorityMicroLamports: () => 1,
    });
    open.push({ close: () => chain.stop() });
    expect(chain.kind).toBe("rpc");
    expect(chain.grpcStatus()?.connected).toBe(false);
    expect(chain.grpcStatus()?.error).toMatch(/local/i);
  });

  it("guarda endpoint y x-token cifrados (solo admin), no reutiliza el token en otro origen, filtra /chain/status para usuarios y redacta diagnóstico", async () => {
    const dir = tmpDir();
    const fake = makeFakeFactory();
    const built = await buildTestApp({ profile: "mainnet", dataDir: dir, logToStdout: false, chainMode: "rpc", grpcClientFactory: fake.factory });
    open.push(built.app);
    const call = async (method: "GET" | "POST" | "PUT", url: string, body?: unknown, cookie = built.ctx.cookie) => {
      const r = await built.app.inject({
        method,
        url,
        headers: { host: HOST, origin: ORIGIN, cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        payload: body === undefined ? undefined : JSON.stringify(body),
      });
      let json: any;
      try {
        json = r.json();
      } catch {}
      return { status: r.statusCode, json, body: r.body };
    };

    const TOKEN = "shyft-x-token-9876543210abcdef";

    // Rechaza credenciales en ruta/subdominio/userinfo y HTTP en mainnet
    expect((await call("PUT", "/api/settings", { grpcEndpoint: `https://user:pass@grpc.ny.shyft.to` })).status).toBe(400);
    expect((await call("PUT", "/api/settings", { grpcEndpoint: `https://grpc.example.com/v1/${TOKEN}` })).status).toBe(400);
    expect((await call("PUT", "/api/settings", { grpcEndpoint: `http://grpc.ny.shyft.to` })).status).toBe(400);

    // Pegar URL con api_key en query: separa el token y limpia el endpoint
    const put = await call("PUT", "/api/settings", { grpcEndpoint: `https://grpc.ny.shyft.to/?api_key=${TOKEN}` });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.grpcEndpoint).toBe("https://grpc.ny.shyft.to");
    expect(put.json.grpcTokenSet).toBe(true);
    expect(JSON.stringify(put.json)).not.toContain(TOKEN);

    await wait(20);
    // Admin sí ve host y métricas completas en /chain/status y /admin/system
    const st = await call("GET", "/api/chain/status");
    expect(st.json.grpc.configured).toBe(true);
    expect(st.json.grpc.connected).toBe(true);
    expect(st.json.grpc.host).toBe("grpc.ny.shyft.to");
    expect(JSON.stringify(st.json)).not.toContain(TOKEN);

    const sys = await call("GET", "/api/admin/system");
    expect(sys.status).toBe(200);
    expect(sys.json.grpc).toMatchObject({ configured: true, connected: true, host: "grpc.ny.shyft.to" });

    // Botón Probar con el mismo origen reutiliza el token guardado
    const testSame = await call("POST", "/api/settings/grpc/test", {});
    expect(testSame.status).toBe(200);
    expect(testSame.json.ok).toBe(true);
    expect(testSame.json.version).toBe("2.1.0");
    expect(fake.calls.some((c) => c.endpoint === "https://grpc.ny.shyft.to" && c.token === TOKEN)).toBe(true);

    // Botón Probar con un token nuevo en la query del mismo origen usa el NUEVO (no el guardado viejo)
    const NEW_Q_TOKEN = "nuevo-token-en-query-777777";
    const callsBeforeNewQ = fake.calls.length;
    const testNewQ = await call("POST", "/api/settings/grpc/test", { endpoint: `https://grpc.ny.shyft.to/?x-token=${NEW_Q_TOKEN}` });
    expect(testNewQ.status).toBe(200);
    expect(testNewQ.json.ok).toBe(true);
    expect(fake.calls[callsBeforeNewQ]).toEqual({ endpoint: "https://grpc.ny.shyft.to", token: NEW_Q_TOKEN });

    // Botón Probar con OTRO origen sin token NO reutiliza el token guardado
    const callsBefore = fake.calls.length;
    const testOther = await call("POST", "/api/settings/grpc/test", { endpoint: "https://otro-proveedor.example.com" });
    expect(testOther.status).toBe(200);
    expect(fake.calls[callsBefore]).toEqual({ endpoint: "https://otro-proveedor.example.com", token: undefined });

    // Botón Probar sobre HTTP en mainnet se rechaza sin abrir conexión
    const callsBeforeHttp = fake.calls.length;
    const testHttp = await call("POST", "/api/settings/grpc/test", { endpoint: "http://otro-proveedor.example.com" });
    expect(testHttp.json.ok).toBe(false);
    expect(fake.calls.length).toBe(callsBeforeHttp);

    // Diagnóstico nunca contiene el token
    const diag = await call("GET", "/api/diagnostics");
    expect(diag.status).toBe(200);
    expect(diag.body).not.toContain(TOKEN);
    expect(redact(`x-token: ${TOKEN}`)).not.toContain(TOKEN);

    // Cuenta normal: no ve grpcEndpoint/grpcTokenSet en /settings, no ve host/error/actividad en /chain/status, y recibe 403 en PUT y test
    const created = await call("POST", "/api/admin/users", { username: "trader1", role: "user" });
    expect(created.status).toBe(200);
    const login = await built.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" },
      payload: JSON.stringify({ username: "trader1", password: created.json.password }),
    });
    const userCookie = String(login.headers["set-cookie"]).split(";")[0];
    const ch = await call("POST", "/api/auth/password", { currentPassword: created.json.password, newPassword: "NuevaPasswordSegura99!" }, userCookie);
    expect(ch.status).toBe(200);
    const login2 = await built.app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" },
      payload: JSON.stringify({ username: "trader1", password: "NuevaPasswordSegura99!" }),
    });
    const userCookie2 = String(login2.headers["set-cookie"]).split(";")[0];

    const uGet = await call("GET", "/api/settings", undefined, userCookie2);
    expect(uGet.status).toBe(200);
    expect(uGet.json.grpcEndpoint).toBeUndefined();
    expect(uGet.json.grpcTokenSet).toBeUndefined();

    const uStatus = await call("GET", "/api/chain/status", undefined, userCookie2);
    expect(uStatus.status).toBe(200);
    expect(uStatus.json.grpc).toEqual({ configured: true, connected: true, latencyMs: expect.any(Number) });
    expect(uStatus.json.grpc.host).toBeUndefined();
    expect(uStatus.json.grpc.error).toBeUndefined();
    expect(uStatus.json.grpc.watchedMints).toBeUndefined();
    expect(uStatus.json.grpc.watchedSigs).toBeUndefined();
    expect(uStatus.json.grpc.streams).toBeUndefined();

    expect((await call("PUT", "/api/settings", { grpcEndpoint: "https://grpc.ams.shyft.to" }, userCookie2)).status).toBe(403);
    expect((await call("PUT", "/api/settings", { grpcToken: "otro-token" }, userCookie2)).status).toBe(403);
    expect((await call("POST", "/api/settings/grpc/test", {}, userCookie2)).status).toBe(403);

    // Transición A → apagado → B: apagar borra el secreto y B nunca hereda el token de A
    const putOff = await call("PUT", "/api/settings", { grpcEndpoint: "" });
    expect(putOff.status).toBe(200);
    expect(putOff.json.grpcEndpoint).toBe("");
    expect(putOff.json.grpcTokenSet).toBe(false);
    const putB = await call("PUT", "/api/settings", { grpcEndpoint: "https://grpc.ams.shyft.to" });
    expect(putB.status).toBe(200);
    expect(putB.json.grpcEndpoint).toBe("https://grpc.ams.shyft.to");
    expect(putB.json.grpcTokenSet).toBe(false);
    expect(fake.calls.at(-1)).toEqual({ endpoint: "https://grpc.ams.shyft.to", token: undefined });

    // Carrera de dos pestañas: si la pestaña 1 cambió A → B, una pestaña 2 que aún veía A y rota grpcToken recibe 409
    const staleRotate = await call("PUT", "/api/settings", { grpcToken: "tok-de-pestana-vieja-123", grpcExpectedOrigin: "https://grpc.ny.shyft.to" });
    expect(staleRotate.status).toBe(409);
    // Rotar grpcToken sin endpoint ni grpcExpectedOrigin también devuelve 409
    const unboundRotate = await call("PUT", "/api/settings", { grpcToken: "tok-suelto-123456" });
    expect(unboundRotate.status).toBe(409);
    // Con el origen vigente sí permite rotar
    const okRotate = await call("PUT", "/api/settings", { grpcEndpoint: "https://grpc.ams.shyft.to", grpcExpectedOrigin: "https://grpc.ams.shyft.to", grpcToken: "tok-ams-valido-123456" });
    expect(okRotate.status).toBe(200);
    expect(okRotate.json.grpcTokenSet).toBe(true);

    // Atomicidad: si falla sealSecret durante un PUT, no persiste el endpoint nuevo sin su secreto
    const origSeal = built.ctx.vault.sealSecret.bind(built.ctx.vault);
    built.ctx.vault.sealSecret = () => {
      throw new Error("fallo simulado de cifrado");
    };
    const badPut = await call("PUT", "/api/settings", { grpcEndpoint: "https://grpc.fra.shyft.to", grpcToken: "tok-fallido-123456" });
    built.ctx.vault.sealSecret = origSeal;
    expect(badPut.status).toBe(500);
    const afterBad = await call("GET", "/api/settings");
    expect(afterBad.json.grpcEndpoint).toBe("https://grpc.ams.shyft.to");
    expect(afterBad.json.grpcTokenSet).toBe(true);
  });

  it("GET /chain/status revalida el rol admin después de await solUsdQuick()", async () => {
    const dir = tmpDir();
    const fake = makeFakeFactory();
    const built = await buildTestApp({ profile: "mainnet", dataDir: dir, logToStdout: false, chainMode: "rpc", grpcClientFactory: fake.factory });
    open.push(built.app);
    const call = async (method: "GET" | "POST" | "PUT", url: string, body?: unknown, cookie = built.ctx.cookie) => {
      const r = await built.app.inject({
        method,
        url,
        headers: { host: HOST, origin: ORIGIN, cookie, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        payload: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.statusCode, json: r.json() };
    };
    await call("PUT", "/api/settings", { grpcEndpoint: "https://grpc.ny.shyft.to", grpcToken: "tok-reval-123456" });
    await wait(20);

    // Crear segundo admin, abrir sesión con él y degradarlo mientras solUsd() está en vuelo
    const a2 = await call("POST", "/api/admin/users", { username: "admin2", role: "admin" });
    const l1 = await built.app.inject({ method: "POST", url: "/api/auth/login", headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" }, payload: JSON.stringify({ username: "admin2", password: a2.json.password }) });
    const c1 = String(l1.headers["set-cookie"]).split(";")[0];
    await call("POST", "/api/auth/password", { currentPassword: a2.json.password, newPassword: "Admin2PasswordSegura!" }, c1);
    const l2 = await built.app.inject({ method: "POST", url: "/api/auth/login", headers: { host: HOST, origin: ORIGIN, "content-type": "application/json" }, payload: JSON.stringify({ username: "admin2", password: "Admin2PasswordSegura!" }) });
    const c2 = String(l2.headers["set-cookie"]).split(";")[0];

    // Interceptar reader.solUsd para pausar la respuesta mientras el admin principal degrada a admin2
    const reader = built.ctx.chain.get().reader;
    let releaseSol!: () => void;
    let enteredSol!: () => void;
    const inSol = new Promise<void>((r) => (enteredSol = r));
    const origSolUsd = reader.solUsd;
    reader.solUsd = async () => {
      enteredSol();
      await new Promise<void>((r) => (releaseSol = r));
      return null;
    };
    const pending = call("GET", "/api/chain/status", undefined, c2);
    await inSol;
    // Degradar a admin2 antes de que solUsd termine
    const demote = await call("POST", `/api/admin/users/${a2.json.user.id}/role`, { role: "user" });
    expect(demote.status).toBe(200);
    releaseSol();
    reader.solUsd = origSolUsd;

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.json.grpc.host).toBeUndefined();
    expect(res.json.grpc.watchedMints).toBeUndefined();
    expect(res.json.grpc.configured).toBe(true);
  });
});
