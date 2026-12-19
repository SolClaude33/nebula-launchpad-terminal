// Abre la ventana de relanzar de Nox. Es lo único que hace: no guarda sesiones, no llama a la API de Nox ni firma nada.
importScripts("shared.js");

const WIDTH = 496;
const HEIGHT = 900;

async function openRelaunch(mint, from) {
  const { origin } = await chrome.storage.local.get("origin");
  const url = `${NOX.origin(origin) ?? NOX.DEFAULT_ORIGIN}/relaunch?mint=${encodeURIComponent(mint)}`;
  // el mismo token ya abierto: se trae delante (no se copia otra vez ni se pierde lo que estabas editando)
  const { open = {} } = await chrome.storage.session.get("open");
  if (open[mint] !== undefined) {
    const win = await chrome.windows.update(open[mint], { focused: true }).catch(() => null);
    if (win) return;
  }
  // pegada a la derecha de la ventana de la que sale
  const base = from !== undefined ? await chrome.windows.get(from).catch(() => null) : null;
  const height = Math.min(HEIGHT, base?.height ?? HEIGHT);
  const place = base?.width ? { left: Math.max(0, base.left + base.width - WIDTH - 24), top: Math.max(0, base.top + Math.round((base.height - height) / 2)) } : {};
  const size = { url, type: "popup", width: WIDTH, height, focused: true };
  // Chrome rechaza una posición con más de media ventana fuera de la pantalla (navegador a medio salir, otro monitor):
  // entonces la coloca él
  const win = await chrome.windows.create({ ...size, ...place }).catch(() => chrome.windows.create(size));
  if (win?.id !== undefined) await chrome.storage.session.set({ open: { ...open, [mint]: win.id } });
}

chrome.windows.onRemoved.addListener(async (id) => {
  const { open = {} } = await chrome.storage.session.get("open");
  const next = Object.fromEntries(Object.entries(open).filter(([, w]) => w !== id));
  if (Object.keys(next).length !== Object.keys(open).length) await chrome.storage.session.set({ open: next });
});

// un doble clic no abre dos ventanas (ni copia el token dos veces)
const opening = new Set();
chrome.runtime.onMessage.addListener((m, sender) => {
  if (sender.id !== chrome.runtime.id || m?.type !== "relaunch" || !NOX.isMint(m.mint) || opening.has(m.mint)) return;
  opening.add(m.mint);
  void openRelaunch(m.mint, sender.tab?.windowId ?? m.windowId).finally(() => opening.delete(m.mint));
});
