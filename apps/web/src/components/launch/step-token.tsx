"use client";

// Paso 1 · Token (Nicol, 2026-12-15: Cadena y Metadatos en un solo paso). Izquierda: los datos del token y el
// launchpad (modo del pad y destino de las comisiones). Derecha: la imagen con la clonación por CA y la dirección
// del token (vanity, opcional y plegable). Cabe entero a 1280 × 720.
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { isSolanaAddress } from "@nebula/shared";
import { AtSign, BookOpen, ClipboardPaste, CloudUpload, Copy, DollarSign, Globe, ImageIcon, Loader2, RotateCcw, Send, Tag, Trash2, Upload } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { uiZoom } from "@/lib/ui-zoom";
import { useTokenImage } from "@/lib/token-image";
import { fieldErrors, useDraft, type Draft } from "@/lib/draft";
import { FieldCard, GroupLabel } from "./ui";
import { LaunchpadIsle } from "./step-chain";
import { VanityMint } from "./vanity-mint";

const IMG_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const VID_TYPES = ["video/mp4", "video/webm"];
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
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress((e.loaded / e.total) * 100);
      xhr.onload = () => {
        let body: { cid?: string; message?: string } = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {}
        if (xhr.status >= 200 && xhr.status < 300 && body.cid) resolve(body.cid);
        else reject(new Error(body.message ?? `Error ${xhr.status} al subir`));
      };
      xhr.onerror = () => reject(new Error("No hay conexión con el servidor."));
      xhr.send(JSON.stringify({ fileB64: b64, contentType: file.type }));
    };
    r.readAsDataURL(file);
  });
}

