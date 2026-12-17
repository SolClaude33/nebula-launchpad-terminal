import { AddressLookupTableProgram, PublicKey } from "@solana/web3.js";
import { ExtensionType, TOKEN_PROGRAM_ID, getAccountLen, getAccountTypeOfMintType, getAssociatedTokenAddressSync, getExtensionTypes, getMint, getTokenMetadata } from "@solana/spl-token";

const METAPLEX = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
import { b58decode } from "../base58";
import { extractJitoTipLamports, extractTokenDeltas } from "./tx-meta";
import type { RawTx } from "./types";
import type { Profile } from "@nebula/shared";
import type { DB } from "../db";
import { createMockEnv, MockLedger } from "./mock";
import { createPumpFunAdapter, TOKEN_2022_PROGRAM_ID } from "./pumpfun";
import { isLoopback, RpcPool, type Endpoint, type RpcStatus } from "./rpc";
import { SolanaSender } from "./sender";
import type { ChainEnv, ChainReader, MessageSigner, SendResult, TransferBuilder } from "./types";
import { transferCuLimit } from "./fees";
import { chunkTransfers, transferInstructions } from "./transfers";
import { altCreateInstructions, keysFingerprint, staticLaunchKeys } from "./alt";
import { kvGet, kvSet } from "../db";
import type { AddressLookupTableAccount } from "@solana/web3.js";
import type { JitoConfig } from "./jito";
import { normalizeGrpcEndpoint, YellowstoneGrpc, type GrpcClientFactory, type GrpcStatus } from "./grpc";
import { scrub } from "../settings";

export type Chain = ChainEnv & { status: () => RpcStatus; grpcStatus: () => GrpcStatus | null; stop: () => void; reconcile: (key?: string) => Promise<number>; kind: "rpc" | "mock"; ledger?: MockLedger };

export class ChainConfigError extends Error {}

/**
 * Perfil `test`: el RPC (y gRPC, si se configura) tienen que ser locales (Surfpool o validador). Un fork de mainnet
 * se parece a mainnet, así que la protección es por host, no por genesis hash.
 */
export function assertProfileRpc(profile: Profile, endpoints: Endpoint[], grpcEndpoint?: string) {
  if (profile === "test") {
    const bad = endpoints.find((e) => !isLoopback(e.http) || (e.ws && !isLoopback(e.ws)));
    if (bad) throw new ChainConfigError(`En el perfil de pruebas el RPC debe ser local (127.0.0.1). Revisa Ajustes: ${new URL(bad.http).host}`);
  }
  if (grpcEndpoint) {
    try {
      normalizeGrpcEndpoint(grpcEndpoint, profile);
    } catch (e) {
      throw new ChainConfigError((e as Error).message);
    }
  }
}

/** Feed SOL/USD del oráculo Pyth (cuenta patrocinada del push oracle en mainnet; Surfpool la trae del fork). */
const PYTH_SOL_USD = new PublicKey("7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");

export function decodePythPrice(d: Buffer) {
  // PriceUpdateV2: discriminador(8) · write_authority(32) · verification_level(1 o 2) · price_message
  const off = 8 + 32 + (d[40] === 0 ? 2 : 1);
  const price = d.readBigInt64LE(off + 32);
  const expo = d.readInt32LE(off + 32 + 16);
  const publishTime = Number(d.readBigInt64LE(off + 32 + 20));
  return { usd: Number(price) * 10 ** expo, publishedAt: publishTime * 1000 };
}

