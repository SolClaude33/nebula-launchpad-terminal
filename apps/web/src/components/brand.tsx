// Marca de Nébula. La idea: el acento de «Nébula» es un cometa. Cabeza de luz de estrella (cálida) y cola que va
// del violeta al cian. El símbolo es ese cometa sobre una tesela oscura; el logotipo lleva el mismo cometa como tilde.
import { useId } from "react";

/** Símbolo: el cometa sobre su tesela. `bare` lo dibuja sin tesela (para usarlo dentro de otros elementos). */
export function NebulaMark({ size = 28, bare = false, className }: { size?: number; bare?: boolean; className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className={className}>
      <defs>
        <linearGradient id={`${id}t`} x1="6.5" y1="26.5" x2="22.5" y2="9.5" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#7C5CFF" stopOpacity="0" />
          <stop offset="0.42" stopColor="#7C5CFF" />
          <stop offset="1" stopColor="#22D3EE" />
        </linearGradient>
        <radialGradient id={`${id}n`} cx="0.22" cy="0.86" r="0.95">
          <stop offset="0" stopColor="#7C5CFF" stopOpacity="0.5" />
          <stop offset="0.55" stopColor="#7C5CFF" stopOpacity="0.08" />
          <stop offset="1" stopColor="#7C5CFF" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}h`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#FFF1D0" stopOpacity="0.55" />
          <stop offset="1" stopColor="#FFF1D0" stopOpacity="0" />
        </radialGradient>
      </defs>
      {!bare && (
        <>
          <rect width="32" height="32" rx="9" fill="#0B0C16" />
          <rect width="32" height="32" rx="9" fill={`url(#${id}n)`} />
          <rect x="0.5" y="0.5" width="31" height="31" rx="8.5" fill="none" stroke="#fff" strokeOpacity="0.13" />
          <circle cx="8.2" cy="8" r="0.8" fill="#fff" opacity="0.45" />
          <circle cx="25.4" cy="24.6" r="0.6" fill="#fff" opacity="0.35" />
        </>
      )}
      {/* cola */}
      <path d="M18.4 7.6 Q13.2 17.8 6.2 26.8 Q14.8 19.4 24.6 13.4 Z" fill={`url(#${id}t)`} />
      {/* halo y cabeza */}
      <circle cx="21.6" cy="10.4" r="7.2" fill={`url(#${id}h)`} />
      <circle cx="21.6" cy="10.4" r="4.3" fill="#FFF4DC" />
    </svg>
  );
}

/**
 * Logotipo: «Nébula» en la tipografía de marca, con el cometa como tilde de la é. Se lee como texto normal
 * (`aria-label`); el dibujo es decorativo. El tamaño lo da el `font-size` del contenedor.
 */
export function NebulaWordmark({ className = "" }: { className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <span role="img" aria-label="Nébula" className={`font-brand inline-flex items-baseline leading-none ${className}`}>
      <span aria-hidden>N</span>
      <span aria-hidden className="relative">
        e
        <svg viewBox="0 0 20 14" className="pointer-events-none absolute bottom-[0.64em] left-[0.2em] h-[0.4em] w-[0.58em] overflow-visible">
          <defs>
            <linearGradient id={`${id}a`} x1="1" y1="13" x2="15" y2="4" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#7C5CFF" stopOpacity="0" />
              <stop offset="0.5" stopColor="#7C5CFF" />
              <stop offset="1" stopColor="#22D3EE" />
            </linearGradient>
          </defs>
          <path d="M12.6 1.4 Q7 7.4 0.6 13.4 Q9 9.6 17.4 6.6 Z" fill={`url(#${id}a)`} />
          <circle cx="15.2" cy="3.8" r="3.6" fill="var(--star)" />
        </svg>
      </span>
      <span aria-hidden>bula</span>
    </span>
  );
}

/** Símbolo y logotipo juntos (barra lateral, pantallas de bóveda). */
export function NebulaLockup({ size = 28, className = "" }: { size?: number; className?: string }) {
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <NebulaMark size={size} className="shrink-0 drop-shadow-[0_0_14px_rgba(124,92,255,0.35)]" />
      <NebulaWordmark className="text-[0.68em]" />
    </span>
  );
}
