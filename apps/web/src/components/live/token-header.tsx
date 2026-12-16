"use client";

import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import { trackToken, untrackToken, useTracked } from "@/lib/tracker";
import { TokenMark } from "@/components/token-avatar";

/** La foto del token del Live y su selector: el marcador común (`TokenMark`) con el radio cuadrado de esta pantalla. */
export function TokenGlyph({ symbol, size = 52, mint }: { symbol: string; size?: number; mint?: string | null }) {
  return <TokenMark mint={mint} symbol={symbol} size={size} rounded="rounded-[var(--radius-md)]" />;
}

export function XIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
      <path d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.47 21H2.4l7.17-8.2L2 3h6.33l4.37 5.77L17.75 3Zm-1.08 16.2h1.7L7.42 4.7H5.6l11.07 14.5Z" />
    </svg>
  );
}

/** REQ-LIVE-006: seguir o dejar de seguir el token en el tracker. */
export function TrackStar({ mint }: { mint: string }) {
  const items = useTracked((s) => s.items);
  const refresh = useTracked((s) => s.refresh);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (items === null) void refresh();
  }, [items, refresh]);
  const on = !!items?.some((t) => t.mint === mint);
  return (
    <button
      onClick={async () => {
        setBusy(true);
        if (on) await untrackToken(mint);
        else await trackToken(mint);
        setBusy(false);
      }}
      disabled={busy || items === null}
      aria-pressed={on}
      aria-label={on ? "Dejar de seguir en el tracker" : "Seguir en el tracker"}
      title={on ? "En tu tracker · pulsa para quitarlo" : "Seguir en el tracker"}
      className="btn btn-ghost grid size-7 shrink-0 place-items-center p-0"
    >
      <Star className={`size-4 ${on ? "fill-warn text-warn" : "text-muted"}`} aria-hidden />
    </button>
  );
}
