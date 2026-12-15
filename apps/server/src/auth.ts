// Cuentas y sesiones (docs/MULTIUSUARIO.md, bloque 1).
// - Solo por invitación: las cuentas las crea el admin; no hay registro público.
// - Contraseñas con Argon2id (crypto_pwhash_str de libsodium). Nunca se guardan ni se registran en claro.
// - Sesión: token aleatorio de 32 bytes en una cookie HttpOnly; en la base solo su SHA-256.
// - Retardo creciente por usuario y por IP, comprobado ANTES de calcular Argon2 (no se puede saturar la CPU).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import sodium from "libsodium-wrappers-sumo";
import { MIN_PASSWORD, USERNAME_RE, type SessionUser, type UserRole } from "@nebula/shared";
import type { DB } from "./db";
import { audit } from "./db";
import { sodiumReady } from "./signer";

export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** La caducidad deslizante se renueva como mucho una vez por minuto (no se escribe en cada petición). */
const SLIDE_EVERY_MS = 60_000;
const BACKOFF_SEC = [0, 1, 2, 4, 8, 16, 30, 60];
const IP_FREE_FAILS = 10;

export class AuthError extends Error {
  constructor(
    public code: "BAD_CREDENTIALS" | "RETRY_LATER" | "BAD_PASSWORD" | "WEAK_PASSWORD" | "USERNAME_TAKEN" | "BAD_USERNAME" | "NOT_FOUND",
    message: string,
    public retryInSec = 0,
  ) {
    super(message);
  }
}

type UserRow = { id: string; username: string; pw_hash: string; role: UserRole; disabled: number; must_change_password: number; password_reset_by_admin: number };

const toUser = (r: UserRow): SessionUser => ({ id: r.id, username: r.username, role: r.role, mustChangePassword: r.must_change_password === 1, passwordResetByAdmin: r.password_reset_by_admin === 1 });
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export type AuthOpts = {
  /** "fast" solo en el perfil de pruebas: Argon2id con el coste mínimo para que los tests no tarden minutos. */
  cost?: "normal" | "fast";
  clock?: () => number;
};

/** Solo el admin: 403 para cualquier otra cuenta. */
export function requireAdmin(user: SessionUser | null) {
  if (user?.role !== "admin") throw Object.assign(new Error("Solo el administrador puede hacer esto."), { statusCode: 403 });
}

export class Auth {
  private dummyHash: string | null = null;
  private now: () => number;

  constructor(
    private getDb: () => DB,
    private opts: AuthOpts = {},
  ) {
    this.now = opts.clock ?? Date.now;
  }

  private get db() {
    return this.getDb();
  }

  private cost() {
    return this.opts.cost === "fast"
      ? { ops: sodium.crypto_pwhash_OPSLIMIT_MIN, mem: sodium.crypto_pwhash_MEMLIMIT_MIN }
      : { ops: 3, mem: 64 * 1024 * 1024 };
  }

  async hashPassword(password: string) {
    await sodiumReady();
    const c = this.cost();
    return sodium.crypto_pwhash_str(password, c.ops, c.mem);
  }

  private async verifyHash(hash: string, password: string) {
    await sodiumReady();
    try {
      return sodium.crypto_pwhash_str_verify(hash, password);
    } catch {
      return false;
    }
  }

  hasUsers() {
    return !!this.db.prepare("SELECT 1 FROM app_user LIMIT 1").get();
  }

  async createUser(input: { username: string; password: string; role: UserRole; mustChangePassword: boolean }, actorId: string | null): Promise<SessionUser> {
    const username = input.username.trim().toLowerCase();
    if (!USERNAME_RE.test(username)) throw new AuthError("BAD_USERNAME", "Usuario: 3 a 32 caracteres, minúsculas, dígitos, punto, guion o guion bajo.");
    if (input.password.length < MIN_PASSWORD) throw new AuthError("WEAK_PASSWORD", `La contraseña necesita al menos ${MIN_PASSWORD} caracteres.`);
    const hash = await this.hashPassword(input.password);
    const id = randomUUID();
    const now = this.now();
    try {
      this.db
        .prepare("INSERT INTO app_user(id, username, pw_hash, role, must_change_password, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)")
        .run(id, username, hash, input.role, input.mustChangePassword ? 1 : 0, now, now);
    } catch (e) {
      if (String((e as Error).message).includes("UNIQUE")) throw new AuthError("USERNAME_TAKEN", "Ese usuario ya existe.");
      throw e;
    }
    audit(this.db, actorId, "user.create", `Cuenta ${username} (${input.role})`);
    return this.user(id)!;
  }