function rpcReader(pool: RpcPool, profile: Profile, grpc: YellowstoneGrpc | null): ChainReader {
  const programs = new Map<string, { program: PublicKey; rent: bigint | null }>();
  const programOf = async (mint: string) => {
    let p = programs.get(mint);
    if (!p) {
      const info = await pool.run((c) => c.getAccountInfo(new PublicKey(mint), "confirmed"));
      if (!info) throw Object.assign(new Error("El mint no existe en la cadena."), { statusCode: 404 });
      p = { program: info.owner, rent: null };
      programs.set(mint, p);
    }
    return p;
  };
  const ataOf = (mint: string, owner: string, program: PublicKey) => getAssociatedTokenAddressSync(new PublicKey(mint), new PublicKey(owner), true, program);
  let price: { at: number; v: { usd: number; publishedAt: number } | null } | null = null;
  /** ¿el RPC soporta getTokenLargestAccounts? (Surfpool no: se recuerda para no reintentarlo cada vez) */
  let largestSupported: boolean | null = null;
  // En mainnet el precio debe ser reciente; el fork de pruebas lo congela al traer la cuenta
  const maxAgeMs = profile === "test" ? 7 * 24 * 3600_000 : 5 * 60_000;
  return {
    tokenBalances: async (mint, owners) => {
      const { program } = await programOf(mint);
      const out = new Map<string, bigint>();
      for (let i = 0; i < owners.length; i += 100) {
        const chunk = owners.slice(i, i + 100);
        const infos = await pool.run((c) => c.getMultipleAccountsInfo(chunk.map((o) => ataOf(mint, o, program)), "confirmed"));
        chunk.forEach((o, j) => out.set(o, infos[j] && infos[j]!.data.length >= 72 ? infos[j]!.data.readBigUInt64LE(64) : 0n));
      }
      return out;
    },
    holders: async (mint) => {
      const { program } = await programOf(mint);
      const m = new PublicKey(mint);
      // getTokenLargestAccounts (top 20) en RPCs reales; si no está, getProgramAccounts filtrando por mint
      // Una sola llamada directa (sin los reintentos de errores transitorios del pool)
      const largest = largestSupported === false ? null : await pool.current().getTokenLargestAccounts(m, "confirmed").catch(() => null);
      // Solo en pruebas se recuerda que no existe (Surfpool); en mainnet un fallo puntual no cambia de método
      if (largestSupported === null && profile === "test") largestSupported = !!largest;
      if (largest) {
        const accs = largest.value.filter((a) => a.amount !== "0");
        const infos = await pool.run((c) => c.getMultipleAccountsInfo(accs.map((a) => a.address), "confirmed"));
        return { complete: false, items: accs.map((a, i) => ({ owner: infos[i] ? new PublicKey(infos[i]!.data.subarray(32, 64)).toBase58() : a.address.toBase58(), amount: BigInt(a.amount) })) };
      }
      // REVIEW-F1 P2-7: fuera de pruebas nunca se recurre a getProgramAccounts (10 créditos y 5/s en Helius
      // Free, respuesta enorme en tokens con muchos holders): sin el top 20, la lista queda incompleta (las
      // wallets propias se leen aparte) y se reintenta en la siguiente lectura
      if (profile !== "test") return { complete: false, items: [] };
      const all = await pool.run((c) => c.getProgramAccounts(program, { commitment: "confirmed", filters: [{ memcmp: { offset: 0, bytes: mint } }] }));
      const items = all.map((a) => ({ owner: new PublicKey(a.account.data.subarray(32, 64)).toBase58(), amount: a.account.data.readBigUInt64LE(64) })).filter((h) => h.amount > 0n);
      return { complete: true, items };
    },
    signatures: async (address, { until, before, limit }) => {
      const r = await pool.run((c) => c.getSignaturesForAddress(new PublicKey(address), { until, before, limit }, "confirmed"));
      return r.map((s) => ({ signature: s.signature, slot: s.slot, blockTime: s.blockTime ?? null, err: s.err }));
    },
    transactions: async (sigs) => {
      if (sigs.length === 0) return [];
      // Lotes de 10 como máximo: un lote JSON-RPC cuenta como N peticiones para el proveedor (REVIEW-F1 P1-4).
      // Versión 1: en mainnet muchas transacciones de Pump.fun ya son v1 (medido el 2026-11-07) y, pidiendo
      // solo hasta v0, el RPC las rechaza y web3.js tira el lote entero.
      const txs: Awaited<ReturnType<import("@solana/web3.js").Connection["getTransactions"]>> = [];
      for (let i = 0; i < sigs.length; i += 10) {
        const part = sigs.slice(i, i + 10);
        txs.push(...(await pool.run((c) => c.getTransactions(part, { maxSupportedTransactionVersion: 1, commitment: "confirmed" }), { cost: part.length })));
      }
      const out: RawTx[] = [];
      txs.forEach((t, i) => {
        if (!t?.meta) return;
        const keys = t.transaction.message.getAccountKeys({ accountKeysFromLookups: t.meta.loadedAddresses });
        const inner = (t.meta.innerInstructions ?? []).flatMap((ii) => ii.instructions.map((ix) => ({ program: keys.get(ix.programIdIndex)?.toBase58() ?? "", data: b58decode(ix.data) ?? new Uint8Array() })));
        // Variación de SOL por cuenta: lo que de verdad salió o entró de cada wallet (fees y rent incluidos)
        const deltas: Record<string, bigint> = {};
        t.meta.preBalances.forEach((pre, j) => {
          const d = BigInt(t.meta!.postBalances[j] ?? pre) - BigInt(pre);
          const k = keys.get(j)?.toBase58();
          if (k && d !== 0n) deltas[k] = (deltas[k] ?? 0n) + d;
        });
        const tokenDeltas = extractTokenDeltas(t.meta.preTokenBalances, t.meta.postTokenBalances, (idx) => keys.get(idx)?.toBase58());
        const jitoTipLamports = extractJitoTipLamports(deltas, t.meta.err);
        out.push({ signature: sigs[i], slot: t.slot, blockTime: t.blockTime ?? null, err: t.meta.err, logs: t.meta.logMessages ?? [], inner, fee: BigInt(t.meta.fee), deltas, tokenDeltas, jitoTipLamports });
      });
      return out;
    },
    // Suscripción a transacciones/logs del mint: usa Yellowstone gRPC cuando está conectado, y cae al WebSocket
    // (con failover del pool) si gRPC no está configurado o pierde la conexión.
    onLogs: (address, cb) => {
      let conn = pool.current();
      let id: number | null = null;
      const subWs = () => {
        if (id !== null) return;
        try {
          id = conn.onLogs(new PublicKey(address), (l, ctx) => cb({ signature: l.signature, slot: ctx.slot, blockTime: null, err: l.err, logs: l.logs }), "confirmed");
        } catch {
          id = null;
        }
      };
      const unsubWs = () => {
        if (id !== null) void conn.removeOnLogsListener(id).catch(() => {});
        id = null;
      };
      const unsubGrpc = grpc ? grpc.watchAddress(address, cb) : null;
      if (!grpc || !grpc.isConnected()) subWs();
      const t = setInterval(() => {
        if (grpc) {
          if (grpc.isConnected()) {
            unsubWs();
            return;
          }
          if (pool.current() !== conn) {
            unsubWs();
            conn = pool.current();
          }
          subWs();
          return;
        }
        if (pool.current() !== conn) {
          unsubWs();
          conn = pool.current();
          subWs();
        }
      }, 2000);
      t.unref?.();
      return () => {
        clearInterval(t);
        unsubGrpc?.();
        unsubWs();
      };
    },
    solUsd: async () => {
      if (price && Date.now() - price.at < 30_000) return price.v;
      const info = await pool.run((c) => c.getAccountInfo(PYTH_SOL_USD, "confirmed")).catch(() => null);
      let v: { usd: number; publishedAt: number } | null = null;
      try {
        if (info) v = decodePythPrice(info.data);
      } catch {}
      if (v && (!(v.usd > 0) || Date.now() - v.publishedAt > maxAgeMs)) v = null;
      price = { at: Date.now(), v };
      return v;
    },
    tokenAccountRent: async (mint) => {
      const p = await programOf(mint);
      if (p.rent === null) {
        let len = 165;
        if (p.program.equals(TOKEN_2022_PROGRAM_ID)) {
          const m = await pool.run((c) => getMint(c, new PublicKey(mint), "confirmed", TOKEN_2022_PROGRAM_ID));
          const types = [...new Set([...getExtensionTypes(m.tlvData).map(getAccountTypeOfMintType), ExtensionType.ImmutableOwner])];
          len = getAccountLen(types);
        }
        p.rent = BigInt(await pool.run((c) => c.getMinimumBalanceForRentExemption(len)));
      }
      return p.rent;
    },
    // Saldos en lotes de 100 con getMultipleAccountsInfo (no un getBalance por wallet)
    balances: async (addrs) => {
      const out = new Map<string, bigint>();
      for (let i = 0; i < addrs.length; i += 100) {
        const chunk = addrs.slice(i, i + 100);
        const infos = await pool.run((c) => c.getMultipleAccountsInfo(chunk.map((a) => new PublicKey(a)), "confirmed"));
        chunk.forEach((a, j) => out.set(a, BigInt(infos[j]?.lamports ?? 0)));
      }
      return out;
    },
    // El programa de token se lee del propietario del mint: los coins antiguos son SPL Token
    tokenBalance: async (mint, owner) => {
      const { program } = await programOf(mint);
      const r = await pool.run((c) => c.getTokenAccountBalance(ataOf(mint, owner, program), "confirmed")).catch(() => null);
      return r ? BigInt(r.value.amount) : 0n;
    },
    accountExists: async (address) => !!(await pool.run((c) => c.getAccountInfo(new PublicKey(address), "confirmed"))),
    // REQ-WAL-010: una petición por programa de token; saldo (u64 en el offset 64) exactamente 0
    emptyTokenAccounts: async (owner) => {
      const o = new PublicKey(owner);
      const out: { address: string; mint: string; program: string; lamports: bigint }[] = [];
      for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
        const r = await pool.run((c) => c.getTokenAccountsByOwner(o, { programId }, "confirmed"));
        for (const { pubkey, account } of r.value) {
          const d = account.data;
          if (d.length < 72 || d.readBigUInt64LE(64) !== 0n) continue;
          out.push({ address: pubkey.toBase58(), mint: new PublicKey(d.subarray(0, 32)).toBase58(), program: programId.toBase58(), lamports: BigInt(account.lamports) });
        }
      }
      return out;
    },
    tokenMetadata: async (mint) => {
      const m = new PublicKey(mint);
      const info = await pool.run((c) => c.getAccountInfo(m, "confirmed"));
      if (!info) return null;
      // Pump.fun actual: Token-2022 con la extensión de metadatos
      if (info.owner.equals(TOKEN_2022_PROGRAM_ID)) {
        const md = await pool.run((c) => getTokenMetadata(c, m, "confirmed", TOKEN_2022_PROGRAM_ID)).catch(() => null);
        if (md) return { name: md.name, symbol: md.symbol, uri: md.uri };
      }
      // Tokens SPL antiguos: cuenta de metadatos de Metaplex (key · update authority · mint · name · symbol · uri)
      const [pda] = PublicKey.findProgramAddressSync([Buffer.from("metadata"), METAPLEX.toBuffer(), m.toBuffer()], METAPLEX);
      const acc = await pool.run((c) => c.getAccountInfo(pda, "confirmed"));
      if (!acc) return null;
      const d = acc.data;
      let o = 1 + 32 + 32;
      const str = () => {
        const n = d.readUInt32LE(o);
        o += 4;
        const s = d.subarray(o, o + n).toString("utf8").replace(/\0/g, "").trim();
        o += n;
        return s;
      };
      try {
        return { name: str(), symbol: str(), uri: str() };
      } catch {
        return null;
      }
    },
    airdrop:
      profile === "test"
        ? async (address, lamports) => {
            const sig = await pool.run((c) => c.requestAirdrop(new PublicKey(address), Number(lamports)));
            await pool.run((c) => c.confirmTransaction(sig, "confirmed"));
          }
        : undefined,
  };
}

