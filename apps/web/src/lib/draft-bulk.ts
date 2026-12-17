// Edición múltiple segura del asistente (Nox v0.8.0, Req 5):
// - Protege siempre la wallet dev (`devWalletId`): nunca la reasigna, nunca cambia su `devBuy` y nunca activa `devSell`.
// - Cambiar papel, monto o delay por lote nunca activa ni modifica ventas programadas de ninguna wallet.
// Sin dependencias de React ni `@/lib/*` para ser testeable directamente desde vitest.

export const MAX_BULK_BUNDLE = 4;
export type BulkRole = "none" | "bundle" | "snipe";

export type BulkSellDraft = { on: boolean; by: "time" | "mc"; ms: string; mcK: string; pct: string };
export type DraftBulkLike = {
  devWalletId: string;
  devBuy: string;
  launchMode: "quick" | "pro" | "manual";
  amountMode: "fixed" | "range" | "custom";
  fixedAmount: string;
  bundle?: string[];
  plan: string[];
  amounts?: Record<string, string>;
  delaysMs?: Record<string, string>;
  sells?: Record<string, BulkSellDraft>;
  devSell?: BulkSellDraft;
};

/** Filtra explícitamente la wallet dev de cualquier selección de edición múltiple. */
export function safeBulkTargets(d: Pick<DraftBulkLike, "devWalletId">, ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!id || id === d.devWalletId || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Asigna un papel (`bundle` | `snipe` | `none`) a varias wallets a la vez, protegiendo siempre la dev. */
export function bulkAssignRole(d: DraftBulkLike, ids: string[], role: BulkRole): Partial<DraftBulkLike> {
  const targets = safeBulkTargets(d, ids);
  if (!targets.length) return {};
  const tSet = new Set(targets);
  let nb = (d.bundle ?? []).filter((x) => !tSet.has(x));
  let np = d.plan.filter((x) => !tSet.has(x));
  if (role === "bundle") {
    const room = Math.max(0, MAX_BULK_BUNDLE - nb.length);
    nb = [...nb, ...targets.slice(0, room)];
  } else if (role === "snipe") {
    np = [...np, ...targets];
  }
  return { bundle: nb, plan: np };
}

/** Aplica un monto SOL en lote solo a las wallets marcadas con papel bundle/snipe (protege la dev y no toca ventas). */
export function bulkSetAmount(d: DraftBulkLike, ids: string[], value: string): Partial<DraftBulkLike> {
  const active = [...(d.bundle ?? []), ...d.plan];
  const activeSet = new Set(active);
  const targets = safeBulkTargets(d, ids).filter((id) => activeSet.has(id));
  if (!targets.length) return {};
  const next: Record<string, string> = { ...(d.amounts ?? {}) };
  // Si salimos de modo fijo/rango hacia custom, conservar el monto base para las wallets no tocadas
  if (d.amountMode !== "custom") {
    for (const id of active) {
      if (next[id] === undefined) next[id] = d.fixedAmount;
    }
  }
  for (const id of targets) next[id] = value;
  return { amountMode: "custom", amounts: next };
}

/** Aplica un delay en ms solo a los snipes marcados (protege la dev y no toca ventas). */
export function bulkSetDelay(d: DraftBulkLike, ids: string[], value: string): Partial<DraftBulkLike> {
  const snipes = new Set(d.plan);
  const targets = safeBulkTargets(d, ids).filter((id) => snipes.has(id));
  if (!targets.length) return {};
  const next = { ...(d.delaysMs ?? {}) };
  for (const id of targets) next[id] = value;
  return d.launchMode === "pro" ? { delaysMs: next } : value.trim() ? { launchMode: "pro", delaysMs: next } : {};
}

/** Aplica una venta programada de forma explícita solo a wallets bundle/snipe marcadas; nunca toca `devSell`. */
export function bulkApplySell(d: DraftBulkLike, ids: string[], sell: Pick<BulkSellDraft, "by" | "ms" | "mcK" | "pct">): Partial<DraftBulkLike> {
  const sellers = new Set([...(d.bundle ?? []), ...d.plan]);
  const targets = safeBulkTargets(d, ids).filter((id) => sellers.has(id));
  if (!targets.length) return {};
  const next = { ...(d.sells ?? {}) };
  for (const id of targets) {
    next[id] = { on: true, by: sell.by, ms: sell.ms, mcK: sell.mcK, pct: sell.pct };
  }
  return { sells: next };
}

/** Desactiva la venta programada de las wallets seleccionadas (sin tocar la dev). */
export function bulkClearSell(d: DraftBulkLike, ids: string[]): Partial<DraftBulkLike> {
  const targets = safeBulkTargets(d, ids);
  if (!targets.length) return {};
  const next = { ...(d.sells ?? {}) };
  let changed = false;
  for (const id of targets) {
    if (next[id]?.on) {
      next[id] = { ...next[id], on: false };
      changed = true;
    }
  }
  return changed ? { sells: next } : {};
}
