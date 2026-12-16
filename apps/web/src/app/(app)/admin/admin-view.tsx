"use client";

// /admin (docs/MULTIUSUARIO.md, bloque 4): cuentas, carga del sistema y registro del sistema. Solo el admin (la API
// responde 403 a cualquier otra cuenta). Nunca muestra direcciones, saldos ni nada de las wallets de nadie: solo
// recuentos. Las contraseñas temporales se ven una sola vez, viven en el estado de este componente y se olvidan
// al cerrar el aviso o salir de la página. Los ajustes globales (RPC, Pinata, Jito) siguen en Ajustes.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Check, Copy, KeyRound, Loader2, Power, RefreshCw, ShieldCheck, ShieldOff, UserPlus, UsersRound } from "lucide-react";
import { USERNAME_RE, type AdminSystem, type AdminUser, type AuditEntry, type TempPasswordResult, type UserRole } from "@nebula/shared";
import { api, ApiError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { toast } from "@/lib/toast";
import { ConfirmDialog, Modal } from "@/components/wallets/dialogs";

const full = (t: number | null) => (t ? new Date(t).toLocaleString("es-ES", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "Nunca");
/** Fecha corta (sin año si es el actual); la completa va en el tooltip. */
const when = (t: number | null) => (t ? new Date(t).toLocaleString("es-ES", { day: "2-digit", month: "short", ...(new Date(t).getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}), hour: "2-digit", minute: "2-digit" }) : "Nunca");
/** Por debajo de 90rem los botones de cada cuenta van solo con icono (llevan su nombre accesible y tooltip). */
const ACT_LABEL = "max-[90rem]:sr-only";

type Pending = { kind: "reset" | "disable" | "enable" | "role"; user: AdminUser };

/**
 * Solo monta el panel con una cuenta admin. Si le quitan el rol, el panel se desmonta y su estado (la temporal
 * recién dada incluida) se pierde: al devolverle el rol no reaparece nada.
 */
export function AdminView() {
  const me = useSession((s) => s.status?.user);
  if (!me) return null;
  if (me.role !== "admin")
    return (
      <div className="mx-auto max-w-[980px] p-6">
        <h1 className="font-display text-[22px] tracking-[-0.01em]">Administración</h1>
        <p className="mt-2 text-[13px] text-muted">Solo el administrador puede ver esta página.</p>
      </div>
    );
  return <AdminPanel key={me.id} meId={me.id} />;
}

function AdminPanel({ meId }: { meId: string }) {
  const [users, setUsers] = useState<AdminUser[] | null>(null);
  const [system, setSystem] = useState<AdminSystem | null>(null);
  const [audit, setAudit] = useState<AuditEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  // contraseña temporal recién dada: solo aquí, en memoria, hasta cerrar el aviso
  const [temp, setTemp] = useState<{ username: string; password: string; reset: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const [u, s, a] = await Promise.all([api<AdminUser[]>("/admin/users"), api<AdminSystem>("/admin/system"), api<AuditEntry[]>("/admin/audit?limit=200")]);
      setUsers(u);
      setSystem(s);
      setAudit(a);
      setError(null);
    } catch (e) {
      setError((e as ApiError).message);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- carga inicial desde la API
    void load();
    const id = setInterval(() => void api<AdminSystem>("/admin/system").then(setSystem, () => {}), 10_000);
    return () => clearInterval(id);
  }, [load]);

  const run = async (p: Pending) => {
    const { user } = p;
    try {
      if (p.kind === "reset") {
        const r = await api<TempPasswordResult>(`/admin/users/${user.id}/reset-password`, { method: "POST", body: {} });
        setTemp({ username: user.username, password: r.password, reset: true });
      } else if (p.kind === "role") {
        const role: UserRole = user.role === "admin" ? "user" : "admin";
        await api(`/admin/users/${user.id}/role`, { method: "POST", body: { role } });
        toast({ tone: "buy", title: role === "admin" ? `${user.username} ahora es admin` : `${user.username} ya no es admin` });
      } else {
        await api(`/admin/users/${user.id}/${p.kind}`, { method: "POST", body: {} });
        toast({ tone: "buy", title: p.kind === "disable" ? `Cuenta ${user.username} desactivada` : `Cuenta ${user.username} reactivada` });
      }
    } catch (e) {
      toast({ tone: "error", title: "No se pudo hacer", body: (e as ApiError).message });
    } finally {
      setPending(null);
      void load();
    }
  };

  return (
    <div className="mx-auto max-w-[1180px] p-6 pb-20 min-[106rem]:max-w-[1400px]">
      <div className="flex items-end justify-between gap-4">
        <div>
          <p className="telemetry">Sistema</p>
          <h1 className="font-display mt-1 text-[22px] tracking-[-0.01em]">Administración</h1>
          <p className="mt-1 max-w-[680px] text-[13px] text-muted">
            Cuentas, carga del servidor y registro del sistema. Aquí no se ve nada de las wallets de nadie: ni direcciones, ni saldos, ni claves. La conexión, Yellowstone gRPC, Pinata y Jito se configuran en{" "}
            <Link href="/settings" className="text-accent underline underline-offset-2">
              Ajustes
            </Link>
            .
          </p>
        </div>
        <div className="flex shrink-0 gap-2">
          <button onClick={() => void load()} className="btn h-9 gap-1.5 px-3 text-[12.5px]">
            <RefreshCw className="size-3.5" aria-hidden />
            Actualizar
          </button>
          <button onClick={() => setCreating(true)} className="cta flex h-9 items-center gap-2 px-4 text-[12.5px] font-semibold">
            <UserPlus className="size-4" aria-hidden />
            Nueva cuenta
          </button>
        </div>
      </div>

      {error && <p className="mt-4 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-3 text-[12.5px] text-sell">{error}</p>}

      <LoadSection system={system} />
      <UsersSection users={users} meId={meId} onAction={setPending} />
      <AuditSection audit={audit} />

      {creating && (
        <CreateDialog
          onClose={() => setCreating(false)}
          onCreated={(r) => {
            setCreating(false);
            setTemp({ username: r.user.username, password: r.password, reset: false });
            void load();
          }}
        />
      )}
      {temp && <TempPasswordDialog {...temp} onClose={() => setTemp(null)} />}
      {pending && <ActionConfirm pending={pending} onConfirm={() => run(pending)} onClose={() => setPending(null)} />}
    </div>
  );
}

