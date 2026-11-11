"use client";

// Vista previa del token mientras se escriben los metadatos: imagen, nombre, símbolo y enlaces tal como quedarán.
import { ImageOff } from "lucide-react";
import { useDraft } from "@/lib/draft";

export function TokenPreview() {
  const d = useDraft((s) => s.draft);
  const video = d.image?.type.startsWith("video");
  const links = [d.links.x && "X", d.links.telegram && "Telegram", d.links.web && "Web"].filter(Boolean) as string[];
  return (
    <section aria-label="Vista previa del token" className="panel reticle p-4">
      <p className="telemetry">Vista previa</p>
      <div className="mt-3 flex items-center gap-3.5">
        <div className="grid size-[76px] shrink-0 place-items-center overflow-hidden rounded-[18px] border border-line-strong bg-[var(--field)]">
          {d.image?.url ? (
            video ? (
              <video src={d.image.url} className="size-full object-cover" muted loop autoPlay playsInline />
            ) : (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={d.image.url} alt="" className="size-full object-cover" />
            )
          ) : (
            <ImageOff className="size-5 text-faint" aria-hidden />
          )}
        </div>
        <div className="min-w-0">
          <p className={`truncate text-[17px] leading-tight font-semibold ${d.name ? "" : "text-faint"}`}>{d.name || "Nombre del token"}</p>
          <p className={`num mt-0.5 text-[13px] ${d.symbol ? "text-accent-b" : "text-faint"}`}>${d.symbol || "SÍMBOLO"}</p>
          <p className="mt-1.5 flex flex-wrap gap-1">
            <span className="chip h-5 px-1.5 text-[10.5px]">{d.mode === "classic" ? "Classic" : "Mayhem"}</span>
            {links.map((l) => (
              <span key={l} className="chip chip-cyan h-5 px-1.5 text-[10.5px]">
                {l}
              </span>
            ))}
          </p>
        </div>
      </div>
      <p className={`mt-3 line-clamp-2 text-[12.5px] leading-relaxed ${d.description ? "text-muted" : "text-faint"}`}>{d.description || "La descripción aparecerá aquí."}</p>
    </section>
  );
}
