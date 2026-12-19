// Cuentas y sesiones (docs/MULTIUSUARIO.md, bloque 1).
// - Solo por invitación: las cuentas las crea el admin; no hay registro público.
// - Contraseñas con Argon2id (`crypto.argon2` de Node: asíncrono, corre en el pool de libuv y no frena el hilo
//   de los motores; como mucho HASH_CONCURRENCY a la vez). Nunca se guardan ni se registran en claro.
// - Sesión: token aleatorio de 32 bytes en una cookie HttpOnly; en la base solo su SHA-256.
// - Retardo creciente por usuario y por IP, comprobado ANTES de calcular Argon2 (no se puede saturar la CPU).
import { argon2, createHash, randomBytes, randomUUID, timingSafeEqual, type Argon2Parameters } from "node:crypto";
import { MAX_PASSWORD, MIN_PASSWORD, USERNAME_RE, type SessionUser, type UserRole } from "@nebula/shared";
import type { DB } from "./db";
import { audit } from "./db";
import { generation } from "./active";

export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** La caducidad deslizante se renueva como mucho una vez por minuto (no se escribe en cada petición). */
const SLIDE_EVERY_MS = 60_000;
const BACKOFF_SEC = [0, 1, 2, 4, 8, 16, 30, 60];
const IP_FREE_FAILS = 10;
/** Un contador de fallos sin fallos nuevos durante este tiempo (desde que acabó su espera) vuelve a cero. */
const THROTTLE_DECAY_MS = 15 * 60_000;
/** Argon2 a la vez (64 MiB cada uno) y cola máxima: con más, se responde «espera» sin calcular nada. */
const HASH_CONCURRENCY = 2;
const HASH_QUEUE_MAX = 32;

const argon2Async = (p: Argon2Parameters) => new Promise<Buffer>((res, rej) => argon2("argon2id", p, (e, k) => (e ? rej(e) : res(k))));
const b64 = (b: Buffer) => b.toString("base64").replace(/=+$/, "");

export class AuthError extends Error {
  constructor(
    public code: "BAD_CREDENTIALS" | "RETRY_LATER" | "BAD_PASSWORD" | "WEAK_PASSWORD" | "USERNAME_TAKEN" | "BAD_USERNAME" | "NOT_FOUND" | "NOT_ALLOWED",
    message: string,
    public retryInSec = 0,
  ) {
    super(message);
  }
}

type UserRow = { id: string; username: string; pw_hash: string; role: UserRole; disabled: number; must_change_password: number; password_reset_by_admin: number };

const toUser = (r: UserRow): SessionUser => ({ id: r.id, username: r.username, role: r.role, mustChangePassword: r.must_change_password === 1, passwordResetByAdmin: r.password_reset_by_admin === 1 });
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** Contraseña temporal del panel de admin: 20 caracteres aleatorios (120 bits). Se muestra una sola vez. */
export const tempPassword = () => randomBytes(15).toString("base64url");
const roleName = (r: UserRole) => (r === "admin" ? "admin" : "usuario");

export type AuthOpts = {
  /** "fast" solo en el perfil de pruebas: Argon2id con el coste mínimo para que los tests no tarden minutos. */
  cost?: "normal" | "fast";
  clock?: () => number;
};

/** Solo el admin: 403 para cualquier otra cuenta. */
export function requireAdmin(user: SessionUser | null) {
  if (user?.role !== "admin") throw Object.assign(new Error("Solo el administrador puede hacer esto."), { statusCode: 403 });
}

/** El admin perdió el permiso (o la sesión) mientras se atendía su petición: no se hizo nada. */
const lostAdmin = () => Object.assign(new Error("Ya no tienes permisos de administrador: no se hizo nada."), { statusCode: 403, code: "NOT_ADMIN" });

export class Auth {
  private dummyHash: string | null = null;
  private now: () => number;
  private hashing = 0;
  private waiting: (() => void)[] = [];

  constructor(
    private getDb: () => DB,
    private opts: AuthOpts = {},
  ) {
    this.now = opts.clock ?? Date.now;
  }

  private get db() {
    return this.getDb();
  }

  /** Coste de Argon2id: memoria en KiB. "fast" solo en el perfil de pruebas. */
  private cost() {
    return this.opts.cost === "fast" ? { m: 64, t: 1 } : { m: 64 * 1024, t: 3 };
  }

