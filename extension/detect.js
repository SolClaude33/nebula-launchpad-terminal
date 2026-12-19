// Qué filas de la página son tokens de Solana y cuál es su CA COMPLETO. Solo lee atributos que la página ya trae: no
// llama a ninguna API de GMGN ni de Axiom. Si no está seguro del CA, no devuelve la fila (mejor sin botón que relanzar
// otro token).
/* exported NOX_DETECT */
const NOX_DETECT = (() => {
  const isMint = (v) => globalThis.NOX.isMint(v);

  /** GMGN Trenches: cada tarjeta lleva su CA y su red en atributos (comprobado en la página el 2026-12-19). */
  const gmgn = {
    page: (url) => url.hostname === "gmgn.ai",
    rows(root) {
      const out = [];
      for (const row of root.querySelectorAll("[data-trenches-token-address]")) {
        const mint = gmgn.mintOf(row);
        if (mint) out.push({ row, mint });
      }
      return out;
    },
    mintOf(row) {
      if ((row.getAttribute("data-trenches-token-chain") ?? "") !== "sol") return null;
      const mint = row.getAttribute("data-trenches-token-address");
      return isMint(mint) ? mint : null;
    },
  };

  /**
   * CA que aparece en un enlace de la fila. OJO con Axiom: `/meme/<dirección>` es la del PAR, no la del token, así que
   * nunca se usa. Valen Pump.fun, la búsqueda en X y los enlaces de exploradores a un token.
   */
  function mintInHref(href) {
    let u;
    try {
      u = new URL(href, "https://axiom.trade");
    } catch {
      return null;
    }
    const host = u.hostname.replace(/^www\./, "");
    let found = null;
    if (host === "pump.fun") found = /^\/(?:coin\/)?([1-9A-HJ-NP-Za-km-z]{32,44})\/?$/.exec(u.pathname)?.[1];
    else if (host === "x.com" || host === "twitter.com") found = u.pathname === "/search" ? /(?:^|[^1-9A-HJ-NP-Za-km-z])([1-9A-HJ-NP-Za-km-z]{32,44})(?:[^1-9A-HJ-NP-Za-km-z]|$)/.exec(u.searchParams.get("q") ?? "")?.[1] : null;
    else if (host === "solscan.io") found = /^\/token\/([1-9A-HJ-NP-Za-km-z]{32,44})/.exec(u.pathname)?.[1];
    return isMint(found) ? found : null;
  }

  /** Axiom Pulse: sin atributos propios conocidos; la fila es el mayor bloque que contiene enlaces de UN solo token. */
  const axiom = {
    page: (url) => url.hostname === "axiom.trade" && url.pathname.startsWith("/pulse") && ["", "sol"].includes(url.searchParams.get("chain") ?? ""),
    mintsIn(el) {
      const set = new Set();
      for (const a of el.querySelectorAll("a[href]")) {
        const m = mintInHref(a.getAttribute("href"));
        if (m) set.add(m);
      }
      return set;
    },
    rows(root) {
      const seen = new Map();
      for (const a of root.querySelectorAll("a[href]")) {
        const mint = mintInHref(a.getAttribute("href"));
        if (!mint) continue;
        let row = null;
        for (let el = a.parentElement; el && el !== document.body; el = el.parentElement) {
          if (axiom.mintsIn(el).size !== 1) break;
          const h = el.getBoundingClientRect().height;
          if (h > 260) break;
          if (h >= 72) row = el;
        }
        if (row && !seen.has(row)) seen.set(row, mint);
      }
      return [...seen].map(([row, mint]) => ({ row, mint }));
    },
    mintOf(row) {
      const set = axiom.mintsIn(row);
      return set.size === 1 ? [...set][0] : null;
    },
  };

  const SITES = [gmgn, axiom];
  return { siteOf: (url) => SITES.find((s) => s.page(url)) ?? null, mintInHref };
})();
globalThis.NOX_DETECT = NOX_DETECT;