export function StepToken({ clone }: { clone: ReturnType<typeof useClone> }) {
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
  const video = d.image?.type.startsWith("video");
  const links = [
    ["x", "X / Twitter", "https://x.com/…", d.links.x, AtSign],
    ["telegram", "Telegram", "https://t.me/…", d.links.telegram, Send],
    ["web", "Web", "https://…", d.links.web, Globe],
  ] as const;

  return (
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_340px] min-[94rem]:grid-cols-[minmax(0,1fr)_400px] min-[106rem]:grid-cols-[minmax(0,1fr)_440px]">
      <div className="flex min-w-0 flex-col gap-2">
        {/* ── TOKEN ── */}
        <section aria-label="Token" className="isle shrink-0">
          <p className="sec-head">Token</p>
          <div className="launch-fields flex flex-col gap-3 px-4 pt-1 pb-4">
            <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-3">
              <FieldCard id="name" label="Nombre" hint={<span className="num">{d.name.length}/32</span>} icon={<Tag className="size-[18px]" strokeWidth={2.3} />} on={!!d.name.trim()} error={fe.name}>
                <input id="name" value={d.name} onChange={(e) => set({ name: e.target.value })} aria-invalid={!!fe.name} aria-describedby={fe.name ? "name-msg" : undefined} placeholder="Mi token" className="fcard-input" />
              </FieldCard>
              <FieldCard id="symbol" label="Símbolo" hint="A a Z y 0 a 9" icon={<DollarSign className="size-[18px]" strokeWidth={2.3} />} on={!!d.symbol} error={fe.symbol}>
                <input id="symbol" value={d.symbol} onChange={(e) => set({ symbol: e.target.value.toUpperCase().replace(/\s/g, "") })} aria-invalid={!!fe.symbol} aria-describedby={fe.symbol ? "symbol-msg" : undefined} placeholder="TICK" className="fcard-input num uppercase" />
              </FieldCard>
            </div>

            <FieldCard id="description" top label="Descripción" hint={<>opcional · <span className="num">{d.description.length}/500</span></>} icon={<BookOpen className="size-[18px]" strokeWidth={2.3} />} on={!!d.description.trim()} error={fe.description}>
              <textarea id="description" rows={2} value={d.description} onChange={(e) => set({ description: e.target.value })} aria-invalid={!!fe.description} aria-describedby={fe.description ? "description-msg" : undefined} placeholder="Qué es y por qué existe, en dos frases." className="fcard-input mt-0.5 resize-y !text-[14px] !font-normal leading-relaxed tall:min-h-[4.6em]" />
            </FieldCard>

            <div role="group" aria-label="Enlaces (opcionales)" className="grid grid-cols-1 gap-3 xl:grid-cols-3">
              {links.map(([key, text, ph, value, Icon]) => (
                <FieldCard key={key} id={key} label={text} hint="opcional" icon={<Icon className="size-[18px]" strokeWidth={2.3} />} on={!!value} error={fe[key]}>
                  <input id={key} value={value} onChange={(e) => set({ links: { ...d.links, [key]: e.target.value.trim() } })} aria-invalid={!!fe[key]} aria-describedby={fe[key] ? `${key}-msg` : undefined} placeholder={ph} className="fcard-input !text-[13.5px]" />
                </FieldCard>
              ))}
            </div>
          </div>
        </section>

        <LaunchpadIsle />
      </div>

      <div className="flex min-w-0 flex-col gap-2">
        {/* ── IMAGEN y clonar ── */}
        <section aria-label="Imagen" className="isle shrink-0">
          <p className="sec-head">Imagen</p>
          <div className="px-4 pt-1 pb-4">
            <div className="fcard !items-center !gap-4 !p-3">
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
                className={`relative size-[112px] shrink-0 overflow-hidden rounded-[var(--radius-md)] border transition-colors ${drag ? "border-pick bg-[color-mix(in_oklab,var(--pick)_8%,transparent)]" : d.image ? "border-line-strong bg-[var(--field)]" : "border-dashed border-line-strong bg-[var(--field)]"}`}
              >
                {d.image ? (
                  !d.image.url ? (
                    <p className="flex size-full flex-col items-center justify-center gap-1 p-2 text-center text-[11px] text-muted">
                      <span className="num w-full truncate text-fg">{d.image.name}</span>
                      Ya subida
                    </p>
                  ) : video ? (
                    <video src={d.image.url} className="size-full object-cover" muted loop autoPlay playsInline />
                  ) : (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={d.image.url} alt={`Vista previa de ${d.image.name}`} className="size-full object-cover" />
                  )
                ) : (
                  <button onClick={() => fileRef.current?.click()} className="flex size-full flex-col items-center justify-center gap-1.5 p-2 text-center text-muted transition-colors hover:text-fg">
                    <Upload className="size-4" aria-hidden />
                    <span className="text-[12px] leading-snug">
                      Arrastra o <span className="text-fg underline underline-offset-2">elige un archivo</span>
                    </span>
                  </button>
                )}
                {d.image && up.status === "uploading" && (
                  <div className="absolute inset-x-0 bottom-0 bg-[color-mix(in_oklab,var(--bg)_78%,transparent)] p-2">
                    <div className="flex justify-between text-[10.5px]">
                      <span>Subiendo…</span>
                      <span className="num">{Math.round(up.progress)} %</span>
                    </div>
                    <div className="mt-1 h-1 overflow-hidden rounded-full bg-surface-3">
                      <div className="h-full bg-pick transition-[width] duration-150" style={{ width: `${up.progress}%` }} />
                    </div>
                  </div>
                )}
              </div>
              <div className="flex min-w-0 flex-1 flex-col justify-center" aria-label="Vista previa del token">
                <p className="flex items-center gap-2 text-[12px] font-semibold text-muted">
                  <span aria-hidden className={`tile size-6 ${d.image ? "" : "tile-off"}`}>
                    <ImageIcon className="size-3.5" strokeWidth={2.3} />
                  </span>
                  Imagen o vídeo
                </p>
                <p className={`mt-2 truncate text-[15px] font-semibold ${d.name ? "" : "text-muted"}`}>{d.name || "Nombre del token"}</p>
                <p className="num truncate text-[12.5px] text-muted">{d.symbol ? `$${d.symbol}` : "$TICKER"}</p>
                <p className="mt-1.5 text-[11.5px] leading-snug text-faint">JPG, PNG, GIF o WebP ≤ 2 MB · MP4 o WebM ≤ 10 MB</p>
              </div>
            </div>
            <input ref={fileRef} type="file" accept={[...IMG_TYPES, ...VID_TYPES].join(",")} className="sr-only" id="image" aria-label="Imagen o vídeo del token (JPG, PNG, GIF, WebP, MP4 o WebM)" onChange={(e) => onFile(e.target.files?.[0])} />
            <div aria-live="polite" className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px]">
              {fileError && <p className="basis-full text-sell">{fileError}</p>}
              {up.status === "done" && (
                <p className="chip chip-buy h-6 gap-1 text-[11.5px]">
                  <CloudUpload className="size-3.5" aria-hidden /> Subida
                </p>
              )}
              {up.status === "error" && <p className="basis-full text-sell">{up.error}</p>}
              {d.image && (
                <div className="ml-auto flex gap-1">
                  {(up.status === "error" || (up.status !== "done" && up.status !== "uploading")) && (
                    <button
                      onClick={() => {
                        const f = lastPicked.get(d.draftId);
                        if (f) void upload(f);
                        else fileRef.current?.click();
                      }}
                      className="btn h-7 gap-1.5 px-2 text-[11.5px]"
                    >
                      <RotateCcw className="size-3.5" aria-hidden /> Volver a subir
                    </button>
                  )}
                  <button onClick={() => fileRef.current?.click()} className="btn h-7 px-2.5 text-[11.5px]">
                    Cambiar
                  </button>
                  <button onClick={() => set({ image: undefined, upload: { status: "idle", progress: 0 } })} className="btn h-7 px-2" aria-label="Quitar archivo">
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              )}
            </div>
            <p className="mt-2 hidden text-[12px] leading-relaxed text-muted tall:block">La imagen se sube al elegirla; los metadatos, al lanzar. Sin subida terminada no se puede lanzar.</p>

            <div className="mt-3">
              <GroupLabel>Clonar metadatos</GroupLabel>
              <CloneBar clone={clone} />
            </div>
          </div>
        </section>

        <VanityIsle draftId={d.draftId} />
      </div>
    </div>
  );
}

