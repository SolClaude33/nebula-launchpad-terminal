import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import { ZodError } from "zod";
import { allowedHosts, allowedOrigins, publicOrigin, SESSION_COOKIE, type Profile, type SessionUser } from "@nebula/shared";
import { assignOrphans, openDb, type DB } from "./db";
import { Vault, VaultError, sodiumReady } from "./signer";
import { pauseRunningTasks } from "./tasks";
import { bumpGeneration } from "./active";
import { authRoutes, setSessionCookie } from "./routes/auth";
import { adminRoutes } from "./routes/admin";
import { Auth, AuthError } from "./auth";
import { walletRoutes } from "./routes/wallets";
import { settingsRoutes } from "./routes/settings";
import { chainRoutes } from "./routes/chain";
import type { GrpcClientFactory } from "./chain/grpc";
import { ChainManager } from "./chain-manager";
import { isNetworkError } from "./chain/rpc";
import { Operations } from "./operations";
import { operationRoutes } from "./routes/operations";
import { Launches } from "./launches";
import { launchRoutes } from "./routes/launches";
import { metadataStoreFor, type PinataEndpoints } from "./ipfs";
import { scrub } from "./settings";
import { Live } from "./live";
import { Trading } from "./trading";
import { Rewards } from "./rewards";
import { Reclaim } from "./reclaim";
import { Vanity } from "./vanity";
import { liveRoutes } from "./routes/live";
import { Automations } from "./automations";
import { automationRoutes } from "./routes/automations";
import { Pnl } from "./pnl";
import { Drafts } from "./drafts";
import { Presets } from "./presets";
import { Tracker } from "./tracker";
import { Profiles } from "./profile";
import { profileRoutes } from "./routes/profile";
import { FeeShares } from "./fee-share";
import { feeShareRoutes } from "./routes/fee-shares";
import { TokenOps } from "./token-ops";
import { tokenRoutes } from "./routes/tokens";
import { presetRoutes } from "./routes/presets";
import { trackerRoutes } from "./routes/tracker";
import { Cloner } from "./clone";
import { Backups } from "./backups";
import { storedSettings } from "./settings";
import { dashboardRoutes } from "./routes/dashboard";
import { ExecutionReports } from "./execution-report";

declare module "fastify" {
  interface FastifyRequest {
    /** Usuario de la sesión (null solo en las rutas públicas: login y health). */
    user: SessionUser | null;
    /** SHA-256 del token de sesión de esta petición. */
    sessionId: string | null;
  }
}

export type Ctx = {
  profile: Profile;
  dataDir: string;
  vault: Vault;
  auth: Auth;
  /** Cookie con `Secure`: cuando el origen público es https (Railway). */
  secureCookies: boolean;
  db: () => DB;
  reopenDb: () => DB;
  closeDb: () => void;
  chain: ChainManager;
  ops: Operations;
  launches: Launches;
  live: Live;
  trading: Trading;
  reports: ExecutionReports;
  rewards: Rewards;
  reclaim: Reclaim;
  vanity: Vanity;
  automations: Automations;
  pnl: Pnl;
  drafts: Drafts;
  presets: Presets;
  tracker: Tracker;
  /** Perfil de cada cuenta (nombre visible y avatar del Dashboard). */
  profiles: Profiles;
  /** Reparto de comisiones de Pump.fun (fee sharing) de los lanzamientos propios. */
  feeShares: FeeShares;
  tokenOps: TokenOps;
  cloner: Cloner;
  backups: Backups;
  /**
   * Multiusuario (bloque 3): desactivar una cuenta cierra sus sesiones, cancela su vanity, omite sus ventas
   * programadas y pausa todos sus motores (lanzamientos, programados, órdenes, operaciones, reclamos, rent y
   * automatizaciones). Lo que ya se emitió se concilia; el tx-sender y la bóveda rechazan cualquier envío nuevo.
   */
  setUserDisabled: (userId: string, disabled: boolean, actorId: string | null) => ReturnType<Auth["setDisabled"]>;
};

/** Rutas de log que nunca deben escribirse (NFR-SEC-004). */
export const REDACT_PATHS = [
  "req.headers.cookie",
  'res.headers["set-cookie"]',
  "password",
  "newPassword",
  "currentPassword",
  "*.password",
  "*.newPassword",
  "*.currentPassword",
  "secretKey",
  "*.secretKey",
  "secret",
  "*.secret",
  "keys",
  "*.keys",
  "ipfsKey",
  "rpcKey",
  "grpcToken",
  "*.ipfsKey",
  "*.rpcKey",
  "*.grpcToken",
  "x-token",
  "*.x-token",
  "body",
  "*.body",
];

