import { z } from "zod";
import { SlippagePct } from "./slippage";
export {
  DEFAULT_SLIPPAGE_PCT,
  SLIPPAGE_STEP,
  SlippagePct,
  SLIPPAGE_RANGE,
  isValidSlippageStep,
  floorSlippageTenth,
  PLAIN_DECIMAL_RE,
  parsePlainDecimal,
  solToLamportsExact,
} from "./slippage";

export const PROFILES = ["test", "mainnet"] as const;
export type Profile = (typeof PROFILES)[number];

export const API_PORT = 4318;
export const WEB_PORT = 4317;

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Dirección pública de Solana. Cada 1 inicial representa un byte cero en base58. */
export function isSolanaAddress(value: string): boolean {
  if (value.length < 32 || value.length > 44) return false;
  let n = 0n;
  let zeros = 0;
  for (const char of value) {
    const digit = BASE58.indexOf(char);
    if (digit < 0) return false;
    if (!digit && !n) zeros++;
    n = n * 58n + BigInt(digit);
  }
  const bytes = n === 0n ? 0 : Math.ceil(n.toString(16).length / 2);
  return zeros + bytes === 32;
}

/** Solo en local. Con NOX_PUBLIC_ORIGIN el navegador debe usar ese origen exacto. */
export const ALLOWED_HOSTS = [`127.0.0.1:${WEB_PORT}`, `localhost:${WEB_PORT}`, `127.0.0.1:${API_PORT}`, `localhost:${API_PORT}`];
export const ALLOWED_ORIGINS = [`http://127.0.0.1:${WEB_PORT}`, `http://localhost:${WEB_PORT}`];

/** Origen público del despliegue (Railway), o null en local. Solo esquema + host + puerto, sin ruta. */
export function publicOrigin(raw = process.env.NOX_PUBLIC_ORIGIN, profile = process.env.NEBULA_PROFILE): URL | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && !(profile === "test" && u.protocol === "http:")) return null;
    if (u.username || u.password || u.pathname !== "/" || u.search || u.hash || u.hostname === "healthcheck.railway.app") return null;
    return u;
  } catch {
    return null;
  }
}
export function allowedHosts(pub = publicOrigin()) {
  // Next sustituye Host por el destino de la reescritura, también en el healthcheck.
  const internal = `127.0.0.1:${process.env.NEBULA_API_PORT ?? API_PORT}`;
  if (pub) return [internal, pub.host];
  return ALLOWED_HOSTS.includes(internal) ? ALLOWED_HOSTS : [...ALLOWED_HOSTS, internal];
}
export const allowedOrigins = (pub = publicOrigin()) => (pub ? [pub.origin] : ALLOWED_ORIGINS);

/** Cookie de sesión (HttpOnly). Sustituye al token en `<meta>` de la versión local. */
export const SESSION_COOKIE = "nox_session";

export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 256;

// ── Cuentas y sesión ───────────────────────────────
export const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
export const Username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(USERNAME_RE, "Usuario: 3 a 32 caracteres, minúsculas, dígitos, punto, guion o guion bajo");
export const UserRole = z.enum(["admin", "user"]);
export type UserRole = z.infer<typeof UserRole>;

export const SessionUser = z.object({
  id: z.string(),
  username: z.string(),
  role: UserRole,
  mustChangePassword: z.boolean(),
  /** El admin restableció la contraseña: se avisa al usuario una vez, al entrar. */
  passwordResetByAdmin: z.boolean(),
});
export type SessionUser = z.infer<typeof SessionUser>;

export const PausedItem = z.object({ id: z.string(), kind: z.string(), label: z.string() });
export type PausedItem = z.infer<typeof PausedItem>;

export const SessionStatus = z.object({
  profile: z.enum(PROFILES),
  user: SessionUser,
  /** Lo que quedó en pausa al reiniciar el servidor; cada cosa se reanuda solo si el usuario lo confirma. */
  paused: z.array(PausedItem),
});
export type SessionStatus = z.infer<typeof SessionStatus>;

export const LoginBody = z.object({ username: z.string().trim().toLowerCase().min(1).max(64), password: z.string().min(1).max(MAX_PASSWORD) });
export const ChangeOwnPasswordBody = z.object({ currentPassword: z.string().min(1).max(MAX_PASSWORD), newPassword: z.string().min(MIN_PASSWORD).max(MAX_PASSWORD) });

// ── Panel de administrador (bloque 4) ─────────────────
export const CreateUserBody = z.object({ username: Username, role: UserRole.default("user") });
export const SetRoleBody = z.object({ role: UserRole });

/** Una cuenta en el panel: sin direcciones ni saldos, solo recuentos. */
export type AdminUser = {
  id: string;
  username: string;
  role: UserRole;
  disabled: boolean;
  mustChangePassword: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  /** Sesiones abiertas (sin caducar). */
  sessions: number;
  wallets: number;
  launches: number;
  orders: number;
  automations: number;
  /** Lo que tiene en marcha ahora: lanzamientos en curso, órdenes y automatizaciones activas. */
  running: number;
};

