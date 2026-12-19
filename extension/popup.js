const $ = (id) => document.getElementById(id);

async function status() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  // solo contestan las páginas donde corre el script de la extensión
  const r = tab?.id === undefined ? null : await chrome.tabs.sendMessage(tab.id, { type: "count" }).catch(() => null);
  $("status").textContent = !r?.supported ? "Abre GMGN Trenches o Axiom Pulse, en Solana, para ver el botón en cada token." : r.count ? `${r.count} tokens con botón en esta pestaña.` : "No reconozco tokens en esta pestaña. Si la lista ya cargó, la web pudo cambiar su diseño: pega el CA aquí.";
}

$("mint-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const mint = $("mint").value.trim();
  if (!NOX.isMint(mint)) {
    $("mint-msg").textContent = "No es una dirección de Solana.";
    return;
  }
  const win = await chrome.windows.getCurrent();
  await chrome.runtime.sendMessage({ type: "relaunch", mint, windowId: win.id }).catch(() => {});
  window.close();
});

$("origin-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const origin = NOX.origin($("origin").value || NOX.DEFAULT_ORIGIN);
  $("origin-msg").className = origin ? "" : "error";
  $("origin-msg").textContent = origin ? "Guardado." : "Usa una dirección https:// (o http:// en este equipo).";
  if (!origin) return;
  $("origin").value = origin;
  await chrome.storage.local.set({ origin });
});

void chrome.storage.local.get("origin").then(({ origin }) => ($("origin").value = NOX.origin(origin) ?? NOX.DEFAULT_ORIGIN));
void status();