/**
 * La dirección del token (mint vanity, opcional). Desplegada desde 1920 × 1080; en ventanas más bajas queda
 * plegada en dos líneas para que el paso quepa entero (también a 1280 × 720). La vista previa grande de la dirección
 * (`vanity-mint.tsx`) solo aparece desde 1200 px de alto.
 */
// ~940 px de CSS de alto (1920 × 1080 con la escala de pantallas grandes) es lo que necesita para caber abierta
const roomy = () => window.innerHeight / uiZoom() >= 940;
const onResize = (cb: () => void) => {
  window.addEventListener("resize", cb);
  return () => window.removeEventListener("resize", cb);
};

function VanityIsle({ draftId }: { draftId: string }) {
  // sigue al alto de la ventana hasta que el operador la abre o la pliega a mano
  const fits = useSyncExternalStore(onResize, roomy, () => false);
  const [choice, setChoice] = useState<boolean | null>(null);
  const open = choice ?? fits;
  const setOpen = (v: boolean) => setChoice(v);
  return (
    <section aria-label="Dirección del token" className="isle flex flex-auto flex-col">
      <div className="sec-head justify-between">
        <span>
          Dirección del token <span className="tracking-normal text-faint normal-case">· opcional</span>
        </span>
        <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls="vanity-body" className="btn btn-ghost h-7 px-2.5 text-[12px] font-medium text-accent">
          {open ? "Ocultar" : "Personalizar"}
        </button>
      </div>
      <div id="vanity-body" className="px-4 pt-1 pb-4">
        {open ? <VanityMint draftId={draftId} /> : <p className="text-[12.5px] leading-snug text-muted">Si no eliges una, se generará al preparar el lanzamiento.<span className="hidden tall:inline"> Puedes buscar una que empiece o termine como quieras, o importar su clave.</span></p>}
      </div>
    </section>
  );
}

type CloneResult = { mint: string; source: "nebula" | "chain"; name: string; symbol: string; description: string; links: { x: string; telegram: string; web: string }; image: { cid: string; contentType: string; size: number; preview: string | null } | null; warnings: string[] };
type ClonePreview = { mint: string; name: string; symbol: string; hasImage: boolean };

/** El texto sin validar no sale de esta función ni pasa por el estado del formulario. */
function clipboardMint(text: string) {
  const address = text.trim();
  return isSolanaAddress(address) ? address : "";
}

function hasMetadata(d: Draft) {
  return !!(d.name || d.symbol || d.description || d.image || Object.values(d.links).some(Boolean));
}

// Solo se persiste si ya se pidió permiso en esta pestaña. El CA queda en memoria del asistente.
function canRead(state: PermissionState) {
  if (state !== "prompt") return state === "granted";
  const key = "nebula.clone.clipboardPrompt";
  if (sessionStorage.getItem(key)) return false;
  sessionStorage.setItem(key, "1");
  return true;
}

/**
 * REQ-LAUNCH-005. Lectura del portapapeles del paso Token (el único que lee). Detectar no es aplicar (Nicol,
 * 2026-12-15: «que no se aplique a nuestra metadata a menos que aprietes el botón Clonar»): un CA detectado, pegado
 * o escrito solo rellena el campo y enseña su vista previa; los metadatos del borrador cambian únicamente con «Clonar».
 */