/** Contraseña temporal: se devuelve una sola vez (en `password`, que el log redacta). */
export type TempPasswordResult = { user: AdminUser; password: string };

export type AdminSystem = {
  load: { launchesRunning: number; launchesScheduled: number; ordersRunning: number; automationsRunning: number; vanityRunning: number; liveIndexers: number; sessions: number };
  limits: { launchesPerUser: number; manualOrdersPerUser: number; vanityPerUser: number; vanityTotal: number };
  grpc?: { configured: boolean; connected: boolean; host: string | null; latencyMs: number | null; streams: number; watchedMints: number; error: string | null };
};

export type AuditEntry = { id: number; at: number; kind: string; detail: string; actor: string | null };

// ── Wallets ───────────────────────────────────────
export const ROLE_RE = /^[a-z0-9_]{1,32}$/;
export const Role = z.string().regex(ROLE_RE, "Rol: minúsculas, dígitos y _, hasta 32 caracteres");
export const BUILTIN_ROLES = ["dev", "holder", "trading"] as const;

export const WalletDto = z.object({
  id: z.string(),
  label: z.string(),
  address: z.string(),
  kind: z.enum(["wallet", "funder"]),
  role: z.string().nullable(),
  archived: z.boolean(),
  isDefaultFunder: z.boolean(),
  folderIds: z.array(z.string()),
  createdAt: z.number(),
});
export type WalletDto = z.infer<typeof WalletDto>;

export const FolderDto = z.object({ id: z.string(), name: z.string(), createdAt: z.number() });
export type FolderDto = z.infer<typeof FolderDto>;

export const CreateWalletsBody = z.object({
  count: z.number().int().min(1).max(100),
  role: Role.nullable().optional(),
  folderId: z.string().nullable().optional(),
  labelPrefix: z.string().max(24).optional(),
  kind: z.enum(["wallet", "funder"]).default("wallet"),
});
export const ImportWalletsBody = z.object({
  text: z.string().max(200_000),
  role: Role.nullable().optional(),
  folderId: z.string().nullable().optional(),
  kind: z.enum(["wallet", "funder"]).default("wallet"),
});
export const ImportRow = z.object({ line: z.number(), status: z.enum(["imported", "duplicate", "invalid"]), address: z.string().optional(), reason: z.string().optional() });
export type ImportRow = z.infer<typeof ImportRow>;

export const PatchWalletsBody = z.object({
  ids: z.array(z.string()).min(1).max(1000),
  role: Role.nullable().optional(),
  archived: z.boolean().optional(),
  label: z.string().trim().min(1).max(40).optional(),
});
export const ExportBody = z.object({ ids: z.array(z.string()).min(1).max(1000) });
export const FolderBody = z.object({ name: z.string().trim().min(1).max(40) });
export const FolderMembersBody = z.object({ walletIds: z.array(z.string()).min(1).max(1000), op: z.enum(["add", "remove"]) });

// ── Ajustes (REQ-SET-001/002) ─────────────────────
/** Tope de la propina del bundle de lanzamiento (SOL). */
export const JITO_MAX_BUNDLE_TIP_SOL = 0.1;
/** Todos los ajustes (los globales del admin y las preferencias de cada cuenta). */
export const SettingsFields = z.object({
  rpcPrimaryHttp: z.string(),
  rpcPrimaryWs: z.string(),
  rpcBackupHttp: z.string(),
  rpcBackupWs: z.string(),
  /** Yellowstone gRPC (streaming de transacciones Geyser, p. ej. Shyft Build: https://grpc.ny.shyft.to). Vacío = apagado. */
  grpcEndpoint: z.string(),
  /**
   * F2 · bloque 5: Jito como vía de envío opcional. Con `jitoEnabled`, cada compra, venta y creación lleva una
   * propina (`jitoTipSol`) a una cuenta oficial de Jito y sale también por el Block Engine (`jitoEndpoint`).
   */
  jitoEnabled: z.boolean(),
  jitoEndpoint: z.string(),
  jitoTipSol: z.number().min(0).max(1),
  /**
   * Propina SOLO del bundle de lanzamiento (va en su última transacción). 0 = la misma que `jitoTipSol`.
   * Aparte porque un bundle de creación compite con otros lanzamientos de Pump.fun; subirla no encarece compras ni ventas.
   */
  jitoBundleTipSol: z.number().min(0).max(JITO_MAX_BUNDLE_TIP_SOL),
  slippageBuyPct: SlippagePct,
  slippageSellPct: SlippagePct,
  priorityFeeSol: z.number().min(0).max(0.1),
  /**
   * Snipe anticipado (modo Pro, sin Launch Guard): las compras del snipe salen a su hora contada desde que la
   * creación entra en un bloque, sin esperar a que esté confirmada (~0,3–0,5 s). Si ese bloque se descarta, la
   * compra falla en la cadena y se paga su fee. Apagado: nada sale antes de la confirmación.
   */
  snipeEarly: z.boolean(),
  keyboardLayout: z.enum(["qwerty", "azerty", "qwertz"]),
  theme: z.enum(["dark", "light"]),
  /** Pasarela pública con la que se forman las URI de metadatos (Pinata solo sube). */
  ipfsGateway: z.string().max(200),
  /** Límites del proveedor de RPC (0 = sin límite). Helius Free: 10 peticiones/s y 1 envío/s; Developer: 50 y 5. */
  rpcMaxRps: z.number().int().min(0).max(1000),
  rpcSendPerSec: z.number().min(0).max(100),
  /** Secretos: el GET solo devuelve si están configurados, nunca el valor. */
  ipfsKeySet: z.boolean(),
  rpcKeySet: z.boolean(),
  rpcBackupKeySet: z.boolean(),
  grpcTokenSet: z.boolean(),
});
export type SettingsFields = z.infer<typeof SettingsFields>;
/**
 * Lo que devuelve GET /settings. Multiusuario: el admin recibe todo; una cuenta normal, sus preferencias más
 * `jitoEnabled` y `snipeEarly`, nunca las URL del RPC, los límites, la pasarela ni si hay claves guardadas.
 */
