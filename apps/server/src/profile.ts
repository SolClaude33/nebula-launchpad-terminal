// Perfil de cada cuenta para el Dashboard: nombre visible y avatar. Es de la cuenta y solo lo ve ella. El avatar
// se guarda en la base (máx. 512 KB) y su tipo sale de la firma del archivo, nunca de lo que diga el cliente.
import type { DB } from "./db";
import { sniff } from "./clone";

export const AVATAR_MAX_BYTES = 512 * 1024;
const NAME_MAX = 32;

const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400, code: "BAD_PROFILE" });

export type Profile = { username: string; displayName: string; avatarVersion: number | null };

export class Profiles {
  constructor(
    private db: () => DB,
    private clock: () => number = Date.now,
  ) {}

  get(userId: string): Profile {
    const u = this.db().prepare("SELECT username FROM app_user WHERE id = ?").get(userId) as { username: string } | undefined;
    const p = this.db().prepare("SELECT display_name, avatar_type, updated_at FROM user_profile WHERE user_id = ?").get(userId) as { display_name: string; avatar_type: string | null; updated_at: number } | undefined;
    return { username: u?.username ?? "", displayName: p?.display_name ?? "", avatarVersion: p?.avatar_type ? p.updated_at : null };
  }

  /** Nombre visible: sin espacios a los lados, sin caracteres de control y de 0 a 32 caracteres (vacío = el usuario). */
  setName(userId: string, raw: string) {
    const name = raw.normalize("NFC").trim().replace(/\s+/g, " ");
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/.test(name)) throw bad("El nombre no puede llevar caracteres de control.");
    if ([...name].length > NAME_MAX) throw bad(`El nombre admite como mucho ${NAME_MAX} caracteres.`);
    this.db()
      .prepare("INSERT INTO user_profile(user_id, display_name, updated_at) VALUES(?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at")
      .run(userId, name, this.clock());
    return this.get(userId);
  }

  setAvatar(userId: string, bytes: Buffer) {
    if (bytes.length === 0) throw bad("La imagen está vacía.");
    if (bytes.length > AVATAR_MAX_BYTES) throw bad("La imagen pasa de 512 KB.");
    const type = sniff(bytes);
    if (!type) throw bad("Formato no admitido: PNG, JPEG, WebP o GIF.");
    // la versión cambia siempre (aunque el reloj repita el milisegundo): la web la usa para no ver la anterior en caché
    const prev = (this.db().prepare("SELECT updated_at FROM user_profile WHERE user_id = ?").get(userId) as { updated_at: number } | undefined)?.updated_at ?? 0;
    this.db()
      .prepare("INSERT INTO user_profile(user_id, avatar, avatar_type, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET avatar = excluded.avatar, avatar_type = excluded.avatar_type, updated_at = excluded.updated_at")
      .run(userId, bytes, type, Math.max(this.clock(), prev + 1));
    return this.get(userId);
  }

  clearAvatar(userId: string) {
    this.db().prepare("UPDATE user_profile SET avatar = NULL, avatar_type = NULL, updated_at = ? WHERE user_id = ?").run(this.clock(), userId);
    return this.get(userId);
  }

  avatar(userId: string): { type: string; bytes: Buffer } | null {
    const r = this.db().prepare("SELECT avatar, avatar_type FROM user_profile WHERE user_id = ? AND avatar IS NOT NULL").get(userId) as { avatar: Buffer; avatar_type: string } | undefined;
    return r ? { type: r.avatar_type, bytes: r.avatar } : null;
  }
}
