import type { FastifyPluginAsync } from "fastify";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  CreateWalletsBody,
  ExportBody,
  FolderBody,
  FolderMembersBody,
  ImportWalletsBody,
  PatchWalletsBody,
  type FolderDto,
  type ImportRow,
  type WalletDto,
} from "@nebula/shared";
import type { Ctx } from "../app";
import { logActivity, type DB } from "../db";
import { notFound, ownedWallets, uid, type WalletRow } from "../owner";
import { parseSecret, VaultError } from "../signer";

function listWallets(db: DB, userId: string, includeArchived: boolean): WalletDto[] {
  const rows = db.prepare(`SELECT id, label, address, kind, role, archived, is_default_funder, created_at FROM wallet WHERE user_id = ? ${includeArchived ? "" : "AND archived = 0"} ORDER BY kind, created_at, label`).all(userId) as WalletRow[];
  const links = db.prepare("SELECT l.wallet_id, l.folder_id FROM wallet_folder l JOIN wallet w ON w.id = l.wallet_id WHERE w.user_id = ?").all(userId) as { wallet_id: string; folder_id: string }[];
  const byWallet = new Map<string, string[]>();
  for (const l of links) byWallet.set(l.wallet_id, [...(byWallet.get(l.wallet_id) ?? []), l.folder_id]);
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    address: r.address,
    kind: r.kind,
    role: r.role,
    archived: !!r.archived,
    isDefaultFunder: !!r.is_default_funder,
    folderIds: byWallet.get(r.id) ?? [],
    createdAt: r.created_at,
  }));
}

function nextIndex(db: DB, userId: string, prefix: string) {
  const rows = db.prepare("SELECT label FROM wallet WHERE user_id = ? AND label LIKE ?").all(userId, `${prefix} %`) as { label: string }[];
  return rows.reduce((m, r) => Math.max(m, Number(r.label.slice(prefix.length + 1)) || 0), 0) + 1;
}

/** Cada usuario tiene su funder predeterminado. */
function ensureDefaultFunder(db: DB, userId: string) {
  const has = db.prepare("SELECT 1 FROM wallet WHERE user_id = ? AND kind = 'funder' AND is_default_funder = 1 AND archived = 0").get(userId);
  if (!has) {
    const first = db.prepare("SELECT id FROM wallet WHERE user_id = ? AND kind = 'funder' AND archived = 0 ORDER BY created_at LIMIT 1").get(userId) as { id: string } | undefined;
    if (first) db.prepare("UPDATE wallet SET is_default_funder = 1 WHERE id = ? AND user_id = ?").run(first.id, userId);
  }
}

/** Una carpeta del usuario (o 404). */
function ownedFolder(db: DB, userId: string, id: string | undefined | null) {
  if (id && !db.prepare("SELECT 1 FROM folder WHERE id = ? AND user_id = ?").get(id, userId)) throw notFound("Carpeta no encontrada.");
}

