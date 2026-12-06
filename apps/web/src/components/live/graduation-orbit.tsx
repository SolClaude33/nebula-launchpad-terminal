"use client";

import { useId } from "react";

/**
 * Progreso de la bonding curve dibujado con el anillo de la marca: un aro completo que se va encendiendo desde
 * arriba, con una cuenta de luz en la punta (la del símbolo). `pct` sale de las reservas reales de la curva (tokens
 * vendidos sobre los vendibles), no del market cap. Por debajo de 90 px es la versión compacta de la columna del
 * Live: solo el aro y el porcentaje.
 */
export function GraduationOrbit({ pct, target, size = 168 }: { pct: number; target: string; size?: number }) {
  const id = useId();
  const p = Math.max(0, Math.min(1, pct / 100));
  const small = size < 90;
  const cx = size / 2;
  const cy = size / 2;
  const stroke = small ? 5 : 9;
  const r = size / 2 - stroke / 2 - (small ? 2 : 6);
  const start = -90; // arriba
  const toXY = (deg: number) => {
    const a = (deg * Math.PI) / 180;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as const;
  };
  // un arco de 360° exactos no se dibuja: se queda en 359,9
  const endDeg = start + Math.min(359.9, 360 * p);
  const [x1, y1] = toXY(start);
  const [sx, sy] = toXY(endDeg);
  const arc = `M ${x1} ${y1} A ${r} ${r} 0 ${endDeg - start > 180 ? 1 : 0} 1 ${sx} ${sy}`;

  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`Progreso hacia la graduación: ${(p * 100).toFixed(1)} % (${target})`}>
        <defs>
          <linearGradient id={`${id}-g`} x1="0.5" y1="0" x2="0.5" y2="1">
            <stop offset="0%" stopColor="var(--primary-hi)" />
            <stop offset="100%" stopColor="var(--accent-b)" />
          </linearGradient>
          <radialGradient id={`${id}-halo`}>
            <stop offset="0%" stopColor="var(--star)" stopOpacity="0.5" />
            <stop offset="100%" stopColor="var(--star)" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--fill)" strokeWidth={stroke} />
        {p > 0.002 && <path d={arc} fill="none" stroke={`url(#${id}-g)`} strokeWidth={stroke} strokeLinecap="round" style={{ transition: "d 600ms var(--ease)" }} />}
        {/* la cuenta de luz en la punta */}
        <circle cx={sx} cy={sy} r={stroke * 1.7} fill={`url(#${id}-halo)`} />
        <circle cx={sx} cy={sy} r={stroke * 0.42} fill="var(--star)" />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="num leading-none font-semibold tracking-[-0.03em]" style={{ fontSize: small ? 13 : size * 0.19 }}>
          {(p * 100).toFixed(small && p >= 0.1 ? 0 : 1).replace(".", ",")}
          <span className="font-medium text-muted" style={{ fontSize: small ? 9.5 : size * 0.1 }}>
            {" "}
            %
          </span>
        </span>
        {size >= 140 && <span className="mt-1.5 text-[10.5px] font-medium text-faint">hacia graduar</span>}
        {small ? (
          <span className="mt-0.5 text-[8.5px] font-semibold tracking-[0.04em] text-faint uppercase">curva</span>
        ) : (
          <span className="num mt-1 text-muted" style={{ fontSize: Math.max(9.5, size * 0.085) }}>
            {target}
          </span>
        )}
      </div>
    </div>
  );
}