// ── Carga ─────────────────────────────────────────

function LoadSection({ system }: { system: AdminSystem | null }) {
  const l = system?.load;
  const lim = system?.limits;
  const g = system?.grpc;
  const liveHint = g?.configured ? (g.connected ? `gRPC · ${g.latencyMs ?? "N/D"} ms` : "gRPC reconectando") : "indexers abiertos";
  const tiles: [string, string | number | undefined, string?][] = [
    ["Lanzamientos en curso", l?.launchesRunning, lim ? `máx. ${lim.launchesPerUser} por cuenta` : undefined],
    ["Programados", l?.launchesScheduled],
    ["Órdenes en marcha", l?.ordersRunning, lim ? `máx. ${lim.manualOrdersPerUser} manuales por cuenta` : undefined],
    ["Automatizaciones activas", l?.automationsRunning],
    ["Búsquedas vanity", l && lim ? `${l.vanityRunning} / ${lim.vanityTotal}` : undefined, lim ? `máx. ${lim.vanityPerUser} por cuenta` : undefined],
    ["Tokens en el Live", l?.liveIndexers, liveHint],
    ["Sesiones abiertas", l?.sessions],
  ];
  return (
    <section aria-labelledby="load-t" className="mt-6">
      <h2 id="load-t" className="text-[15px] font-semibold">
        Carga del servidor
      </h2>
      <ul className="mt-3 grid grid-cols-2 gap-2 min-[900px]:grid-cols-4 min-[1200px]:grid-cols-7">
        {tiles.map(([label, value, hint]) => (
          <li key={label} className="panel px-3.5 py-3">
            <p className="text-[11.5px] text-muted">{label}</p>
            {value === undefined ? <div className="skeleton mt-1.5 h-6 w-10" aria-busy="true" /> : <p className="num mt-0.5 text-[22px] font-semibold tracking-[-0.02em]">{value}</p>}
            {hint && <p className="mt-0.5 text-[11px] text-faint">{hint}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ── Cuentas ───────────────────────────────────────

function UsersSection({ users, meId, onAction }: { users: AdminUser[] | null; meId?: string; onAction: (p: Pending) => void }) {
  return (
    <section aria-labelledby="users-t" className="panel mt-6 overflow-hidden">
      <div className="flex items-center gap-2 px-4 pt-4 pb-3">
        <UsersRound className="size-4 text-muted" aria-hidden />
        <h2 id="users-t" className="text-[15px] font-semibold">
          Cuentas
        </h2>
        {users && <span className="num text-[12px] text-faint">{users.length}</span>}
      </div>
      {!users ? (
        <div className="space-y-2 px-4 pb-4">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-10" aria-busy="true" />
          ))}
        </div>
      ) : (
        <div className="relative overflow-x-auto">
          <table className="w-full min-w-[940px] text-[12.5px] [&_th]:whitespace-nowrap">
            <thead>
              <tr className="border-y border-line text-left text-[11.5px] text-muted">
                <th scope="col" className="px-4 py-2 font-medium">Usuario</th>
                <th scope="col" className="px-1.5 py-2 font-medium">Alta</th>
                <th scope="col" className="px-1.5 py-2 font-medium">Último acceso</th>
                <th scope="col" className="px-1.5 py-2 text-right font-medium">Sesiones</th>
                <th scope="col" className="px-1.5 py-2 text-right font-medium">Wallets</th>
                <th scope="col" className="px-1.5 py-2 text-right font-medium">Lanzamientos</th>
                <th scope="col" className="px-1.5 py-2 text-right font-medium">Órdenes</th>
                <th scope="col" className="px-1.5 py-2 text-right font-medium">Automatizaciones</th>
                <th scope="col" className="px-1.5 py-2 text-right font-medium">En marcha</th>
                <th scope="col" className="px-4 py-2 text-right font-medium">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {users.map((u) => {
                const self = u.id === meId;
                return (
                  <tr key={u.id} className={u.disabled ? "text-muted" : ""}>
                    <th scope="row" className="px-4 py-2.5 text-left font-normal">
                      <span className="flex items-center gap-1.5 whitespace-nowrap">
                        <span className="font-medium text-fg">{u.username}</span>
                        {self && <span className="chip h-5 px-1.5 text-[10.5px]">tú</span>}
                        {u.role === "admin" && <span className="chip chip-violet h-5 px-1.5 text-[10.5px]">admin</span>}
                        {u.disabled && <span className="chip chip-sell h-5 px-1.5 text-[10.5px]">desactivada</span>}
                        {!u.disabled && u.mustChangePassword && <span className="chip chip-warn h-5 px-1.5 text-[10.5px]">contraseña temporal</span>}
                      </span>
                    </th>
                    <td className="num px-1.5 py-2.5 text-[11.5px] whitespace-nowrap text-muted" title={full(u.createdAt)}>
                      {when(u.createdAt)}
                    </td>
                    <td className="num px-1.5 py-2.5 text-[11.5px] whitespace-nowrap text-muted" title={full(u.lastLoginAt)}>
                      {when(u.lastLoginAt)}
                    </td>
                    <td className="num px-1.5 py-2.5 text-right">{u.sessions}</td>
                    <td className="num px-1.5 py-2.5 text-right">{u.wallets}</td>
                    <td className="num px-1.5 py-2.5 text-right">{u.launches}</td>
                    <td className="num px-1.5 py-2.5 text-right">{u.orders}</td>
                    <td className="num px-1.5 py-2.5 text-right">{u.automations}</td>
                    <td className={`num px-1.5 py-2.5 text-right ${u.running ? "text-buy" : ""}`}>{u.running}</td>
                    <td className="px-4 py-2">
                      {self ? (
                        <p className="text-right text-[11.5px] whitespace-nowrap">
                          <Link href="/account/password" title="Tu contraseña se cambia en Mi cuenta, con la actual" className="text-accent underline underline-offset-2">
                            Mi cuenta
                          </Link>
                        </p>
                      ) : (
                        <div className="flex justify-end gap-1">
                          <button onClick={() => onAction({ kind: "reset", user: u })} className="btn h-7 gap-1 px-2.5 text-[11.5px] max-[90rem]:w-7 max-[90rem]:px-0" aria-label={`Restablecer la contraseña de ${u.username}`} title="Restablecer la contraseña">
                            <KeyRound className="size-3.5" aria-hidden />
                            <span className={ACT_LABEL}>Contraseña</span>
                          </button>
                          <button onClick={() => onAction({ kind: "role", user: u })} className="btn h-7 gap-1 px-2.5 text-[11.5px] max-[90rem]:w-7 max-[90rem]:px-0" aria-label={u.role === "admin" ? `Quitar el rol de admin a ${u.username}` : `Hacer admin a ${u.username}`} title={u.role === "admin" ? "Quitar admin" : "Hacer admin"}>
                            {u.role === "admin" ? <ShieldOff className="size-3.5" aria-hidden /> : <ShieldCheck className="size-3.5" aria-hidden />}
                            <span className={ACT_LABEL}>{u.role === "admin" ? "Quitar admin" : "Hacer admin"}</span>
                          </button>
                          <button
                            onClick={() => onAction({ kind: u.disabled ? "enable" : "disable", user: u })}
                            className={`btn h-7 gap-1 px-2.5 text-[11.5px] max-[90rem]:w-7 max-[90rem]:px-0 ${u.disabled ? "" : "btn-sell"}`}
                            aria-label={u.disabled ? `Reactivar la cuenta ${u.username}` : `Desactivar la cuenta ${u.username}`}
                            title={u.disabled ? "Reactivar" : "Desactivar"}
                          >
                            <Power className="size-3.5" aria-hidden />
                            <span className={ACT_LABEL}>{u.disabled ? "Reactivar" : "Desactivar"}</span>
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ActionConfirm({ pending, onConfirm, onClose }: { pending: Pending; onConfirm: () => Promise<void>; onClose: () => void }) {
  const u = pending.user;
  const copy: Record<Pending["kind"], { title: string; body: string; label: string; danger?: boolean }> = {
    reset: {
      title: `Restablecer la contraseña de ${u.username}`,
      body: "Se crea una contraseña temporal que verás una sola vez, se cierran todas sus sesiones y, al entrar, tendrá que cambiarla. Verá un aviso de que la restableció el administrador. Sus wallets y lo que tenga en marcha no cambian.",
      label: "Restablecer",
      danger: true,
    },
    disable: {
      title: `Desactivar la cuenta ${u.username}`,
      body: "Se cierran sus sesiones, se cancelan sus búsquedas vanity, se omiten sus ventas programadas y se pausan sus lanzamientos, programados, órdenes y automatizaciones. No se vende nada ni se mueve ningún fondo. Al reactivarla nada se reanuda solo.",
      label: "Desactivar",
      danger: true,
    },
    enable: {
      title: `Reactivar la cuenta ${u.username}`,
      body: "Podrá volver a entrar con su contraseña. Lo que quedó en pausa sigue en pausa hasta que lo reanude.",
      label: "Reactivar",
    },
    role: {
      title: u.role === "admin" ? `Quitar el rol de admin a ${u.username}` : `Hacer admin a ${u.username}`,
      body:
        u.role === "admin"
          ? "Deja de ver esta página y los ajustes globales desde su siguiente petición. Sus wallets no cambian."
          : "Podrá gestionar las cuentas (también la tuya), cambiar los ajustes globales y ver el registro del sistema. Sus wallets siguen siendo solo suyas.",
      label: u.role === "admin" ? "Quitar admin" : "Hacer admin",
      danger: u.role !== "admin",
    },
  };
  const c = copy[pending.kind];
  return <ConfirmDialog title={c.title} body={c.body} danger={c.danger} confirmLabel={c.label} onConfirm={onConfirm} onClose={onClose} />;
}

function CreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (r: TempPasswordResult) => void }) {
  const [username, setUsername] = useState("");
  const [role, setRole] = useState<UserRole>("user");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = username.trim().toLowerCase();
  const valid = USERNAME_RE.test(name);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    try {
      onCreated(await api<TempPasswordResult>("/admin/users", { method: "POST", body: { username: name, role } }));
    } catch (err) {
      setError((err as ApiError).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={<span className="flex items-center gap-2"><UserPlus className="size-4 text-accent" aria-hidden />Nueva cuenta</span>} labelId="create-title" onClose={onClose}>
      <form onSubmit={submit} className="mt-3 space-y-4">
        <div>
          <label htmlFor="new-username" className="mb-1.5 block text-[12.5px] font-medium">
            Usuario
          </label>
          <input id="new-username" autoFocus autoComplete="off" spellCheck={false} value={username} onChange={(e) => (setUsername(e.target.value), setError(null))} className="field h-9 w-full px-3 text-[13px]" aria-describedby="new-username-h" />
          <p id="new-username-h" className={`mt-1 text-[11.5px] ${username && !valid ? "text-sell" : "text-faint"}`}>
            3 a 32 caracteres: minúsculas, dígitos, punto, guion o guion bajo.
          </p>
        </div>
        <div>
          <p id="new-role-l" className="mb-1.5 text-[12.5px] font-medium">
            Rol
          </p>
          <div role="radiogroup" aria-labelledby="new-role-l" className="seg h-8">
            <button type="button" role="radio" aria-checked={role === "user"} onClick={() => setRole("user")} className="px-3 text-[12.5px]">
              Usuario
            </button>
            <button type="button" role="radio" aria-checked={role === "admin"} onClick={() => setRole("admin")} className="px-3 text-[12.5px]">
              Admin
            </button>
          </div>
          <p className="mt-1 text-[11.5px] text-faint">{role === "admin" ? "Gestiona cuentas y ajustes globales. Sus wallets siguen siendo solo suyas." : "Opera con sus propias wallets. No ve nada de las demás cuentas."}</p>
        </div>
        {error && <p role="alert" className="rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-2.5 text-[12px] text-sell">{error}</p>}
        <p className="text-[12px] text-muted">El servidor genera una contraseña temporal que verás una sola vez. Al entrar, la cuenta tendrá que cambiarla.</p>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="btn h-9">
            Cancelar
          </button>
          <button type="submit" disabled={!valid || busy} className="cta flex h-9 items-center gap-1.5 px-4 text-[13px] font-semibold disabled:opacity-50">
            {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            Crear cuenta
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** La temporal, una sola vez. Al cerrar se olvida (no se guarda en ningún almacén ni en el navegador). */
function TempPasswordDialog({ username, password, reset, onClose }: { username: string; password: string; reset: boolean; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(password);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast({ tone: "error", title: "No se pudo copiar", body: "Selecciona la contraseña y cópiala a mano." });
    }
  };
  return (
    <Modal title={<span className="flex items-center gap-2"><KeyRound className="size-4 text-warn" aria-hidden />{reset ? `Contraseña de ${username} restablecida` : `Cuenta ${username} creada`}</span>} labelId="temp-title" onClose={onClose} width={480}>
      <p className="mt-1 text-[13px] text-muted">Contraseña temporal. Solo se muestra ahora: dásela por un canal seguro. Al entrar tendrá que cambiarla.</p>
      <div className="mt-4 flex items-center gap-2">
        <label htmlFor="temp-pw" className="sr-only">
          Contraseña temporal de {username}
        </label>
        <input id="temp-pw" readOnly value={password} onFocus={(e) => e.currentTarget.select()} className="field h-10 min-w-0 flex-1 px-3 font-mono text-[14px] tracking-[0.02em]" />
        <button type="button" onClick={copy} className="btn h-10 gap-1.5 px-3 text-[12.5px]">
          {copied ? <Check className="size-3.5 text-buy" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
          {copied ? "Copiada" : "Copiar"}
        </button>
      </div>
      <div className="mt-5 flex justify-end">
        <button type="button" onClick={onClose} className="cta h-9 px-4 text-[13px] font-semibold">
          Hecho
        </button>
      </div>
    </Modal>
  );
}

// ── Registro del sistema ──────────────────────────

const KIND: Record<string, [string, string?]> = {
  "auth.login": ["Acceso"],
  "auth.fail": ["Acceso fallido", "chip-warn"],
  "user.create": ["Alta", "chip-cyan"],
  "user.bootstrap": ["Admin inicial", "chip-cyan"],
  "user.disable": ["Desactivada", "chip-sell"],
  "user.enable": ["Reactivada", "chip-buy"],
  "user.password": ["Contraseña"],
  "user.reset": ["Restablecida", "chip-warn"],
  "user.role": ["Rol", "chip-violet"],
  "settings.global": ["Ajustes globales"],
  "diagnostics.export": ["Diagnóstico"],
  "vault.backup.auto": ["Copia"],
};

const FILTERS: [string, string, (k: string) => boolean][] = [
  ["all", "Todo", () => true],
  ["auth", "Accesos", (k) => k.startsWith("auth.")],
  ["users", "Cuentas", (k) => k.startsWith("user.")],
  ["system", "Sistema", (k) => !k.startsWith("auth.") && !k.startsWith("user.")],
];

function AuditSection({ audit }: { audit: AuditEntry[] | null }) {
  const [filter, setFilter] = useState("all");
  const test = FILTERS.find((f) => f[0] === filter)![2];
  const items = audit?.filter((a) => test(a.kind));
  return (
    <section aria-labelledby="audit-t" className="panel mt-6">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 pt-4 pb-3">
        <div>
          <h2 id="audit-t" className="text-[15px] font-semibold">
            Registro del sistema
          </h2>
          <p className="mt-0.5 text-[12px] text-muted">Accesos, altas, cambios de cuentas y de ajustes globales. Las últimas 200 entradas. Nunca lleva contraseñas ni datos de wallets.</p>
        </div>
        <div role="tablist" aria-label="Filtrar el registro" className="seg h-8">
          {FILTERS.map(([k, l]) => (
            <button key={k} role="tab" aria-selected={filter === k} onClick={() => setFilter(k)} className="px-3 text-[12.5px]">
              {l}
            </button>
          ))}
        </div>
      </div>
      {!items ? (
        <div className="space-y-2 px-4 pb-4">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton h-8" aria-busy="true" />
          ))}
        </div>
      ) : items.length === 0 ? (
        <p className="border-t border-line px-4 py-10 text-center text-[13px] text-muted">Nada registrado de este tipo todavía.</p>
      ) : (
        <ol tabIndex={0} aria-label="Entradas del registro" className="scroll-thin relative max-h-[420px] divide-y divide-line overflow-y-auto border-t border-line focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent">
          {items.map((a) => {
            const [label, tone] = KIND[a.kind] ?? [a.kind];
            return (
              <li key={a.id} className="grid grid-cols-[150px_130px_110px_minmax(0,1fr)] items-baseline gap-3 px-4 py-2 text-[12.5px]">
                <time dateTime={new Date(a.at).toISOString()} className="num text-[11.5px] text-faint">
                  {new Date(a.at).toLocaleString("es-ES", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" })}
                </time>
                <span className={`chip h-5 w-fit px-1.5 text-[10.5px] ${tone ?? ""}`} title={a.kind}>
                  {label}
                </span>
                <span className="truncate text-muted" title={a.actor ?? "Sistema"}>
                  {a.actor ?? "Sistema"}
                </span>
                <span className="min-w-0 break-words text-fg">{a.detail}</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
