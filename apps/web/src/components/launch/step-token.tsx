"use client";

import { useRef, useState } from "react";
import { CloudUpload, Copy, ImagePlus, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { SESSION_HEADER } from "@nebula/shared";
import { fieldErrors, useDraft } from "@/lib/draft";
import { Field, SectionTitle } from "./ui";

const IMG_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const VID_TYPES = ["video/mp4", "video/webm"];
const token = () => document.querySelector('meta[name="nebula-session"]')?.getAttribute("content") ?? "";
/** Último archivo elegido por borrador: «Volver a subir» funciona aunque se haya cambiado de paso (el componente se desmonta). */
const lastPicked = new Map<string, File>();

/** REQ-LAUNCH-002/003: el archivo va a la API local con progreso real; sin subida terminada no se puede lanzar. */
function uploadFile(file: File, onProgress: (p: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error("No se pudo leer el archivo."));
    r.onload = () => {
      const b64 = String(r.result).split(",")[1] ?? "";
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/launches/media");
      xhr.setRequestHeader("content-type", "application/json");
      xhr.setRequestHeader(SESSION_HEADER, token());
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress((e.loaded / e.total) * 100);
      xhr.onload = () => {
        let body: { cid?: string; message?: string } = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {}
        if (xhr.status >= 200 && xhr.status < 300 && body.cid) resolve(body.cid);
        else reject(new Error(body.message ?? `Error ${xhr.status} al subir`));
      };
      xhr.onerror = () => reject(new Error("No hay conexión con la API local."));
      xhr.send(JSON.stringify({ fileB64: b64, contentType: file.type }));
    };
    r.readAsDataURL(file);
  });
}

