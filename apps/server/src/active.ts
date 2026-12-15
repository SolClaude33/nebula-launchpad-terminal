// Multiusuario (bloque 3): una cuenta desactivada no firma, no emite y no reenvía nada. Lo comprueban la bóveda al
// firmar y el tx-sender justo antes de emitir (también lo preparado de antemano y los bundles). Lo ya emitido se
// sigue conciliando, sin volver a enviarlo.
import type { DB } from "./db";
import { VaultError } from "./signer";

export function isActive(db: DB, userId: string) {
  const r = db.prepare("SELECT disabled FROM app_user WHERE id = ?").get(userId) as { disabled: number } | undefined;
  return !!r && !r.disabled;
}

export function assertActive(db: DB, userId: string) {
  if (!isActive(db, userId)) throw new VaultError("ACCOUNT_DISABLED", "La cuenta está desactivada: no se envía nada.");
}
