// Relanzar un token ajeno (ventana `/relaunch`, que abre la extensión desde GMGN o Axiom): de lo que devuelve
// `POST /launches/clone` al borrador. Los enlaces del original también se copian (Nicol, 2026-12-19), como en «Clonar» del
// asistente: la ventana dice cuáles siguen siendo los suyos y deja quitarlos de una vez.
import type { Draft } from "./draft";

export type CloneResult = { mint: string; source: "nebula" | "chain"; name: string; symbol: string; description: string; links: { x: string; telegram: string; web: string }; image: { cid: string; contentType: string; size: number; preview: string | null } | null; warnings: string[] };
/** Lo que identifica al original, para avisar si el nuevo queda igual. */
export type Origin = { mint: string; name: string; symbol: string; links: CloneResult["links"] };

export function relaunchPatch(c: CloneResult): Partial<Draft> {
  return {
    name: c.name,
    symbol: c.symbol,
    description: c.description,
    links: { ...c.links },
    ...(c.image ? { image: { name: `${c.symbol || "token"}.${c.image.contentType.split("/")[1]}`, size: c.image.size, type: c.image.contentType, url: c.image.preview ?? "" }, upload: { status: "done" as const, progress: 100, cid: c.image.cid } } : {}),
  };
}

const norm = (s: string) => s.trim().toLowerCase();
/** ¿El token nuevo se llama igual que el original? */
export const sameIdentity = (d: Pick<Draft, "name" | "symbol">, o: Pick<Origin, "name" | "symbol"> | null) => !!o && norm(d.name) === norm(o.name) && norm(d.symbol) === norm(o.symbol);
/** Enlaces del borrador que siguen llevando a los del original. */
export const originalLinks = (d: Pick<Draft, "links">, o: Pick<Origin, "links"> | null) => ([["x", "X"], ["telegram", "Telegram"], ["web", "web"]] as const).filter(([k]) => !!d.links[k] && d.links[k] === o?.links?.[k]).map(([, label]) => label);
