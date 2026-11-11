"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Activity,
  Bot,
  ChevronsLeft,
  Coins,
  Landmark,
  LayoutDashboard,
  Layers,
  Radar,
  Rocket,
  ScrollText,
  Settings,
  Wallet,
} from "lucide-react";
import { fmtLamports, useChain } from "@/lib/chain";
import { api } from "@/lib/api";
import { useVault } from "@/lib/vault";
import type { WalletDto } from "@nebula/shared";
import { NebulaMark, NebulaWordmark } from "@/components/brand";

type Item = { label: string; href: string; icon: React.ComponentType<{ className?: string }>; ready?: boolean; match?: string };

const NAV: { group: string; items: Item[] }[] = [
  {
    group: "Operar",
    items: [
      { label: "Dashboard", href: "/", icon: LayoutDashboard, ready: true },
      { label: "Lanzar token", href: "/launch/new", icon: Rocket, ready: true, match: "/launch/" },
      { label: "Lanzamientos", href: "/launches", icon: Layers, ready: true, match: "/launches" },
      { label: "Live", href: "/t", icon: Activity, ready: true, match: "/t" },
    ],
  },
  {
    group: "Fondos",
    items: [
      { label: "Wallets", href: "/wallets", icon: Wallet, ready: true },
      { label: "Funder", href: "/funder", icon: Landmark, ready: true },
      { label: "Comisiones", href: "/rewards", icon: Coins, ready: true },
    ],
  },
  {
    group: "Sistema",
    items: [
      { label: "Automatizaciones", href: "/automations", icon: Bot, ready: true },
      { label: "Actividad", href: "/activity", icon: ScrollText, ready: true },
      { label: "Tracker", href: "/tracker", icon: Radar, ready: true },
      { label: "Ajustes", href: "/settings", icon: Settings, ready: true },
    ],
  },
];

export function Sidebar() {
  const pathname = usePathname();
  const [stored, setCollapsed] = useState(false);
  // En el asistente de lanzamiento la barra arranca plegada: el asistente trae su propio raíl y necesita el ancho.
  // Es solo para esa pantalla; la preferencia guardada no cambia salvo que se pulse el botón en otra página.
  const wizard = pathname.startsWith("/launch/");
  const [override, setOverride] = useState<{ path: string; collapsed: boolean } | null>(null);
  const collapsed = override && override.path === pathname ? override.collapsed : wizard ? true : stored;

  useEffect(() => {
    // Preferencia guardada; sin preferencia, plegada por debajo de 1280 px
    let stored: string | null = null;
    try {
      stored = localStorage.getItem("nebula.sidebar");
    } catch {}
    // eslint-disable-next-line react-hooks/set-state-in-effect -- preferencia local leída tras montar para no romper la hidratación
    setCollapsed(stored ? stored === "1" : window.innerWidth < 1280);
  }, []);

  useEffect(() => {
    document.documentElement.style.setProperty("--sidebar-w", collapsed ? "68px" : "232px");
  }, [collapsed]);

  const toggle = () => {
    if (wizard) return setOverride({ path: pathname, collapsed: !collapsed });
    setCollapsed((c) => {
      try {
        localStorage.setItem("nebula.sidebar", c ? "0" : "1");
      } catch {}
      return !c;
    });
  };

  return (
    <aside
      aria-label="Navegación principal"
      className="fixed inset-y-0 left-0 z-40 flex flex-col border-r border-line bg-[color-mix(in_oklab,var(--surface-1)_88%,transparent)] backdrop-blur-xl transition-[width] duration-200 ease-[var(--ease)]"
      style={{ width: "var(--sidebar-w)" }}
    >
      <Link href="/" aria-label={collapsed ? "Nébula · inicio" : undefined} title="Inicio" className={`flex h-14 items-center gap-2.5 ${collapsed ? "justify-center px-0" : "px-4"}`}>
        <NebulaMark size={30} className="shrink-0 drop-shadow-[0_0_14px_rgba(124,92,255,0.4)]" />
        {!collapsed && <NebulaWordmark className="text-[17px]" />}
      </Link>

      <nav className="scroll-thin flex-1 overflow-y-auto px-2.5 pt-2">
        {NAV.map((g) => (
          <div key={g.group} className="mb-4">
            {!collapsed && <p className="telemetry px-2.5 pb-1.5">{g.group}</p>}
            <ul className="space-y-0.5">
              {g.items.map((it) => {
                // por segmento: «/t» marca Live en /t y /t/<mint>, no en /tracker
                const active = it.match ? pathname === it.match.replace(/\/$/, "") || pathname.startsWith(it.match.endsWith("/") ? it.match : `${it.match}/`) : pathname === it.href;
                const Icon = it.icon;
                const inner = (
                  <>
                    {active && <span aria-hidden className="absolute top-2 bottom-2 -left-2.5 w-[3px] rounded-r-full bg-gradient-to-b from-accent-b to-accent-a shadow-[0_0_10px_var(--accent-a)]" />}
                    <Icon className={`size-4 shrink-0 ${active ? "text-accent" : ""}`} />
                    {!collapsed && <span className="flex-1 truncate">{it.label}</span>}
                    {!collapsed && !it.ready && <span className="telemetry text-[9.5px] text-faint/70">pronto</span>}
                  </>
                );
                const cls = `relative flex h-9 items-center gap-3 rounded-[var(--radius-sm)] px-2.5 text-[13.5px] transition-colors duration-150 ${
                  active ? "bg-surface-2 text-fg shadow-[0_0_0_1px_var(--border)_inset]" : "text-muted hover:bg-surface-2/70 hover:text-fg"
                } ${collapsed ? "justify-center" : ""}`;
                return (
                  <li key={it.label}>
                    {it.ready ? (
                      <Link href={it.href} className={cls} aria-current={active ? "page" : undefined} title={collapsed ? it.label : undefined}>
                        {inner}
                      </Link>
                    ) : (
                      <span className={`${cls} cursor-not-allowed opacity-60 hover:bg-transparent hover:text-muted`} aria-disabled="true" title={`${it.label} · llega en un bloque posterior`}>
                        {inner}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className="border-t border-line p-2.5">
        {!collapsed && (
          <FunderCard />
        )}
        <button onClick={toggle} className="btn-ghost flex h-9 w-full items-center gap-3 rounded-[var(--radius-sm)] px-2.5 text-[13px]" aria-label={collapsed ? "Expandir barra lateral" : "Plegar barra lateral"}>
          <ChevronsLeft className={`size-4 transition-transform duration-200 ${collapsed ? "rotate-180" : ""} ${collapsed ? "mx-auto" : ""}`} />
          {!collapsed && "Plegar"}
        </button>
      </div>
    </aside>
  );
}

function FunderCard() {
  const unlocked = useVault((s) => s.status?.unlocked);
  const balances = useChain((s) => s.balances);
  const [funder, setFunder] = useState<WalletDto | null>(null);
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
  return (
    <Link href="/funder" className="mb-2 block rounded-[var(--radius-md)] border border-line bg-surface-2/60 p-3 transition-colors hover:border-line-strong">
      <p className="telemetry">Funder · predeterminado</p>
      {funder ? (
        <>
          <p className="num mt-1 text-[17px]">{fmtLamports(balances[funder.address], 3)}</p>
          <p className="num text-[11.5px] text-faint">{funder.address.slice(0, 4)}…{funder.address.slice(-4)}</p>
        </>
      ) : (
        <p className="mt-1 text-[12.5px] text-muted">Aún no hay funder</p>
      )}
    </Link>
  );
}
