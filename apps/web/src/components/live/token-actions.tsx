"use client";

// Botones de enviar y quemar tokens. El diálogo se descarga al acercarse a ellos: el Live abre sin él.
import { useState } from "react";
import dynamic from "next/dynamic";
import { Flame, Send } from "lucide-react";
import { useLive } from "@/lib/live";

const importDialog = () => import("./token-dialog");
const loadDialog = () => void importDialog().catch(() => {});
const TokenDialog = dynamic(() => importDialog().then((m) => m.TokenDialog), { ssr: false });

export function TokenActions() {
  const [open, setOpen] = useState<"send" | "burn" | null>(null);
  const position = useLive((s) => s.position);
  const holding = (position?.items ?? []).filter((i) => BigInt(i.tokens) > 0n);
  return (
    <div className="mt-3 flex gap-2" onPointerEnter={loadDialog} onFocus={loadDialog}>
      <button onClick={() => setOpen("send")} disabled={holding.length === 0} className="btn h-8 flex-1 px-3 text-[12px]">
        <Send className="size-3.5" aria-hidden /> Enviar
      </button>
      <button onClick={() => setOpen("burn")} disabled={holding.length === 0} className="btn h-8 flex-1 px-3 text-[12px] hover:border-sell/40 hover:text-sell">
        <Flame className="size-3.5" aria-hidden /> Quemar
      </button>
      {open && <TokenDialog kind={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