export const walletRoutes =
  (ctx: Ctx): FastifyPluginAsync =>
  async (app) => {
    const { vault } = ctx;
    // Todo lo de wallets exige la bóveda abierta (solo falla en una parada de emergencia).
    app.addHook("preHandler", async () => {
      if (!vault.isUnlocked()) throw new VaultError("LOCKED", "La bóveda está bloqueada.");
    });

    app.get("/wallets", async (req) => {
      const { archived } = z.object({ archived: z.enum(["0", "1"]).optional() }).parse(req.query);
      return { wallets: listWallets(ctx.db(), uid(req), archived === "1") };
    });

    // REQ-WAL-001: crear de 1 a 100 wallets por operación
    app.post("/wallets", async (req) => {
      const body = CreateWalletsBody.parse(req.body);
      if (body.kind === "funder" && body.count !== 1) throw Object.assign(new Error("Solo puedes crear un funder por operación."), { statusCode: 400 });
      const db = ctx.db();
      const me = uid(req);
      ownedFolder(db, me, body.folderId);
      const prefix = body.labelPrefix?.trim() || (body.kind === "funder" ? "Funder" : "Wallet");
      const start = nextIndex(db, me, prefix);
      const created: string[] = [];
      const keys = await Promise.all(Array.from({ length: body.count }, () => vault.generateKey()));
      const ins = db.prepare("INSERT INTO wallet(id, label, address, kind, role, encrypted_key, created_at, user_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?)");
      const link = db.prepare("INSERT OR IGNORE INTO wallet_folder(wallet_id, folder_id) VALUES(?, ?)");
      db.transaction(() => {
        keys.forEach((k, i) => {
          const id = randomUUID();
          ins.run(id, `${prefix} ${String(start + i).padStart(2, "0")}`, k.address, body.kind, body.role ?? null, vault.sealKey(id, k.sk), Date.now() + i, me);
          if (body.folderId) link.run(id, body.folderId);
          created.push(id);
        });
        if (body.kind === "funder") ensureDefaultFunder(db, me);
      })();
      logActivity(db, me, "wallets.create", body.kind === "funder" ? "Funder creado" : `${body.count} wallets creadas`);
      return { created, wallets: listWallets(db, me, false) };
    });

    // REQ-WAL-002: importación en bloque; duplicados detectados, inválidas marcadas por fila sin abortar
    app.post("/wallets/import", async (req) => {
      const body = ImportWalletsBody.parse(req.body);
      const db = ctx.db();
      const me = uid(req);
      ownedFolder(db, me, body.folderId);
      // Una dirección solo puede tener un dueño en todo el sistema (wallet o mint). Si ya es de otra cuenta se
      // marca igual que un duplicado propio («Ya existe»), sin decir de quién es.
      // owner: comprobación de unicidad global de la dirección; no devuelve datos de la fila
      const taken = (address: string) => !!db.prepare("SELECT 1 FROM wallet WHERE address = ? UNION ALL SELECT 1 FROM mint_key WHERE address = ?").get(address, address);
      const rows: ImportRow[] = [];
      const prefix = body.kind === "funder" ? "Funder" : "Importada";
      let n = nextIndex(db, me, prefix);
      const ins = db.prepare("INSERT INTO wallet(id, label, address, kind, role, encrypted_key, created_at, user_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?)");
      const link = db.prepare("INSERT OR IGNORE INTO wallet_folder(wallet_id, folder_id) VALUES(?, ?)");
      const lines = body.text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!raw || raw.startsWith("#")) continue;
        const parsed = await parseSecret(raw);
        if ("error" in parsed) {
          rows.push({ line: i + 1, status: "invalid", reason: parsed.error });
          continue;
        }
        if (taken(parsed.address)) {
          parsed.sk.fill(0);
          rows.push({ line: i + 1, status: "duplicate", address: parsed.address, reason: "Ya existe" });
          continue;
        }
        const id = randomUUID();
        ins.run(id, `${prefix} ${String(n++).padStart(2, "0")}`, parsed.address, body.kind, body.role ?? null, vault.sealKey(id, parsed.sk), Date.now() + i, me);
        if (body.folderId) link.run(id, body.folderId);
        rows.push({ line: i + 1, status: "imported", address: parsed.address });
      }
      if (body.kind === "funder") ensureDefaultFunder(db, me);
      const ok = rows.filter((r) => r.status === "imported").length;
      logActivity(db, me, "wallets.import", `${ok} importadas · ${rows.length - ok} con incidencias`);
      return { rows, wallets: listWallets(db, me, false) };
    });

    // REQ-WAL-004 / 007: rol (asignado a mano, nunca cambia solo), archivar/restaurar, renombrar
    app.patch("/wallets", async (req) => {
      const body = PatchWalletsBody.parse(req.body);
      const db = ctx.db();
      const me = uid(req);
      const mine = ownedWallets(db, me, body.ids);
      db.transaction(() => {
        for (const w of mine) {
          if (body.role !== undefined) db.prepare("UPDATE wallet SET role = ? WHERE id = ? AND user_id = ?").run(body.role, w.id, me);
          if (body.archived !== undefined) {
            if (body.archived && w.is_default_funder) throw Object.assign(new Error("No se puede archivar el funder predeterminado."), { statusCode: 409 });
            db.prepare("UPDATE wallet SET archived = ? WHERE id = ? AND user_id = ?").run(body.archived ? 1 : 0, w.id, me);
          }
          if (body.label !== undefined && body.ids.length === 1) db.prepare("UPDATE wallet SET label = ? WHERE id = ? AND user_id = ?").run(body.label, w.id, me);
        }
      })();
      return { wallets: listWallets(db, me, true) };
    });

    // REQ-WAL-006: exportar queda en el registro de actividad (sin la clave). Multiusuario: sin reconfirmar la
    // contraseña (decisión de Nicol, 2026-12-14: producto de prueba).
    app.post("/wallets/export", async (req) => {
      const { ids } = ExportBody.parse(req.body);
      const db = ctx.db();
      const me = uid(req);
      ownedWallets(db, me, ids);
      const get = db.prepare("SELECT id, label, address, encrypted_key FROM wallet WHERE id = ? AND user_id = ?");
      const keys = ids.map((id) => {
        const r = get.get(id, me) as { id: string; label: string; address: string; encrypted_key: Buffer } | undefined;
        if (!r) throw notFound("Wallet no encontrada.");
        return { id: r.id, label: r.label, address: r.address, secretKey: vault.revealKey(r.id, r.encrypted_key) };
      });
      logActivity(db, me, "wallets.export", `Exportadas ${keys.length} claves: ${keys.map((k) => k.address.slice(0, 4) + "…" + k.address.slice(-4)).join(", ")}`);
      return { keys };
    });

    // REQ-WAL-007 / REQ-FUND-004: borrar nunca el funder predeterminado
    app.delete("/wallets", async (req) => {
      const { ids } = ExportBody.parse(req.body);
      const db = ctx.db();
      const me = uid(req);
      const mine = ownedWallets(db, me, ids);
      if (mine.some((w) => w.is_default_funder)) throw Object.assign(new Error("No se puede borrar el funder predeterminado. Elige otro predeterminado antes."), { statusCode: 409 });
      const inOps = db
        .prepare(`SELECT 1 FROM operation_item i JOIN operation o ON o.id = i.op_id JOIN wallet w ON w.address IN (i.from_addr, i.to_addr) WHERE o.status IN ('RUNNING','PAUSED') AND o.user_id = ? AND w.user_id = ? AND w.id IN (${ids.map(() => "?").join(",")}) LIMIT 1`)
        .get(me, me, ...ids);
      if (inOps) throw Object.assign(new Error("Hay wallets usadas por un movimiento en curso o en pausa. Termínalo o espera a que acabe."), { statusCode: 409 });
      const active = db.prepare("SELECT config FROM launch WHERE user_id = ? AND status IN ('CREATING','CREATED','BUYING','PAUSED')").all(me) as { config: string }[];
      const inLaunch = active.some((l) => {
        const c = JSON.parse(l.config) as { devWalletId: string; holders: { walletId: string }[] };
        return ids.includes(c.devWalletId) || c.holders.some((h) => ids.includes(h.walletId));
      });
      if (inLaunch) throw Object.assign(new Error("Hay wallets que forman parte de un lanzamiento en curso o en pausa."), { statusCode: 409 });
      const busy = db.prepare("SELECT config FROM task WHERE user_id = ? AND status IN ('RUNNING','PAUSED','IDLE')").all(me) as { config: string }[];
      if (busy.some((t) => ids.some((id) => t.config.includes(id)))) throw Object.assign(new Error("Hay wallets usadas por una tarea activa."), { statusCode: 409 });
      db.prepare(`DELETE FROM wallet WHERE user_id = ? AND id IN (${ids.map(() => "?").join(",")})`).run(me, ...ids);
      logActivity(db, me, "wallets.delete", `${ids.length} wallets borradas`);
      return { wallets: listWallets(db, me, true) };
    });

    // REQ-FUND-001: siempre hay un funder predeterminado
    app.post("/funders/default", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.body);
      const db = ctx.db();
      const me = uid(req);
      const [w] = ownedWallets(db, me, [id]);
      if (w.kind !== "funder" || w.archived) throw Object.assign(new Error("No es un funder activo."), { statusCode: 400 });
      db.transaction(() => {
        db.prepare("UPDATE wallet SET is_default_funder = 0 WHERE user_id = ? AND kind = 'funder'").run(me);
        db.prepare("UPDATE wallet SET is_default_funder = 1 WHERE id = ? AND user_id = ?").run(id, me);
      })();
      return { wallets: listWallets(db, me, false) };
    });

    // ── Carpetas (REQ-WAL-003): una wallet puede estar en varias ──
    const folders = (userId: string): FolderDto[] => ctx.db().prepare("SELECT id, name, created_at AS createdAt FROM folder WHERE user_id = ? ORDER BY created_at").all(userId) as FolderDto[];
    app.get("/folders", async (req) => ({ folders: folders(uid(req)) }));
    app.post("/folders", async (req) => {
      const { name } = FolderBody.parse(req.body);
      const me = uid(req);
      try {
        ctx.db().prepare("INSERT INTO folder(id, name, created_at, user_id) VALUES(?, ?, ?, ?)").run(randomUUID(), name, Date.now(), me);
      } catch {
        throw Object.assign(new Error("Ya existe una carpeta con ese nombre."), { statusCode: 409 });
      }
      return { folders: folders(me) };
    });
    app.patch("/folders/:id", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const { name } = FolderBody.parse(req.body);
      const me = uid(req);
      ownedFolder(ctx.db(), me, id);
      try {
        ctx.db().prepare("UPDATE folder SET name = ? WHERE id = ? AND user_id = ?").run(name, id, me);
      } catch {
        throw Object.assign(new Error("Ya existe una carpeta con ese nombre."), { statusCode: 409 });
      }
      return { folders: folders(me) };
    });
    app.delete("/folders/:id", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const me = uid(req);
      ownedFolder(ctx.db(), me, id);
      ctx.db().prepare("DELETE FROM folder WHERE id = ? AND user_id = ?").run(id, me);
      return { folders: folders(me), wallets: listWallets(ctx.db(), me, false) };
    });
    app.post("/folders/:id/members", async (req) => {
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const { walletIds, op } = FolderMembersBody.parse(req.body);
      const db = ctx.db();
      const me = uid(req);
      ownedFolder(db, me, id);
      ownedWallets(db, me, walletIds);
      const stmt = op === "add" ? db.prepare("INSERT OR IGNORE INTO wallet_folder(wallet_id, folder_id) VALUES(?, ?)") : db.prepare("DELETE FROM wallet_folder WHERE wallet_id = ? AND folder_id = ?");
      db.transaction(() => walletIds.forEach((w) => stmt.run(w, id)))();
      return { wallets: listWallets(db, me, false) };
    });
  };
