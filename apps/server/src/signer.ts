// signer: ÚNICO módulo con acceso a la bóveda abierta (§5.3, NFR-SEC-002).
// - Multiusuario: la clave maestra del servidor (NOX_MASTER_KEY) envuelve una DEK aleatoria de 32 bytes con
//   AES-256-GCM. La DEK cifra cada clave privada (AAD por fila). La clave maestra nunca toca la base.
// - Bóvedas locales antiguas: KEK = Argon2id(contraseña, salt); `unwrapDek` sirve para migrarlas.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import sodium from "libsodium-wrappers-sumo";
import type { DB } from "./db";
import { b58decode, b58encode } from "./base58";
import { assertActive } from "./active";

export const KDF = { alg: "argon2id13", opslimit: 3, memlimit: 64 * 1024 * 1024 } as const;
const VAULT_VERSION = 2;

export class VaultError extends Error {
  constructor(
    public code: "NOT_INITIALIZED" | "LOCKED" | "NO_KEY" | "BAD_MASTER_KEY" | "LEGACY_VAULT" | "INCONSISTENT" | "ACCOUNT_DISABLED",
    message: string,
    public retryInSec = 0,
  ) {
    super(message);
  }
}

let ready: Promise<void> | null = null;
export const sodiumReady = () => (ready ??= sodium.ready);

function deriveKek(password: string, salt: Uint8Array, kdf: { opslimit: number; memlimit: number }) {
  return Buffer.from(sodium.crypto_pwhash(32, password, salt, kdf.opslimit, kdf.memlimit, sodium.crypto_pwhash_ALG_ARGON2ID13));
}

export function seal(key: Buffer, aad: string, plaintext: Uint8Array): Buffer {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([nonce, ct, c.getAuthTag()]);
}

export function open(key: Buffer, aad: string, blob: Buffer): Buffer {
  const nonce = blob.subarray(0, 12);
  const tag = blob.subarray(blob.length - 16);
  const ct = blob.subarray(12, blob.length - 16);
  const d = createDecipheriv("aes-256-gcm", key, nonce);
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

type Meta = { kdf: string; salt: Buffer; wrapped_dek: Buffer };

/** Comprueba una contraseña contra la meta de una bóveda (p. ej. la de una copia de seguridad). */
export async function unwrapDek(meta: Meta, password: string): Promise<Buffer | null> {
  await sodiumReady();
  const kdf = JSON.parse(meta.kdf) as { opslimit: number; memlimit: number };
  const kek = deriveKek(password, meta.salt, kdf);
  try {
    return open(kek, "vault:dek", meta.wrapped_dek);
  } catch {
    return null;
  } finally {
    kek.fill(0);
  }
}

export type LockListener = (reason: "manual" | "auto" | "restore" | "shutdown") => void;

/** AAD de la DEK envuelta con la clave maestra del servidor (versión 1 de esa envoltura). */
const MASTER_AAD = "vault:dek:master:v1";

/**
 * Clave maestra del servidor (`NOX_MASTER_KEY`): 32 bytes en base64 o en hex. Devuelve null si no es válida.
 * Nunca se guarda en la base ni en el volumen; solo vive en la variable de entorno y en memoria.
 */
export function parseMasterKey(raw: string | undefined | null): Buffer | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, "hex");
  // base64 canónico (con su relleno): Buffer.from ignora la basura del final, así que se exige que vuelva a dar lo mismo
  if (!/^[A-Za-z0-9+/]{43}=$/.test(v)) return null;
  const b = Buffer.from(v, "base64");
  return b.length === 32 && b.toString("base64") === v ? b : null;
}

/**
 * Multiusuario (docs/MULTIUSUARIO.md): la DEK la envuelve la clave maestra del servidor, no una contraseña.
 * Se abre al arrancar y queda abierta; `lock` solo se usa al apagar (o como parada de emergencia), y `reopen`
 * vuelve a abrirla con la misma clave maestra. Si la clave no descifra la DEK, el servidor no arranca: nunca se
 * genera una DEK nueva sobre una base que ya tiene claves.
 */
export class Vault {
  private dek: Buffer | null = null;
  private master: Buffer | null = null;
  private listeners: LockListener[] = [];

  constructor(private getDb: () => DB) {}

  private get db() {
    return this.getDb();
  }

  onLock(fn: LockListener) {
    this.listeners.push(fn);
  }

  private unlockListeners: (() => void)[] = [];
  /** Al abrir la bóveda: p. ej. reconectar el RPC con su clave cifrada. */
  onUnlock(fn: () => void) {
    this.unlockListeners.push(fn);
  }
  private emitUnlock() {
    for (const l of this.unlockListeners) {
      try {
        l();
      } catch {}
    }
  }

  isInitialized() {
    return !!this.db.prepare("SELECT 1 FROM vault_meta WHERE id = 1").get();
  }

  isUnlocked() {
    return this.dek !== null;
  }

