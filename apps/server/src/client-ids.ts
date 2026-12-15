// Multiusuario: los ids que elige el cliente (la web los genera para tener idempotencia) son de UNA cuenta para
// siempre. `claimId` los reserva de forma síncrona (better-sqlite3 en un solo proceso: no hay espera entre la
// inserción y la lectura), así que hay que llamarlo ANTES de la primera espera de la petición. Una fila borrada no
// libera su id: otra cuenta nunca hereda lo que colgaba de él (ejecuciones, órdenes hijas, envíos).
//
// Todo lo que puede aparecer en la lista de pausas comparte un espacio de ids, incluso los UUID de las vistas
// previas que genera el servidor. Ningún otro tipo de trabajo puede reutilizarlos, ni en la misma cuenta.
import type { DB } from "./db";
import { notFound } from "./owner";

export type ClientIdKind = "launch" | "preset" | "order" | "task" | "tokenop" | "operation" | "claim" | "reclaim";
const WORK: ClientIdKind[] = ["launch", "order", "task", "operation", "claim", "reclaim"];

/** Reserva `id` para `userId`. `"new"` si se acaba de reservar, `"mine"` si ya era suyo; de otra cuenta, 404. */
export function claimId(db: DB, kind: ClientIdKind, id: string, userId: string, what = "No encontrado."): "new" | "mine" {
  // owner: exclusividad del id entre tipos (de cualquier cuenta)
  if (WORK.includes(kind) && db.prepare(`SELECT 1 FROM client_id WHERE id = ? AND kind <> ? AND kind IN (${WORK.map(() => "?").join(",")})`).get(id, kind, ...WORK)) throw notFound(what);
  const r = db.prepare("INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) VALUES(?, ?, ?, ?)").run(kind, id, userId, Date.now());
  if (r.changes) return "new";
  if (ownerOfId(db, kind, id) !== userId) throw notFound(what);
  return "mine";
}

/** Solo comprueba (para lecturas): un id libre sigue libre; uno de otra cuenta da 404. */
export function checkId(db: DB, kind: ClientIdKind, id: string, userId: string, what = "No encontrado.") {
  const owner = ownerOfId(db, kind, id);
  if (owner !== undefined && owner !== userId) throw notFound(what);
}

function ownerOfId(db: DB, kind: ClientIdKind, id: string) {
  // owner: lectura del dueño del id para compararlo
  return (db.prepare("SELECT user_id FROM client_id WHERE kind = ? AND id = ?").get(kind, id) as { user_id: string } | undefined)?.user_id;
}