export function useClone(draftId: string, step: number) {
  const input = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const lastRead = useRef("");
  const pasting = useRef(false);
  const [mint, setMint] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => () => { request.current++; }, [draftId]);

  function edit(value: string) {
    request.current++;
    pasting.current = false;
    setMint(value);
    setError(null);
    setBusy(false);
  }

  /** «Clonar»: lo único que copia los metadatos (y sube la imagen) al borrador. */
  async function run(address: string) {
    if (!isSolanaAddress(address)) return;
    const { draft: d, set } = useDraft.getState();
    if (d.draftId !== draftId || d.upload.status === "uploading") return;
    if (hasMetadata(d) && !confirm("Clonar sustituye el nombre, el símbolo, la descripción, los enlaces y la imagen del borrador. ¿Continuar?")) return;
    edit(address);
    lastRead.current = address;
    const id = ++request.current;
    setBusy(true);
    setError(null);
    try {
      const c = await api<CloneResult>("/launches/clone", { method: "POST", body: { mint: address } });
      if (id !== request.current) return;
      if (useDraft.getState().draft !== d) {
        setError("El borrador cambió. Vuelve a clonar si quieres sustituir los metadatos.");
        return;
      }
      set({
        name: c.name,
        symbol: c.symbol,
        description: c.description,
        links: c.links,
        ...(c.image ? { image: { name: `${c.symbol || "token"}.${c.image.contentType.split("/")[1]}`, size: c.image.size, type: c.image.contentType, url: c.image.preview ?? "" }, upload: { status: "done" as const, progress: 100, cid: c.image.cid } } : {}),
      });
      toast({ tone: c.warnings.length ? "warn" : "buy", title: `Metadatos de $${c.symbol || "?"} copiados`, body: c.warnings.length ? c.warnings.join(" ") : "Revisa y edita lo que quieras antes de lanzar." });
    } catch (e) {
      if (id === request.current) setError((e as ApiError).message);
    } finally {
      if (id === request.current) setBusy(false);
    }
  }

  // Un CA nuevo en el portapapeles rellena el campo (si el operador no está escribiendo otro); nunca clona.
  const detected = useEffectEvent((address: string) => {
    if (!address || address === lastRead.current || pasting.current || busy) return;
    const { draft, hydrated } = useDraft.getState();
    if (!hydrated || draft.draftId !== draftId) return;
    lastRead.current = address;
    edit(address);
  });

  useEffect(() => {
    if (step !== 1) return;
    let sequence = 0;
    async function read() {
      const turn = ++sequence;
      const id = request.current;
      const active = () => turn === sequence && id === request.current && !pasting.current && document.hasFocus() && !document.hidden;
      try {
        if (!active() || !navigator.clipboard?.readText || !navigator.permissions?.query) return;
        const permission = await navigator.permissions.query({ name: "clipboard-read" as PermissionName });
        if (!active() || !canRead(permission.state)) return;
        const address = clipboardMint(await navigator.clipboard.readText());
        if (active()) detected(address);
      } catch {
        // Sin permiso, almacenamiento o lectura sin gesto, se conserva el pegado manual.
      }
    }
    void read();
    window.addEventListener("focus", read);
    return () => {
      sequence++;
      window.removeEventListener("focus", read);
    };
  }, [draftId, step]);

  /** «Pegar» o Ctrl+V: el CA validado entra en el campo; los metadatos no cambian hasta «Clonar». */
  function accept(address: string) {
    edit(address);
    input.current?.focus();
    if (address) lastRead.current = address;
  }

  async function paste() {
    const id = ++request.current;
    pasting.current = true;
    let address = "";
    try {
      // Se invoca directamente en el clic: la lectura lleva el gesto del usuario.
      address = clipboardMint(await navigator.clipboard.readText());
    } catch {
      // Sin permiso o sin API, queda disponible la entrada manual.
    }
    if (id === request.current) accept(address);
  }

  return { mint, busy, error, input, edit, run, paste, accept, clear: () => edit("") };
}

type PreviewState = { state: "idle" } | { state: "loading" } | { state: "found"; token: ClonePreview } | { state: "missing"; message: string };

/**
 * Nombre, símbolo y foto del token de un CA válido, sin tocar el borrador: `GET /launches/clone/preview` (no sube
 * nada) y la foto por la misma ruta que el Live. Al cambiar de CA se cancela la petición anterior.
 */