  /**
   * Abre la bóveda con la clave maestra. Base nueva: crea la DEK y la envuelve. Base con bóveda local antigua
   * (envuelta con contraseña): error, hay que migrarla antes. Clave que no descifra: error, sin tocar nada.
   */
  async openWithMasterKey(master: Buffer) {
    await sodiumReady();
    if (master.length !== 32) throw new VaultError("BAD_MASTER_KEY", "NOX_MASTER_KEY debe tener 32 bytes (base64 o hex).");
    const meta = this.db.prepare("SELECT wrap, wrapped_dek FROM vault_meta WHERE id = 1").get() as { wrap: string; wrapped_dek: Buffer } | undefined;
    let dek: Buffer;
    if (!meta) {
      dek = randomBytes(32);
      const now = Date.now();
      // Solo en una base virgen. Si ya hay claves cifradas sin su DEK, crear otra dejaría las anteriores ilegibles
      // y mezclaría dos generaciones de cifrado: se aborta sin escribir nada.
      this.db.transaction(() => {
        const leftovers = ["wallet", "mint_key", "setting_secret"].filter((t) => this.db.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
        if (leftovers.length) throw new VaultError("INCONSISTENT", `La base tiene claves cifradas (${leftovers.join(", ")}) pero no la DEK que las abre. No se crea otra: restaura la base o su vault_meta.`);
        if (this.db.prepare("SELECT 1 FROM vault_meta WHERE id = 1").get()) throw new VaultError("INCONSISTENT", "Otra instancia creó la bóveda a la vez. Reinicia el servidor.");
        this.db
          .prepare("INSERT INTO vault_meta(id, version, kdf, salt, wrapped_dek, created_at, updated_at, wrap) VALUES(1, ?, ?, ?, ?, ?, ?, 'master')")
          .run(VAULT_VERSION, JSON.stringify({ alg: "master", aad: MASTER_AAD }), Buffer.alloc(0), seal(master, MASTER_AAD, dek), now, now);
      })();
    } else if (meta.wrap !== "master") {
      throw new VaultError("LEGACY_VAULT", "Esta base tiene una bóveda local protegida con contraseña. Migrala con scripts/migrate-multiuser.mjs antes de arrancar el servidor.");
    } else {
      try {
        dek = open(master, MASTER_AAD, meta.wrapped_dek);
      } catch {
        throw new VaultError("BAD_MASTER_KEY", "NOX_MASTER_KEY no abre la bóveda de esta base. Revisa la variable; no se ha cambiado nada.");
      }
    }
    // En `reopen`, `master` ES la guardada: se conserva tal cual. Si no, se guarda una copia y se borra la anterior.
    if (this.master !== master) {
      this.master?.fill(0);
      this.master = Buffer.from(master);
    }
    this.dek?.fill(0);
    this.dek = dek;
    this.emitUnlock();
  }

  /** Vuelve a abrir con la clave maestra ya cargada (tras una parada de emergencia o en pruebas). */
  async reopen() {
    if (!this.master) throw new VaultError("LOCKED", "La bóveda no se abrió nunca con la clave maestra.");
    await this.openWithMasterKey(this.master);
  }

  /** Cierra la bóveda (al apagar el proceso o en una parada de emergencia): los motores pausan lo que corre. */
  lock(reason: "manual" | "auto" | "restore" | "shutdown" = "manual") {
    const was = this.dek !== null;
    this.dek?.fill(0);
    this.dek = null;
    if (was) for (const l of this.listeners) l(reason);
  }

  /** Cierre definitivo: además de la DEK, borra de la memoria la clave maestra. */
  stop() {
    this.lock("shutdown");
    this.master?.fill(0);
    this.master = null;
  }

  private requireDek(): Buffer {
    if (!this.dek) throw new VaultError("LOCKED", "El servidor está parado: la bóveda no está abierta.");
    return this.dek;
  }

  // ── Claves ─────────────────────────────────────────
  async generateKey(): Promise<{ address: string; sk: Buffer }> {
    await sodiumReady();
    const kp = sodium.crypto_sign_keypair();
    return { address: b58encode(kp.publicKey), sk: Buffer.from(kp.privateKey) };
  }

  sealKey(walletId: string, sk: Buffer) {
    const blob = seal(this.requireDek(), `wallet:${walletId}`, sk);
    sk.fill(0);
    return blob;
  }

  /** Solo para el flujo de exportación (REQ-WAL-006). Devuelve base58 y limpia el buffer. */
  revealKey(walletId: string, blob: Buffer) {
    const sk = open(this.requireDek(), `wallet:${walletId}`, blob);
    const out = b58encode(sk);
    sk.fill(0);
    return out;
  }

  /** Genera la clave de un mint nuevo para `userId` y la sella en la bóveda antes de usarla (REQ-LAUNCH-006). */
  async createMintKey(userId: string) {
    const { address, sk } = await this.generateKey();
    const id = randomUUID();
    this.db.prepare("INSERT INTO mint_key(id, address, encrypted_key, created_at, user_id) VALUES(?, ?, ?, ?, ?)").run(id, address, seal(this.requireDek(), `mint:${id}`, sk), Date.now(), userId);
    sk.fill(0);
    return address;
  }

  /**
   * REQ-LAUNCH-006: sella una clave de mint vanity de `userId` (64 bytes: semilla + pública, comprobada). Limpia `sk`.
   * Si esa dirección ya es de otra cuenta (mint o wallet), se rechaza sin decir de quién.
   */
  async importMintKey(userId: string, sk: Buffer) {
    await sodiumReady();
    try {
      if (sk.length !== 64) throw Object.assign(new Error("La clave del mint debe tener 64 bytes."), { statusCode: 400 });
      const kp = sodium.crypto_sign_seed_keypair(sk.subarray(0, 32));
      if (!Buffer.from(kp.publicKey).equals(sk.subarray(32))) throw Object.assign(new Error("La clave pública no corresponde a la privada."), { statusCode: 400 });
      const address = b58encode(kp.publicKey);
      // owner: unicidad global de la dirección; solo se reutiliza la fila si es del mismo usuario
      const have = this.db.prepare("SELECT user_id FROM mint_key WHERE address = ? UNION ALL SELECT user_id FROM wallet WHERE address = ?").get(address, address) as { user_id: string } | undefined;
      if (have && have.user_id !== userId) {
        kp.privateKey.fill(0);
        throw Object.assign(new Error("Esa clave ya está en uso."), { statusCode: 409, code: "KEY_IN_USE" });
      }
      if (!have) {
        const id = randomUUID();
        this.db.prepare("INSERT INTO mint_key(id, address, encrypted_key, created_at, user_id) VALUES(?, ?, ?, ?, ?)").run(id, address, seal(this.requireDek(), `mint:${id}`, Buffer.from(kp.privateKey)), Date.now(), userId);
      }
      kp.privateKey.fill(0);
      return address;
    } finally {
      sk.fill(0);
    }
  }

  /**
   * Firma los bytes de un mensaje de transacción con la clave de `address` (wallet o mint) de `owner`.
   * Solo lo llama el tx-sender; ninguna ruta de la API firma bytes arbitrarios. Multiusuario: una clave de otra
   * cuenta se trata igual que una que no existe (NO_KEY, sin decir de quién es).
   */
  signMessage(owner: string, address: string, message: Uint8Array): Uint8Array {
    const dek = this.requireDek();
    assertActive(this.db, owner);
    const w = this.db.prepare("SELECT id, encrypted_key FROM wallet WHERE address = ? AND user_id = ?").get(address, owner) as { id: string; encrypted_key: Buffer } | undefined;
    const m = w ? undefined : (this.db.prepare("SELECT id, encrypted_key FROM mint_key WHERE address = ? AND user_id = ?").get(address, owner) as { id: string; encrypted_key: Buffer } | undefined);
    if (!owner || (!w && !m)) throw new VaultError("NO_KEY", `No hay clave para ${address.slice(0, 4)}…${address.slice(-4)} en la bóveda.`);
    const sk = open(dek, w ? `wallet:${w.id}` : `mint:${m!.id}`, (w ?? m)!.encrypted_key);
    try {
      return sodium.crypto_sign_detached(message, sk);
    } finally {
      sk.fill(0);
    }
  }

  sealSecret(name: string, value: string) {
    return seal(this.requireDek(), `setting:${name}`, Buffer.from(value, "utf8"));
  }

  openSecret(name: string, blob: Buffer) {
    return open(this.requireDek(), `setting:${name}`, blob).toString("utf8");
  }
}

/** Interpreta una línea de importación: base58 de 64 bytes (formato Phantom), de 32 bytes (seed) o array JSON de 64 números. */
export async function parseSecret(line: string): Promise<{ address: string; sk: Buffer } | { error: string }> {
  await sodiumReady();
  const s = line.trim();
  let bytes: Uint8Array | null = null;
  if (s.startsWith("[")) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr) && arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) bytes = Uint8Array.from(arr);
    } catch {
      return { error: "JSON inválido" };
    }
  } else bytes = b58decode(s);
  if (!bytes) return { error: "No es base58 ni un array JSON" };
  let kp: { publicKey: Uint8Array; privateKey: Uint8Array };
  if (bytes.length === 64) {
    kp = sodium.crypto_sign_seed_keypair(bytes.subarray(0, 32));
    if (!Buffer.from(kp.publicKey).equals(Buffer.from(bytes.subarray(32)))) return { error: "La clave pública no corresponde a la privada" };
  } else if (bytes.length === 32) kp = sodium.crypto_sign_seed_keypair(bytes);
  else return { error: `Longitud ${bytes.length} bytes; se esperan 64 (o 32)` };
  bytes.fill(0);
  return { address: b58encode(kp.publicKey), sk: Buffer.from(kp.privateKey) };
}
