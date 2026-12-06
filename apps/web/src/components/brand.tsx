// Marca de Nox. La idea: un eclipse en su «anillo de diamante»: el disco negro (la pantalla), un filo de luz que lo
// rodea y una sola cuenta brillante. El mismo anillo es la «o» del logotipo, la órbita de la curva en el Live y la
// corona de lo que está en marcha. El símbolo es de un solo color (toma el del texto); el icono va sobre tesela negra.
import { useId } from "react";
import { BRAND } from "@/lib/brand";

/** Símbolo: el anillo con su cuenta. `bare` lo dibuja sin tesela y con el color del texto (barra lateral). */
export function BrandMark({ size = 28, bare = false, className }: { size?: number; bare?: boolean; className?: string }) {
  const id = useId().replace(/:/g, "");
  const ink = bare ? "currentColor" : "#fff";
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className={className}>
      <defs>
        {/* el filo: pleno junto a la cuenta, apagado en el lado opuesto */}
        <linearGradient id={`${id}r`} x1="24" y1="8" x2="8" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={ink} />
          <stop offset="0.55" stopColor={ink} stopOpacity="0.6" />
          <stop offset="1" stopColor={ink} stopOpacity="0.24" />
        </linearGradient>
        <radialGradient id={`${id}h`} cx="22.6" cy="9.4" r="8" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor={ink} stopOpacity="0.55" />
          <stop offset="1" stopColor={ink} stopOpacity="0" />
        </radialGradient>
      </defs>
      {!bare && (
        <>
          <rect width="32" height="32" rx="7.5" fill="#000" />
          <rect x="0.5" y="0.5" width="31" height="31" rx="7" fill="none" stroke="#fff" strokeOpacity="0.16" />
        </>
      )}
      <circle cx="22.6" cy="9.4" r="8" fill={`url(#${id}h)`} />
      <circle cx="16" cy="16" r="9.3" fill="none" stroke={`url(#${id}r)`} strokeWidth="2.2" />
      <circle cx="22.6" cy="9.4" r="2.9" fill={ink} />
    </svg>
  );
}

/**
 * Logotipo: «Nox» con el anillo como «o». Se lee como texto normal (`aria-label`); el dibujo es decorativo.
 * El tamaño lo da el `font-size` del contenedor. `tag`: etiqueta pequeña al lado (p. ej. «local»). `halo`: la corona
 * detrás de la «o» (solo en las pantallas de bóveda).
 */
export function BrandWordmark({ className = "", tag, halo = false }: { className?: string; tag?: string; halo?: boolean }) {
  const id = useId().replace(/:/g, "");
  return (
    <span role="img" aria-label={BRAND} className={`font-brand inline-flex items-baseline leading-none ${className}`}>
      <span aria-hidden>N</span>
      <span aria-hidden className="relative mx-[0.045em] inline-block h-[0.61em] w-[0.61em] translate-y-[0.035em]">
        {halo && <span className="brand-halo" />}
        <svg viewBox="0 0 20 20" className="relative block h-full w-full overflow-visible">
          <defs>
            <linearGradient id={`${id}o`} x1="16" y1="4" x2="4" y2="16" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="currentColor" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0.5" />
            </linearGradient>
          </defs>
          <circle cx="10" cy="10" r="8.3" fill="none" stroke={`url(#${id}o)`} strokeWidth="3.1" />
          <circle cx="16" cy="4" r="2.7" fill="currentColor" />
        </svg>
      </span>
      <span aria-hidden>x</span>
      {tag && (
        <span aria-hidden className="ml-[0.5em] -translate-y-[0.08em] rounded-full bg-fill px-[0.55em] py-[0.22em] text-[0.4em] font-medium tracking-normal text-muted">
          {tag}
        </span>
      )}
    </span>
  );
}

/** Símbolo y logotipo juntos. */
export function BrandLockup({ size = 24, className = "", tag }: { size?: number; className?: string; tag?: string }) {
  return (
    <span className={`inline-flex items-center gap-2 ${className}`}>
      <BrandMark size={size} bare className="shrink-0" />
      <BrandWordmark tag={tag} />
    </span>
  );
}