function useClonePreview(address: string): PreviewState {
  const valid = isSolanaAddress(address);
  const [got, setGot] = useState<{ mint: string; token: ClonePreview | null; message: string } | null>(null);
  useEffect(() => {
    if (!valid) return;
    const ctl = new AbortController();
    // un respiro para no pedir nada mientras se escribe a mano
    const t = setTimeout(() => {
      api<ClonePreview>(`/launches/clone/preview?mint=${encodeURIComponent(address)}`, { signal: ctl.signal })
        .then((token) => setGot({ mint: address, token, message: "" }))
        .catch((e: unknown) => {
          if (ctl.signal.aborted) return;
          const err = e as ApiError;
          setGot({ mint: address, token: null, message: err.status === 404 ? "No se encontró ese token." : err.message || "No se pudo consultar el token." });
        });
    }, 150);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [address, valid]);
  if (!valid) return { state: "idle" };
  if (!got || got.mint !== address) return { state: "loading" };
  return got.token ? { state: "found", token: got.token } : { state: "missing", message: got.message };
}

function ClonePreviewLine({ preview }: { preview: PreviewState }) {
  const found = preview.state === "found" ? preview.token : null;
  const img = useTokenImage(found?.hasImage ? found.mint : null);
  if (preview.state === "loading")
    return (
      <span className="flex min-w-0 flex-1 items-center gap-2" aria-label="Buscando el token">
        <span aria-hidden className="size-8 shrink-0 animate-pulse rounded-[var(--radius-sm)] bg-fill-hi" />
        <span aria-hidden className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="h-2.5 w-28 max-w-full animate-pulse rounded-full bg-fill-hi" />
          <span className="h-2 w-14 animate-pulse rounded-full bg-fill" />
        </span>
      </span>
    );
  if (!found) return null;
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2" aria-label={`Token encontrado: ${found.name || "sin nombre"}${found.symbol ? `, $${found.symbol}` : ""}`}>
      <span aria-hidden className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-[var(--radius-sm)] bg-fill text-[11px] font-semibold text-muted">
        {img ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={img} alt="" className="size-full object-cover" />
        ) : (
          (found.symbol || found.name || "?").slice(0, 2).toUpperCase()
        )}
      </span>
      <span aria-hidden className="min-w-0 leading-tight">
        <span className="block truncate text-[13px] font-semibold">{found.name || "Sin nombre"}</span>
        <span className="num block truncate text-[12px] text-muted">{found.symbol ? `$${found.symbol}` : "sin símbolo"}</span>
      </span>
    </span>
  );
}

function CloneBar({ clone }: { clone: ReturnType<typeof useClone> }) {
  const { mint, busy, error, input, edit, run, paste, accept } = clone;
  const uploading = useDraft((s) => s.draft.upload.status === "uploading");
  const address = mint.trim();
  const preview = useClonePreview(address);
  const hint = error ?? (busy ? "Copiando metadatos…" : uploading ? "Espera a que termine la subida." : preview.state === "missing" ? preview.message : preview.state === "idle" ? "Pega un CA para ver el token. Solo «Clonar» copia sus datos." : "");
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (!busy) void run(address); }}>
      <div className="fcard !block !py-1.5" data-invalid={error ? "true" : undefined}>
        <div className="mb-1 flex items-center justify-between gap-2">
          <label htmlFor="clone-mint" className="text-[12px] font-semibold text-muted">Dirección del token (CA)</label>
          <button type="button" onClick={paste} disabled={busy || uploading} className="btn h-7 shrink-0 px-2.5 text-[12px]">
            <ClipboardPaste className="size-3.5" aria-hidden /> Pegar
          </button>
        </div>
        <input
          ref={input}
          id="clone-mint"
          value={mint}
          onChange={(e) => edit(e.target.value)}
          onPaste={(e) => {
            e.preventDefault();
            accept(clipboardMint(e.clipboardData.getData("text/plain")));
          }}
          spellCheck={false}
          autoComplete="off"
          placeholder="Pega o escribe el CA"
          className="fcard-input font-mono !text-[12px]"
          aria-invalid={!!error}
          aria-describedby="clone-hint"
        />
      </div>
      <div className="mt-2 flex min-h-8 items-center gap-3">
        {!error && !busy && (preview.state === "loading" || preview.state === "found") ? <ClonePreviewLine preview={preview} /> : null}
        <p id="clone-hint" aria-live="polite" className={`${hint ? "flex-1" : "sr-only"} text-[12px] ${error || preview.state === "missing" ? "text-sell" : "text-muted"}`}>
          {hint}
        </p>
        <button type="submit" disabled={!isSolanaAddress(address) || busy || uploading} className="btn h-8 shrink-0 px-3 text-[12.5px]">
          {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Copy className="size-3.5" aria-hidden />} Clonar
        </button>
      </div>
    </form>
  );
}
