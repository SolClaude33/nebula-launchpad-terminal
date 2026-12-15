"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { Globe, ShieldCheck, TriangleAlert } from "lucide-react";
import { BrandMark, BrandWordmark } from "@/components/brand";
import { BRAND } from "@/lib/brand";
import { publicProfile } from "@/lib/session";

/**
 * Marco de las pantallas de acceso (/login, /account/password): siempre en oscuro. Negro, con el limbo de un planeta
 * abajo (un arco de luz muy fino) y nada más. `warp` es el momento de entrar: el halo del logotipo se enciende y todo sale.
 */
const noop = () => () => {};

export function VaultFrame({ children, warp = false, leaving = false }: { children: React.ReactNode; warp?: boolean; leaving?: boolean }) {
  const [profile, setProfile] = useState<"test" | "mainnet" | null>(null);
  const host = useSyncExternalStore(noop, () => location.host, () => "");
  useEffect(() => {
    document.documentElement.dataset.theme = "dark";
    publicProfile().then(setProfile);
  }, []);
  return (
    <main data-warp={warp} className="vault relative min-h-[var(--vh100)] overflow-hidden bg-black text-fg">
      <div aria-hidden className="vault-limb" />

      <header className="relative z-10 flex items-center justify-between px-8 py-6">
        <div className="flex items-center gap-2.5 text-[12.5px] text-faint">
          <BrandMark size={22} />
          <span>
            <span className="font-semibold text-fg">{BRAND}</span> · acceso por invitación
          </span>
        </div>
        <div className="flex items-center gap-2">
          {profile === null ? null : profile === "mainnet" ? (
            <span className="chip chip-sell">Perfil mainnet · fondos reales</span>
          ) : (
            <span className="chip chip-warn">
              <TriangleAlert className="size-3" aria-hidden /> Perfil de pruebas
            </span>
          )}
          {host && (
            <span className="chip num">
              <Globe className="size-3" aria-hidden /> {host}
            </span>
          )}
        </div>
      </header>

      <section className={`relative z-10 mx-auto flex min-h-[calc(var(--vh100)-160px)] max-w-[440px] flex-col items-center justify-center px-6 transition-[opacity,transform,filter] duration-500 ${leaving ? "scale-[1.04] opacity-0 blur-sm" : ""}`}>
        {children}
      </section>

      <footer className="relative z-10 flex items-center justify-between px-8 pb-6 text-[12px] text-faint">
        <span className="flex items-center gap-2">
          <ShieldCheck className="size-3.5 text-buy" aria-hidden /> Cada cuenta ve solo sus wallets. Las claves van cifradas en el servidor.
        </span>
      </footer>
    </main>
  );
}

/** `compact`: el logotipo más pequeño y sin el lema, para formularios largos (cambio de contraseña). */
export function Wordmark({ sub, compact = false }: { sub: string; compact?: boolean }) {
  return (
    <>
      <div className="rise flex flex-col items-center" style={{ animationDelay: "120ms" }}>
        <h1 className={compact ? "text-[72px] [@media(max-height:800px)]:text-[56px]" : "text-[104px] [@media(max-height:800px)]:text-[76px]"}>
          <BrandWordmark halo />
        </h1>
        {!compact && <p className="mt-5 text-[12.5px] font-medium text-faint [@media(max-height:800px)]:mt-3">Lanza · compra en el bloque · sal a tu hora</p>}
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
