"use client";

// «Lanzar» desde la ventana de relanzar abre el Live en una pestaña aparte. La ficha del clic (`pending` de
// `launch-run.ts`) vive en la memoria de la ventana, así que se la pasa a esa pestaña por BroadcastChannel (mismo
// origen y mismo navegador): el Live pinta «Lanzando…» y, si la comprobación falla, dice por qué. Es solo un aviso de
// estado: ningún mensaje lanza ni firma nada.
import { useLaunchRun, type PendingLaunch } from "./launch-run";

const CHANNEL = "nox.launch";
type Msg = { t: "ask" | "gone"; uid: string; id: string } | { t: "state"; uid: string; id: string; pending: PendingLaunch };

/** Ventana que lanza: publica su ficha y responde a la pestaña del Live cuando la pide. */
export function shareLaunch(uid: string) {
  const ch = new BroadcastChannel(CHANNEL);
  const pending = () => useLaunchRun.getState().pending;
  const post = (m: Msg) => ch.postMessage(m);
  const send = () => {
    const p = pending();
    if (p) post({ t: "state", uid, id: p.id, pending: p });
  };
  const off = useLaunchRun.subscribe((s, prev) => {
    if (s.pending !== prev.pending) send();
  });
  ch.onmessage = (e: MessageEvent<Msg>) => {
    if (e.data.t === "ask" && e.data.uid === uid && e.data.id === pending()?.id) send();
  };
  // Cerrada a media comprobación: el servidor sigue, pero aquí ya no llegará la respuesta. Manda su vista.
  const gone = () => {
    const p = pending();
    if (p?.phase === "checking") post({ t: "gone", uid, id: p.id });
  };
  window.addEventListener("pagehide", gone);
  return () => {
    off();
    window.removeEventListener("pagehide", gone);
    ch.close();
  };
}

/** Pestaña del Live de un lanzamiento: si el clic se hizo en otra ventana, sigue su ficha. */
export function followLaunch(uid: string, id: string) {
  // el clic se hizo en esta misma pestaña: ya tiene la suya
  if (useLaunchRun.getState().pending?.id === id) return;
  const ch = new BroadcastChannel(CHANNEL);
  ch.onmessage = (e: MessageEvent<Msg>) => {
    const m = e.data;
    if (m.uid !== uid || m.id !== id) return;
    if (m.t === "state") useLaunchRun.setState({ pending: m.pending });
    else if (m.t === "gone" && useLaunchRun.getState().pending?.phase === "checking") useLaunchRun.setState({ pending: null });
  };
  ch.postMessage({ t: "ask", uid, id } satisfies Msg);
  return () => ch.close();
}
