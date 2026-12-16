// Pruebas unitarias y de integración de Yellowstone gRPC (traducción Protobuf → RawTx, multiplexado, keepalive,
// reconexión, watchSignature para snipe anticipado, ajustes globales solo-admin, redacción y guardia de perfil test).
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { Keypair } from "@solana/web3.js";
import { PUMP_PROGRAM_ID } from "@pump-fun/pump-sdk";
import type { SubscribeRequest, SubscribeUpdate, SubscribeUpdateTransaction } from "@triton-one/yellowstone-grpc";
import { YellowstoneGrpc, grpcTxToRawTx, testGrpcConnection, type GrpcClientFactory, type GrpcClientLike, type GrpcStream } from "../src/chain/grpc";
import { assertProfileRpc } from "../src/chain";
import { eventPayloads } from "../src/chain/events";
import { b58encode } from "../src/base58";
import { redact } from "../src/diagnostics";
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

function makeFakeFactory(opts: { pingError?: Error; version?: string; failSubscribeOnce?: boolean; blockhash?: { blockhash: string; lastValidBlockHeight: string }; blockhashError?: Error } = {}) {
  const streams: FakeStream[] = [];
  const calls: { endpoint: string; token?: string }[] = [];
  let subAttempts = 0;
  const factory: GrpcClientFactory = (endpoint, token): GrpcClientLike => {
    calls.push({ endpoint, token });
    return {
      async subscribe() {
        subAttempts++;
        if (opts.failSubscribeOnce && subAttempts === 1) throw new Error("transient connect failure");
        const s = new FakeStream();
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
      _client: { close() {} },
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

describe("Yellowstone gRPC · multiplexado, snipe, keepalive y reconexión", () => {
  it("multiplexa múltiples mints en un solo stream CONFIRMED y despacha solo al mint afectado", async () => {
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
    expect(stream.written.at(-1)?.transactions?.live?.accountInclude).toEqual([mintA.toBase58(), mintB.toBase58()]);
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

  it("notifica firmas en PROCESSED para el snipe anticipado", async () => {
    const fake = makeFakeFactory();
    const grpc = new YellowstoneGrpc({ endpoint: "https://grpc.ny.shyft.to", token: "tok-secret-999999", clientFactory: fake.factory, debounceMs: 5 });
    open.push({ close: () => grpc.stop() });

    const sigBytes = new Uint8Array(64).fill(5);
    const sig = b58encode(sigBytes);
    const events: { err: unknown; slot: number }[] = [];
    const unsub = grpc.watchSignature(sig, "processed", (r) => events.push(r));
    await wait(25);

    expect(fake.streams).toHaveLength(1);
    expect(fake.streams[0].written.at(-1)?.transactionsStatus?.sig_0?.signature).toBe(sig);

    fake.streams[0].emitUpdate({
      transactionStatus: { slot: "777", signature: sigBytes, isVote: false, index: "0", err: undefined },
    });
    expect(events).toEqual([{ err: null, slot: 777 }]);
    unsub();
  });

  it("envía keepalive ping, mide latencia con pong, responde al ping del servidor y reconecta al caer", async () => {
    const TOKEN = "shyft-grpc-x-token-ultra-secreto";
    const fake = makeFakeFactory();
    const grpc = new YellowstoneGrpc({
      endpoint: "https://grpc.ny.shyft.to",
      token: TOKEN,
      clientFactory: fake.factory,
      debounceMs: 5,
      pingMs: 25,
      pongTimeoutMs: 200,
      reconnectBaseMs: 25,
      reconnectMaxMs: 50,
    });
    open.push({ close: () => grpc.stop() });

    const mint = Keypair.generate().publicKey.toBase58();
    grpc.watchAddress(mint, () => {});
    await wait(45);

    const first = fake.streams[0];
    expect(first.written.some((w) => w.ping !== undefined)).toBe(true);

    // Simular pong y ping del servidor
    first.emitUpdate({ pong: { id: 1 } });
    expect(grpc.status().latencyMs).not.toBeNull();
    const beforeServerPing = first.written.length;
    first.emitUpdate({ ping: {} });
    expect(first.written.length).toBe(beforeServerPing + 1);

    // Simular caída con error que contiene el token: se redacta y reconecta automáticamente
    first.emit("error", new Error(`UNAVAILABLE auth failed for ${TOKEN}`));
    expect(grpc.isConnected()).toBe(false);
    expect(grpc.status().error).not.toContain(TOKEN);
    expect(grpc.status().error).toContain("[redactado]");

    await wait(60);
    expect(fake.streams.length).toBeGreaterThanOrEqual(2);
    expect(grpc.isConnected()).toBe(true);
    expect(fake.streams[1].written[0]?.transactions?.live?.accountInclude).toEqual([mint]);
  });

  it("sirve getLatestBlockhash por gRPC cuando está sano y devuelve null para caer al RPC HTTP si falla", async () => {
    const okFake = makeFakeFactory();
    const okGrpc = new YellowstoneGrpc({ endpoint: "https://grpc.ny.shyft.to", token: "tok-bh-123456", clientFactory: okFake.factory });
    open.push({ close: () => okGrpc.stop() });
    // Antes del probe inicial (sin conexión comprobada), devuelve null
    expect(await okGrpc.getLatestBlockhash()).toBeNull();
    expect(await okGrpc.probe()).toBe(true);
    expect(await okGrpc.getLatestBlockhash()).toEqual({ blockhash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", lastValidBlockHeight: 321000 });

    const errFake = makeFakeFactory({ blockhashError: new Error("UNAVAILABLE") });
    const errGrpc = new YellowstoneGrpc({ endpoint: "https://grpc.ny.shyft.to", token: "tok-bh-123456", clientFactory: errFake.factory });
    open.push({ close: () => errGrpc.stop() });
    await errGrpc.probe();
    expect(await errGrpc.getLatestBlockhash()).toBeNull();
  });
});

describe("Yellowstone gRPC · ajustes globales, seguridad multiusuario y perfil test", () => {
  it("rechaza endpoints gRPC remotos en el perfil test", async () => {
    expect(() => assertProfileRpc("test", [{ http: "http://127.0.0.1:8899" }], "https://grpc.ny.shyft.to")).toThrow(/local/i);
    expect(() => assertProfileRpc("test", [{ http: "http://127.0.0.1:8899" }], "http://127.0.0.1:10000")).not.toThrow();

    const r = await testGrpcConnection({ endpoint: "https://grpc.ny.shyft.to", token: "abc123456", profile: "test" });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/local/i);
  });

  it("guarda endpoint y x-token cifrados (solo admin), prueba conexión, oculta datos a cuentas normales y redacta en diagnóstico", async () => {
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

    // Pegar URL con api_key incrustada: separa el token y limpia el endpoint
    const put = await call("PUT", "/api/settings", { grpcEndpoint: `https://grpc.ny.shyft.to/?api_key=${TOKEN}` });
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(put.json.grpcEndpoint).toBe("https://grpc.ny.shyft.to");
    expect(put.json.grpcTokenSet).toBe(true);
    expect(JSON.stringify(put.json)).not.toContain(TOKEN);

    await wait(20);
    const st = await call("GET", "/api/chain/status");
    expect(st.json.grpc.configured).toBe(true);
    expect(st.json.grpc.connected).toBe(true);
    expect(st.json.grpc.host).toBe("grpc.ny.shyft.to");
    expect(JSON.stringify(st.json)).not.toContain(TOKEN);

    const sys = await call("GET", "/api/admin/system");
    expect(sys.status).toBe(200);
    expect(sys.json.grpc).toMatchObject({ configured: true, connected: true, host: "grpc.ny.shyft.to" });

    // Botón Probar (con credenciales guardadas)
    const testRes = await call("POST", "/api/settings/grpc/test", {});
    expect(testRes.status).toBe(200);
    expect(testRes.json.ok).toBe(true);
    expect(testRes.json.version).toBe("2.1.0");
    expect(fake.calls.some((c) => c.endpoint === "https://grpc.ny.shyft.to" && c.token === TOKEN)).toBe(true);

    // Diagnóstico nunca contiene el token
    const diag = await call("GET", "/api/diagnostics");
    expect(diag.status).toBe(200);
    expect(diag.body).not.toContain(TOKEN);
    expect(redact(`x-token: ${TOKEN}`)).not.toContain(TOKEN);

    // Cuenta normal: no ve grpcEndpoint ni grpcTokenSet, y recibe 403 al editar o probar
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
    // La contraseña cambia la sesión: iniciar sesión con la nueva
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

    expect((await call("PUT", "/api/settings", { grpcEndpoint: "https://grpc.ams.shyft.to" }, userCookie2)).status).toBe(403);
    expect((await call("PUT", "/api/settings", { grpcToken: "otro-token" }, userCookie2)).status).toBe(403);
    expect((await call("POST", "/api/settings/grpc/test", {}, userCookie2)).status).toBe(403);
  });
});