export function createLogger(dataDir: string, toStdout = true) {
  const dir = join(dataDir, "logs");
  mkdirSync(dir, { recursive: true });
  // NFR-SEC-004: además de la redacción por ruta, todo lo escrito pasa por `scrub` (secretos por valor)
  const file = pino.destination({ dest: join(dir, "nebula.log"), sync: true, mkdir: true });
  const streams: pino.StreamEntry[] = [{ stream: { write: (m: string) => file.write(scrub(m)) } }];
  if (toStdout) streams.push({ stream: { write: (m: string) => process.stdout.write(scrub(m)) } });
  return pino({ level: "info", redact: { paths: REDACT_PATHS, censor: "[redactado]" } }, pino.multistream(streams));
}

export type BuildOpts = {
  profile: Profile;
  dataDir: string;
  /** NOX_MASTER_KEY (32 bytes). Sin ella no arranca: abre la bóveda antes de conectar el RPC y los motores. */
  masterKey: Buffer;
  /** NOX_PUBLIC_ORIGIN (https://… en Railway); null en local. */
  publicOrigin?: string | null;
  /** Admin inicial si la base no tiene cuentas (NOX_ADMIN_USERNAME / NOX_ADMIN_PASSWORD). */
  bootstrapAdmin?: { username: string; password: string; mustChangePassword: boolean } | null;
  logToStdout?: boolean;
  chainMode?: "rpc" | "mock";
  clock?: () => number;
  ipfs?: { pinata: PinataEndpoints; fetch?: typeof fetch };
  grpcClientFactory?: GrpcClientFactory;
};

/** Rutas sin sesión. Todo lo demás exige una cookie válida. */
const PUBLIC_ROUTES = new Set(["POST /api/auth/login", "GET /api/health"]);
/** Con la contraseña temporal sin cambiar, la API solo deja ver la sesión, cambiarla o salir. */
const MUST_CHANGE_ROUTES = new Set(["GET /api/auth/me", "POST /api/auth/password", "POST /api/auth/logout"]);