export function StepToken() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const fe = fieldErrors(d);
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);

  async function upload(f: File) {
    set({ upload: { status: "uploading", progress: 0 } });
    try {
      const cid = await uploadFile(f, (p) => set({ upload: { status: "uploading", progress: p } }));
      set({ upload: { status: "done", progress: 100, cid } });
    } catch (e) {
      set({ upload: { status: "error", progress: 0, error: (e as Error).message } });
    }
  }

  function onFile(f: File | undefined) {
    setFileError(null);
    if (!f) return;
    const isImg = IMG_TYPES.includes(f.type);
    const isVid = VID_TYPES.includes(f.type);
    if (!isImg && !isVid) return setFileError("Formato no admitido. Usa JPG, PNG, GIF, WebP, MP4 o WebM.");
    if (isImg && f.size > 2 * 1024 * 1024) return setFileError("La imagen supera 2 MB.");
    if (isVid && f.size > 10 * 1024 * 1024) return setFileError("El vídeo supera 10 MB.");
    lastPicked.set(d.draftId, f);
    const finish = (url: string) => {
      set({ image: { name: f.name, size: f.size, type: f.type, url } });
      void upload(f);
    };
    if (isImg) {
      const r = new FileReader();
      r.onload = () => finish(String(r.result));
      r.readAsDataURL(f);
    } else finish(URL.createObjectURL(f));
  }

  const up = d.upload;

  return (
    <div className="rise">
      <SectionTitle index="Paso 1 de 5 · Metadatos" title="Identidad del token" body="Imagen, nombre, símbolo y enlaces. La imagen se sube al elegirla; los metadatos, al lanzar." />

      <div className="grid grid-cols-[132px_minmax(0,1fr)] gap-4">
        <div>
          <p className="mb-1.5 text-[13px] font-medium">Imagen</p>
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDrag(true);
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              onFile(e.dataTransfer.files[0]);
            }}
            className={`relative aspect-square overflow-hidden rounded-[var(--radius-lg)] border border-dashed transition-colors ${drag ? "border-accent-b bg-accent-b/5" : "border-line-strong bg-surface-1"}`}
          >
            {d.image ? (
              !d.image.url ? (
                <p className="flex size-full flex-col items-center justify-center gap-1 p-2 text-center text-[11px] text-muted">
                  <span className="num truncate text-fg">{d.image.name}</span>
                  Ya subida
                </p>
              ) : d.image.type.startsWith("video") ? (
                <video src={d.image.url} className="size-full object-cover" muted loop autoPlay playsInline />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={d.image.url} alt={`Vista previa de ${d.image.name}`} className="size-full object-cover" />
              )
            ) : (
              <button onClick={() => fileRef.current?.click()} className="flex size-full flex-col items-center justify-center gap-1.5 p-2 text-center text-muted transition-colors hover:text-fg">
                <ImagePlus className="size-6" aria-hidden />
                <span className="text-[12.5px] font-medium">Subir</span>
                <span className="text-[10.5px] text-faint">o arrastrar</span>
              </button>
            )}
            {d.image && up.status === "uploading" && (
              <div className="absolute inset-x-0 bottom-0 bg-[color-mix(in_oklab,var(--bg)_70%,transparent)] p-2 backdrop-blur">
                <div className="flex justify-between text-[10.5px]">
                  <span>Subiendo…</span>
                  <span className="num">{Math.round(up.progress)} %</span>
                </div>
                <div className="mt-1 h-1 overflow-hidden rounded-full bg-surface-3">
                  <div className="h-full bg-gradient-to-r from-accent-a to-accent-b transition-[width] duration-150" style={{ width: `${up.progress}%` }} />
                </div>
              </div>
            )}
          </div>
          <input ref={fileRef} type="file" accept={[...IMG_TYPES, ...VID_TYPES].join(",")} className="sr-only" id="image" aria-label="Imagen o vídeo del token (JPG, PNG, GIF, WebP, MP4 o WebM)" onChange={(e) => onFile(e.target.files?.[0])} />
          <div aria-live="polite" className="mt-1.5 space-y-1.5 text-[11.5px]">
            {fileError && <p className="text-sell">{fileError}</p>}
            {up.status === "done" && (
              <p className="flex items-center gap-1 text-buy">
                <CloudUpload className="size-3.5" aria-hidden /> Subida
              </p>
            )}
            {up.status === "error" && <p className="text-sell">{up.error}</p>}
            {d.image ? (
              <div className="flex gap-1">
                {(up.status === "error" || (up.status !== "done" && up.status !== "uploading")) && (
                  <button onClick={() => {
                    const f = lastPicked.get(d.draftId);
                    if (f) void upload(f);
                    else fileRef.current?.click();
                  }} className="btn h-7 flex-1 px-0 text-[11.5px]" aria-label="Volver a subir">
                    <RotateCcw className="size-3.5" aria-hidden />
                  </button>
                )}
                <button onClick={() => fileRef.current?.click()} className="btn h-7 flex-1 px-0 text-[11.5px]">
                  Cambiar
                </button>
                <button onClick={() => set({ image: undefined, upload: { status: "idle", progress: 0 } })} className="btn h-7 px-2" aria-label="Quitar archivo">
                  <Trash2 className="size-3.5" />
                </button>
              </div>
            ) : (
              <p className="text-[10.5px] leading-snug text-faint">JPG, PNG, GIF, WebP ≤ 2 MB · MP4, WebM ≤ 10 MB</p>
            )}
          </div>
        </div>

        <div className="space-y-1">
          <Field id="name" label="Nombre" error={fe.name} hint={`${d.name.length}/32`}>
            <input id="name" value={d.name} onChange={(e) => set({ name: e.target.value })} aria-invalid={!!fe.name} aria-describedby="name-msg" placeholder="Nombre del token" className="field h-10" />
          </Field>
          <Field id="symbol" label="Símbolo" error={fe.symbol} hint="A–Z y 0–9">
            <div className="relative">
              <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-faint">$</span>
              <input id="symbol" value={d.symbol} onChange={(e) => set({ symbol: e.target.value.toUpperCase().replace(/\s/g, "") })} aria-invalid={!!fe.symbol} aria-describedby="symbol-msg" placeholder="SYMBOL" className="field num h-10 pl-6 uppercase" />
            </div>
          </Field>
        </div>
      </div>

      <div className="mt-3">
        <Field id="description" label="Descripción" optional error={fe.description} hint={`${d.description.length}/500`}>
          <textarea id="description" rows={3} value={d.description} onChange={(e) => set({ description: e.target.value })} aria-invalid={!!fe.description} aria-describedby="description-msg" placeholder="Qué es y por qué existe, en dos frases." className="field resize-none leading-relaxed" />
        </Field>
      </div>

      <div className="mt-1 space-y-2">
        {(
          [
            ["web", "Web", "https://ejemplo.com", d.links.web],
            ["x", "X", "https://x.com/usuario", d.links.x],
            ["telegram", "Telegram", "https://t.me/usuario", d.links.telegram],
          ] as const
        ).map(([key, label, ph, value]) => (
          <div key={key} className="grid grid-cols-[84px_minmax(0,1fr)] items-start gap-3">
            <label htmlFor={key} className="pt-2.5 text-[12.5px] font-medium">
              {label}
              <span className="block text-[10.5px] font-normal text-faint">opcional</span>
            </label>
            <div>
              <input id={key} value={value} onChange={(e) => set({ links: { ...d.links, [key]: e.target.value.trim() } })} aria-invalid={!!fe[key]} aria-describedby={`${key}-msg`} placeholder={ph} className="field h-10" />
              {fe[key] && (
                <p id={`${key}-msg`} className="mt-1 text-[12px] text-sell">
                  {fe[key]}
                </p>
              )}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-6">
        <CloneBar />
      </div>
    </div>
  );
}

type CloneResult = { mint: string; source: "nebula" | "chain"; name: string; symbol: string; description: string; links: { x: string; telegram: string; web: string }; image: { cid: string; contentType: string; size: number; preview: string | null } | null; warnings: string[] };

/** REQ-LAUNCH-005: clonar solo rellena el formulario; todo se puede editar después. */
function CloneBar() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const [mint, setMint] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint.trim());
  const run = async () => {
    if (!valid || busy) return;
    if ((d.name || d.symbol || d.image) && !confirm("Clonar sustituye el nombre, el símbolo, la descripción, los enlaces y la imagen del borrador. ¿Continuar?")) return;
    setBusy(true);
    setError(null);
    try {
      const c = await api<CloneResult>("/launches/clone", { method: "POST", body: { mint: mint.trim() } });
      set({
        name: c.name,
        symbol: c.symbol,
        description: c.description,
        links: c.links,
        ...(c.image ? { image: { name: `${c.symbol || "token"}.${c.image.contentType.split("/")[1]}`, size: c.image.size, type: c.image.contentType, url: c.image.preview ?? "" }, upload: { status: "done" as const, progress: 100, cid: c.image.cid } } : {}),
      });
      toast({ tone: c.warnings.length ? "warn" : "buy", title: `Metadatos de $${c.symbol || "?"} copiados`, body: c.warnings.length ? c.warnings.join(" ") : "Revisa y edita lo que quieras antes de lanzar." });
      setMint("");
    } catch (e) {
      setError((e as ApiError).message);
    }
    setBusy(false);
  };
  return (
    <div className="panel p-3">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
        className="flex items-center gap-3"
      >
        <Copy className="ml-1 size-4 shrink-0 text-accent-b" aria-hidden />
        <label htmlFor="clone-mint" className="sr-only">
          Dirección de mint a clonar
        </label>
        <input id="clone-mint" value={mint} onChange={(e) => (setMint(e.target.value), setError(null))} spellCheck={false} autoComplete="off" placeholder="Clonar metadatos desde una dirección de mint" className="field num h-9 flex-1 text-[12.5px]" aria-invalid={!!error} />
        <button type="submit" disabled={!valid || busy} className="btn h-9 px-3 text-[12.5px]">
          {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Copy className="size-3.5" aria-hidden />} Clonar
        </button>
      </form>
      <p aria-live="polite" className={`mt-1.5 pl-8 text-[11.5px] ${error ? "text-sell" : "text-faint"}`}>
        {error ?? "Copia nombre, símbolo, descripción, enlaces e imagen. No lanza nada y todo se puede editar."}
      </p>
    </div>
  );
}
