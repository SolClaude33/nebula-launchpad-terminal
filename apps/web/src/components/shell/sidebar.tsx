"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import {
  Activity,
  Bot,
  PanelLeft,
  Coins,
  Landmark,
  LayoutDashboard,
  Layers,
  Radar,
  Rocket,
  ScrollText,
  Search,
  Settings,
  UsersRound,
  Wallet,
} from "lucide-react";
import { BrandMark, BrandWordmark } from "@/components/brand";
import { BRAND } from "@/lib/brand";
import { useCommandPalette } from "./command-palette";
import { useSession } from "@/lib/session";

type Item = { label: string; href: string; icon: React.ComponentType<{ className?: string; strokeWidth?: number }>; ready?: boolean; match?: string; adminOnly?: boolean };

const NAV: { group: string; items: Item[] }[] = [
  {
    group: "Operar",
    items: [
      { label: "Dashboard", href: "/", icon: LayoutDashboard, ready: true },
      { label: "Live", href: "/t", icon: Activity, ready: true, match: "/t" },
      { label: "Lanzamientos", href: "/launches", icon: Layers, ready: true, match: "/launches" },
      { label: "Tracker", href: "/tracker", icon: Radar, ready: true },
      { label: "Automatizaciones", href: "/automations", icon: Bot, ready: true },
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
      { label: "Actividad", href: "/activity", icon: ScrollText, ready: true },
      { label: "Ajustes", href: "/settings", icon: Settings, ready: true },
      // la API responde 403 a cualquier otra cuenta: esto solo evita enseñar un enlace que no sirve
      { label: "Administración", href: "/admin", icon: UsersRound, ready: true, match: "/admin", adminOnly: true },
    ],
  },
];

/** La acción principal, fija al pie del panel. */
const LAUNCH: Item = { label: "Lanzar", href: "/launch/new", icon: Rocket, ready: true, match: "/launch/" };

export function Sidebar() {
  const pathname = usePathname();
  const isAdmin = useSession((s) => s.status?.user.role === "admin");
  const [stored, setCollapsed] = useState(false);
  // En el Live de un token la barra arranca plegada: el gráfico y la tabla de wallets necesitan todo el ancho.
  // Es solo para esa pantalla; la preferencia guardada no cambia salvo que se pulse el botón en otra página.
  const wizard = /^\/t\/.+/.test(pathname);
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
    // la primera colocación va sin animación (ver `.shell-anim`)
    // tras dos fotogramas pintados: si no se ha pintado aún el ancho bueno, activar la transición lo animaría
    let b = 0;
    const a = requestAnimationFrame(() => (b = requestAnimationFrame(() => (document.documentElement.dataset.shell = "ready"))));
    return () => {
      cancelAnimationFrame(a);
      cancelAnimationFrame(b);
    };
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

  const isActive = (it: Item) => (it.match ? pathname === it.match.replace(/\/$/, "") || pathname.startsWith(it.match.endsWith("/") ? it.match : `${it.match}/`) : pathname === it.href);

  const launching = isActive(LAUNCH);

  // Panel flotante (el de macOS reciente): una pieza redondeada, separada de los bordes, sobre el negro.
  return (
    <aside aria-label="Navegación principal" className="shell-anim fixed top-2 bottom-2 left-2 z-40 flex flex-col overflow-hidden rounded-[var(--radius-xl)] border border-line bg-surface-1" style={{ width: "calc(var(--sidebar-w) - 12px)" }}>
      <div className={`flex h-12 shrink-0 items-center ${collapsed ? "justify-center" : "justify-between pr-2 pl-3.5"}`}>
        <Link href="/" aria-label={collapsed ? `${BRAND} · inicio` : undefined} title="Inicio" className="flex items-center gap-2 text-fg">
          {collapsed ? <BrandMark size={24} bare className="shrink-0" /> : <BrandWordmark className="text-[21px]" tag="beta" />}
        </Link>
        {!collapsed && (
          <button onClick={toggle} className="btn-ghost grid size-8 place-items-center rounded-full" aria-label="Plegar barra lateral">
            <PanelLeft className="size-4" />
          </button>
        )}
      </div>

      {/* Buscar (Ctrl+K): tokens, wallets y acciones */}
      <div className={`shrink-0 ${collapsed ? "px-2 pb-1" : "px-2.5 pb-1.5"}`}>
        {collapsed && (
          <button onClick={toggle} className="btn-ghost mx-auto mb-1 grid size-9 place-items-center rounded-full" aria-label="Expandir barra lateral">
            <PanelLeft className="size-4" />
          </button>
        )}
        <button
          onClick={() => useCommandPalette.getState().setOpen(true)}
          aria-label={collapsed ? "Buscar tokens, wallets o acciones (Ctrl+K)" : undefined}
          title={collapsed ? "Buscar · Ctrl+K" : "Buscar tokens, wallets o acciones"}
          className={`flex h-8 items-center gap-2 rounded-[var(--radius-sm)] bg-fill text-[13px] text-muted transition-colors hover:bg-fill-hi hover:text-fg ${collapsed ? "mx-auto w-9 justify-center" : "w-full px-2.5"}`}
        >
          <Search className="size-3.5 shrink-0" aria-hidden />
          {!collapsed && (
            <>
              <span className="flex-1 text-left">Buscar</span>
              <span className="text-[11px] text-faint">Ctrl K</span>
            </>
          )}
        </button>
      </div>

      <nav className="scroll-thin flex-1 overflow-y-auto px-2.5 pt-2">
        {NAV.map((g) => (
          <div key={g.group} className="mb-3">
            {!collapsed && <p className="px-2 pb-1 text-[11px] font-semibold text-faint">{g.group}</p>}
            <ul className="space-y-px">
              {g.items.filter((it) => !it.adminOnly || isAdmin).map((it) => {
                // por segmento: «/t» marca Live en /t y /t/<mint>, no en /tracker
                const active = isActive(it);
                const Icon = it.icon;
                return (
                  <li key={it.label}>
                    <Link
                      href={it.href}
                      className={`relative flex h-8 items-center gap-2.5 rounded-[var(--radius-sm)] px-2 text-[13.5px] transition-colors duration-150 ${active ? "bg-fill-hi font-medium text-fg" : "text-muted hover:bg-fill hover:text-fg"} ${collapsed ? "justify-center" : ""}`}
                      aria-current={active ? "page" : undefined}
                      title={collapsed ? it.label : undefined}
                    >
                      {/* sobria a petición de Nicol (2026-11-12): iconos de línea, sin azulejos de color; solo «Lanzar» lleva color */}
                      <Icon className={`size-4 shrink-0 ${active ? "text-pick" : ""}`} />
                      {!collapsed && <span className="flex-1 truncate">{it.label}</span>}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>

      <div className={`shrink-0 ${collapsed ? "p-2" : "p-2.5"}`}>
        <Link href={LAUNCH.href} aria-current={launching ? "page" : undefined} title={collapsed ? LAUNCH.label : undefined} className={`btn btn-primary h-9 gap-2 text-[13.5px] font-semibold ${collapsed ? "mx-auto w-9 px-0" : "w-full"}`}>
          <Rocket className="size-4 shrink-0" />
          {!collapsed && LAUNCH.label}
        </Link>
        {!collapsed && <p className="mt-2 text-center text-[10.5px] text-faint">v0.4 · acceso por invitación</p>}
      </div>
    </aside>
  );
}