function readCookie(header: string | undefined, name: string) {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export async function buildApp(opts: BuildOpts) {
  await sodiumReady();
  const rawOrigin = opts.publicOrigin ?? process.env.NOX_PUBLIC_ORIGIN;
  const pub = publicOrigin(rawOrigin, opts.profile);
  if (rawOrigin !== undefined && !pub) throw new Error("NOX_PUBLIC_ORIGIN debe ser un origen HTTPS sin ruta (HTTP solo en test).");
  const hosts = allowedHosts(pub);
  const origins = allowedOrigins(pub);
  let db: DB | null = openDb(opts.dataDir);
  const getDb = () => {
    if (!db) throw new Error("Base de datos cerrada");
    return db;
  };
  const vault = new Vault(getDb);
  // Antes que el RPC y los motores: si la clave maestra no abre la bóveda, el servidor no arranca.
  await vault.openWithMasterKey(opts.masterKey);
  const auth = new Auth(getDb, { cost: opts.profile === "test" ? "fast" : "normal", clock: opts.clock });
  if (opts.bootstrapAdmin) await auth.bootstrapAdmin(opts.bootstrapAdmin.username, opts.bootstrapAdmin.password, opts.bootstrapAdmin.mustChangePassword);
  // Datos de antes del multiusuario (user_id vacío y claves kv sin cuenta): pasan al admin más antiguo
  assignOrphans(getDb());
  let chainManager: ChainManager | null = null;
  let tracker: Tracker | null = null;
  let profiles: Profiles | null = null;
  let feeShares: FeeShares | null = null;
  let operations: Operations | null = null;
  let launches: Launches | null = null;
  let live: Live | null = null;
  let trading: Trading | null = null;
  let reports: ExecutionReports | null = null;
  let rewards: Rewards | null = null;
  let reclaim: Reclaim | null = null;
  let vanity: Vanity | null = null;
  let automations: Automations | null = null;
  let pnl: Pnl | null = null;
  let tokenOps: TokenOps | null = null;
  let cloner: Cloner | null = null;
  const ctx: Ctx = {
    profile: opts.profile,
    dataDir: opts.dataDir,
    vault,
    auth,
    secureCookies: pub?.protocol === "https:",
    db: getDb,
    reopenDb: () => (db = openDb(opts.dataDir)),
    get chain() {
      return chainManager!;
    },
    get ops() {
      return operations!;
    },
    get launches() {
      return launches!;
    },
    get live() {
      return live!;
    },
    get trading() {
      return trading!;
    },
    get reports() {
      return reports!;
    },
    get rewards() {
      return rewards!;
    },
    get reclaim() {
      return reclaim!;
    },
    get vanity() {
      return vanity!;
    },
    get automations() {
      return automations!;
    },
    get pnl() {
      return pnl!;
    },
    drafts: new Drafts(getDb),
    presets: new Presets(getDb),
    get profiles() {
      return (profiles ??= new Profiles(getDb, opts.clock ?? Date.now));
    },
    get feeShares() {
      return feeShares!;
    },
    get tracker() {
      return (tracker ??= new Tracker(getDb, chainManager!));
    },
    get tokenOps() {
      return tokenOps!;
    },
    get cloner() {
      return cloner!;
    },
    backups: new Backups(getDb, opts.dataDir, opts.clock ?? Date.now),
    setUserDisabled: (userId, disabled, actorId) => {
      const u = auth.setDisabled(userId, disabled, actorId);
      if (disabled) {
        // lo que estuviera esperando (cupo, blockhash, comprobación previa, confirmación) ya no sigue
        bumpGeneration(userId);
        // todas las pausas, aunque alguna falle: un error en una no deja las demás sin hacer
        const steps: [string, () => unknown][] = [
          ["vanity", () => vanity?.cancelAll(userId)],
          ["ventas programadas", () => launches?.dropAllSells("La cuenta se desactivó.", userId)],
          ["programados", () => launches?.pauseScheduled("disabled", userId)],
          ["lanzamientos", () => launches?.pauseAllRunning(userId)],
          ["órdenes", () => trading?.pauseAllRunning(userId)],
          ["operaciones", () => operations?.pauseAllRunning(userId)],
          ["reclamos", () => rewards?.pauseAllRunning(userId)],
          ["rent", () => reclaim?.pauseAllRunning(userId)],
          ["automatizaciones", () => pauseRunningTasks(getDb(), "disabled", userId)],
        ];
        for (const [what, run] of steps) {
          try {
            run();
          } catch (e) {
            logger.error({ err: { message: scrub(String((e as Error)?.message ?? e)) } }, `Al desactivar una cuenta no se pudo pausar: ${what}`);
          }
        }
      }
      return u;
    },
    closeDb: () => {
      db?.close();
      db = null;
    },
  };

  // REQ-AUTO-008 / REQ-VAULT-003: al arrancar y al bloquear, lo que estaba RUNNING pasa a PAUSED.
  pauseRunningTasks(getDb(), "restart");
  vault.onLock(() => pauseRunningTasks(getDb(), "lock"));

  const logger = createLogger(opts.dataDir, opts.logToStdout ?? true);
  chainManager = new ChainManager({ profile: opts.profile, mode: opts.chainMode ?? "rpc", db: getDb, vault, log: (m) => logger.info(m), grpcClientFactory: opts.grpcClientFactory });
  chainManager.reload();
  // La clave del RPC solo se descifra con la bóveda abierta: se reconecta al abrirla y, si la usa, se suelta al bloquear
  vault.onUnlock(() => {
    if (chainManager!.usesKey() || chainManager!.state().mode === "off") {
      live?.stopAll();
      chainManager!.reload();
    }
  });
  vault.onLock(() => {
    if (chainManager!.usesKey()) {
      live?.stopAll();
      chainManager!.reload();
    }
  });
  operations = new Operations(getDb, chainManager, vault, (m) => logger.info(m));
  // Una operación que estaba en marcha cuando se cerró el proceso queda en pausa (REQ-AUTO-008)
  operations.pauseAllRunning();
  vault.onLock(() => operations?.pauseAllRunning());
  // priority fee de cada cuenta (sus Ajustes), la misma que pone el tx-sender
  const priority = (owner?: string) => chainManager!.priority(owner);
  launches = new Launches(getDb, chainManager, vault, metadataStoreFor(opts.profile, getDb, vault, opts.ipfs), opts.profile, priority, (m) => logger.info(m), opts.clock ?? Date.now);
  launches.pauseAllRunning();
  launches.recoverInterrupted();
  vault.onLock(() => launches?.pauseAllRunning());
  // REQ-LAUNCH-015 / REQ-VAULT-003: un reinicio NO pausa los programados (se lanzan a su hora si la bóveda
  // está abierta); bloquear sí, y llegar la hora con la bóveda bloqueada también
  vault.onLock((reason) => reason !== "shutdown" && launches?.pauseScheduled("lock"));
  if (!opts.clock) launches.startScheduler();
  feeShares = new FeeShares(getDb, chainManager, (m) => logger.info(m), opts.clock ?? Date.now);
  launches.attachFeeShares(feeShares);
  live = new Live(getDb, chainManager, (m) => logger.info(m));
  launches.attachTrades((mint) => live!.tradesNow(mint));
  launches.attachPrewatch(
    (mint) => live!.prewatch(mint),
    (mint) => live!.kick(mint),
  );
  trading = new Trading(getDb, chainManager, vault, live, priority, (m) => logger.info(m));
  reports = new ExecutionReports(getDb, chainManager, (m) => logger.info(m), opts.clock ?? Date.now);
  trading.attachReports(reports);
  launches.attachReports(reports);
  // Recuperación periódica de conciliaciones pendientes para todos los usuarios (sin permisos de admin ni reenvíos)
  reports.start(15_000, () => vault.isUnlocked());
  if (vault.isUnlocked()) void reports.reconcilePendingDb().catch(() => {});
  vault.onUnlock(() => void reports?.reconcilePendingDb().catch(() => {}));
  trading.pauseAllRunning();
  vault.onLock(() => trading?.pauseAllRunning());
  // Ventas programadas de un lanzamiento: usan el mismo motor de órdenes. Nada pendiente sobrevive a un reinicio
  // ni a un bloqueo (no se vende sin el operador delante).
  launches.attachSeller({ create: ({ userId, ...o }) => trading!.create(userId, o), view: (id) => trading!.show(id) }, async (mint) => (await live!.market(mint)).mcUsd);
  launches.dropAllSells("La app se reinició. Una venta programada no se ejecuta sola tras un reinicio.");
  vault.onLock(() => launches?.dropAllSells("La bóveda se bloqueó. Una venta programada no se ejecuta con la bóveda bloqueada."));
  rewards = new Rewards(getDb, chainManager, vault, priority, (m) => logger.info(m));
  rewards.pauseAllRunning();
  vault.onLock(() => rewards?.pauseAllRunning());
  reclaim = new Reclaim(getDb, chainManager, vault, (m) => logger.info(m));
  reclaim.pauseAllRunning();
  vault.onLock(() => reclaim?.pauseAllRunning());
  vanity = new Vanity(getDb, vault, chainManager, (m) => logger.info(m));
  vault.onLock(() => vanity?.cancelAll());
  // REQ-AUTO: el motor solo trabaja con la bóveda abierta; al bloquear, pauseRunningTasks deja lo RUNNING en PAUSED
  automations = new Automations(getDb, vault, trading, live, opts.clock ?? Date.now, (m) => logger.info(m));
  automations.start();
  pnl = new Pnl(getDb, chainManager, live, vault, (m) => logger.info(m), opts.clock ?? Date.now);
  pnl.start();
  tokenOps = new TokenOps(getDb, chainManager, vault, live, (m) => logger.info(m));
  cloner = new Cloner(getDb, chainManager, launches.store, () => storedSettings(getDb()).ipfsGateway, opts.ipfs?.fetch ?? fetch, undefined, join(opts.dataDir, "cache", "token-images"));
  const app = Fastify({
    loggerInstance: logger,
    bodyLimit: 1024 * 1024,
    trustProxy: false,
  });

  app.decorateRequest("user", null);
  app.decorateRequest("sessionId", null);

  // ── NFR-SEC-003: Host exacto (anti DNS rebinding), Origin exacto y sesión por cookie ─────
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const host = req.headers.host ?? "";
    if (!hosts.includes(host)) return reply.code(403).send({ code: "BAD_HOST", message: "Host no permitido" });
    const origin = req.headers.origin;
    const mutating = req.method !== "GET" && req.method !== "HEAD";
    if (origin !== undefined && !origins.includes(origin)) return reply.code(403).send({ code: "BAD_ORIGIN", message: "Origen no permitido" });
    if (mutating && origin === undefined) return reply.code(403).send({ code: "BAD_ORIGIN", message: "Falta Origin" });
    const route = `${req.method} ${req.routeOptions.url ?? ""}`;
    if (PUBLIC_ROUTES.has(route)) return;
    const s = auth.session(readCookie(req.headers.cookie, SESSION_COOKIE), req.headers["x-nox-prime"] === undefined);
    if (!s) return reply.code(401).send({ code: "BAD_SESSION", message: "Inicia sesión para continuar." });
    req.user = s.user;
    req.sessionId = s.idHash;
    // La pestaña dice con qué cuenta cree estar (x-nox-user): si otra pestaña cambió de cuenta, esta no envía nada
    // con la cookie nueva y se recarga.
    const expected = req.headers["x-nox-user"];
    if (typeof expected === "string" && expected !== s.user.id) return reply.code(409).send({ code: "SESSION_CHANGED", message: "La sesión cambió en otra pestaña." });
    // Caducidad deslizante: al renovarla en la base se renueva también la cookie (una ruta que la cambie, como
    // logout o el cambio de contraseña, la sustituye después).
    if (s.renewed) setSessionCookie(reply, readCookie(req.headers.cookie, SESSION_COOKIE)!, ctx.secureCookies);
    if (s.user.mustChangePassword && !MUST_CHANGE_ROUTES.has(route)) return reply.code(403).send({ code: "MUST_CHANGE_PASSWORD", message: "Cambia la contraseña temporal para continuar." });
  });

  // Ninguna respuesta de la API se guarda en cachés intermedias (claves, saldos, sesiones).
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("cache-control", "no-store");
    return payload;
  });

  app.get("/api/health", async () => ({ ok: true, profile: opts.profile }));

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof VaultError) {
      const status = { NOT_INITIALIZED: 409, LOCKED: 423, NO_KEY: 409, BAD_MASTER_KEY: 500, LEGACY_VAULT: 500, INCONSISTENT: 500, ACCOUNT_DISABLED: 403 }[err.code];
      return reply.code(status).send({ code: err.code, message: err.message });
    }
    if (err instanceof AuthError) {
      const status = { BAD_CREDENTIALS: 401, RETRY_LATER: 429, BAD_PASSWORD: 400, WEAK_PASSWORD: 400, USERNAME_TAKEN: 409, BAD_USERNAME: 400, NOT_FOUND: 404, NOT_ALLOWED: 409 }[err.code];
      return reply.code(status).send({ code: err.code, message: err.message, retryInSec: err.retryInSec });
    }
    if (err instanceof ZodError) return reply.code(400).send({ code: "VALIDATION", message: err.issues.map((i) => i.message).join(" · ") });
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ code: typeof (e as { code?: unknown }).code === "string" && !String((e as { code: string }).code).startsWith("FST_") ? (e as { code: string }).code : "BAD_REQUEST", message: scrub(e.message ?? "") });
    if (isNetworkError(err)) {
      // Sin RPC alcanzable (p. ej. mainnet con el RPC local por defecto): mensaje accionable en vez de «Error interno».
      req.log.warn({ err: { message: scrub(e.message ?? "") } }, "RPC inalcanzable");
      return reply.code(503).send({ code: "RPC_UNREACHABLE", message: "No hay conexión con el RPC. Revisa la URL y la clave del RPC principal en Ajustes." });
    }
    req.log.error({ err: { message: scrub(e.message ?? "") } }, "error no controlado");
    return reply.code(500).send({ code: "INTERNAL", message: "Error interno. Revisa los logs locales." });
  });

  await app.register(authRoutes(ctx), { prefix: "/api/auth" });
  await app.register(adminRoutes(ctx), { prefix: "/api" });
  await app.register(walletRoutes(ctx), { prefix: "/api" });
  await app.register(settingsRoutes(ctx), { prefix: "/api" });
  await app.register(chainRoutes(ctx), { prefix: "/api" });
  await app.register(operationRoutes(ctx), { prefix: "/api" });
  await app.register(launchRoutes(ctx), { prefix: "/api" });
  await app.register(liveRoutes(ctx), { prefix: "/api" });
  await app.register(automationRoutes(ctx), { prefix: "/api" });
  await app.register(dashboardRoutes(ctx), { prefix: "/api" });
  await app.register(tokenRoutes(ctx), { prefix: "/api" });
  await app.register(presetRoutes(ctx), { prefix: "/api" });
  await app.register(trackerRoutes(ctx), { prefix: "/api" });
  await app.register(profileRoutes(ctx), { prefix: "/api" });
  await app.register(feeShareRoutes(ctx), { prefix: "/api" });

  app.addHook("onClose", async () => {
    vault.stop();
    automations?.stop();
    pnl?.stop();
    reports?.stop();
    launches?.stopScheduler();
    live?.stopAll();
    chainManager?.stop();
    ctx.closeDb();
  });

  return { app, ctx };
}