export const SettingsDto = SettingsFields.partial({
  rpcPrimaryHttp: true, rpcPrimaryWs: true, rpcBackupHttp: true, rpcBackupWs: true, grpcEndpoint: true, jitoEndpoint: true, ipfsGateway: true,
  rpcMaxRps: true, rpcSendPerSec: true, ipfsKeySet: true, rpcKeySet: true, rpcBackupKeySet: true, grpcTokenSet: true,
});
export type SettingsDto = z.infer<typeof SettingsDto>;
const rpcUrl = (ws: boolean) =>
  z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === "" || (ws ? /^wss?:\/\/\S+$/ : /^https?:\/\/\S+$/).test(v), ws ? "URL ws:// o wss:// completa" : "URL http:// o https:// completa");
export const PutSettingsBody = SettingsFields.omit({ ipfsKeySet: true, rpcKeySet: true, rpcBackupKeySet: true, grpcTokenSet: true })
  .partial()
  .extend({
    rpcPrimaryHttp: rpcUrl(false).optional(),
    rpcPrimaryWs: rpcUrl(true).optional(),
    rpcBackupHttp: rpcUrl(false).optional(),
    rpcBackupWs: rpcUrl(true).optional(),
    grpcEndpoint: rpcUrl(false).optional(),
    ipfsGateway: z
      .string()
      .trim()
      .max(200)
      .refine((v) => /^https:\/\/[^\s]+\/$/.test(v), "Pasarela: URL https:// que acabe en / (p. ej. https://ipfs.io/ipfs/)")
      .optional(),
    jitoEndpoint: z
      .string()
      .trim()
      .max(200)
      .refine((v) => v === "" || /^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(v), "Block Engine: URL https:// (p. ej. https://mainnet.block-engine.jito.wtf)")
      .optional(),
    ipfsKey: z.string().max(2000).optional(),
    rpcKey: z.string().max(500).optional(),
    rpcBackupKey: z.string().max(500).optional(),
    grpcToken: z.string().max(500).optional(),
    /** Origen gRPC que veía la pestaña antes de guardar: evita aplicar un token rotado sobre otro origen cambiado en otra pestaña (409). */
    grpcExpectedOrigin: z.string().max(500).optional(),
  });

/** Jito: Block Engine global por defecto y propina mínima que acepta (1.000 lamports, docs.jito.wtf). */
export const JITO_DEFAULT_ENDPOINT = "https://mainnet.block-engine.jito.wtf";
export const JITO_MIN_TIP_SOL = 0.000001;

/** Presets de límites del proveedor de RPC. Helius (helius.dev/docs/billing/rate-limits, 2026-11-07): Free 10 req/s y 1 envío/s; Developer 50 req/s y 5 envíos/s. Se deja margen en las peticiones. */
export const RPC_PRESETS = {
  heliusFree: { label: "Helius Free", rpcMaxRps: 8, rpcSendPerSec: 1 },
  heliusDeveloper: { label: "Helius Developer", rpcMaxRps: 40, rpcSendPerSec: 5 },
} as const;

/** Marcador de la clave del RPC dentro de la URL: la clave real vive cifrada en la bóveda. */
export const RPC_KEY_PLACEHOLDER = "{key}";

export const ActivityDto = z.object({ id: z.number(), at: z.number(), kind: z.string(), detail: z.string() });
export type ActivityDto = z.infer<typeof ActivityDto>;
export * from "./automations";
