import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export type DB = Database.Database;

export const MIGRATIONS: string[] = [
  `
  CREATE TABLE vault_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version INTEGER NOT NULL,
    kdf TEXT NOT NULL,            -- JSON {alg, opslimit, memlimit}
    salt BLOB NOT NULL,
    wrapped_dek BLOB NOT NULL,    -- nonce(12) | ciphertext | tag(16)
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE wallet (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    address TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('wallet','funder')),
    role TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    is_default_funder INTEGER NOT NULL DEFAULT 0,
    encrypted_key BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE folder (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
  CREATE TABLE wallet_folder (
    wallet_id TEXT NOT NULL REFERENCES wallet(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL REFERENCES folder(id) ON DELETE CASCADE,
    PRIMARY KEY (wallet_id, folder_id)
  );
  CREATE TABLE setting_secret (name TEXT PRIMARY KEY, ciphertext BLOB NOT NULL);
  CREATE TABLE activity_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL);
  CREATE TABLE task (
    id TEXT PRIMARY KEY, type TEXT NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL,
    config TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  `,
  `
  -- Claves de mint (REQ-LAUNCH-006): se generan y sellan antes de enviar la creación
  CREATE TABLE mint_key (id TEXT PRIMARY KEY, address TEXT NOT NULL UNIQUE, encrypted_key BLOB NOT NULL, created_at INTEGER NOT NULL);
  -- NFR-TX-001/004/005: cada envío se registra ANTES de emitirse, con su idempotency key
  CREATE TABLE tx (
    idempotency_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    signature TEXT,
    last_valid_block_height INTEGER,
    status TEXT NOT NULL CHECK (status IN ('SENT','CONFIRMED','FAILED','EXPIRED')),
    error_code TEXT,
    error TEXT,
    fee_lamports INTEGER,
    payer TEXT NOT NULL,
    mint TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX tx_status ON tx(status);
  `,
  `
  -- REQ-WAL-008: movimientos de fondos como operaciones del servidor (siguen aunque se cierre el modal)
  CREATE TABLE operation (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('transfer','withdraw','disperse','collect')),
    status TEXT NOT NULL CHECK (status IN ('PREVIEW','RUNNING','PAUSED','COMPLETED','PARTIAL','FAILED')),
    plan TEXT NOT NULL,
    fee_total INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE operation_item (
    op_id TEXT NOT NULL REFERENCES operation(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    chunk INTEGER NOT NULL,
    from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    lamports INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING','OK','FAILED','SKIPPED')),
    signature TEXT,
    reason TEXT,
    PRIMARY KEY (op_id, idx)
  );
  -- REQ-FUND-003: direcciones externas guardadas
  CREATE TABLE address_book (address TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL);
  `,
  `
  -- REQ-LAUNCH-016: un lanzamiento por borrador (draftId), con su máquina de estados persistida
  CREATE TABLE launch (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('PREPARED','CREATING','CREATED','BUYING','DONE','FAILED','PAUSED')),
    paused_from TEXT,
    config TEXT NOT NULL,
    preflight_fp TEXT,
    mint TEXT NOT NULL,
    create_sig TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE launch_buy (
    launch_id TEXT NOT NULL REFERENCES launch(id) ON DELETE CASCADE,
    ord INTEGER NOT NULL,
    wallet_id TEXT NOT NULL,
    lamports INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING','OK','FAILED','SKIPPED')),
    tokens TEXT,
    signature TEXT,
    reason TEXT,
    PRIMARY KEY (launch_id, ord)
  );
  -- Metadatos y medios en el almacén local del perfil de pruebas (direccionados por hash)
  CREATE TABLE ipfs_local (cid TEXT PRIMARY KEY, content_type TEXT NOT NULL, bytes BLOB NOT NULL, created_at INTEGER NOT NULL);
  `,
  `
  -- REQ-LIVE-001: trades indexados por mint (WS de logs + sondeo de firmas). Un evento por (firma, índice).
  CREATE TABLE live_trade (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    mint TEXT NOT NULL,
    signature TEXT NOT NULL,
    idx INTEGER NOT NULL,
    venue TEXT NOT NULL CHECK (venue IN ('curve','pumpswap')),
    side TEXT NOT NULL CHECK (side IN ('buy','sell')),
    lamports TEXT NOT NULL,
    tokens TEXT NOT NULL,
    user TEXT NOT NULL,
    ts INTEGER NOT NULL,
    slot INTEGER NOT NULL,
    mc TEXT NOT NULL,
    UNIQUE (mint, signature, idx)
  );
  CREATE INDEX live_trade_mint ON live_trade(mint, seq);
  CREATE INDEX live_trade_user ON live_trade(mint, user);
  -- firmas ya procesadas (con o sin eventos) para no volver a pedirlas
  CREATE TABLE live_sig (mint TEXT NOT NULL, signature TEXT NOT NULL, PRIMARY KEY (mint, signature));
  CREATE TABLE live_mint (mint TEXT PRIMARY KEY, newest TEXT, backfilled INTEGER NOT NULL DEFAULT 0, completed_at INTEGER, migrated_pool TEXT, updated_at INTEGER NOT NULL);
  -- REQ-LIVE-002/003: órdenes multi-wallet del ticket y del Instant Trade, con resultado por wallet
  CREATE TABLE trade_order (
    id TEXT PRIMARY KEY,
    mint TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy','sell')),
    status TEXT NOT NULL CHECK (status IN ('RUNNING','PAUSED','COMPLETED','PARTIAL','FAILED')),
    config TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE trade_order_item (
    order_id TEXT NOT NULL REFERENCES trade_order(id) ON DELETE CASCADE,
    ord INTEGER NOT NULL,
    wallet_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING','OK','FAILED','SKIPPED')),
    amount TEXT,
    result TEXT,
    signature TEXT,
    reason TEXT,
    PRIMARY KEY (order_id, ord)
  );
  -- REQ-REW-001/002: reclamos de comisiones de creador con confirmación y verificación en cadena
  CREATE TABLE claim (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('PREVIEW','RUNNING','PAUSED','COMPLETED','PARTIAL','FAILED')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE claim_item (
    claim_id TEXT NOT NULL REFERENCES claim(id) ON DELETE CASCADE,
    ord INTEGER NOT NULL,
    wallet_id TEXT NOT NULL,
    address TEXT NOT NULL,
    expected TEXT NOT NULL,
    -- coste total simulado (fee de red + cuentas nuevas que crea el reclamo) y solo la fee de red
    fee TEXT NOT NULL,
    network_fee TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING','OK','FAILED','SKIPPED')),
    received TEXT,
    left_after TEXT,
    signature TEXT,
    reason TEXT,
    PRIMARY KEY (claim_id, ord)
  );
  `,
  `
  -- REQ-AUTO-001…010: automatizaciones sobre la tabla task (estado de ejecución en JSON) y una fila por
  -- ejecución que apunta a su orden hija (trade_order con id auto-<tarea>-<generación>-<n>)
  ALTER TABLE task ADD COLUMN mint TEXT;
  ALTER TABLE task ADD COLUMN state TEXT NOT NULL DEFAULT '{}';
  CREATE INDEX task_mint ON task(mint, status);
  CREATE TABLE task_run (
    task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    order_id TEXT NOT NULL,
    target INTEGER,
    mc_usd REAL,
    at INTEGER NOT NULL,
    PRIMARY KEY (task_id, generation, seq)
  );
  -- REQ-AUTO-007: reintentos por wallet (pasos tras el primero)
  ALTER TABLE trade_order_item ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- REQ-DASH-001: fees del pad por trade y, por cada envío propio confirmado, la fee real y la
  -- variación de SOL de las wallets propias leídas de la cadena (así el P&L cuadra con las transacciones)
  ALTER TABLE live_trade ADD COLUMN fee TEXT NOT NULL DEFAULT '0';
  ALTER TABLE tx ADD COLUMN chain_fee INTEGER;
  ALTER TABLE tx ADD COLUMN own_delta INTEGER;
  ALTER TABLE tx ADD COLUMN indexed_at INTEGER;
  ALTER TABLE tx ADD COLUMN block_time INTEGER;
  CREATE INDEX tx_mint ON tx(mint, status);
  `,
  `
  -- REQ-LAUNCH-004: borradores del asistente en el servidor (sobreviven a reinicios y a otro navegador).
  -- REQ-LAUNCH-020: lanzamientos archivados.
  CREATE TABLE launch_draft (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    symbol TEXT NOT NULL DEFAULT '',
    archived INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  ALTER TABLE launch ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- REQ-LAUNCH-015: lanzamiento programado. Un lanzamiento PREPARED (dry-run en verde) con hora:
  -- WAITING → (a su hora, bóveda abierta) FIRED; bóveda bloqueada → PAUSED; cancelado hasta T−10 s.
  ALTER TABLE launch ADD COLUMN scheduled_at INTEGER;
  ALTER TABLE launch ADD COLUMN schedule_state TEXT CHECK (schedule_state IN ('WAITING','PAUSED','FIRED','FAILED'));
  ALTER TABLE launch ADD COLUMN schedule_error TEXT;
  `,
  `
  -- REQ-LAUNCH-018 / REQ-AUTO-009: presets de lanzamiento y de tareas (sin identidad del token ni mint)
  CREATE TABLE preset (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('launch','task')),
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX preset_kind_name ON preset(kind, name COLLATE NOCASE);
  `,
  `
  -- REQ-LIVE-006: tracker (lista de seguimiento de tokens)
  CREATE TABLE tracked (mint TEXT PRIMARY KEY, added_at INTEGER NOT NULL);
  `,
  `
  -- F2 · bloque 5: propina de Jito de cada envío propio (0 sin Jito), para el P&L (REQ-DASH-001)
  ALTER TABLE tx ADD COLUMN tip_lamports INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- REQ-REW-003: recargar desde el funder predeterminado la fee del reclamo a las wallets sin SOL.
  -- topup = lo que se transfiere (se queda en la wallet), topup_fee = la fee de esa transferencia (la paga el funder)
  ALTER TABLE claim ADD COLUMN funder_id TEXT;
  ALTER TABLE claim_item ADD COLUMN topup TEXT;
  ALTER TABLE claim_item ADD COLUMN topup_fee TEXT;
  ALTER TABLE claim_item ADD COLUMN topup_signature TEXT;
  `,
  `
  -- REQ-WAL-010: recuperar rent (cerrar cuentas de token vacías). Una fila por transacción (una dueña, hasta
  -- CLOSE_CHUNK cuentas); expected = neto simulado para el destino, received = medido en cadena
  CREATE TABLE reclaim (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('PREVIEW','RUNNING','PAUSED','COMPLETED','PARTIAL','FAILED')),
    to_wallet_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE reclaim_item (
    reclaim_id TEXT NOT NULL REFERENCES reclaim(id) ON DELETE CASCADE,
    ord INTEGER NOT NULL,
    wallet_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    accounts TEXT NOT NULL,
    rent TEXT NOT NULL,
    expected TEXT NOT NULL,
    fee TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING','OK','FAILED','SKIPPED')),
    received TEXT,
    signature TEXT,
    reason TEXT,
    PRIMARY KEY (reclaim_id, ord)
  );
  `,
  `
  -- Bundle de lanzamiento frente a snipe. Las filas anteriores son snipe (compras tras crear).
  ALTER TABLE launch_buy ADD COLUMN role TEXT NOT NULL DEFAULT 'snipe';
  `,
  `
  -- Ventas programadas del lanzamiento: una por wallet de bundle o de snipe (nunca la dev), a una hora fija contada
  -- desde que la creación entra en un bloque. due_at se fija al confirmarse la creación.
  CREATE TABLE launch_sell (
    launch_id TEXT NOT NULL,
    wallet_id TEXT NOT NULL,
    after_ms INTEGER NOT NULL,
    pct REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    due_at INTEGER,
    order_id TEXT,
    reason TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (launch_id, wallet_id)
  );
  `,
  `
  -- Venta programada por market cap: mc_usd es el objetivo en USD (NULL = por tiempo, con after_ms)
  ALTER TABLE launch_sell ADD COLUMN mc_usd REAL;
  `,
  `
  -- Multiusuario (docs/MULTIUSUARIO.md, bloque 1): cuentas creadas por el admin, sesiones por cookie,
  -- retardo de login y auditoría del sistema (separada de activity_log, que es de cada usuario).
  CREATE TABLE app_user (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pw_hash TEXT NOT NULL,                 -- Argon2id (crypto_pwhash_str)
    role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
    disabled INTEGER NOT NULL DEFAULT 0,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    password_reset_by_admin INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE app_session (
    id_hash TEXT PRIMARY KEY,              -- SHA-256 del token; el token solo vive en la cookie
    user_id TEXT NOT NULL REFERENCES app_user(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX app_session_user ON app_session(user_id);
  CREATE TABLE auth_throttle (key TEXT PRIMARY KEY, fails INTEGER NOT NULL, next_at INTEGER NOT NULL);
  CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor_id TEXT, kind TEXT NOT NULL, detail TEXT NOT NULL);
  -- Envoltura de la DEK: 'password' (bóveda local antigua, Argon2id) o 'master' (NOX_MASTER_KEY del servidor)
  ALTER TABLE vault_meta ADD COLUMN wrap TEXT NOT NULL DEFAULT 'password';
  `,
  `
  -- Multiusuario, bloque 2 (docs/MULTIUSUARIO.md): cada fila de usuario lleva su dueño. '' = sin asignar
  -- (filas de antes de las cuentas; al arrancar se asignan al primer admin). Las tablas hijas heredan el dueño
  -- de su madre. Corre con las claves foráneas apagadas (ver migrate) porque reconstruye tablas con hijas.
  ALTER TABLE wallet ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX wallet_user ON wallet(user_id);
  ALTER TABLE task ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX task_user ON task(user_id);
  ALTER TABLE mint_key ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX mint_key_user ON mint_key(user_id);
  ALTER TABLE operation ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX operation_user ON operation(user_id);
  ALTER TABLE launch ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX launch_user ON launch(user_id);
  ALTER TABLE launch_draft ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX launch_draft_user ON launch_draft(user_id);
  ALTER TABLE preset ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX preset_user ON preset(user_id);
  ALTER TABLE trade_order ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX trade_order_user ON trade_order(user_id);
  ALTER TABLE claim ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX claim_user ON claim(user_id);
  ALTER TABLE reclaim ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX reclaim_user ON reclaim(user_id);
  ALTER TABLE activity_log ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX activity_log_user ON activity_log(user_id);
  ALTER TABLE tx ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
  CREATE INDEX tx_user ON tx(user_id);
  -- Unicidades que pasan a ser por usuario: hay que reconstruir (crear, copiar, borrar, renombrar).
  CREATE TABLE folder_new (id TEXT PRIMARY KEY, user_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (user_id, name));
  INSERT INTO folder_new(id, user_id, name, created_at) SELECT id, '', name, created_at FROM folder;
  DROP TABLE folder;
  ALTER TABLE folder_new RENAME TO folder;
  CREATE TABLE address_book_new (user_id TEXT NOT NULL DEFAULT '', address TEXT NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, address));
  INSERT INTO address_book_new(user_id, address, label, created_at) SELECT '', address, label, created_at FROM address_book;
  DROP TABLE address_book;
  ALTER TABLE address_book_new RENAME TO address_book;
  CREATE TABLE tracked_new (user_id TEXT NOT NULL DEFAULT '', mint TEXT NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (user_id, mint));
  INSERT INTO tracked_new(user_id, mint, added_at) SELECT '', mint, added_at FROM tracked;
  DROP TABLE tracked;
  ALTER TABLE tracked_new RENAME TO tracked;
  DROP INDEX preset_kind_name;
  CREATE UNIQUE INDEX preset_kind_name ON preset(user_id, kind, name COLLATE NOCASE);
  -- Ajustes de cada usuario (slippage, priority fee, propina, teclado, tema); los globales siguen en kv.
  CREATE TABLE user_setting (user_id TEXT PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE, value TEXT NOT NULL);
  `,
  // Multiusuario (revisión de los bloques 2 y 3): los ids que elige el cliente (borrador = lanzamiento, preset,
  // orden, tarea, envío o quema de tokens) quedan reservados para su cuenta para siempre, aunque la fila se borre.
  // Se reservan de forma síncrona antes de la primera espera: dos cuentas nunca comparten un id.
  `
  CREATE TABLE client_id (kind TEXT NOT NULL, id TEXT NOT NULL, user_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY(kind, id));
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'launch', id, user_id, created_at FROM launch_draft;
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'launch', id, user_id, created_at FROM launch;
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'preset', id, user_id, created_at FROM preset;
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'order', id, user_id, created_at FROM trade_order;
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'task', id, user_id, created_at FROM task;
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at)
    SELECT 'tokenop', substr(idempotency_key, instr(idempotency_key, ':') + 1, instr(substr(idempotency_key, instr(idempotency_key, ':') + 1), ':') - 1), user_id, created_at
    FROM tx WHERE (idempotency_key LIKE 'tsend:%:%' OR idempotency_key LIKE 'burn:%:%');
  `,
  // Revisión de Codex, ronda 2: se reservan también los ids de tareas ya borradas cuyas órdenes hijas o ejecuciones
  // siguen ahí (no se pueden recrear), y un índice por id para la exclusividad entre tipos (`claimId`).
  `
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'task', json_extract(config, '$.taskId'), user_id, created_at FROM trade_order WHERE json_extract(config, '$.taskId') IS NOT NULL;
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT DISTINCT 'task', r.task_id, COALESCE(o.user_id, ''), r.at FROM task_run r LEFT JOIN trade_order o ON o.id = r.order_id;
  CREATE INDEX client_id_by_id ON client_id(id);
  `,
  // owner: reservar las vistas previas de todas las cuentas, conservando el dueño y los choques históricos.
  `
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'operation', id, user_id, created_at FROM operation;
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'claim', id, user_id, created_at FROM claim;
  INSERT OR IGNORE INTO client_id(kind, id, user_id, created_at) SELECT 'reclaim', id, user_id, created_at FROM reclaim;
  `,
  // Perfil de cada cuenta (Dashboard): nombre visible y avatar (imagen pequeña con el tipo comprobado por su firma).
  `
  CREATE TABLE IF NOT EXISTS user_profile (user_id TEXT PRIMARY KEY REFERENCES app_user(id) ON DELETE CASCADE, display_name TEXT NOT NULL DEFAULT '', avatar BLOB, avatar_type TEXT, updated_at INTEGER NOT NULL);
  `,
  // Las bases antiguas marcaban completo el historial al alcanzar las primeras 1.000 firmas.
  // Al reabrir el token se recorren las páginas de nuevo, sin descargar transacciones ya vistas.
  `
  ALTER TABLE live_mint ADD COLUMN oldest TEXT;
  UPDATE live_mint SET newest = NULL, backfilled = 0;
  CREATE INDEX live_trade_time ON live_trade(mint, ts, slot, seq);
  CREATE TABLE live_missing(mint TEXT NOT NULL, signature TEXT NOT NULL, retry_at INTEGER NOT NULL, PRIMARY KEY(mint, signature));
  `,
  // Wallets que el usuario añade a mano a un token: en el Live salen estas y las que ya tienen un papel en él.
  `
  CREATE TABLE project_wallet(user_id TEXT NOT NULL, mint TEXT NOT NULL, wallet_id TEXT NOT NULL REFERENCES wallet(id) ON DELETE CASCADE, added_at INTEGER NOT NULL, PRIMARY KEY(user_id, mint, wallet_id));
  CREATE INDEX project_wallet_wallet ON project_wallet(wallet_id);
  `,
];

