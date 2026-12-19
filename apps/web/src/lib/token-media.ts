"use client";

// REQ-LAUNCH-002/003: la imagen o el vídeo del token. Lo usan el paso Token del asistente y la ventana de relanzar.
import { useDraft } from "@/lib/draft";

export const IMG_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];
export const VID_TYPES = ["video/mp4", "video/webm"];
/** Último archivo elegido por borrador: «Volver a subir» funciona aunque se haya cambiado de paso (el componente se desmonta). */
const lastPicked = new Map<string, File>();

/** El archivo va a la API con progreso real; sin subida terminada no se puede lanzar. */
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

async function upload(f: File) {
  const { set } = useDraft.getState();
  set({ upload: { status: "uploading", progress: 0 } });
  try {
    const cid = await uploadFile(f, (p) => set({ upload: { status: "uploading", progress: p } }));
    set({ upload: { status: "done", progress: 100, cid } });
  } catch (e) {
    set({ upload: { status: "error", progress: 0, error: (e as Error).message } });
  }
}

/** Pone el archivo en el borrador y empieza a subirlo. Devuelve el motivo si no vale (y no toca nada). */
export function pickMedia(f: File | undefined): string | null {
  if (!f) return null;
  const isImg = IMG_TYPES.includes(f.type);
  const isVid = VID_TYPES.includes(f.type);
  if (!isImg && !isVid) return "Formato no admitido. Usa JPG, PNG, GIF, WebP, MP4 o WebM.";
  if (isImg && f.size > 2 * 1024 * 1024) return "La imagen supera 2 MB.";
  if (isVid && f.size > 10 * 1024 * 1024) return "El vídeo supera 10 MB.";
  const { draft, set } = useDraft.getState();
  lastPicked.set(draft.draftId, f);
  const finish = (url: string) => {
    set({ image: { name: f.name, size: f.size, type: f.type, url } });
    void upload(f);
  };
  if (isImg) {
    const r = new FileReader();
    r.onload = () => finish(String(r.result));
    r.readAsDataURL(f);
  } else finish(URL.createObjectURL(f));
  return null;
}

/** Reintenta la última subida del borrador; `false` si ya no se tiene el archivo. */
export function retryUpload() {
  const f = lastPicked.get(useDraft.getState().draft.draftId);
  if (f) void upload(f);
  return !!f;
}
