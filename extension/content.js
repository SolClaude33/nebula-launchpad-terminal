// Pone un botón «Nox» en cada token de GMGN Trenches y Axiom Pulse. Al pulsarlo le pide al servicio de la extensión que
// abra la ventana de relanzar de Nox con el CA. No lee saldos ni sesiones de la página, ni le envía nada a nadie más.
(() => {
  const TAG = "nox-relaunch";
  const LOGO = '<svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="9.3" fill="none" stroke="currentColor" stroke-opacity=".75" stroke-width="3"/><circle cx="22.6" cy="9.4" r="3.6" fill="currentColor"/></svg>';
  const CSS = `
    :host { position: absolute; z-index: 25; bottom: var(--b, 12px); right: var(--r, 12px); display: block; }
    button { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 5px; height: 28px; padding: 0 10px 0 7px; border-radius: 8px; background: #fff; color: #0b0b0d; font: 600 12.5px/1 Inter, system-ui, sans-serif; letter-spacing: -.01em; cursor: pointer; user-select: none; }
    button:hover { background: #dcdce2; }
    button:focus-visible { outline: 2px solid #2997ff; outline-offset: 2px; }
    button:active { transform: scale(.97); }
    svg { width: 15px; height: 15px; }
    @media (prefers-reduced-motion: reduce) { button:active { transform: none; } }`;

  const site = () => globalThis.NOX_DETECT.siteOf(new URL(location.href));
  let count = 0;

  /** A la izquierda de los botones que la página ya tenga abajo a la derecha de la fila (comprar, lanzar…). */
  function place(row, host) {
    const r = row.getBoundingClientRect();
    if (!r.width) return;
    const scale = r.width / (row.offsetWidth || r.width);
    let left = r.right - 12;
    let center = null;
    for (const el of row.querySelectorAll("button, [role=button], [class*='group/btn']")) {
      const b = el.getBoundingClientRect();
      if (b.width < 24 || b.height < 20 || b.height > 48 || b.width > r.width * 0.6) continue;
      if (b.top < r.top + r.height * 0.5 || b.left < r.left + r.width * 0.45) continue;
      if (b.left < left) left = b.left - 5;
      center = (b.top + b.bottom) / 2;
    }
    host.style.setProperty("--r", `${Math.round((r.right - left) / scale)}px`);
    host.style.setProperty("--b", `${Math.max(4, Math.round((r.bottom - (center ?? r.bottom - 26)) / scale - 14))}px`);
  }

  function attach(row) {
    const host = document.createElement(TAG);
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>${CSS}</style><button type="button" title="Relanzar en Nox">${LOGO}Nox</button>`;
    // La fila entera es un enlace al token: nada de lo que pase en el botón debe llegarle
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "dblclick", "keydown"]) host.addEventListener(type, (e) => e.stopPropagation());
    root.querySelector("button").addEventListener("click", (e) => {
      e.preventDefault();
      // solo un clic de verdad: la página no puede abrir ventanas de Nox por su cuenta
      if (!e.isTrusted) return;
      // el CA se lee AHORA: las listas reutilizan la misma fila para otro token al desplazarse
      const mint = site()?.mintOf(row);
      if (mint) chrome.runtime.sendMessage({ type: "relaunch", mint }).catch(() => {});
    });
    if (getComputedStyle(row).position === "static") row.style.position = "relative";
    row.addEventListener("pointerenter", () => requestAnimationFrame(() => place(row, host)));
    row.append(host);
    return host;
  }

  function scan() {
    const s = site();
    const rows = s ? s.rows(document) : [];
    const live = new Set(rows.map((x) => x.row));
    for (const host of document.querySelectorAll(TAG)) if (!live.has(host.parentElement)) host.remove();
    const hosts = rows.map(({ row }) => [row, [...row.children].find((c) => c.localName === TAG) ?? attach(row)]);
    for (const [row, host] of hosts) place(row, host);
    count = rows.length;
  }

  // Estas páginas cambian varias veces por segundo: como mucho un repaso cada 250 ms, y ninguno con la pestaña oculta
  let timer = 0;
  const schedule = () => {
    if (!timer && !document.hidden)
      timer = setTimeout(() => {
        timer = 0;
        scan();
      }, 250);
  };
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-trenches-token-address", "href"] });
  addEventListener("resize", schedule);
  document.addEventListener("visibilitychange", schedule);
  schedule();

  // El menú de la extensión pregunta cuántos tokens ve: si una web cambia su diseño, se nota ahí
  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (m?.type === "count") {
      scan();
      reply({ supported: !!site(), count });
    }
  });
})();