/** La migración que pasa a cuentas y a la clave maestra del servidor. */
export const MULTIUSER_MIGRATION = MIGRATIONS.findIndex((m) => m.includes("ALTER TABLE vault_meta ADD COLUMN wrap"));

/** Base de la versión local (bóveda con contraseña): no se migra sola, ni siquiera el esquema. */
export class LegacyDbError extends Error {
  code = "LEGACY_VAULT" as const;
}

export function openDb(dir: string): DB {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "nebula.sqlite"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("synchronous = NORMAL");
  try {
    migrate(db);
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

export function migrate(db: DB) {
  const v = db.pragma("user_version", { simple: true }) as number;
  // Antes de tocar el esquema: una base anterior a las cuentas con una bóveda ya creada está protegida con la
  // contraseña del operador. Se rechaza sin aplicar ninguna migración (la base queda tal cual estaba).
  if (v > 0 && v <= MULTIUSER_MIGRATION && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'vault_meta'").get() && db.prepare("SELECT 1 FROM vault_meta LIMIT 1").get())
    throw new LegacyDbError("Esta base es de la versión local, con una bóveda protegida con contraseña. Migrala con scripts/migrate-multiuser.mjs antes de arrancar el servidor; no se ha cambiado nada.");
  if (v >= MIGRATIONS.length) return;
  // Las migraciones que reconstruyen tablas con hijas (folder → wallet_folder) necesitan las claves foráneas
  // apagadas: con ellas, DROP TABLE borraría en cascada. El pragma no cambia dentro de una transacción.
  const fk = db.pragma("foreign_keys", { simple: true }) as number;
  db.pragma("foreign_keys = OFF");
  try {
    for (let i = v; i < MIGRATIONS.length; i++) {
      db.transaction(() => {
        db.exec(MIGRATIONS[i]);
        const broken = db.pragma("foreign_key_check") as unknown[];
        if (broken.length) throw new Error(`La migración ${i + 1} deja ${broken.length} referencias rotas; no se aplica.`);
        db.pragma(`user_version = ${i + 1}`);
      })();
    }
  } finally {
    db.pragma(`foreign_keys = ${fk ? "ON" : "OFF"}`);
  }
}

/** Tablas con dueño (columna user_id). Las hijas (wallet_folder, *_item, launch_buy/sell, task_run) heredan el de su madre. */
export const OWNED_TABLES = ["wallet", "folder", "task", "mint_key", "operation", "address_book", "launch", "launch_draft", "preset", "tracked", "trade_order", "claim", "reclaim", "activity_log", "tx", "project_wallet"] as const;

/** Filas de antes de las cuentas (user_id = ''): pasan al admin más antiguo. Idempotente. */
export function assignOrphans(db: DB) {
  const admin = db.prepare("SELECT id FROM app_user WHERE role = 'admin' ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
  if (!admin) return 0;
  let n = 0;
  db.transaction(() => {
    for (const t of OWNED_TABLES) n += db.prepare(`UPDATE ${t} SET user_id = ? WHERE user_id = ''`).run(admin.id).changes;
    // owner: los ids reservados de la versión de un solo operador pasan al admin, como sus filas
    n += db.prepare("UPDATE client_id SET user_id = ? WHERE user_id = ''").run(admin.id).changes;
    // claves kv de antes: `paused` (lista de pausas) y `launchMint:<borrador>` / `vanityMint:<borrador>`
    const old = db.prepare("SELECT key, value FROM kv WHERE key IN ('paused', 'paused:') OR (key LIKE 'launchMint:%' AND key NOT LIKE 'launchMint:%:%') OR (key LIKE 'vanityMint:%' AND key NOT LIKE 'vanityMint:%:%')").all() as { key: string; value: string }[];
    for (const r of old) {
      const isPaused = r.key === "paused" || r.key === "paused:";
      const to = isPaused ? `paused:${admin.id}` : r.key.replace(/^(launchMint|vanityMint):/, `$1:${admin.id}:`);
      if (isPaused) {
        const cur = JSON.parse((db.prepare("SELECT value FROM kv WHERE key = ?").get(to) as { value: string } | undefined)?.value ?? "[]") as { id: string }[];
        const add = (JSON.parse(r.value || "[]") as { id: string; kind?: string }[]).filter((p) => !cur.some((c) => c.id === p.id && (c as { kind?: string }).kind === p.kind));
        db.prepare("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(to, JSON.stringify([...cur, ...add]));
      } else db.prepare("INSERT OR IGNORE INTO kv(key, value) VALUES(?, ?)").run(to, r.value);
      db.prepare("DELETE FROM kv WHERE key = ?").run(r.key);
      n++;
    }
  })();
  return n;
}

export const kvGet = (db: DB, key: string) => (db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined)?.value;
export const kvSet = (db: DB, key: string, value: string) => db.prepare("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);

/** Auditoría del sistema (logins, altas, cambios de ajustes globales). Nunca lleva direcciones ni datos de wallets. */
export function audit(db: DB, actorId: string | null, kind: string, detail: string) {
  db.prepare("INSERT INTO audit_log(at, actor_id, kind, detail) VALUES(?, ?, ?, ?)").run(Date.now(), actorId, kind, detail);
}

/** Registro de actividad de UN usuario (lo ve solo él). Lo del sistema va en `audit`. */
export function logActivity(db: DB, userId: string, kind: string, detail: string) {
  db.prepare("INSERT INTO activity_log(at, kind, detail, user_id) VALUES(?, ?, ?, ?)").run(Date.now(), kind, detail, userId);
}
