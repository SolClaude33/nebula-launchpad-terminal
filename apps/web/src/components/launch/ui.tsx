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

/** El anillo de foco rodea el campo y su etiqueta. */
export function FieldCard({ id, label, hint, icon, on, error, children, className = "", top = false }: { id: string; label: string; hint?: React.ReactNode; icon: React.ReactNode; on: boolean; error?: string; children: React.ReactNode; className?: string; /** azulejo arriba (campos altos, p. ej. un área de texto) */ top?: boolean }) {
  return (
    <div className={className}>
      <div className={`fcard ${top ? "!items-start" : ""}`} data-invalid={error ? "true" : undefined}>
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

/** Nombre de un grupo de opciones. */
export function GroupLabel({ children, id }: { children: React.ReactNode; id?: string }) {
  return (
    <p id={id} className="mb-2 text-[13px] font-semibold text-muted">
      {children}
    </p>
  );
}

/**
 * Opción dentro de un radiogroup. `large` (Cadena y Modo): en ventanas altas (`tall:`) la tarjeta crece con el aire
 * del asistente (`--air`) y pasa a icono arriba y texto abajo; en ventanas bajas es la fila compacta de siempre.
 */
const PICK_LG = "tall:min-h-[calc(68px+5*var(--air))] tall:flex-col tall:items-start tall:justify-between tall:gap-[calc(10px+var(--air)/2)] tall:py-[calc(12px+var(--air)/2)] tall:pl-[calc(14px+var(--air)/2)]";

export function PickCard({ on, onClick, title, sub, icon, disabled, large, className = "" }: { on: boolean; onClick?: () => void; title: string; sub?: React.ReactNode; icon?: React.ReactNode; disabled?: boolean; large?: boolean; className?: string }) {
  return (
    <button type="button" role="radio" aria-checked={on} onClick={onClick} disabled={disabled} className={`pick flex min-h-[68px] items-center gap-3 py-2.5 pr-9 pl-3 text-left ${large ? PICK_LG : ""} ${disabled ? "cursor-not-allowed opacity-50" : ""} ${className}`}>
      {icon && (
        <span aria-hidden className={`tile size-8 ${large ? "tall:size-[calc(32px+var(--air)/2)]" : ""} ${on ? "" : "tile-off"}`}>
          {icon}
        </span>
      )}
      <span className="min-w-0">
        <span className={`block text-[15px] leading-tight font-semibold text-fg ${large ? "tall:text-[length:calc(15px+var(--air)/8)]" : ""}`}>{title}</span>
        {sub && <span className={`mt-0.5 block text-[12.5px] leading-snug text-muted ${large ? "tall:text-[length:calc(12.5px+var(--air)/16)]" : ""}`}>{sub}</span>}
      </span>
    </button>
  );
}

export function Suffix({ children }: { children: React.ReactNode }) {
  return <span className="num pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-[12px] text-faint">{children}</span>;
}