  /** Limita los Argon2 simultáneos; con la cola llena no se calcula nada y se pide esperar. */
  private async withHashSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.hashing >= HASH_CONCURRENCY) {
      if (this.waiting.length >= HASH_QUEUE_MAX) throw new AuthError("RETRY_LATER", "El servidor está ocupado. Espera 1 s.", 1);
      await new Promise<void>((r) => this.waiting.push(r));
    }
    this.hashing++;
    try {
      return await fn();
    } finally {
      this.hashing--;
      this.waiting.shift()?.();
    }
  }

  private async derive(password: string, salt: Buffer, m: number, t: number) {
    return this.withHashSlot(() => argon2Async({ message: Buffer.from(password, "utf8"), nonce: salt, parallelism: 1, tagLength: 32, memory: m, passes: t }));
  }

  /** Formato PHC: $argon2id$v=19$m=…,t=…,p=1$<sal>$<hash>. */
  async hashPassword(password: string) {
    const { m, t } = this.cost();
    const salt = randomBytes(16);
    const tag = await this.derive(password, salt, m, t);
    return `$argon2id$v=19$m=${m},t=${t},p=1$${b64(salt)}$${b64(tag)}`;
  }

  private async verifyHash(hash: string, password: string) {
    const p = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=1\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(hash);
    if (!p) return false;
    const want = Buffer.from(p[4], "base64");
    const got = await this.derive(password, Buffer.from(p[3], "base64"), Number(p[1]), Number(p[2]));
    return got.length === want.length && timingSafeEqual(got, want);
  }

  /** Mismas reglas al crear una cuenta, al arrancar con el admin inicial y al cambiar la contraseña. */
  private checkPassword(password: string, who = "La contraseña") {
    if (password.length < MIN_PASSWORD) throw new AuthError("WEAK_PASSWORD", `${who} necesita al menos ${MIN_PASSWORD} caracteres.`);
    if (password.length > MAX_PASSWORD) throw new AuthError("WEAK_PASSWORD", `${who} admite como mucho ${MAX_PASSWORD} caracteres.`);
  }

  hasUsers() {
    return !!this.db.prepare("SELECT 1 FROM app_user LIMIT 1").get();
  }

  /** ¿Sigue siendo un admin activo? Se mira antes de cada envío de un trabajo de admin (la tabla de direcciones). */
  isActiveAdmin(userId: string) {
    const r = this.db.prepare("SELECT role, disabled FROM app_user WHERE id = ?").get(userId) as { role: UserRole; disabled: number } | undefined;
    return !!r && r.role === "admin" && !r.disabled;
  }

  /** La sesión con la que se pidió sigue abierta y su cuenta sigue siendo un admin activo (se lee ahora, no la foto del inicio). */
  adminSessionAlive(idHash: string | null | undefined) {
    if (!idHash) return false;
    const r = this.db
      .prepare("SELECT u.role, u.disabled FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE s.id_hash = ? AND s.expires_at > ?")
      .get(idHash, this.now()) as { role: UserRole; disabled: number } | undefined;
    return !!r && r.role === "admin" && !r.disabled;
  }

  assertAdminSession(idHash: string | null | undefined) {
    if (!this.adminSessionAlive(idHash)) throw lostAdmin();
  }

  /** `still`: se mira dentro de la transacción, tras el hash (el admin pudo perder el rol o la sesión mientras). */
  async createUser(input: { username: string; password: string; role: UserRole; mustChangePassword: boolean }, actorId: string | null, still?: () => boolean): Promise<SessionUser> {
    const username = input.username.trim().toLowerCase();
    if (!USERNAME_RE.test(username)) throw new AuthError("BAD_USERNAME", "Usuario: 3 a 32 caracteres, minúsculas, dígitos, punto, guion o guion bajo.");
    this.checkPassword(input.password);
    const hash = await this.hashPassword(input.password);
    const id = randomUUID();
    const now = this.now();
    try {
      // el alta y su registro van juntos: o quedan los dos o ninguno
      this.db.transaction(() => {
        if (still && !still()) throw lostAdmin();
        this.db
          .prepare("INSERT INTO app_user(id, username, pw_hash, role, must_change_password, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?)")
          .run(id, username, hash, input.role, input.mustChangePassword ? 1 : 0, now, now);
        audit(this.db, actorId, "user.create", `Cuenta ${username} (${roleName(input.role)})`);
      })();
    } catch (e) {
      if (String((e as Error).message).includes("UNIQUE")) throw new AuthError("USERNAME_TAKEN", "Ese usuario ya existe.");
      throw e;
    }
    return this.user(id)!;
  }

  /**
   * Alta inicial: si no hay ninguna cuenta, crea el admin. Atómica (dentro de una transacción con la comprobación),
   * así que dos arranques a la vez no crean dos admins. Devuelve si la creó.
   */
  async bootstrapAdmin(username: string, password: string, mustChangePassword: boolean) {
    if (this.hasUsers()) return false;
    const name = username.trim().toLowerCase();
    if (!USERNAME_RE.test(name)) throw new AuthError("BAD_USERNAME", "NOX_ADMIN_USERNAME no es un usuario válido.");
    this.checkPassword(password, "NOX_ADMIN_PASSWORD");
    const hash = await this.hashPassword(password);
    const now = this.now();
    const created = this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM app_user LIMIT 1").get()) return false;
      this.db
        .prepare("INSERT INTO app_user(id, username, pw_hash, role, must_change_password, created_at, updated_at) VALUES(?, ?, ?, 'admin', ?, ?, ?)")
        .run(randomUUID(), name, hash, mustChangePassword ? 1 : 0, now, now);
      audit(this.db, null, "user.bootstrap", `Admin inicial ${name}`);
      return true;
    })();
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
    const r = this.db.prepare("SELECT fails, next_at FROM auth_throttle WHERE key = ?").get(key) as { fails: number; next_at: number } | undefined;
    const stale = r && this.now() - r.next_at > THROTTLE_DECAY_MS;
    const fails = (r && !stale ? r.fails : 0) + 1;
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
    const ok = password.length <= MAX_PASSWORD && (await this.verifyHash(row?.pw_hash ?? this.dummyHash, password));
    // tras el hash (que espera su turno) se vuelve a leer la cuenta: pudo desactivarse o cambiar de contraseña
    const now = row ? (this.db.prepare("SELECT * FROM app_user WHERE id = ?").get(row.id) as UserRow | undefined) : undefined;
    if (!row || !ok || !now || now.disabled || now.pw_hash !== row.pw_hash) {
      const next = Math.max(...keys.map((k) => this.fail(k)));
      audit(this.db, row?.id ?? null, "auth.fail", `Login fallido para ${username.slice(0, 32)}`);
      throw new AuthError("BAD_CREDENTIALS", "Usuario o contraseña incorrectos.", next);
    }
    // el éxito solo limpia el contador de esa cuenta; el de la IP caduca solo (puede venir de otras cuentas)
    this.clear(`u:${username}`);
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

  /**
   * Sesión válida (no caducada y de una cuenta activa) o null. Renueva la caducidad como mucho una vez por minuto;
   * `renewed` indica que hay que renovar también la cookie (si no, el navegador la tiraría a los 30 días). Con `slide`
   * a falso solo se comprueba: lo usa la web al preparar la página, que no puede devolver la cookie renovada.
   */
  session(token: string | undefined, slide = true): { user: SessionUser; idHash: string; renewed: boolean } | null {
    if (!token || token.length > 128) return null;
    const idHash = sha256(token);
    const r = this.db
      .prepare("SELECT s.last_used_at, s.expires_at, u.* FROM app_session s JOIN app_user u ON u.id = s.user_id WHERE s.id_hash = ?")
      .get(idHash) as (UserRow & { last_used_at: number; expires_at: number }) | undefined;
    const now = this.now();
    if (!r || r.expires_at <= now || r.disabled) return null;
    const renewed = slide && now - r.last_used_at > SLIDE_EVERY_MS;
    if (renewed) this.db.prepare("UPDATE app_session SET last_used_at = ?, expires_at = ? WHERE id_hash = ?").run(now, now + SESSION_TTL_MS, idHash);
    return { user: toUser(r), idHash, renewed };
  }

  logout(idHash: string) {
    this.db.prepare("DELETE FROM app_session WHERE id_hash = ?").run(idHash);
  }

  revokeAll(userId: string) {
    this.db.prepare("DELETE FROM app_session WHERE user_id = ?").run(userId);
  }

  /**
   * Desactivar o reactivar una cuenta (el panel de admin). Desactivarla cierra sus sesiones; los motores los pausa
   * quien llama (`Ctx.setUserDisabled`). Un admin no se desactiva a sí mismo ni deja el sistema sin admins activos.
   */
  setDisabled(userId: string, disabled: boolean, actorId: string | null) {
    const row = this.db.prepare("SELECT * FROM app_user WHERE id = ?").get(userId) as UserRow | undefined;
    if (!row) throw new AuthError("NOT_FOUND", "La cuenta no existe.");
    if (disabled && actorId === userId) throw new AuthError("NOT_ALLOWED", "No puedes desactivar tu propia cuenta.");
    this.db.transaction(() => {
      if (disabled && row.role === "admin") {
        const others = this.db.prepare("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND disabled = 0 AND id <> ?").get(userId) as { n: number };
        if (others.n === 0) throw new AuthError("NOT_ALLOWED", "Tiene que quedar al menos un admin activo.");
      }
      this.db.prepare("UPDATE app_user SET disabled = ?, updated_at = ? WHERE id = ?").run(disabled ? 1 : 0, this.now(), userId);
      if (disabled) this.revokeAll(userId);
      // reactivada: los intentos de cuando estaba desactivada no la frenan
      else this.clear(`u:${row.username}`);
      audit(this.db, actorId, disabled ? "user.disable" : "user.enable", `Cuenta ${row.username} ${disabled ? "desactivada" : "reactivada"}`);
    })();
    return this.user(userId)!;
  }

  /**
   * Restablecer la contraseña de otra cuenta (panel de admin): una temporal nueva que el usuario tiene que cambiar al
   * entrar, con el aviso «restablecida por el administrador», y todas sus sesiones cerradas. La propia no: esa se
   * cambia con la actual en Mi cuenta (si no, un admin se saltaría esa comprobación). Devuelve la temporal una vez.
   */
  async resetPassword(userId: string, actorId: string, still?: () => boolean) {
    if (userId === actorId) throw new AuthError("NOT_ALLOWED", "Tu propia contraseña se cambia en Mi cuenta, con la actual.");
    const row = this.db.prepare("SELECT * FROM app_user WHERE id = ?").get(userId) as UserRow | undefined;
    if (!row) throw new AuthError("NOT_FOUND", "La cuenta no existe.");
    const password = tempPassword();
    const hash = await this.hashPassword(password);
    this.db.transaction(() => {
      // durante el hash el admin pudo perder el rol o la sesión: entonces no se cambia nada
      if (still && !still()) throw lostAdmin();
      this.db.prepare("UPDATE app_user SET pw_hash = ?, must_change_password = 1, password_reset_by_admin = 1, updated_at = ? WHERE id = ?").run(hash, this.now(), userId);
      this.revokeAll(userId);
      // la temporal vale ya: sin la espera de intentos fallidos anteriores de esa cuenta
      this.clear(`u:${row.username}`);
      this.clear(`pw:${userId}`);
      audit(this.db, actorId, "user.reset", `Contraseña de ${row.username} restablecida (temporal nueva, sesiones cerradas)`);
    })();
    return { password, user: this.user(userId)! };
  }

  /**
   * Cambiar el rol de otra cuenta. El propio no (un admin no se quita el panel por error) y nunca se deja el sistema
   * sin un admin activo. El rol se lee en cada petición: el cambio vale desde la siguiente.
   */
  setRole(userId: string, role: UserRole, actorId: string | null) {
    if (userId === actorId) throw new AuthError("NOT_ALLOWED", "No puedes cambiar tu propio rol.");
    const row = this.db.prepare("SELECT * FROM app_user WHERE id = ?").get(userId) as UserRow | undefined;
    if (!row) throw new AuthError("NOT_FOUND", "La cuenta no existe.");
    if (row.role === role) return this.user(userId)!;
    this.db.transaction(() => {
      if (role !== "admin" && row.role === "admin") {
        const others = this.db.prepare("SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND disabled = 0 AND id <> ?").get(userId) as { n: number };
        if (others.n === 0) throw new AuthError("NOT_ALLOWED", "Tiene que quedar al menos un admin activo.");
      }
      this.db.prepare("UPDATE app_user SET role = ?, updated_at = ? WHERE id = ?").run(role, this.now(), userId);
      audit(this.db, actorId, "user.role", `Cuenta ${row.username}: rol ${roleName(row.role)} → ${roleName(role)}`);
    })();
    return this.user(userId)!;
  }

  /**
   * Cambiar la propia contraseña: pide la actual (con el mismo retardo que el login), cierra TODAS las sesiones
   * de la cuenta y abre una nueva (rotación). Quita el «cambio obligatorio» y el aviso de restablecimiento.
   */
  async changeOwnPassword(userId: string, current: string, next: string, meta: { ip: string; userAgent: string }) {
    // la generación al empezar: si desactivan (y reactivan) la cuenta mientras se calcula el hash, no se cambia
    const gen = generation(userId);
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
    this.checkPassword(next);
    if (next === current) throw new AuthError("WEAK_PASSWORD", "La nueva contraseña tiene que ser distinta de la actual.");
    const hash = await this.hashPassword(next);
    const token = this.db.transaction(() => {
      // durante las esperas (verificar y calcular el hash) la cuenta pudo desactivarse o cambiar de contraseña:
      // entonces no se cambia nada ni se abre una sesión nueva
      const changed = this.db.prepare("UPDATE app_user SET pw_hash = ?, must_change_password = 0, password_reset_by_admin = 0, updated_at = ? WHERE id = ? AND disabled = 0 AND pw_hash = ?").run(hash, this.now(), userId, row.pw_hash);
      if (!changed.changes || generation(userId) !== gen) throw new AuthError("NOT_ALLOWED", "La cuenta cambió mientras se guardaba la contraseña. Vuelve a entrar.");
      this.revokeAll(userId);
      audit(this.db, userId, "user.password", `Contraseña cambiada por ${row.username}`);
      return this.issueSession(userId, meta);
    })();
    return { token, user: this.user(userId)! };
  }
}
