// Relanzar un token ajeno (ventana `/relaunch`, que abre la extensión desde GMGN o Axiom): de lo que devuelve
// `POST /launches/clone` al borrador. Los enlaces del original NO se copian (decisión del 2026-12-19): apuntan a la
// comunidad de otro token y aquí se empieza con los propios o sin ellos.
import type { Draft } from "./draft";

export type CloneResult = { mint: string; source: "nebula" | "chain"; name: string; symbol: string; description: string; links: { x: string; telegram: string; web: string }; image: { cid: string; contentType: string; size: number; preview: string | null } | null; warnings: string[] };
/** Lo que identifica al original, para avisar si el nuevo queda igual. */
export type Origin = { mint: string; name: string; symbol: string };

export function relaunchPatch(c: CloneResult): Partial<Draft> {
  return {
    name: c.name,
    symbol: c.symbol,
    description: c.description,
    links: { x: "", telegram: "", web: "" },
    ...(c.image ? { image: { name: `${c.symbol || "token"}.${c.image.contentType.split("/")[1]}`, size: c.image.size, type: c.image.contentType, url: c.image.preview ?? "" }, upload: { status: "done" as const, progress: 100, cid: c.image.cid } } : {}),
  };
}

const norm = (s: string) => s.trim().toLowerCase();
/** ¿El token nuevo se llama igual que el original? */
export const sameIdentity = (d: Pick<Draft, "name" | "symbol">, o: Pick<Origin, "name" | "symbol"> | null) => !!o && norm(d.name) === norm(o.name) && norm(d.symbol) === norm(o.symbol);
