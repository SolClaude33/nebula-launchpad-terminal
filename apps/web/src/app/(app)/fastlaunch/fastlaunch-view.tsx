"use client";

import { useState } from "react";
import { AppWindow, Check, Copy, Download } from "lucide-react";
import { BrandMark } from "@/components/brand";

const EXTENSIONS_URL = "chrome://extensions";

/** Chrome no deja enlazar a sus páginas internas desde una web: se copia y se pega en la barra de direcciones. */
function CopyAddress() {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={`Copiar ${EXTENSIONS_URL}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(EXTENSIONS_URL);
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        } catch {}
      }}
      className="btn mx-1 inline-flex h-7 px-2.5 align-middle font-mono text-[12px]"
    >
      {EXTENSIONS_URL} {copied ? <Check className="size-3.5 text-buy" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      <span role="status" className="sr-only">
        {copied ? "Copiado" : ""}
      </span>
    </button>
  );
}

export function FastLaunchView({ version, folder }: { version: string; folder: string }) {
  const steps: { title: string; body: React.ReactNode }[] = [
    { title: "Descarga y descomprime", body: <>Clic derecho en {folder}.zip y «Extraer todo». Guarda la carpeta donde no la vayas a borrar: Chrome la usa desde ahí.</> },
    { title: "Abre las extensiones de Chrome", body: <>Pega <CopyAddress /> en la barra de direcciones y activa «Modo de desarrollador», arriba a la derecha.</> },
    { title: "Cárgala", body: <>Pulsa «Cargar descomprimida» y elige la carpeta {folder}, la que tiene dentro el archivo manifest.json.</> },
    { title: "Recarga GMGN o Axiom", body: <>Con tu sesión de Nox abierta en el mismo Chrome, pulsa el botón Nox de un token.</> },
  ];
  return (
    <div className="mx-auto max-w-[1080px] p-6 pb-16">
      <p className="telemetry">Operar</p>
      <h1 className="font-display mt-1 text-[22px] tracking-[-0.01em]">FastLaunch</h1>
      <p className="mt-1 max-w-[640px] text-[13px] text-muted">Relanza un token sin salir de GMGN o Axiom. La extensión pone un botón Nox en cada token de Solana.</p>

      <div className="mt-5 grid items-start gap-3 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
        <div className="flex flex-col gap-3">
          <section aria-labelledby="fl-ext" className="isle p-5">
            <div className="flex items-center gap-3">
              <BrandMark size={40} />
              <div>
                <h2 id="fl-ext" className="text-[15px] font-semibold">
                  Extensión de Nox
                </h2>
                <p className="text-[12.5px] text-muted">
                  Versión <span className="num">{version}</span> · Chrome y Edge
                </p>
              </div>
            </div>
            <p className="mt-3 text-[13px] leading-relaxed text-muted">Al pulsar el botón se abre una ventana con el nombre, la foto y los enlaces copiados. Eliges perfil y wallets, revisas y lanzas. El Live se abre solo.</p>
            <a href="/fastlaunch/extension.zip" download className="cta mt-4 flex h-11 items-center justify-center gap-2 text-[14px] font-semibold">
              <Download className="size-4" aria-hidden /> Descargar extensión
            </a>
            <p className="mt-3 text-[12px] leading-snug text-muted">Solo lee la dirección del token y abre Nox. No ve tus wallets, tus claves ni tu sesión.</p>
          </section>
          <section aria-labelledby="fl-noext" className="isle p-5">
            <h2 id="fl-noext" className="text-[14px] font-semibold">
              Sin instalar nada
            </h2>
            <p className="mt-1 text-[13px] text-muted">Abre la misma ventana y pega la dirección del token.</p>
            <button type="button" onClick={() => window.open("/relaunch", "nox-relaunch", "popup,width=496,height=900")} className="btn mt-3 h-9 px-4 text-[13px]">
              <AppWindow className="size-4" aria-hidden /> Abrir ventana
            </button>
          </section>
        </div>

        <section aria-labelledby="fl-steps" className="isle p-5">
          <h2 id="fl-steps" className="text-[15px] font-semibold">
            Cómo instalarla
          </h2>
          <ol className="mt-4 space-y-5">
            {steps.map((s, i) => (
              <li key={s.title} className="grid grid-cols-[28px_minmax(0,1fr)] gap-3">
                <span aria-hidden className="num grid size-7 place-items-center rounded-full bg-fill-hi text-[13px] font-semibold">
                  {i + 1}
                </span>
                <div>
                  <h3 className="pt-1 text-[13.5px] font-semibold">{s.title}</h3>
                  <p className="mt-1 text-[13px] leading-relaxed text-muted">{s.body}</p>
                </div>
              </li>
            ))}
          </ol>
          <div className="mt-5 space-y-1.5 border-t border-line pt-4 text-[12.5px] leading-snug text-muted">
            <p>Para actualizarla, descarga la versión nueva, reemplaza la carpeta y pulsa recargar en {EXTENSIONS_URL}.</p>
            <p>GMGN Trenches ya está probado. Axiom Pulse sigue en pruebas.</p>
          </div>
        </section>
      </div>
    </div>
  );
}