  /**
   * Alta inicial: si no hay ninguna cuenta, crea el admin. Atómica (dentro de una transacción con la comprobación),
   * así que dos arranques a la vez no crean dos admins. Devuelve si la creó.
   */
  async bootstrapAdmin(username: string, password: string, mustChangePassword: boolean) {
    if (this.hasUsers()) return false;
    const hash = await this.hashPassword(password);
    const name = username.trim().toLowerCase();
    if (!USERNAME_RE.test(name)) throw new AuthError("BAD_USERNAME", "NOX_ADMIN_USERNAME no es un usuario válido.");
    if (password.length < MIN_PASSWORD) throw new AuthError("WEAK_PASSWORD", `NOX_ADMIN_PASSWORD necesita al menos ${MIN_PASSWORD} caracteres.`);
    const now = this.now();
    const created = this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM app_user LIMIT 1").get()) return false;
      this.db
        .prepare("INSERT INTO app_user(id, username, pw_hash, role, must_change_password, created_at, updated_at) VALUES(?, ?, ?, 'admin', ?, ?, ?)")
        .run(randomUUID(), name, hash, mustChangePassword ? 1 : 0, now, now);
      return true;
    })();
    if (created) audit(this.db, null, "user.bootstrap", `Admin inicial ${name}`);
    return created;
  }

  user(id: string): SessionUser | null {
    const r = this.db.prepare("SELECT * FROM app_user WHERE id = ?").get(id) as UserRow | undefined;
    return r ? toUser(r) : null;
  }

  // ── Retardo de login ───────────────────────────────
  private retryIn(key: string) {
    const r = this.db.prepare("SELECT next_at FROM auth_throttle WHERE key = ?").get(key) as { next_at: number } | undefined;
    return r ? Math.max(0, Math.ceil((r.next_at - this.now()) / 1000)) : 0;
  }
  /**
   * Por usuario el retardo empieza en el primer fallo. Por IP se toleran IP_FREE_FAILS fallos (varias personas
   * pueden compartir IP) y después crece igual: frena a quien prueba muchos usuarios desde la misma IP.
   */
  private fail(key: string) {
    const r = this.db.prepare("SELECT fails FROM auth_throttle WHERE key = ?").get(key) as { fails: number } | undefined;
    const fails = (r?.fails ?? 0) + 1;
    const step = key.startsWith("ip:") ? fails - IP_FREE_FAILS : fails;
    const wait = step <= 0 ? 0 : BACKOFF_SEC[Math.min(step, BACKOFF_SEC.length - 1)];
    this.db
      .prepare("INSERT INTO auth_throttle(key, fails, next_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, next_at = excluded.next_at")
      .run(key, fails, this.now() + wait * 1000);
    return wait;
  }
  private clear(key: string) {
    this.db.prepare("DELETE FROM auth_throttle WHERE key = ?").run(key);
  }

  /**
   * Login. El mensaje de error es el mismo exista o no el usuario, y con un usuario inexistente o desactivado
   * también se calcula un Argon2 (contra un hash de relleno) para no delatarlo por el tiempo.
   */
  async login(usernameRaw: string, password: string, meta: { ip: string; userAgent: string }) {
    const username = usernameRaw.trim().toLowerCase();
    const keys = [`u:${username}`, `ip:${meta.ip}`];
    const wait = Math.max(...keys.map((k) => this.retryIn(k)));
    if (wait > 0) throw new AuthError("RETRY_LATER", `Demasiados intentos. Espera ${wait} s.`, wait);
    const row = this.db.prepare("SELECT * FROM app_user WHERE username = ?").get(username) as UserRow | undefined;
    this.dummyHash ??= await this.hashPassword(randomBytes(16).toString("hex"));
    const ok = await this.verifyHash(row?.pw_hash ?? this.dummyHash, password);
    if (!row || !ok || row.disabled) {
      const next = Math.max(...keys.map((k) => this.fail(k)));
      audit(this.db, row?.id ?? null, "auth.fail", `Login fallido para ${username.slice(0, 32)}`);
      throw new AuthError("BAD_CREDENTIALS", "Usuario o contraseña incorrectos.", next);
    }
    for (const k of keys) this.clear(k);
    this.db.prepare("UPDATE app_user SET last_login_at = ? WHERE id = ?").run(this.now(), row.id);
    audit(this.db, row.id, "auth.login", `Login de ${row.username}`);
    return { token: this.issueSession(row.id, meta), user: toUser(row) };
  }

  private issueSession(userId: string, meta: { ip: string; userAgent: string }) {
    const token = randomBytes(32).toString("base64url");
    const now = this.now();
    this.db
      .prepare("INSERT INTO app_session(id_hash, user_id, created_at, last_used_at, expires_at, ip, user_agent) VALUES(?, ?, ?, ?, ?, ?, ?)")
      .run(sha256(token), userId, now, now, now + SESSION_TTL_MS, meta.ip.slice(0, 64), meta.userAgent.slice(0, 200));
    return token;
  }

  /** Sesión válida (no caducada y de una cuenta activa) o null. Renueva la caducidad como mucho una vez por minuto. */
  session(token: string | undefined): { user: SessionUser; idHash: string } | null {
    if (!token || token.length > 128) return null;
    const idHash = sha256(token);
    const r = this.db
      .prepare("SELECT s.last_used_at, s.expires_at, u.* FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE s.id_hash = ?")
      .get(idHash) as (UserRow & { last_used_at: number; expires_at: number }) | undefined;
    const now = this.now();
    if (!r || r.expires_at <= now || r.disabled) return null;
    if (now - r.last_used_at > SLIDE_EVERY_MS) this.db.prepare("UPDATE app_session SET last_used_at = ?, expires_at = ? WHERE id_hash = ?").run(now, now + SESSION_TTL_MS, idHash);
    return { user: toUser(r), idHash };
  }

  logout(idHash: string) {
    this.db.prepare("DELETE FROM app_session WHERE id_hash = ?").run(idHash);
  }

  revokeAll(userId: string) {
    this.db.prepare("DELETE FROM app_session WHERE user_id = ?").run(userId);
  }

  /**
   * Cambiar la propia contraseña: pide la actual (con el mismo retardo que el login), cierra TODAS las sesiones
   * de la cuenta y abre una nueva (rotación). Quita el «cambio obligatorio» y el aviso de restablecimiento.
   */
  async changeOwnPassword(userId: string, current: string, next: string, meta: { ip: string; userAgent: string }) {
    const key = `pw:${userId}`;
    const wait = this.retryIn(key);
    if (wait > 0) throw new AuthError("RETRY_LATER", `Demasiados intentos. Espera ${wait} s.`, wait);
    const row = this.db.prepare("SELECT * FROM app_user WHERE id = ?").get(userId) as UserRow | undefined;
    if (!row) throw new AuthError("NOT_FOUND", "La cuenta no existe.");
    if (!(await this.verifyHash(row.pw_hash, current))) {
      const w = this.fail(key);
      throw new AuthError("BAD_PASSWORD", "La contraseña actual no es correcta.", w);
    }
    this.clear(key);
    if (next.length < MIN_PASSWORD) throw new AuthError("WEAK_PASSWORD", `La contraseña necesita al menos ${MIN_PASSWORD} caracteres.`);
    if (next === current) throw new AuthError("WEAK_PASSWORD", "La nueva contraseña tiene que ser distinta de la actual.");
    const hash = await this.hashPassword(next);
    const token = this.db.transaction(() => {
      this.db.prepare("UPDATE app_user SET pw_hash = ?, must_change_password = 0, password_reset_by_admin = 0, updated_at = ? WHERE id = ?").run(hash, this.now(), userId);
      this.revokeAll(userId);
      return this.issueSession(userId, meta);
    })();
    audit(this.db, userId, "user.password", `Contraseña cambiada por ${row.username}`);
    return { token, user: this.user(userId)! };
  }
}
