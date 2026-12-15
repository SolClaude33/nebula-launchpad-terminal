"use client";

// La foto de un token y su marcador. Un solo marcador sobrio para toda la app (Nicol, 2026-12-15: los orbes con
// degradado «están feos»): superficie neutra con el mismo radio que la foto, las iniciales del símbolo en gris y peso
// medio o, sin símbolo, un icono de línea. Nunca «?». La foto se pinta encima cuando ya cargó (sin parpadeo: mientras
// tanto se ve el marcador). La sirve la API local (`lib/token-image.ts`), que la guarda en disco.
import { ImageIcon } from "lucide-react";
import { useTokenImage } from "@/lib/token-image";

/** Hasta dos letras o cifras del símbolo (una en tamaños muy pequeños); "" si no tiene ninguna. */
export function tokenInitials(symbol: string | null | undefined, size: number) {
  return (symbol ?? "").replace(/[^\p{L}\p{N}]/gu, "").slice(0, size < 22 ? 1 : 2).toUpperCase();
}

/**
 * `mint` pide la foto a la API; `src` la da ya hecha (la imagen del borrador). `rounded` es la clase de radio, la
 * misma que lleve la foto en ese sitio.
 */
export function TokenMark({ mint, src, symbol, size = 32, rounded = "rounded-full", className = "" }: { mint?: string | null; src?: string | null; symbol?: string | null; size?: number; rounded?: string; className?: string }) {
  const fetched = useTokenImage(src ? null : mint);
  const url = src || fetched;
  const initials = tokenInitials(symbol, size);
  return (
    <span aria-hidden className={`relative inline-grid shrink-0 place-items-center overflow-hidden bg-surface-2 font-medium text-muted ${rounded} ${className}`} style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.36)) }}>
      {initials ? <span className="leading-none tracking-[-0.01em]">{initials}</span> : <ImageIcon style={{ width: size * 0.46, height: size * 0.46 }} strokeWidth={1.6} />}
      {url && (
        // eslint-disable-next-line @next/next/no-img-element -- blob: o data: local, no pasa por el optimizador
        <img
          key={url}
          src={url}
          alt=""
          onLoad={(e) => e.currentTarget.setAttribute("data-ok", "")}
          className="absolute inset-0 size-full object-cover opacity-0 transition-opacity duration-150 data-[ok]:opacity-100"
        />
      )}
    </span>
  );
}

/** La foto de un token en las listas (lanzamientos, dashboard, tracker, comisiones, automatizaciones, paleta). */
export function TokenAvatar({ mint, symbol, size = 32, className = "" }: { mint: string | null | undefined; symbol?: string | null; size?: number; className?: string }) {
  return <TokenMark mint={mint} symbol={symbol} size={size} className={className} />;
}
