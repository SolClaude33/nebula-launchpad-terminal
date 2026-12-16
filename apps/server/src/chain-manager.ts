// Crea (y recrea al cambiar los ajustes) la conexión a la cadena según el perfil y el RPC configurado.
import { JITO_DEFAULT_ENDPOINT, RPC_KEY_PLACEHOLDER, type Profile } from "@nebula/shared";
import type { DB } from "./db";
import { readSecret, resolveRpcUrl, scrub, settingsFor, storedSettings } from "./settings";
import type { Vault } from "./signer";
import { ChainConfigError, createChain, type Chain } from "./chain";
import { isLoopback, type Endpoint } from "./chain/rpc";
import { JITO_MIN_TIP_LAMPORTS, bundleTipFor, tipFor, type JitoConfig } from "./chain/jito";
import { normalizeGrpcEndpoint, sameOrigin, testGrpcConnection, type GrpcClientFactory, type GrpcStatus, type GrpcTestResult } from "./chain/grpc";
import type { PreparedTx } from "./chain/types";
import { solToLamports } from "./chain/types";

/**
 * Un WebSocket local con un HTTP remoto es el valor por defecto que quedó al cambiar solo la URL HTTP (p. ej. a
 * Shyft en el servidor): ese WS nunca conecta y el Live se queda en el sondeo de 2 s. Se descarta y web3.js deriva el
 * `wss://` del HTTP (mismo host y la misma consulta, con su clave).
 */
export function wsFor(ep: Endpoint): Endpoint {
  return ep.ws && isLoopback(ep.ws) && !isLoopback(ep.http) ? { http: ep.http } : ep;
}

const GRPC_OFF: GrpcStatus = { configured: false, connected: false, host: null, latencyMs: null, streams: 0, watchedMints: 0, watchedSigs: 0, lastEventAt: null, error: null };

export type ChainState = { mode: "rpc" | "mock" | "off"; healthy: boolean; host: string | null; latencyMs: number | null; usingBackup: boolean; error: string | null; grpc: GrpcStatus };

export class ChainManager {
  private chain: Chain | null = null;
  private error: string | null = null;

  constructor(
    private opts: { profile: Profile; mode: "rpc" | "mock"; db: () => DB; vault: Vault; log: (msg: string) => void; fetch?: typeof fetch; grpcClientFactory?: GrpcClientFactory },
  ) {}

  /** Endpoints con la clave del RPC ya sustituida; si una URL necesita su clave y la bóveda está cerrada, error claro. */
  private endpoints(): Endpoint[] {
    const db = this.opts.db();
    const s = storedSettings(db);
    const key = readSecret(db, this.opts.vault, "rpcKey");
    const backupKey = readSecret(db, this.opts.vault, "rpcBackupKey");
    const res = (u: string, k: string | null, label: string) => {
      const r = resolveRpcUrl(u, k);
      if (r === null) throw new ChainConfigError(this.opts.vault.isUnlocked() ? `Falta la clave del RPC ${label}. Añádela en Ajustes.` : "Desbloquea la bóveda para conectar el RPC (su clave va cifrada).");
      return r;
    };
    const eps: Endpoint[] = [{ http: res(s.rpcPrimaryHttp, key, "principal"), ws: s.rpcPrimaryWs ? res(s.rpcPrimaryWs, key, "principal") : undefined }];
    if (s.rpcBackupHttp) eps.push({ http: res(s.rpcBackupHttp, backupKey, "de respaldo"), ws: s.rpcBackupWs ? res(s.rpcBackupWs, backupKey, "de respaldo") : undefined });
    return eps.map(wsFor);
  }

  /** ¿Alguna URL usa {key}? Entonces al bloquear se desconecta (la clave no se queda en memoria). */
  usesKey() {
    const s = storedSettings(this.opts.db());
    return [s.rpcPrimaryHttp, s.rpcPrimaryWs, s.rpcBackupHttp, s.rpcBackupWs].some((u) => u.includes(RPC_KEY_PLACEHOLDER));
  }

  /** Priority fee de la cuenta `owner` (sus Ajustes) en microlamports por CU, con un límite de 400k CU. */
  priority(owner?: string | null) {
    const sol = settingsFor(this.opts.db(), owner).priorityFeeSol ?? 0.0001;
    return Math.max(1, Math.round((sol * 1e9 * 1e6) / 400_000));
  }

