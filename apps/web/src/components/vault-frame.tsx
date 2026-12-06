"use client";

import { useEffect } from "react";
import { HardDrive, ShieldCheck, TriangleAlert } from "lucide-react";
import { BrandMark, BrandWordmark } from "@/components/brand";
import { BRAND } from "@/lib/brand";
import { useVault } from "@/lib/vault";

/**
 * Marco de las pantallas de bóveda (/setup, /unlock): siempre en oscuro. Negro, con el limbo de un planeta abajo
 * (un arco de luz muy fino) y nada más. `warp` es el momento de abrir: el halo del logotipo se enciende y todo sale.
 */
export function VaultFrame({ children, warp = false, leaving = false }: { children: React.ReactNode; warp?: boolean; leaving?: boolean }) {
  const profile = useVault((s) => s.status?.profile);
  useEffect(() => {
    document.documentElement.dataset.theme = "dark";
  }, []);
  return (
    <main data-warp={warp} className="vault relative min-h-[var(--vh100)] overflow-hidden bg-black text-fg">
      <div aria-hidden className="vault-limb" />

      <header className="relative z-10 flex items-center justify-between px-8 py-6">
        <div className="flex items-center gap-2.5 text-[12.5px] text-faint">
          <BrandMark size={22} />
          <span>
            <span className="font-semibold text-fg">{BRAND}</span> · terminal local · v0.3
          </span>
        </div>
        <div className="flex items-center gap-2">
          {profile === "mainnet" ? (
            <span className="chip chip-sell">Perfil mainnet · fondos reales</span>
          ) : (
            <span className="chip chip-warn">
              <TriangleAlert className="size-3" aria-hidden /> Perfil de pruebas
            </span>
          )}
          <span className="chip num">
            <HardDrive className="size-3" aria-hidden /> 127.0.0.1
          </span>
        </div>
      </header>

      <section className={`relative z-10 mx-auto flex min-h-[calc(var(--vh100)-160px)] max-w-[440px] flex-col items-center justify-center px-6 transition-[opacity,transform,filter] duration-500 ${leaving ? "scale-[1.04] opacity-0 blur-sm" : ""}`}>
        {children}
      </section>

      <footer className="relative z-10 flex items-center justify-between px-8 pb-6 text-[12px] text-faint">
        <span className="flex items-center gap-2">
          <ShieldCheck className="size-3.5 text-buy" aria-hidden /> Las claves nunca salen de este equipo
        </span>
        <span className="num">~/.nebula/{profile ?? "…"}</span>
      </footer>
    </main>
  );
}

export function Wordmark({ sub }: { sub: string }) {
  return (
    <>
      <div className="rise flex flex-col items-center" style={{ animationDelay: "120ms" }}>
        <h1 className="text-[104px]">
          <BrandWordmark halo />
        </h1>
        <p className="mt-5 text-[12.5px] font-medium text-faint">Lanza · compra en el bloque · sal a tu hora</p>
      </div>
      <p className="rise mt-3 max-w-[360px] text-center text-[17px] leading-[1.35] tracking-[-0.022em] text-muted" style={{ animationDelay: "180ms" }}>
        {sub}
      </p>
    </>
  );
}

/** Estimación de fortaleza sencilla y local: longitud, variedad y patrones obvios. 0–4. */
export function strength(pw: string) {
  if (!pw) return 0;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  let score = pw.length >= 20 ? 3 : pw.length >= 16 ? 2 : pw.length >= 12 ? 1 : 0;
  if (classes >= 3) score++;
  if (/(.)\1{3,}/.test(pw) || /^(?:1234|qwer|abcd|pass|contra)/i.test(pw)) score = Math.max(0, score - 2);
  return Math.min(4, score);
}
export const STRENGTH_LABEL = ["Muy débil", "Débil", "Aceptable", "Fuerte", "Muy fuerte"];
