"use client";

// Barra superior: dónde estás y, a la derecha, el funder predeterminado con su saldo, la red y la cuenta (con «Cerrar
// sesión»). El estado del RPC, Jito, el precio de SOL y el tema viven en la barra de estado inferior; la búsqueda, en la lateral.
import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Landmark, LogOut, UserRound } from "lucide-react";
import type { WalletDto } from "@nebula/shared";
import { api } from "@/lib/api";
import { useSession } from "@/lib/session";
import { fmtLamports, useChain } from "@/lib/chain";
import { BRAND } from "@/lib/brand";
import { CommandPalette, useCommandPalette } from "./command-palette";

function titleFor(path: string) {
  if (path.startsWith("/t/")) return ["Live", "Workspace"];
  if (path === "/t") return ["Live", "Abrir token"];
  if (path.startsWith("/launch/")) return ["Lanzar", "Nuevo lanzamiento"];
  if (path.startsWith("/wallets")) return ["Fondos", "Wallets"];
  if (path.startsWith("/rewards")) return ["Fondos", "Comisiones"];
  if (path.startsWith("/settings")) return ["Sistema", "Ajustes"];
  if (path.startsWith("/activity")) return ["Sistema", "Actividad"];
  if (path.startsWith("/admin")) return ["Sistema", "Administración"];
  if (path.startsWith("/automations")) return ["Operar", "Automatizaciones"];
  if (path.startsWith("/fastlaunch")) return ["Operar", "FastLaunch"];
  if (path.startsWith("/tracker")) return ["Operar", "Tracker"];
  if (path.startsWith("/launches/drafts")) return ["Operar", "Borradores"];
  if (path.startsWith("/launches")) return ["Operar", "Lanzamientos"];
  if (path === "/") return ["Operar", "Dashboard"];
  return [BRAND, ""];
}

export function Topbar() {
  const pathname = usePathname();
  const profile = useSession((s) => s.status?.profile);

  // Ctrl+K abre la paleta desde cualquier pantalla
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        useCommandPalette.getState().setOpen(!useCommandPalette.getState().open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const [section, page] = titleFor(pathname);

  return (
    <>
      <header className="sticky top-0 z-30 flex h-11 items-center gap-4 border-b border-line bg-[color-mix(in_oklab,var(--bg)_74%,transparent)] px-4 backdrop-blur-xl backdrop-saturate-150">
        <div className="flex min-w-0 items-baseline gap-2 text-[13px]">
          <span className="text-faint">{section}</span>
          {page && (
            <span aria-hidden className="text-faint">
              ›
            </span>
          )}
          <span className="truncate font-semibold tracking-[-0.015em]">{page}</span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <FunderPill />
          <span className="flex h-7 items-center gap-2 rounded-full bg-fill px-3 text-[12.5px] font-medium" title={profile === "mainnet" ? "Solana mainnet · Pump.fun" : "Cadena local de pruebas · Pump.fun"}>
            <SolanaGlyph className="size-3.5" />
            Solana
            {profile && profile !== "mainnet" && <span className="telemetry text-[9.5px] text-warn">pruebas</span>}
          </span>
          <AccountPill />
        </div>
      </header>
      <CommandPalette />
    </>
  );
}

/** La cuenta con la que se entró: lleva a cambiar la contraseña; al lado, cerrar sesión. */
function AccountPill() {
  const user = useSession((s) => s.status?.user);
  const logout = useSession((s) => s.logout);
  if (!user) return null;
  return (
    <span className="flex h-7 items-center rounded-full bg-fill text-[12.5px]">
      <Link href="/account/password" title="Cambiar la contraseña" className="flex h-full items-center gap-1.5 rounded-l-full pr-2 pl-3 transition-colors hover:bg-fill-hi">
        <UserRound className="size-3.5 text-muted" aria-hidden />
        <span className="sr-only">Cuenta:</span>
        <span className="max-w-[140px] truncate font-medium">{user.username}</span>
        {user.role === "admin" && <span className="telemetry text-[9.5px] text-accent">admin</span>}
      </Link>
      <button type="button" onClick={() => logout()} aria-label="Cerrar sesión" title="Cerrar sesión" className="grid h-full place-items-center rounded-r-full pr-2.5 pl-1.5 text-muted transition-colors hover:bg-fill-hi hover:text-fg">
        <LogOut className="size-3.5" aria-hidden />
      </button>
    </span>
  );
}

/** El funder predeterminado y su saldo, siempre a mano (lleva a Funder). */
function FunderPill() {
  const unlocked = useSession((s) => !!s.status);
  const balances = useChain((s) => s.balances);
  const [funder, setFunder] = useState<WalletDto | null | undefined>(undefined);
  useEffect(() => {
    if (!unlocked) return;
    let alive = true;
    const load = () => api<{ wallets: WalletDto[] }>("/wallets").then((r) => alive && setFunder(r.wallets.find((w) => w.isDefaultFunder) ?? null)).catch(() => {});
    load();
    const id = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [unlocked]);
  if (funder === undefined) return null;
  return (
    <Link href="/wallets?folder=funders" title={funder ? `Funder predeterminado · ${funder.label}` : "Aún no hay funder"} className="flex h-7 items-center gap-2 rounded-full bg-fill px-3 text-[12.5px] transition-colors hover:bg-fill-hi">
      <Landmark className="size-3.5 text-muted" aria-hidden />
      <span className="sr-only">Funder predeterminado:</span>
      {funder ? <span className="num">{fmtLamports(balances[funder.address], 3)}</span> : <span className="text-muted">Sin funder</span>}
    </Link>
  );
}

/** Las tres barras de Solana, con su degradado. Decorativo. */
export function SolanaGlyph({ className, mono = false }: { className?: string; mono?: boolean }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg viewBox="0 0 16 14" className={className} aria-hidden>
      <defs>
        <linearGradient id={id} x1="0" y1="14" x2="16" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#9945FF" />
          <stop offset="1" stopColor="#14F195" />
        </linearGradient>
      </defs>
      <path fill={mono ? "currentColor" : `url(#${id})`} d="M3 0h13l-3 3H0l3-3Zm-3 5.5h13l3 3H3l-3-3ZM3 11h13l-3 3H0l3-3Z" />
    </svg>
  );
}
