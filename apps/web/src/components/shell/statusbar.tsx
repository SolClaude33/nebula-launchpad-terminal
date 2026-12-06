"use client";

// Barra de estado inferior, en todas las pantallas: el RPC (estado y latencia), Jito, el precio de SOL cuando el
// Live lo tiene, el perfil, el tema y el bloqueo. La barra superior ya no repite nada de esto.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Lock, Moon, Sun, TriangleAlert } from "lucide-react";
import { lamToSol, useLive } from "@/lib/live";
import { toast } from "@/lib/toast";
import { forceHeartbeat, useVault } from "@/lib/vault";
import { useChain, useChainStatusPolling } from "@/lib/chain";
import { storedTheme, useTheme } from "@/lib/theme";

export function StatusBar() {
  const router = useRouter();
  const theme = useTheme((s) => s.theme);
  const setTheme = useTheme((s) => s.set);
  const status = useVault((s) => s.status);
  const readAt = useVault((s) => s.readAt);
  const vaultLock = useVault((s) => s.lock);
  const [now, setNow] = useState(() => Date.now());

  const lock = useCallback(async () => {
    try {
      await vaultLock();
      toast({ tone: "info", title: "Bóveda bloqueada", body: "Las claves se han borrado de la memoria. Las tareas en curso quedan en pausa." });
    } catch {}
    router.push("/unlock");
  }, [router, vaultLock]);

  // Cuenta atrás local entre lecturas del estado; el bloqueo real lo decide el servidor (REQ-VAULT-003)
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const left = status?.lockInSec != null ? Math.max(0, status.lockInSec - Math.floor((now - readAt) / 1000)) : 0;

  // Ctrl+Shift+L bloquea
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        void lock();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lock]);

  // Lee el tema guardado al montar y lo aplica (sin escribir: un montaje nunca pisa la preferencia).
  useEffect(() => {
    setTheme(storedTheme(), false);
  }, [setTheme]);

  const mm = String(Math.max(0, Math.floor(left / 60))).padStart(2, "0");
  const ss = String(Math.max(0, left % 60)).padStart(2, "0");
  // Sin bloqueo automático (0 = nunca) no hay cuenta atrás: el botón solo bloquea a mano.
  const autoLock = status?.lockInSec != null;
  const warn = autoLock && left <= 60;

  return (
    <>
      <footer aria-label="Estado" className="statusbar shell-anim" style={{ left: "var(--sidebar-w)" }}>
        <RpcStatus />
        <JitoStatus />
        <SolPrice />
        <span className="telemetry ml-auto text-[10px]">{status?.profile === "mainnet" ? "mainnet" : "perfil de pruebas"}</span>
        <button onClick={() => setTheme(theme === "dark" ? "light" : "dark")} aria-label={theme === "dark" ? "Cambiar a tema claro" : "Cambiar a tema oscuro"} title={theme === "dark" ? "Tema claro" : "Tema oscuro"}>
          {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
        </button>
        <button onClick={lock} title="Bloquear ahora (Ctrl+Shift+L)">
          <Lock className="size-3" aria-hidden />
          {autoLock ? (
            <>
              <span className={`num ${warn ? "text-warn" : ""}`}>
                {mm}:{ss}
              </span>
              <span className="sr-only">para el bloqueo automático. Bloquear ahora.</span>
            </>
          ) : (
            <span>
              Bloquear<span className="sr-only"> ahora</span>
            </span>
          )}
        </button>
      </footer>

      {autoLock && warn && left > 0 && (
        <div role="alert" className="rise fixed top-16 left-1/2 z-[70] flex -translate-x-1/2 items-center gap-3 rounded-[var(--radius-md)] border border-warn/30 bg-surface-1 px-4 py-2.5 text-[13px] shadow-[var(--shadow-float)]">
          <TriangleAlert className="size-4 text-warn" aria-hidden />
          La bóveda se bloquea en <span className="num text-warn">{left} s</span> por inactividad.
          <button className="btn h-8 px-3" onClick={forceHeartbeat}>
            Posponer
          </button>
        </div>
      )}
    </>
  );
}

function RpcStatus() {
  useChainStatusPolling();
  const st = useChain((s) => s.status);
  if (!st)
    return (
      <span>
        <span className="size-1.5 rounded-full bg-faint" aria-hidden /> RPC…
      </span>
    );
  if (st.mode === "off")
    return (
      <Link href="/settings" className="text-warn" title={st.error ?? "Sin RPC"}>
        <span className="size-1.5 rounded-full bg-warn" aria-hidden /> RPC sin configurar
      </Link>
    );
  return (
    <span className={st.healthy ? "text-buy" : "text-sell"} title={`${st.host ?? ""}${st.usingBackup ? " · respaldo" : ""}${st.mode === "mock" ? " · simulado" : ""}`}>
      <span className={`size-1.5 rounded-full ${st.healthy ? "bg-buy" : "bg-sell"}`} aria-hidden />
      {st.healthy ? (
        <>
          Conectado · <span className="num">RPC {st.latencyMs ?? "—"} ms</span>
        </>
      ) : (
        "RPC caído"
      )}
      {st.usingBackup && <span className="text-warn">· respaldo</span>}
      {st.mode === "mock" && <span className="text-muted">· simulado</span>}
    </span>
  );
}

/** Propina de Jito activa (por transacción) o apagado; enlaza a Ajustes. */
function JitoStatus() {
  const j = useChain((s) => s.status?.jito);
  if (!j) return null;
  const tip = BigInt(j.tipLamports ?? "0");
  return (
    <Link href="/settings" title={j.enabled ? `Propina por transacción${j.simulated ? " (simulada en pruebas)" : ""}. Se cambia en Ajustes.` : "Jito apagado. Se activa en Ajustes."}>
      Jito
      {j.enabled && tip > 0n ? <span className="num text-fg">{lamToSol(tip).toLocaleString("es-ES", { maximumFractionDigits: 6 })} SOL</span> : <span className="text-faint">apagado</span>}
    </Link>
  );
}

/** Precio SOL/USD del oráculo (Pyth) que usa el Live; sin precio aún, no se muestra. */
function SolPrice() {
  const p = useLive((s) => s.solUsd);
  if (!p) return null;
  return (
    <span title={`Pyth SOL/USD · publicado ${new Date(p.publishedAt).toLocaleString("es-ES")}`}>
      SOL <span className="num text-fg">${p.usd.toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
    </span>
  );
}
