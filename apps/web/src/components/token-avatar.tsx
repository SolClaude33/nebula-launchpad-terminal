"use client";

// La foto de un token en las listas (lanzamientos, dashboard, tracker, comisiones, automatizaciones, paleta).
// Mientras carga, o si el token no tiene imagen, se ven las iniciales del símbolo. La foto la sirve la API local
// (`lib/token-image.ts`), que la guarda en disco: solo sale a buscarla la primera vez.
import { useTokenImage } from "@/lib/token-image";

export function TokenAvatar({ mint, symbol, size = 32, className = "" }: { mint: string | null | undefined; symbol?: string | null; size?: number; className?: string }) {
  const src = useTokenImage(mint);
  return (
    <span aria-hidden className={`relative inline-grid shrink-0 place-items-center overflow-hidden rounded-full border border-line bg-surface-2 font-semibold text-fg ${className}`} style={{ width: size, height: size, fontSize: Math.max(8, size * 0.31) }}>
      {(symbol || "?").slice(0, size < 22 ? 1 : 3)}
      {/* eslint-disable-next-line @next/next/no-img-element -- blob: local, no pasa por el optimizador */}
      {src && <img src={src} alt="" className="absolute inset-0 size-full object-cover" />}
    </span>
  );
}
