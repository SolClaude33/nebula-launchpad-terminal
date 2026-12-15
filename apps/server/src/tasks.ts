import type { DB } from "./db";
import { kvGet, kvSet, logActivity } from "./db";

export type PausedItem = { id: string; kind: string; label: string };

// Lo que quedó en pausa y espera confirmación del operador: una lista por usuario (kv `paused:<usuario>`).
const key = (userId: string) => `paused:${userId}`;

/** Nunca se reanuda sola una tarea que mueve fondos: todo lo RUNNING pasa a PAUSED y queda listado a su dueño. */
export function pauseRunningTasks(db: DB, reason: "lock" | "restart" | "disabled", userId?: string) {
  const rows = (userId
    ? db.prepare("SELECT id, type, label, user_id FROM task WHERE status = 'RUNNING' AND user_id = ?").all(userId)
    : // owner: recorrido global del arranque; cada fila se apunta en la lista de su dueño
      db.prepare("SELECT id, type, label, user_id FROM task WHERE status = 'RUNNING'").all()) as { id: string; type: string; label: string; user_id: string }[];
  if (rows.length === 0) return [];
  if (userId) db.prepare("UPDATE task SET status = 'PAUSED', updated_at = ? WHERE status = 'RUNNING' AND user_id = ?").run(Date.now(), userId);
  // owner: ídem
  else db.prepare("UPDATE task SET status = 'PAUSED', updated_at = ? WHERE status = 'RUNNING'").run(Date.now());
  const byUser = new Map<string, typeof rows>();
  for (const r of rows) byUser.set(r.user_id, [...(byUser.get(r.user_id) ?? []), r]);
  for (const [userId, mine] of byUser) {
    // las tareas de la tabla task son automatizaciones (DCA, límite): se reanudan con /automations/:id/resume
    for (const r of mine) addPaused(db, userId, { id: r.id, kind: "automatización", label: r.label });
    logActivity(db, userId, "tasks.paused", `${mine.length} tareas en pausa (${reason === "lock" ? "bloqueo" : reason === "disabled" ? "cuenta desactivada" : "reinicio"})`);
  }
  return rows;
}

export function pausedList(db: DB, userId: string): PausedItem[] {
  try {
    return JSON.parse(kvGet(db, key(userId)) ?? "[]");
  } catch {
    return [];
  }
}

export function addPaused(db: DB, userId: string, item: PausedItem) {
  const list = pausedList(db, userId);
  // por tipo e id: una orden y una tarea nunca se pisan en la lista
  if (!list.some((p) => p.id === item.id && p.kind === item.kind)) kvSet(db, key(userId), JSON.stringify([...list, item]));
}

/** Antes de reanudar o acusar, comprobar toda la selección. En bases antiguas dos tipos podían compartir id. */
export function assertUnambiguousPauses(db: DB, userId: string, ids?: string[]) {
  const list = pausedList(db, userId);
  const selected = ids && new Set(ids);
  const kinds = new Map<string, string>();
  for (const { id, kind } of list) {
    if (selected && !selected.has(id)) continue;
    if (kinds.has(id) && kinds.get(id) !== kind)
      throw Object.assign(new Error("Hay trabajos en pausa de distintos tipos con el mismo identificador. Pide al administrador que revise la lista antes de continuar."), { statusCode: 409, code: "AMBIGUOUS_PAUSE" });
    kinds.set(id, kind);
  }
  return list;
}

export function clearPaused(db: DB, userId: string, ids?: string[], kind?: string) {
  // Al parar o cancelar desde su pantalla el motor conoce el tipo exacto. El acuse del diálogo solo trae ids.
  const list = kind ? pausedList(db, userId) : assertUnambiguousPauses(db, userId, ids);
  const left = list.filter((p) => (kind && p.kind !== kind) || (ids && !ids.includes(p.id)));
  if (left.length !== list.length) kvSet(db, key(userId), JSON.stringify(left));
}
