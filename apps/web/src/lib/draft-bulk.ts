// Edición múltiple segura del asistente (Nox v0.8.0, Req 5):
// - Protege siempre la wallet dev (`devWalletId`): nunca la reasigna, nunca cambia su `devBuy` y nunca activa/toca `devSell`.
// - Al pasar de `fixed`/`range` a `custom`, conserva los lamports efectivos exactos (`bundleAmounts` / `planAmounts`)
//   de cada wallet no seleccionada, sin perder decimales ni heredar `amounts` obsoletos.
// - `bulkAssignRole` hacia `bundle` rechaza el lote completo con aviso si no cabe (máx. 4), preservando orden e idempotencia.
// - Quitar papel (`none`) desactiva `sells[id].on` para evitar ventas latentes al reasignar, respetando ventas activas al mover
//   entre `bundle` y `snipe`.

export const MAX_BULK_BUNDLE = 4;
export type BulkRole = "none" | "bundle" | "snipe";

export type BulkSellDraft = { on: boolean; by: "time" | "mc"; ms: string; mcK: string; pct: string };
export type DraftBulkLike = {
  devWalletId: string;
  devBuy: string;
  launchMode: "quick" | "pro" | "manual";
  amountMode: "fixed" | "range" | "custom";
  fixedAmount: string;
  rangeMin: string;
  rangeMax: string;
  bundle?: string[];
  plan: string[];
  amounts?: Record<string, string>;
  delaysMs?: Record<string, string>;
  sells?: Record<string, BulkSellDraft>;
  devSell?: BulkSellDraft;
};

export type BulkRoleResult = {
  ok: boolean;
  error?: string;
  patch: Partial<DraftBulkLike>;
};

const parseSol = (s: string) => {
  const v = Number(String(s).replace(",", "."));
  return Number.isFinite(v) && v >= 0 ? BigInt(Math.round(v * 1e9)) : 0n;
};

/** Formatea lamports a texto SOL con coma decimal preservando hasta los 9 decimales exactos (sin redondear). */
export function exactSolText(lamports: bigint): string {
  const safe = lamports < 0n ? 0n : lamports;
  const whole = safe / 1_000_000_000n;
  const frac = (safe % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole.toString()},${frac}` : whole.toString();
}

function listEffective(d: DraftBulkLike, ids: string[]): bigint[] {
  if (d.launchMode === "manual") return [];
  if (d.amountMode === "fixed") return ids.map(() => parseSol(d.fixedAmount));
  if (d.amountMode === "custom") return ids.map((id) => parseSol(d.amounts?.[id] ?? d.fixedAmount));
  const lo = parseSol(d.rangeMin);
  const hi = parseSol(d.rangeMax);
  return ids.map((_, i) => lo + ((hi - lo) * BigInt((i * 37) % 100)) / 100n);
}

/** Mapa exacto de los montos efectivos en texto por wallet (bundle y snipe evaluados en su propia lista, como en `draft.ts`). */
export function effectiveAmountTextMap(d: DraftBulkLike): Record<string, string> {
  const bundle = d.bundle ?? [];
  const plan = d.plan;
  if (d.amountMode === "custom") {
    const out: Record<string, string> = {};
    for (const id of [...bundle, ...plan]) out[id] = d.amounts?.[id] ?? d.fixedAmount;
    return out;
  }
  const bVals = listEffective(d, bundle);
  const pVals = listEffective(d, plan);
  const out: Record<string, string> = {};
  bundle.forEach((id, i) => {
    out[id] = exactSolText(bVals[i] ?? 0n);
  });
  plan.forEach((id, i) => {
    out[id] = exactSolText(pVals[i] ?? 0n);
  });
  return out;
}

/** Desactiva `sells[id].on` para las wallets quitadas de rol (evita ventas latentes al reactivar; nunca toca `devSell`). */
export function clearLatentSells(d: Pick<DraftBulkLike, "devWalletId" | "sells">, removedIds: string[]): Record<string, BulkSellDraft> | undefined {
  if (!removedIds.length || !d.sells) return undefined;
  let changed = false;
  const next = { ...d.sells };
  for (const id of removedIds) {
    if (!id || id === d.devWalletId) continue;
    if (next[id]?.on) {
      next[id] = { ...next[id], on: false };
      changed = true;
    }
  }
  return changed ? next : undefined;
}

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

/**
 * Asigna un papel (`bundle` | `snipe` | `none`) a varias wallets a la vez:
 * - Protege siempre la dev.
 * - En `bundle`: rechaza el lote completo con aviso si las nuevas no caben en las plazas libres (máx. 4),
 *   y preserva orden e idempotencia para las que ya estaban en `bundle`.
 * - En `snipe`: preserva orden e idempotencia para las que ya estaban en `plan`.
 * - En `none`: desactiva `sells[id].on` para evitar ventas latentes al reasignar después.
 */
export function bulkAssignRole(d: DraftBulkLike, ids: string[], role: BulkRole): BulkRoleResult {
  const targets = safeBulkTargets(d, ids);
  if (!targets.length) return { ok: true, patch: {} };
  const curBundle = d.bundle ?? [];
  const curPlan = d.plan;
  const tSet = new Set(targets);

  if (role === "bundle") {
    const curSet = new Set(curBundle);
    const incoming = targets.filter((id) => !curSet.has(id));
    const room = Math.max(0, MAX_BULK_BUNDLE - curBundle.length);
    if (incoming.length > room) {
      const msg =
        room === 0
          ? `El bundle ya está lleno (${MAX_BULK_BUNDLE}/${MAX_BULK_BUNDLE}). Quita alguna wallet del bundle antes de añadir más.`
          : `No caben en el bundle: solo queda${room === 1 ? "" : "n"} ${room} plaza${room === 1 ? "" : "s"} libre${room === 1 ? "" : "s"} y seleccionaste ${incoming.length} wallet${incoming.length === 1 ? "" : "s"} nueva${incoming.length === 1 ? "" : "s"}.`;
      return { ok: false, error: msg, patch: {} };
    }
    const nb = [...curBundle, ...incoming];
    const np = curPlan.filter((x) => !tSet.has(x));
    return { ok: true, patch: { bundle: nb, plan: np } };
  }

  if (role === "snipe") {
    const curSet = new Set(curPlan);
    const incoming = targets.filter((id) => !curSet.has(id));
    const nb = curBundle.filter((x) => !tSet.has(x));
    const np = [...curPlan, ...incoming];
    return { ok: true, patch: { bundle: nb, plan: np } };
  }

  // role === "none": quitar de bundle y plan, y desactivar ventas latentes (nunca toca devSell)
  const nb = curBundle.filter((x) => !tSet.has(x));
  const np = curPlan.filter((x) => !tSet.has(x));
  const sells = clearLatentSells(d, targets);
  return { ok: true, patch: { bundle: nb, plan: np, ...(sells ? { sells } : {}) } };
}

/** Aplica un monto SOL en lote solo a las wallets marcadas con papel bundle/snipe (conserva lamports exactos de las demás y no toca ventas). */
export function bulkSetAmount(d: DraftBulkLike, ids: string[], value: string): Partial<DraftBulkLike> {
  const activeSet = new Set([...(d.bundle ?? []), ...d.plan]);
  const targets = safeBulkTargets(d, ids).filter((id) => activeSet.has(id));
  if (!targets.length) return {};
  const next = effectiveAmountTextMap(d);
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
