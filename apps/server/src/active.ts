// Multiusuario (bloque 3): una cuenta desactivada no firma, no emite y no reenvía nada. Lo comprueban la bóveda al
// firmar y el tx-sender justo antes de cada envío físico (también lo preparado de antemano, los bundles y los
// reintentos). Lo ya emitido se sigue conciliando, sin volver a enviarlo.
//
// Generación: cada desactivación sube la generación de la cuenta (en memoria; un reinicio ya pausa todo). Un trabajo
// que empezó antes (un envío esperando cupo, una comprobación previa, una orden a medias) lleva la suya y se para
// aunque la cuenta se reactive mientras esperaba: lo que hubiera que hacer se vuelve a pedir.
import type { DB } from "./db";
import { VaultError } from "./signer";

const generations = new Map<string, number>();

export const generation = (userId: string) => generations.get(userId) ?? 0;

/** La llama `setUserDisabled` al desactivar: invalida todo lo que estuviera en vuelo de esa cuenta. */
export function bumpGeneration(userId: string) {
  generations.set(userId, generation(userId) + 1);
}

export function isActive(db: DB, userId: string, gen?: number) {
  if (gen !== undefined && gen !== generation(userId)) return false;
  const r = db.prepare("SELECT disabled FROM app_user WHERE id = ?").get(userId) as { disabled: number } | undefined;
  return !!r && !r.disabled;
}

export function assertActive(db: DB, userId: string, gen?: number) {
  if (!isActive(db, userId, gen)) throw new VaultError("ACCOUNT_DISABLED", "La cuenta está desactivada: no se envía nada.");
}
