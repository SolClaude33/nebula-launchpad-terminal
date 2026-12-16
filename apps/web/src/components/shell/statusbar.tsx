"use client";

// Barra de estado inferior, en todas las pantallas: el RPC (estado y latencia), Jito, el precio de SOL, el perfil y
// el tema. La cuenta y «Cerrar sesión» van en la barra superior.
import { useEffect } from "react";
import Link from "next/link";
import { Moon, Sun } from "lucide-react";
import { lamToSol, useLive } from "@/lib/live";
import { useSession } from "@/lib/session";
import { useChain, useChainStatusPolling } from "@/lib/chain";
import { SolanaGlyph } from "@/components/shell/topbar";
import { storedTheme, useTheme } from "@/lib/theme";

export function StatusBar() {
  const theme = useTheme((s) => s.theme);
  const setTheme = useTheme((s) => s.set);
  const profile = useSession((s) => s.status?.profile);

  // Lee el tema guardado al montar y lo aplica (sin escribir: un montaje nunca pisa la preferencia).
  useEffect(() => {
    setTheme(storedTheme(), false);
  }, [setTheme]);

  return (
    <footer aria-label="Estado" className="statusbar shell-anim" style={{ left: "var(--sidebar-w)" }}>
      <RpcStatus />
      <GrpcStatus />
      <JitoStatus />
      <SolPrice />
      <span className="telemetry ml-auto text-[10px]">{profile === "mainnet" ? "mainnet" : "perfil de pruebas"}</span>
      <button onClick={() => setTheme(theme === "dark" ? "light" : "dark")} aria-label={theme === "dark" ? "Cambiar a tema claro" : "Cambiar a tema oscuro"} title={theme === "dark" ? "Tema claro" : "Tema oscuro"}>
        {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
      </button>
    </footer>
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

/** Estado del streaming Yellowstone gRPC cuando el admin lo tiene configurado. */
function GrpcStatus() {
  const g = useChain((s) => s.status?.grpc);
  const isAdmin = useSession((s) => s.status?.user.role === "admin");
  if (!g?.configured) return null;
  const cls = g.connected ? "text-buy" : "text-warn";
  const title = g.connected
    ? isAdmin && g.streams !== undefined
      ? `Yellowstone gRPC · ${g.streams} streams · ${g.watchedMints ?? 0} tokens`
      : "Yellowstone gRPC activo"
    : "Yellowstone gRPC reconectando (usando WebSocket/sondeo)";
  const body = (
    <>
      <span className={`size-1.5 rounded-full ${g.connected ? "bg-buy" : "bg-warn"}`} aria-hidden />
      gRPC{g.connected && g.latencyMs !== null ? <span className="num"> {g.latencyMs} ms</span> : !g.connected ? " reconectando" : ""}
    </>
  );
  return isAdmin ? (
    <Link href="/settings#grpc" className={cls} title={g.error ? `${title} · ${g.error}` : title}>
      {body}
    </Link>
  ) : (
    <span className={cls} title={title}>
      {body}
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

/** Precio SOL/USD del oráculo (Pyth): el del Live si hay uno abierto y, si no, el de /chain/status; sin precio, no se muestra. */
function SolPrice() {
  const live = useLive((s) => s.solUsd);
  const status = useChain((s) => s.status?.solUsd ?? null);
  const p = live ?? status;
  if (!p) return null;
  return (
    <span title={`Pyth SOL/USD · publicado ${new Date(p.publishedAt).toLocaleString("es-ES")}`}>
      <SolanaGlyph className="size-3" />
      SOL <span className="num text-fg">${p.usd.toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
    </span>
  );
}