  /**
   * F2 · bloque 5: configuración de Jito leída de Ajustes en cada envío y en cada vista previa (sin reconectar).
   * En el perfil `test` y con el mock, el envío al Block Engine se simula: la propina va en la tx, pero nunca se
   * llama a Jito (no existe en Surfpool y una tx del fork jamás debe salir hacia mainnet).
   */
  jito(owner?: string | null): JitoConfig {
    // Jito activado y su endpoint son globales (admin); la propina es de cada cuenta
    const s = settingsFor(this.opts.db(), owner);
    const tipLamports = solToLamports(s.jitoTipSol ?? 0);
    return {
      enabled: !!s.jitoEnabled && tipLamports >= JITO_MIN_TIP_LAMPORTS,
      tipLamports,
      endpoint: s.jitoEndpoint || JITO_DEFAULT_ENDPOINT,
      simulated: this.opts.profile === "test" || this.opts.mode === "mock",
      bundleTipLamports: solToLamports(s.jitoBundleTipSol ?? 0),
    };
  }

  /** Propina de Jito de una operación (0 si no lleva): la misma que pone el sender. */
  tipFor(kind: PreparedTx["kind"], owner?: string | null) {
    return tipFor(kind, this.jito(owner));
  }

  /** Propina del bundle de lanzamiento (0 si Jito está apagado): la misma que pone `sender.sendBundle`. */
  bundleTip(owner?: string | null) {
    return bundleTipFor(this.jito(owner));
  }

  private grpcConfig() {
    const db = this.opts.db();
    const s = storedSettings(db);
    const endpoint = s.grpcEndpoint?.trim() || "";
    if (!endpoint) return null;
    const token = readSecret(db, this.opts.vault, "grpcToken");
    return { endpoint, token, clientFactory: this.opts.grpcClientFactory };
  }

  /** Prueba de conexión a Yellowstone gRPC desde Ajustes (solo admin). Nunca reutiliza el token guardado para otro origen ni pisa un token nuevo de la query. */
  testGrpc(opts: { endpoint?: string; token?: string }): Promise<GrpcTestResult> {
    const db = this.opts.db();
    const s = storedSettings(db);
    const savedEndpoint = s.grpcEndpoint?.trim() || "";
    const endpoint = (opts.endpoint ?? savedEndpoint).trim();
    let queryToken: string | null = null;
    if (opts.endpoint) {
      try {
        queryToken = normalizeGrpcEndpoint(opts.endpoint, this.opts.profile).token;
      } catch {}
    }
    const hasExplicitToken = opts.token !== undefined && opts.token.trim() !== "";
    const reuseSaved = !hasExplicitToken && !queryToken && (!opts.endpoint || sameOrigin(endpoint, savedEndpoint));
    const token = hasExplicitToken ? opts.token!.trim() : queryToken ? null : reuseSaved ? readSecret(db, this.opts.vault, "grpcToken") : null;
    return testGrpcConnection({ endpoint, token, profile: this.opts.profile, clientFactory: this.opts.grpcClientFactory });
  }

  /** (Re)conecta. Si la configuración no es válida para el perfil, la cadena queda desactivada con el motivo. */
  reload() {
    this.chain?.stop();
    this.chain = null;
    this.error = null;
    try {
      this.chain = createChain({
        profile: this.opts.profile,
        mode: this.opts.mode,
        endpoints: this.endpoints(),
        grpc: this.grpcConfig(),
        db: this.opts.db,
        sign: (o, a, m) => this.opts.vault.signMessage(o, a, m),
        priorityMicroLamports: (owner) => this.priority(owner),
        limits: { rps: storedSettings(this.opts.db()).rpcMaxRps, sendRps: storedSettings(this.opts.db()).rpcSendPerSec },
        jito: (owner) => this.jito(owner),
        fetch: this.opts.fetch,
      });
      // NFR-TX-005: conciliar lo que quedó en SENT de una ejecución anterior
      this.chain.reconcile().then(
        (n) => n && this.opts.log(`Conciliación: ${n} envíos actualizados`),
        () => {},
      );
    } catch (e) {
      this.error = scrub(e instanceof ChainConfigError ? e.message : `No se pudo conectar al RPC: ${(e as Error).message}`);
    }
  }

  get(): Chain {
    if (!this.chain) throw Object.assign(new Error(this.error ?? "La cadena no está conectada."), { statusCode: 409 });
    return this.chain;
  }

  state(): ChainState {
    if (!this.chain) return { mode: "off", healthy: false, host: null, latencyMs: null, usingBackup: false, error: this.error, grpc: GRPC_OFF };
    const s = this.chain.status();
    const grpc = this.chain.grpcStatus() ?? GRPC_OFF;
    // el host puede llevar la clave (credencial en el subdominio): siempre pasa por la redacción
    return { mode: this.chain.kind, healthy: s.healthy, host: s.host ? scrub(s.host) : null, latencyMs: s.latencyMs, usingBackup: s.usingBackup, error: null, grpc };
  }

  stop() {
    this.chain?.stop();
  }
}
