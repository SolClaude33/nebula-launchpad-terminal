"use client";

export function Field({
  id,
  label,
  hint,
  error,
  optional,
  children,
  aside,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  optional?: boolean;
  children: React.ReactNode;
  aside?: React.ReactNode;
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-[13px] font-medium">
          {label}
          {optional && <span className="ml-1.5 text-[11.5px] font-normal text-faint">opcional</span>}
        </label>
        {aside}
      </div>
      {children}
      <p id={`${id}-msg`} className={`mt-1.5 min-h-[1px] text-[12px] ${error ? "text-sell" : "text-faint"}`}>
        {error ?? hint}
      </p>
    </div>
  );
}

/**
 * Tarjeta de campo (`.fcard`): el lenguaje de las tarjetas elegibles de Cadena y Modo, pero para escribir. A la
 * izquierda el azulejo del color del campo —apagado mientras está vacío, encendido cuando tiene valor— y, al escribir,
 * el anillo de ese color. `children` es el control (un `<input className="fcard-input">`, o lo que haga falta).
 */
export function FieldCard({ id, label, hint, icon, tone, on, error, children, className = "", top = false }: { id: string; label: string; hint?: React.ReactNode; icon: React.ReactNode; tone: string; on: boolean; error?: string; children: React.ReactNode; className?: string; /** azulejo arriba (campos altos, p. ej. un área de texto) */ top?: boolean }) {
  return (
    <div className={className}>
      <div className={`fcard ${top ? "!items-start" : ""}`} data-invalid={error ? "true" : undefined} style={{ "--pc": tone, "--tc": tone } as React.CSSProperties}>
        <span aria-hidden className={`tile size-9 ${on ? "" : "tile-off"} ${top ? "mt-0.5" : ""}`}>
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <label htmlFor={id} className="flex items-baseline gap-2 text-[12px] leading-tight font-semibold text-muted">
            {label}
            {hint && <span className="text-[11.5px] font-normal text-faint">{hint}</span>}
          </label>
          {children}
        </div>
      </div>
      {error && (
        <p id={`${id}-msg`} className="mt-1.5 text-[12px] text-sell">
          {error}
        </p>
      )}
    </div>
  );
}

/** Etiqueta mono de un grupo de opciones (BLOCKCHAIN, LAUNCHPAD…). */
export function GroupLabel({ children, id }: { children: React.ReactNode; id?: string }) {
  return (
    <p id={id} className="telemetry mb-1.5">
      {children}
    </p>
  );
}

/**
 * Tarjeta elegible (`.pick`). Cada opción tiene su color (`tone`): el del azulejo de su icono y, al elegirla, el de
 * su anillo, su velo y su marca. Es un radio dentro de un radiogroup.
 */
export function PickCard({ on, onClick, title, sub, icon, tone = "var(--accent)", disabled, className = "" }: { on: boolean; onClick?: () => void; title: string; sub?: React.ReactNode; icon?: React.ReactNode; tone?: string; disabled?: boolean; className?: string }) {
  return (
    <button type="button" role="radio" aria-checked={on} onClick={onClick} disabled={disabled} style={{ "--pc": tone, "--tc": tone } as React.CSSProperties} className={`pick flex min-h-[68px] items-center gap-3 py-2.5 pr-9 pl-3 text-left ${disabled ? "cursor-not-allowed opacity-50" : ""} ${className}`}>
      {icon && (
        <span aria-hidden className={`tile size-10 ${on ? "" : "tile-off"}`}>
          {icon}
        </span>
      )}
      <span className="min-w-0">
        <span className="block truncate text-[15px] leading-tight font-semibold">{title}</span>
        {sub && <span className="mt-0.5 block text-[12.5px] leading-snug text-muted">{sub}</span>}
      </span>
    </button>
  );
}

export function Suffix({ children }: { children: React.ReactNode }) {
  return <span className="num pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[12px] text-faint">{children}</span>;
}