// UNA cola para la tabla de direcciones en todo el proceso (no por cadena): `reload()` crea otra cadena y una
// operación en vuelo de la anterior no puede cruzarse con la de la nueva.
let altQueue: Promise<unknown> = Promise.resolve();
const altSerial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = altQueue.then(fn, fn);
  altQueue = run.catch(() => {});
  return run;
};

export function createChain(opts: {
  profile: Profile;
  mode: "rpc" | "mock";
  endpoints: Endpoint[];
  grpc?: { endpoint: string; token?: string | null; clientFactory?: GrpcClientFactory } | null;
  db: () => DB;
  sign: MessageSigner;
  priorityMicroLamports: (owner?: string) => number;
  limits?: import("./rpc").RpcLimits;
  jito?: (owner?: string) => JitoConfig;
  fetch?: typeof fetch;
}): Chain {
  if (opts.mode === "mock") {
    const env = createMockEnv(opts.sign, undefined, opts.priorityMicroLamports, opts.db, opts.jito);
    return { ...env, kind: "mock", status: () => ({ healthy: true, host: "mock", latencyMs: 0, usingBackup: false, endpoints: 1 }), grpcStatus: () => null, stop: () => {}, reconcile: async () => 0 };
  }
  assertProfileRpc(opts.profile, opts.endpoints);
  let grpc: YellowstoneGrpc | null = null;
  let grpcInitError: string | null = null;
  if (opts.grpc?.endpoint) {
    try {
      const normalized = normalizeGrpcEndpoint(opts.grpc.endpoint, opts.profile);
      if (normalized.url) {
        grpc = new YellowstoneGrpc({ endpoint: normalized.url, token: opts.grpc.token, clientFactory: opts.grpc.clientFactory });
      }
    } catch (e) {
      // Un endpoint gRPC inválido nunca apaga el RPC principal ni deja timers del pool colgados
      grpcInitError = scrub((e as Error)?.message ?? String(e));
    }
  }
  const pool = new RpcPool(opts.endpoints, undefined, opts.limits);
  pool.start();
  if (grpc) void grpc.probe();
  // jitoFanout: cada compra o venta suelta sale también por hasta 3 regiones más de Jito con cupo libre
  const sender = new SolanaSender(pool, opts.db, opts.sign, { computeUnitLimit: 400_000, priorityMicroLamports: opts.priorityMicroLamports, jito: opts.jito, fetch: opts.fetch, jitoFanout: 3, grpc });
  let rentMin: bigint | null = null;
  let alt: AddressLookupTableAccount | null = null;
  let staticKeys: string[] | null = null;
  const adapter = createPumpFunAdapter(pool, () => alt);
  const keys = async () => (staticKeys ??= await staticLaunchKeys(adapter));
  const loadAlt = async (address: string, want: string[]) => {
    const r = await pool.run((c) => c.getAddressLookupTable(new PublicKey(address)));
    const acc = r.value;
    // una tabla desactivada no sirve para crear tokens (deja de poder usarse en ~512 slots)
    if (!acc || !acc.isActive()) return null;
    const have = new Set(acc.state.addresses.map((a) => a.toBase58()));
    return want.every((k) => have.has(k)) ? acc : null;
  };
  const launchAlt = {
    status: async () => {
      const want = await keys();
      const fp = keysFingerprint(want);
      const saved = JSON.parse(kvGet(opts.db(), `launchAlt:${opts.profile}`) ?? "null") as { address: string; fp: string } | null;
      // La tabla guardada sirve si contiene todas las claves que hacen falta ahora (aunque cambie la huella).
      // Un error del RPC al leerla no significa que falte: se propaga en vez de pedir crear otra (y pagar otro rent).
      alt = null;
      if (saved) {
        let lastErr: unknown = null;
        for (let i = 0; i < 3 && !alt; i++) {
          try {
            alt = await loadAlt(saved.address, want);
            lastErr = null;
            if (!alt) break;
          } catch (e) {
            lastErr = e;
            await new Promise((r) => setTimeout(r, 400 * (i + 1)));
          }
        }
        if (lastErr) throw Object.assign(new Error(`No se pudo leer la tabla de direcciones propia (RPC): ${(lastErr as Error).message}`), { statusCode: 503 });
        if (alt && saved.fp !== fp) kvSet(opts.db(), `launchAlt:${opts.profile}`, JSON.stringify({ address: saved.address, fp }));
      }
      const rentLamports = BigInt(await pool.run((c) => c.getMinimumBalanceForRentExemption(56 + 32 * want.length)));
      return { ready: !!alt, address: alt ? alt.key.toBase58() : null, keys: want.length, rentLamports };
    },
    // la tabla es global: crear, desactivar y cerrar van de una en una (dos admins a la vez no crean dos)
    ensure: (owner: string, payer: string, gen: number, guard: () => boolean) => altSerial(async () => {
      const st = await launchAlt.status();
      if (st.ready && st.address) return { address: st.address, created: false };
      const want = await keys();
      const fp = keysFingerprint(want);
      // El slot de createLookupTable debe existir en SlotHashes del nodo que simula y ejecuta: ni saltado ni por
      // delante de otro nodo detrás de un balanceador (p. ej. Shyft). Pedimos el último bloque confirmado real.
      const recentAltSlot = async (back: number) => {
        const tip = await pool.run((c) => c.getSlot("confirmed"));
        const hi = Math.max(0, tip - back);
        const lo = Math.max(0, hi - 20);
        const blocks = await pool.run((c) => c.getBlocks(lo, hi, "confirmed")).catch(() => [] as number[]);
        if (blocks.length) return blocks[blocks.length - 1];
        const fin = await pool.run((c) => c.getSlot("finalized")).catch(() => hi);
        return back === 0 ? fin : Math.min(fin, hi);
      };
      let address = "";
      let res: SendResult = { status: "failed", code: "SIMULATION_FAILED", message: "No se pudo elegir un slot reciente." };
      // Si la simulación rechaza el slot (`InvalidInstructionData` / not a recent slot), probamos un bloque más atrás.
      // Solo se reintenta si no hubo firma emitida (fallo previo en simulación: nunca duplica).
      for (const back of [8, 20, 40, 0]) {
        const slot = await recentAltSlot(back);
        const built = altCreateInstructions(payer, slot, want);
        address = built.address;
        res = await sender.send({ kind: "transfer", payer, signers: [payer], cuLimit: 50_000, payload: { instructions: built.instructions } }, { idempotencyKey: `alt:${fp}:${slot}`, owner, gen, guard });
        if (res.status !== "failed" || res.signature || !/InvalidInstructionData|not a recent slot/i.test(res.message)) break;
      }
      // Un resultado pendiente (confirmación lenta) no es un fallo: se comprueba si la tabla ya existe
      if (res.status === "failed") throw Object.assign(new Error(`No se pudo crear la tabla de direcciones: ${res.message}`), { statusCode: 409 });
      // La tabla se puede usar a partir del slot siguiente a la extensión
      const created = await pool.run((c) => c.getSlot("confirmed"));
      for (let i = 0; i < 75; i++) {
        const acc = await loadAlt(address, want).catch(() => null);
        const now = await pool.run((c) => c.getSlot("confirmed"));
        if (acc && now > created) {
          alt = acc;
          break;
        }
        await new Promise((r) => setTimeout(r, 400));
      }
      if (!alt) throw Object.assign(new Error("La tabla de direcciones no se activó a tiempo; vuelve a intentarlo."), { statusCode: 409 });
      kvSet(opts.db(), `launchAlt:${opts.profile}`, JSON.stringify({ address, fp: keysFingerprint(want) }));
      return { address, created: true };
    }),
    // Recuperar el rent de la tabla: se desactiva (pasa a `launchAltClosing`, así una creación posterior puede crear
    // otra sin perder la pendiente) y, cuando la desactivación sale de SlotHashes (~512 slots), se cierra.
    closing: async () => {
      const slot = await pool.run((c) => c.getSlot("confirmed"));
      const read = async (key: string) => {
        const saved = JSON.parse(kvGet(opts.db(), key) ?? "null") as { address: string } | null;
        if (!saved) return null;
        const pk = new PublicKey(saved.address);
        const [r, info] = await Promise.all([pool.run((c) => c.getAddressLookupTable(pk)), pool.run((c) => c.getAccountInfo(pk, "confirmed"))]);
        if (!r.value || !info) {
          if (key.startsWith("launchAltClosing")) kvSet(opts.db(), key, "null"); // ya cerrada
          return null;
        }
        return { address: saved.address, authority: r.value.state.authority?.toBase58() ?? null, lamports: BigInt(info.lamports), active: r.value.isActive(), deactivationSlot: Number(r.value.state.deactivationSlot) };
      };
      const cur = await read(`launchAlt:${opts.profile}`);
      const old = await read(`launchAltClosing:${opts.profile}`);
      const pending = old ?? (cur && !cur.active ? cur : null);
      return {
        current: cur && cur.active ? { address: cur.address, authority: cur.authority, lamports: cur.lamports } : null,
        closing: pending ? { address: pending.address, authority: pending.authority, lamports: pending.lamports, deactivationSlot: pending.deactivationSlot, slotsLeft: Math.max(0, pending.deactivationSlot + 513 - slot) } : null,
      };
    },
    deactivate: (owner: string, gen: number, guard: () => boolean) => altSerial(async () => {
      const st = await launchAlt.closing();
      if (st.closing) throw Object.assign(new Error("Ya hay una tabla desactivada pendiente de cerrar."), { statusCode: 409 });
      if (!st.current?.authority) throw Object.assign(new Error("No hay tabla de direcciones activa."), { statusCode: 409 });
      const lookupTable = new PublicKey(st.current.address);
      const authority = st.current.authority;
      const res = await sender.send({ kind: "transfer", payer: authority, signers: [authority], cuLimit: 10_000, payload: { instructions: [AddressLookupTableProgram.deactivateLookupTable({ lookupTable, authority: new PublicKey(authority) })] } }, { idempotencyKey: `alt-deactivate:${st.current.address}`, owner, gen, guard });
      if (res.status === "confirmed") {
        kvSet(opts.db(), `launchAltClosing:${opts.profile}`, JSON.stringify({ address: st.current.address }));
        kvSet(opts.db(), `launchAlt:${opts.profile}`, "null");
        alt = null;
      }
      return res;
    }),
    close: (owner: string, recipient: string, gen: number, guard: () => boolean) => altSerial(async () => {
      const st = await launchAlt.closing();
      if (!st.closing?.authority) throw Object.assign(new Error("No hay ninguna tabla desactivada que cerrar."), { statusCode: 409 });
      if (st.closing.slotsLeft > 0) throw Object.assign(new Error(`Aún no se puede cerrar: faltan ~${st.closing.slotsLeft} slots (unos ${Math.ceil((st.closing.slotsLeft * 0.4) / 60)} min).`), { statusCode: 409 });
      const authority = st.closing.authority;
      const ix = AddressLookupTableProgram.closeLookupTable({ lookupTable: new PublicKey(st.closing.address), authority: new PublicKey(authority), recipient: new PublicKey(recipient) });
      const res = await sender.send({ kind: "transfer", payer: authority, signers: [authority], cuLimit: 10_000, payload: { instructions: [ix] } }, { idempotencyKey: `alt-close:${st.closing.address}`, owner, gen, guard });
      if (res.status === "confirmed") kvSet(opts.db(), `launchAltClosing:${opts.profile}`, "null");
      return res;
    }),
  };
  const transfers: TransferBuilder = {
    build: async (from, items) =>
      chunkTransfers(from, items).map((chunk) => ({ kind: "transfer", payer: from, signers: [from], cuLimit: transferCuLimit(chunk.length), payload: { instructions: transferInstructions(from, chunk) } })),
    feeOf: (tx, owner) => sender.feeOf(tx, owner),
    rentExemptMin: async () => (rentMin ??= BigInt(await pool.run((c) => c.getMinimumBalanceForRentExemption(0)))),
  };
  return {
    transfers,
    launchAlt,
    kind: "rpc",
    adapter,
    sender,
    reader: rpcReader(pool, opts.profile, grpc),
    status: () => pool.status(),
    grpcStatus: () =>
      grpc?.status() ??
      (grpcInitError
        ? { configured: true, connected: false, host: null, latencyMs: null, streams: 0, watchedMints: 0, watchedSigs: 0, lastEventAt: null, error: grpcInitError }
        : null),
    stop: () => {
      grpc?.stop();
      pool.stop();
    },
    reconcile: (key) => sender.reconcile(key),
  };
}
