"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Loader2, PauseCircle, Play, ServerCrash } from "lucide-react";
import { api } from "@/lib/api";
import { useAppearance } from "@/lib/appearance";
import { useSession } from "@/lib/session";
import { useBalancesPolling } from "@/lib/chain";
import type { SessionStatus } from "@nebula/shared";

/**
 * Protege el shell: sin sesión → /login; con la contraseña temporal → /account/password. Relee la sesión cada 15 s, así
 * una sesión cerrada por el administrador (o caducada) sale de la app sin esperar a la siguiente acción.
 * `primed`: la sesión que ya venía en la página (`lib/prime.ts`); con ella la app se pinta sin esperar a la primera lectura.
 */
export function SessionGate({ children, primed }: { children: React.ReactNode; primed: string | null }) {
  const router = useRouter();
  const pathname = usePathname();
  const status = useSession((s) => s.status);
  const error = useSession((s) => s.error);
  const refresh = useSession((s) => s.refresh);
  const loadAppearance = useAppearance((s) => s.load);

  // Solo en el navegador y solo si aún no hay sesión: el almacén es común a todo el proceso en el servidor
  useLayoutEffect(() => {
    if (primed && !useSession.getState().status) useSession.getState().set(JSON.parse(primed) as SessionStatus);
  }, [primed]);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 15_000);
    return () => clearInterval(id);
  }, [refresh]);

  useEffect(() => {
    loadAppearance(status?.user.id ?? null);
  }, [status?.user.id, loadAppearance]);

  useEffect(() => {
    if (status?.user.mustChangePassword) router.replace(`/account/password?next=${encodeURIComponent(pathname + window.location.search)}`);
  }, [status, router, pathname]);

  if (error && !status && error.code !== "BAD_SESSION") return <ApiDown message={error.message} />;
  if (!status || status.user.mustChangePassword) return <div className="skeleton m-6 h-[60vh]" aria-busy="true" aria-label="Comprobando la sesión" />;
  return <SignedIn status={status}>{children}</SignedIn>;
}

function SignedIn({ status, children }: { status: SessionStatus; children: React.ReactNode }) {
  useBalancesPolling();
  return (
    <>
      {children}
      {status.paused.length > 0 && <PausedDialog status={status} />}
    </>
  );
}

function ApiDown({ message }: { message: string }) {
  return (
    <div className="mx-auto mt-24 max-w-md text-center">
      <ServerCrash className="mx-auto size-8 text-warn" aria-hidden />
      <h2 className="font-display mt-4 text-[28px]">El servidor no responde</h2>
      <p className="mt-2 text-[13.5px] text-muted">{message}</p>
      <p className="mt-4 text-[12.5px] text-faint">Se vuelve a intentar cada 15 s.</p>
    </div>
  );
}

/** REQ-VAULT-003 / REQ-AUTO-008: tras un reinicio del servidor se lista lo que se pausó y cada cosa se reanuda solo si la confirmas. */
function PausedDialog({ status }: { status: SessionStatus }) {
  const set = useSession((s) => s.set);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const confirmPause = async (item?: SessionStatus["paused"][number]) => {
    setBusy(item ? `${item.kind}:${item.id}` : "all");
    setError("");
    try {
      if (item) {
        const { id, kind } = item;
        const path = kind === "lanzamiento" ? `/launches/${id}/resume` : kind === "orden" ? `/trade/${id}/resume` : kind === "reclamo" ? `/rewards/${id}/resume` : kind === "rent" ? `/reclaim/${id}/resume` : kind === "automatización" ? `/automations/${id}/resume` : `/operations/${id}/resume`;
        await api(path, { method: "POST", body: {} });
      }
      set(await api<SessionStatus>("/auth/paused/ack", { method: "POST", body: item ? { ids: [item.id] } : {} }));
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(null);
  };
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="paused-title" className="fixed inset-0 z-[95] grid place-items-center bg-black/55 backdrop-blur-sm">
      <div className="glass rise w-[480px] max-w-[calc(100vw-16px)] rounded-[var(--radius-lg)] p-5 shadow-[var(--shadow-float)]">
        <h3 id="paused-title" className="flex items-center gap-2 text-[16px] font-semibold">
          <PauseCircle className="size-5 text-warn" aria-hidden /> Esto quedó en pausa
        </h3>
        <p className="mt-1 text-[13px] text-muted">Se pausó al reiniciar el servidor. Nada que mueva fondos se reanuda sin tu confirmación; al reanudar no se repite lo que ya se envió.</p>
        <ul className="mt-4 space-y-1.5">
          {status.paused.map((p) => (
            <li key={`${p.kind}:${p.id}`} className="flex items-center gap-2 rounded-[var(--radius-sm)] border border-line bg-surface-2/50 px-3 py-2 text-[13px]">
              <span className="flex-1">{p.label}</span>
              <span className="chip h-5 px-1.5 text-[10.5px]">{p.kind}</span>
              {["operación", "lanzamiento", "orden", "reclamo", "automatización", "rent"].includes(p.kind) ? (
                <button onClick={() => confirmPause(p)} disabled={!!busy} className="btn h-7 px-2.5 text-[12px]">
                  {busy === `${p.kind}:${p.id}` ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Play className="size-3.5" aria-hidden />}
                  Reanudar
                </button>
              ) : (
                <span className="text-[11.5px] text-faint">se reanuda desde su pantalla</span>
              )}
            </li>
          ))}
        </ul>
        {error && <p role="alert" className="mt-2 text-[12.5px] text-sell">{error}</p>}
        <div className="mt-5 flex justify-end">
          <button autoFocus onClick={() => confirmPause()} disabled={!!busy} className="btn h-9 px-4 text-[13px]">
            Mantener el resto en pausa
          </button>
        </div>
      </div>
    </div>
  );
}
