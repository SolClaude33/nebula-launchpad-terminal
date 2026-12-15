// Multiusuario (docs/MULTIUSUARIO.md, bloque 2): todo lo que pertenece a una cuenta se lee y escribe con su
// `user_id`. Un id de otra cuenta se trata igual que uno que no existe: 404 genérico, sin decir de quién es.
import type { FastifyRequest } from "fastify";
import type { DB } from "./db";

export const notFound = (what = "No encontrado.") => Object.assign(new Error(what), { statusCode: 404, code: "NOT_FOUND" });

/** El usuario de la sesión (las rutas privadas siempre lo tienen: lo pone el hook de app.ts). */
export function uid(req: FastifyRequest): string {
  const id = req.user?.id;
  if (!id) throw Object.assign(new Error("Inicia sesión para continuar."), { statusCode: 401, code: "BAD_SESSION" });
  return id;
}

export type WalletRow = { id: string; label: string; address: string; kind: "wallet" | "funder"; role: string | null; archived: number; is_default_funder: number; created_at: number };

/** Las wallets pedidas, todas del usuario; si falta alguna (ajena o inexistente), 404. Mantiene el orden. */
export function ownedWallets(db: DB, userId: string, ids: readonly string[]): WalletRow[] {
  if (!ids.length) return [];
  const uniq = [...new Set(ids)];
  const rows = db.prepare(`SELECT id, label, address, kind, role, archived, is_default_funder, created_at FROM wallet WHERE user_id = ? AND id IN (${uniq.map(() => "?").join(",")})`).all(userId, ...uniq) as WalletRow[];
  if (rows.length !== uniq.length) throw notFound("Wallet no encontrada.");
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)!);
}

export const ownedWallet = (db: DB, userId: string, id: string) => ownedWallets(db, userId, [id])[0];

/** Direcciones de las wallets del usuario (para marcar lo «propio» en datos compartidos de la cadena). */
export function ownAddresses(db: DB, userId: string, includeArchived = true): Set<string> {
  const rows = db.prepare(`SELECT address FROM wallet WHERE user_id = ?${includeArchived ? "" : " AND archived = 0"}`).all(userId) as { address: string }[];
  return new Set(rows.map((r) => r.address));
}

/** Dueño de una dirección (wallet o mint propio), o null si no es de nadie. */
export function ownerOfAddress(db: DB, address: string): string | null {
  // owner: búsqueda del dueño por dirección (para la firma y para el Δ de cada tx), no devuelve datos de la fila
  const w = db.prepare("SELECT user_id FROM wallet WHERE address = ?").get(address) as { user_id: string } | undefined;
  if (w) return w.user_id;
  // owner: ídem para las claves de mint
  const m = db.prepare("SELECT user_id FROM mint_key WHERE address = ?").get(address) as { user_id: string } | undefined;
  return m?.user_id ?? null;
}

/** La fila `id` de `table` si es del usuario; si no, 404. `table` es siempre un literal del código, nunca del cliente. */
export function assertOwned(db: DB, table: "folder" | "task" | "operation" | "launch" | "launch_draft" | "preset" | "trade_order" | "claim" | "reclaim" | "mint_key", userId: string, id: string, what = "No encontrado.") {
  if (!db.prepare(`SELECT 1 FROM ${table} WHERE id = ? AND user_id = ?`).get(id, userId)) throw notFound(what);
}
