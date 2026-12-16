// Panel de administrador (docs/MULTIUSUARIO.md, bloque 4): lecturas de todas las cuentas, solo para el admin.
// Nunca salen direcciones, saldos, firmas ni nada de las wallets: solo recuentos por cuenta y la carga del sistema.
import type { AdminSystem, AdminUser, AuditEntry, UserRole } from "@nebula/shared";
import type { DB } from "./db";

type Row = {
  id: string;
  username: string;
  role: UserRole;
  disabled: number;
  must_change_password: number;
  created_at: number;
  last_login_at: number | null;
  sessions: number;
  wallets: number;
  launches: number;
  orders: number;
  automations: number;
  running: number;
};

const RUNNING_LAUNCH = "('CREATING','CREATED','BUYING')";

export function listUsers(db: DB, now = Date.now()): AdminUser[] {
  const rows = db
    .prepare(
      // owner: el panel recuenta por cuenta (cada subconsulta filtra su user_id); no devuelve filas de nadie
      `SELECT u.id, u.username, u.role, u.disabled, u.must_change_password, u.created_at, u.last_login_at,
        (SELECT COUNT(*) FROM app_session s WHERE s.user_id = u.id AND s.expires_at > @now) AS sessions,
        (SELECT COUNT(*) FROM wallet w WHERE w.user_id = u.id AND w.archived = 0) AS wallets,
        (SELECT COUNT(*) FROM launch l WHERE l.user_id = u.id) AS launches,
        (SELECT COUNT(*) FROM trade_order o WHERE o.user_id = u.id) AS orders,
        (SELECT COUNT(*) FROM task t WHERE t.user_id = u.id) AS automations,
        (SELECT COUNT(*) FROM launch l WHERE l.user_id = u.id AND l.status IN ${RUNNING_LAUNCH})
          + (SELECT COUNT(*) FROM trade_order o WHERE o.user_id = u.id AND o.status = 'RUNNING')
          + (SELECT COUNT(*) FROM task t WHERE t.user_id = u.id AND t.status = 'RUNNING') AS running
      FROM app_user u ORDER BY u.created_at, u.username`,
    )
    .all({ now }) as Row[];
  return rows.map(toAdminUser);
}

export function adminUser(db: DB, id: string, now = Date.now()) {
  return listUsers(db, now).find((u) => u.id === id) ?? null;
}

const toAdminUser = (r: Row): AdminUser => ({
  id: r.id,
  username: r.username,
  role: r.role,
  disabled: r.disabled === 1,
  mustChangePassword: r.must_change_password === 1,
  createdAt: r.created_at,
  lastLoginAt: r.last_login_at,
  sessions: r.sessions,
  wallets: r.wallets,
  launches: r.launches,
  orders: r.orders,
  automations: r.automations,
  running: r.running,
});

export function systemLoad(db: DB, extra: { vanityRunning: number; liveIndexers: number; limits: AdminSystem["limits"]; grpc?: AdminSystem["grpc"] }, now = Date.now()): AdminSystem {
  const n = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;
  return {
    load: {
      // owner: carga del sistema, recuento de todas las cuentas
      launchesRunning: n(`SELECT COUNT(*) AS n FROM launch WHERE status IN ${RUNNING_LAUNCH}`),
      // owner: carga del sistema, recuento de todas las cuentas
      launchesScheduled: n("SELECT COUNT(*) AS n FROM launch WHERE schedule_state = 'WAITING'"),
      // owner: carga del sistema, recuento de todas las cuentas
      ordersRunning: n("SELECT COUNT(*) AS n FROM trade_order WHERE status = 'RUNNING'"),
      // owner: carga del sistema, recuento de todas las cuentas
      automationsRunning: n("SELECT COUNT(*) AS n FROM task WHERE status = 'RUNNING'"),
      vanityRunning: extra.vanityRunning,
      liveIndexers: extra.liveIndexers,
      sessions: n("SELECT COUNT(*) AS n FROM app_session WHERE expires_at > ?", now),
    },
    limits: extra.limits,
    grpc: extra.grpc,
  };
}

/** Registro del sistema (altas, logins, ajustes globales…), lo más reciente primero. Nunca lleva datos de wallets. */
export function auditLog(db: DB, limit = 200): AuditEntry[] {
  return db
    .prepare("SELECT a.id, a.at, a.kind, a.detail, u.username AS actor FROM audit_log a LEFT JOIN app_user u ON u.id = a.actor_id ORDER BY a.id DESC LIMIT ?")
    .all(Math.max(1, Math.min(limit, 500))) as AuditEntry[];
}
