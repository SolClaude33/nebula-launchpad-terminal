// Multiusuario: los ids que elige el cliente (la web los genera para tener idempotencia) son de UNA cuenta para
// siempre. `claimId` los reserva de forma síncrona (better-sqlite3 en un solo proceso: no hay espera entre la
// inserción y la lectura), así que hay que llamarlo ANTES de la primera espera de la petición. Una fila borrada no
// libera su id: otra cuenta nunca hereda lo que colgaba de él (ejecuciones, órdenes hijas, envíos).
import type { DB } from "./db";
import { notFound } from "./owner";

export type ClientIdKind = "launch" | "preset" | "order" | "task" | "tokenop";

/** Reserva `id` para `userId`. `"new"` si se acaba de reservar, `"mine"` si ya era suyo; de otra cuenta, 404. */
export function claimId(db: DB, kind: ClientIdKind, id: string, userId: string, what = "No encontrado."): "new" | "mine" {
  const r = db.prepare("INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) VALUES(?, ?, ?, ?)").run(kind, id, userId, Date.now());
  if (r.changes) return "new";
  // owner: lectura del dueño del id para compararlo
  const owner = (db.prepare("SELECT user_id FROM client_id WHERE kind = ? AND id = ?").get(kind, id) as { user_id: string }).user_id;
  if (owner !== userId) throw notFound(what);
  return "mine";
}
