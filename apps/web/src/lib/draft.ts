"use client";

// Borrador del asistente de lanzamiento. Se autoguarda en la API local (REQ-LAUNCH-004);
// el lanzamiento real lo prepara y ejecuta la API local con el draftId de este borrador.
import { DEFAULT_SLIPPAGE_PCT, isSolanaAddress, parsePlainDecimal, SlippagePct, SLIPPAGE_RANGE, solToLamportsExact } from "@nebula/shared";
import { create } from "zustand";
import { api } from "@/lib/api";
import { effectiveAmountTextMap, exactSolText } from "./draft-bulk";

/** `sec` (segundos) es el formato anterior: se convierte a `ms` al cargar. */
export type SellDraft = { on: boolean; by: "time" | "mc"; ms: string; mcK: string; pct: string; sec?: string };

export type UploadState = { status: "idle" | "uploading" | "done" | "error"; progress: number; cid?: string; error?: string };
export type SaveState = "unsaved" | "saving" | "saved" | "error";

export type FeeShare = { kind: "wallet" | "github"; value: string; login?: string; bps: number };

export function shareError(rows: FeeShare[]) {
  if (!rows.length || rows.length > 10) return "Elige entre 1 y 10 destinatarios.";
  if (rows.some((r) => r.kind === "wallet" ? !isSolanaAddress(r.value) : r.kind !== "github" || !r.login || !/^[1-9]\d*$/.test(r.value))) return "Completa las direcciones y comprueba las cuentas de GitHub.";
  if (new Set(rows.map((x) => x.kind + ":" + x.value)).size !== rows.length) return "Hay un destinatario repetido.";
  if (rows.some((x) => !Number.isInteger(x.bps) || x.bps <= 0) || rows.reduce((n, x) => n + x.bps, 0) !== 10000) return "Asigna porcentajes positivos que sumen el 100 %.";
  return null;
}

export function shareCost(d: Draft) {
  const social = (d.feeShares ?? []).filter((x) => x.kind === "github").length;
  const txs = d.feeMode === "shared" ? 2 + Math.ceil(social / 5) : 0;
  return { txs, total: txs ? 8_017_920n + 2_136_720n * BigInt(social) + 5_000n * BigInt(txs) : 0n };
}

export type Draft = {
  draftId: string;
  name: string;
  symbol: string;
  description: string;
  /** vista previa local (data URL si es pequeña) */
  image?: { name: string; size: number; type: string; url: string };
  upload: UploadState;
  links: { x: string; telegram: string; web: string };
  mode: "classic" | "mayhem";
  feeMode: "creator" | "holders" | "shared";
  feeShares: FeeShare[];
  devWalletId: string;
  devBuy: string;
  /** quick: compras seguidas tras crear · pro: con espera fija por wallet · manual: solo dev */
  launchMode: "quick" | "pro" | "manual";
  /** fixed: el mismo monto · range: rampa fija mín.–máx. · custom: un monto por wallet (paso 3) */
  amountMode: "fixed" | "range" | "custom";
  fixedAmount: string;
  rangeMin: string;
  rangeMax: string;
  slippage: string;
  /** wallets holder del plan, en orden de compra. Es el snipe: compra después del bundle. */
  plan: string[];
  /** wallets cuya compra entra en el bundle atómico con la creación (Jito, máximo 4: la creación ocupa una de 5) */
  bundle: string[];
  /** Modo Pro: milisegundos de espera antes de la compra de cada wallet (por id), desde la compra anterior */
  delaysMs: Record<string, string>;
  /** Monto «Por wallet»: SOL de cada wallet (por id); vacío = el monto fijo por defecto */
  amounts: Record<string, string>;
  /**
   * Venta programada de cada wallet de bundle o de snipe (por id), con UN disparador: por tiempo (`ms` desde la
   * creación, T+0) o por market cap (`mcK`, miles de USD). `pct` es el porcentaje de su saldo. Sin entrada o con
   * `on` apagado, esa wallet no vende sola. La de la dev va aparte, en `devSell`.
   */
  sells: Record<string, SellDraft>;
  /**
   * Venta programada de la wallet dev (Nicol, 2026-11-12). Va en su propio campo y no en `sells[<id>]` a propósito:
   * solo existe si se programa en la pista o la fila del dev; una entrada antigua de `sells` (de cuando esa wallet
   * era bundle o snipe) nunca la activa, y «Aplicar a todas» tampoco. Sigue al papel: si cambia la wallet dev, la
   * venta es de la nueva.
   */
  devSell?: SellDraft;
  /** Tras cargar un preset: lo que hay que revisar antes de lanzar (se resalta y se borra al tocarlo) */
  review: ("devWallet" | "plan")[];
  /** REQ-LAUNCH-014: Launch Guard (solo modo Quick) */
  guardEnabled: boolean;
  guardSol: string;
  guardSec: string;
  guardWhitelist: string;
};

const newId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export const emptyDraft = (): Draft => ({
  draftId: newId(),
  name: "",
  symbol: "",
  description: "",
  upload: { status: "idle", progress: 0 },
  links: { x: "", telegram: "", web: "" },
  mode: "classic",
  feeMode: "creator",
  feeShares: [],
  devWalletId: "",
  devBuy: "0,5",
  launchMode: "quick",
  amountMode: "fixed",
  fixedAmount: "0,2",
  rangeMin: "0,15",
  rangeMax: "0,3",
  slippage: String(DEFAULT_SLIPPAGE_PCT),
  plan: [],
  bundle: [],
  delaysMs: {},
  amounts: {},
  sells: {},
  review: [],
  guardEnabled: false,
  guardSol: "1",
  guardSec: "30",
  guardWhitelist: "",
});

export const num = (s: string) => parsePlainDecimal(s);
export const toLamports = (s: string) => solToLamportsExact(s, { allowZero: true }) ?? 0n;

/** Jito admite 5 transacciones por bundle; la creación ocupa una (docs.jito.wtf). */
export const MAX_BUNDLE_BUYS = 4;

/** Monto de cada holder del plan (determinista dentro del rango para que la vista previa sea estable). */
/** Quick y Pro compran con las wallets del plan tras crear el token. */
export const buysAfterCreate = (d: Pick<Draft, "launchMode">) => d.launchMode !== "manual";

/** Espera máxima por wallet: 10 segundos. */
export const MAX_DELAY_MS = 10_000;

/** Espera (ms) antes de la compra de una wallet; solo cuenta en Pro. NaN si el texto no es válido. */
export function delayOf(d: Pick<Draft, "launchMode" | "delaysMs">, id: string): number {
  if (d.launchMode !== "pro") return 0;
  const raw = (d.delaysMs?.[id] ?? "").trim().replace(/\./g, "");
  if (raw === "") return 0;
  const v = Number(raw);
  return Number.isInteger(v) && v >= 0 && v <= MAX_DELAY_MS ? v : NaN;
}

/** Quick: separación orientativa entre compras (salen al confirmarse la anterior; ~1–2 slots). */
export const QUICK_GAP_MS = 600;
/** Una venta por tiempo va como pronto 1 s después de la compra de su wallet y como tarde 5 min tras la creación. */
export const MIN_SELL_GAP_MS = 1_000;
export const MAX_SELL_MS = 300_000;
/** Una venta por market cap: objetivo entre 100 USD y 1.000 M USD (se escribe en miles: 50 = 50K USD). */
export const MIN_SELL_MC_USD = 100;
export const MAX_SELL_MC_USD = 1_000_000_000;
export type SellPlan = { kind: "time"; afterMs: number; pct: number; minMs: number } | { kind: "mc"; mcUsd: number; pct: number; minMs: number };

/** Momento (ms desde la creación) en que compra una wallet: la dev y el bundle en T+0; el snipe, a su hora. `null` si no compra. */
export function buyAtMs(d: Draft, id: string): number | null {
  if (id && id === d.devWalletId) return 0;
  if (!buysAfterCreate(d)) return null;
  if ((d.bundle ?? []).includes(id)) return 0;
  const i = d.plan.indexOf(id);
  if (i < 0) return null;
  return d.launchMode === "pro" ? delayTimeline(d)[i] : 0;
}

/**
 * Venta programada de una wallet, ya en números: `null` si no vende sola; `afterMs` o `pct` en NaN si el texto no
 * es válido. La hora mínima es 1 s después de su compra.
 */
export function sellOf(d: Draft, id: string): SellPlan | null {
  const s = sellRaw(d, id);
  const at = buyAtMs(d, id);
  if (!s?.on || at === null) return null;
  const minMs = at + MIN_SELL_GAP_MS;
  const p = num(s.pct);
  const pct = p >= 1 && p <= 100 ? p : NaN;
  if (s.by === "mc") {
    const usd = num(s.mcK) * 1000;
    return { kind: "mc", mcUsd: usd >= MIN_SELL_MC_USD && usd <= MAX_SELL_MC_USD ? Math.round(usd) : NaN, pct, minMs };
  }
  const raw = (s.ms ?? "").trim().replace(/\./g, "");
  const ms = raw === "" ? NaN : Number(raw);
  return { kind: "time", afterMs: Number.isInteger(ms) && ms >= minMs && ms <= MAX_SELL_MS ? ms : NaN, pct, minMs };
}

/** El texto de la venta de una wallet tal cual está en el borrador: la de la dev vive en `devSell`. */
export const sellRaw = (d: Pick<Draft, "sells" | "devSell" | "devWalletId">, id: string): SellDraft | undefined => (id && id === d.devWalletId ? d.devSell : d.sells?.[id]);

/** Wallets que pueden llevar una venta programada, en el orden dev → bundle → snipe (el del servidor). */
export const sellerIds = (d: Draft) => [...(d.devWalletId ? [d.devWalletId] : []), ...(buysAfterCreate(d) ? (d.bundle ?? []) : []), ...(buysAfterCreate(d) ? d.plan : [])];

/** ¿La venta está completa y es válida? */
export const sellOk = (s: SellPlan | null): s is SellPlan => !!s && !Number.isNaN(s.pct) && !Number.isNaN(s.kind === "time" ? s.afterMs : s.mcUsd);

/** Ventas programadas válidas del borrador, en el orden dev → bundle → snipe, como las espera el servidor. */
export const sellList = (d: Draft) =>
  sellerIds(d).flatMap((id) => {
    const s = sellOf(d, id);
    if (!sellOk(s)) return [];
    return [s.kind === "time" ? { walletId: id, afterMs: s.afterMs, pct: s.pct } : { walletId: id, mcUsd: s.mcUsd, pct: s.pct }];
  });

/** Market cap en USD, compacto: $850 · $12,5K · $1,2M. */
export const fmtMc = (usd: number) => {
  const f = (v: number) => v.toLocaleString("es-ES", { maximumFractionDigits: v >= 100 ? 0 : 1 });
  if (usd >= 1_000_000) return `$${f(usd / 1_000_000)}M`;
  if (usd >= 1000) return `$${f(usd / 1000)}K`;
  return `$${f(usd)}`;
};

/** Tiempo desde la creación, legible: 850 ms · 2,5 s · 1 min 30 s. */
export const fmtAfter = (ms: number) => {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toLocaleString("es-ES", { maximumFractionDigits: 1 })} s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return s ? `${m} min ${s} s` : `${m} min`;
};

/** Milisegundos con separador de miles (1.500 ms). */
export const fmtMs = (ms: number) => `${ms.toLocaleString("es-ES", { useGrouping: "always" } as Intl.NumberFormatOptions)} ms`;

/** Milisegundos acumulados de espera hasta cada compra del plan (sin contar las confirmaciones). */
export const delayTimeline = (d: Draft) => {
  let acc = 0;
  return d.plan.map((id) => (acc += delayOf(d, id) || 0));
};

/** Texto del monto de una wallet en modo «Por wallet» (si no se ha tocado, el monto fijo por defecto). */
export const amountText = (d: Pick<Draft, "amounts" | "fixedAmount">, id: string) => d.amounts?.[id] ?? d.fixedAmount;

export function listAmounts(d: Draft, ids: string[]): bigint[] {
  if (d.launchMode === "manual") return [];
  if (d.amountMode === "fixed") return ids.map(() => toLamports(d.fixedAmount));
  if (d.amountMode === "custom") return ids.map((id) => toLamports(amountText(d, id)));
  const lo = toLamports(d.rangeMin);
  const hi = toLamports(d.rangeMax);
  return ids.map((_, i) => lo + ((hi - lo) * BigInt((i * 37) % 100)) / 100n);
}

/** SOL en texto, con coma, conservando todos los decimales efectivos (hasta 9). */
export const solText = (l: bigint) => exactSolText(l);

/**
 * Fija el monto de UNA wallet. Si el modo era «fijo» o «rango», pasa a «por wallet» conservando los lamports
 * efectivos exactos de cada wallet de bundle y snipe (así tocar una fila no altera ni redondea las demás).
 */
export function patchAmount(d: Draft, id: string, text: string): Partial<Draft> {
  const amounts = effectiveAmountTextMap(d);
  amounts[id] = text;
  return { amountMode: "custom", amounts };
}

/**
 * El cambio (para `set`) en la venta de una wallet: en `sells`, o en `devSell` si es la dev. Al activarla por primera
 * vez nace con valores ya válidos: el 100 % a los 30 s, o 1 s después de su compra si entra más tarde.
 */
export function patchSell(d: Draft, id: string, p: Partial<SellDraft>): Partial<Draft> {
  const at = (d.launchMode === "pro" ? (buyAtMs(d, id) ?? 0) : (d.plan.indexOf(id) + 1) * QUICK_GAP_MS) + 1000;
  const base: SellDraft = sellRaw(d, id) ?? { on: false, by: "time", ms: String(Math.max(30_000, Math.ceil(at / 500) * 500)), mcK: "50", pct: "100" };
  const next = { ...base, ...p };
  return id && id === d.devWalletId ? { devSell: next } : { sells: { ...d.sells, [id]: next } };
}

export function planAmounts(d: Draft): bigint[] {
  return listAmounts(d, d.plan);
}

export function bundleAmounts(d: Draft): bigint[] {
  return listAmounts(d, d.bundle ?? []);
}

// ── Validación ─────────────────────────────────────────────────────
/** `step`: 1 Token · 2 Modo · 3 Wallets · 4 Parámetros (5 es Revisar y lanzar, sin pendientes propios). */
export type Issue = { id: string; step: 1 | 2 | 3 | 4; field: string; message: string };

const urlOk = (v: string, hosts?: string[]) => {
  if (!v) return true;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return hosts ? hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`)) : true;
  } catch {
    return false;
  }
};

export function fieldErrors(d: Draft) {
  const e: Record<string, string | undefined> = {};
  if (d.name && d.name.trim().length > 32) e.name = "Máximo 32 caracteres.";
  if (d.symbol && !/^[A-Z0-9]{1,10}$/.test(d.symbol)) e.symbol = "De 1 a 10 caracteres: letras de la A a la Z y dígitos.";
  if (d.description.length > 500) e.description = "Máximo 500 caracteres.";
  if (!urlOk(d.links.x, ["x.com", "twitter.com"])) e.x = "URL completa de x.com, p. ej. https://x.com/tu_token";
  if (!urlOk(d.links.telegram, ["t.me", "telegram.me"])) e.telegram = "URL completa de t.me, p. ej. https://t.me/tu_grupo";
  if (!urlOk(d.links.web)) e.web = "URL completa, con https://";
  const devLam = solToLamportsExact(d.devBuy, { allowZero: true });
  const dev = devLam === null ? NaN : Number(devLam) / 1e9;
  if (devLam === null) e.devBuy = "Indica un número decimal válido ≥ 0 (hasta 9 decimales).";
  if (buysAfterCreate(d) && d.guardEnabled) {
    const g = solToLamportsExact(d.guardSol);
    if (g === null) e.guardSol = "Indica un umbral decimal válido mayor que 0 (hasta 9 decimales).";
    const sec = Number(d.guardSec);
    if (!Number.isInteger(sec) || sec < 1 || sec > 3600) e.guardSec = "Entre 1 y 3.600 segundos.";
    const bad = guardList(d).find((a) => !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a));
    if (bad) e.guardWhitelist = `Dirección no válida: ${bad.slice(0, 12)}…`;
  }
  const slip = parsePlainDecimal(d.slippage, 1);
  if (!SlippagePct.safeParse(slip).success) e.slippage = SLIPPAGE_RANGE;
  if (d.launchMode === "pro" && d.plan.some((id) => Number.isNaN(delayOf(d, id)))) e.delays = "Espera: milisegundos enteros entre 0 y 10.000 (10 s).";
  {
    const bad = sellerIds(d).map((id) => sellOf(d, id)).find((s) => s && !sellOk(s));
    if (d.devWalletId && sellOf(d, d.devWalletId) && !(dev > 0)) e.sells = "Venta de la dev: con el dev buy a 0 la dev no tiene nada que vender. Pon un dev buy o quita su venta.";
    else if (bad)
      e.sells = Number.isNaN(bad.pct)
        ? "Venta programada: el porcentaje va de 1 a 100."
        : bad.kind === "mc"
          ? "Venta por market cap: indica el objetivo en miles de USD (50 = 50K), entre 0,1K y 1.000.000K."
          : `Venta por tiempo: milisegundos enteros, al menos 1.000 ms después de la compra de su wallet (desde ${fmtMs(bad.minMs)}) y como mucho ${fmtMs(MAX_SELL_MS)} (5 min).`;
  }
  const bundle = d.bundle ?? [];
  const overlap = bundle.filter((id) => id === d.devWalletId || d.plan.includes(id));
  if (overlap.length) e.overlap = "Una wallet no puede estar en el bundle y en el snipe, ni ser la dev.";
  if (bundle.length > MAX_BUNDLE_BUYS) e.bundle = `Jito admite 5 transacciones por bundle y la creación ocupa una: como máximo ${MAX_BUNDLE_BUYS} compras.`;
  if (buysAfterCreate(d)) {
    const ids = [...bundle, ...d.plan];
    if (d.amountMode === "fixed") {
      if (solToLamportsExact(d.fixedAmount) === null) e.fixedAmount = "Indica un monto decimal válido mayor que 0 (hasta 9 decimales).";
    } else if (d.amountMode === "custom") {
      if (solToLamportsExact(d.fixedAmount) === null) e.fixedAmount = "Indica un monto decimal válido mayor que 0 (hasta 9 decimales).";
      if (ids.some((id) => solToLamportsExact(amountText(d, id)) === null)) e.amounts = "Cada wallet del bundle y del snipe necesita un monto decimal válido mayor que 0 (hasta 9 decimales).";
    } else {
      const lo = solToLamportsExact(d.rangeMin);
      const hi = solToLamportsExact(d.rangeMax);
      if (lo === null || hi === null || hi < lo) e.range = "El máximo debe ser mayor o igual que el mínimo, y ambos > 0 (hasta 9 decimales).";
    }
  }
  return e;
}

/** Margen que necesita cada wallet además de su compra: fee de red + cuenta de token (estimado, el dry-run lo confirma). */
export const HOLDER_BUFFER = 3_500_000n;
/** Una venta programada es otra transacción de esa wallet: su fee tiene que quedar en saldo (estimado). */
export const SELL_BUFFER = 200_000n;
/** La wallet dev paga la creación: cuentas del mint y de la curva (estimado) + fees. */
export const DEV_BUFFER = 30_000_000n;

export function issues(d: Draft, ctx: FundingCtx): Issue[] {
  const out: Issue[] = [];
  const shareIssue = d.feeMode === "shared" && shareError(d.feeShares);
  if (shareIssue) out.push({ id: "feeShares", step: 1, field: "feeShares", message: shareIssue });
  const fe = fieldErrors(d);
  if (!d.name.trim()) out.push({ id: "name", step: 1, field: "name", message: "Falta el nombre del token." });
  if (!d.symbol) out.push({ id: "symbol", step: 1, field: "symbol", message: "Falta el símbolo." });
  if (!d.image) out.push({ id: "image", step: 1, field: "image", message: "Falta la imagen o el vídeo." });
  else if (d.upload.status === "uploading") out.push({ id: "upload", step: 1, field: "image", message: "La subida no ha terminado." });
  else if (d.upload.status === "error") out.push({ id: "upload", step: 1, field: "image", message: "La subida falló. Vuelve a subir." });
  else if (d.upload.status !== "done") out.push({ id: "upload", step: 1, field: "image", message: "Sube la imagen." });
  for (const [k, v] of Object.entries(fe)) {
    if (!v) continue;
    // los montos (dev buy y compra de cada wallet) se ponen en el paso Wallets
    const step = ["name", "symbol", "description", "x", "telegram", "web"].includes(k) ? 1 : k.startsWith("guard") ? 2 : ["overlap", "bundle", "devBuy", "fixedAmount", "range", "amounts"].includes(k) ? 3 : 4;
    out.push({ id: `fe-${k}`, step, field: k, message: v });
  }
  if (!d.devWalletId) out.push({ id: "dev", step: 3, field: "devWallet", message: "Elige la wallet dev." });
  if (buysAfterCreate(d) && d.plan.length + (d.bundle ?? []).length === 0) out.push({ id: "plan", step: 3, field: "plan", message: "Añade al menos una wallet al bundle o al snipe, o usa el modo Manual." });
  if ((d.bundle ?? []).length > 0 && !(ctx.tipLamports && ctx.tipLamports > 0n)) out.push({ id: "bundle-jito", step: 3, field: "bundle", message: "El bundle necesita Jito activado, con propina de al menos 1.000 lamports. Sin eso no se lanza." });
  if ((d.bundle ?? []).length > 0 && ctx.bundleTransport === "unavailable" && (ctx.tipLamports ?? 0n) > 0n) out.push({ id: "bundle-transport", step: 3, field: "bundle", message: "Este perfil no llama al Block Engine. El bundle no se envía por el RPC porque no sería atómico." });
  const short = fundingNeeds(d, ctx).filter((n) => n.short > 0n).length;
  if (short > 0) out.push({ id: "funding", step: 4, field: "funding", message: `${short} wallets sin saldo suficiente. Financia desde el funder.` });
  return out;
}

/** `tipLamports`: propina de Jito por transacción (0 sin Jito): la creación y cada compra llevan una. */
export type FundingCtx = { balances: Record<string, bigint>; addressOf: (id: string) => string | undefined; tipLamports?: bigint; /** propina del bundle de lanzamiento (sin valor: `tipLamports`) */ bundleTipLamports?: bigint; bundleTransport?: "block-engine" | "mock" | "unavailable" };

export function fundingNeeds(d: Draft, ctx: FundingCtx) {
  const tip = ctx.tipLamports ?? 0n;
  const out: { walletId: string; need: bigint; have: bigint; short: bigint; dev: boolean }[] = [];
  const bundle = buysAfterCreate(d) ? (d.bundle ?? []) : [];
  const bAmounts = bundleAmounts(d);
  const push = (walletId: string, need: bigint, dev: boolean) => {
    const a = ctx.addressOf(walletId);
    const have = a ? (ctx.balances[a] ?? 0n) : 0n;
    out.push({ walletId, need, have, short: need > have ? need - have : 0n, dev });
  };
  // la wallet que además vende sola necesita la fee (y la propina) de esa venta
  const sell = (id: string) => (sellOf(d, id) ? SELL_BUFFER + tip : 0n);
  if (d.devWalletId) push(d.devWalletId, toLamports(d.devBuy) + DEV_BUFFER + shareCost(d).total + (bundle.length ? 0n : tip) + sell(d.devWalletId), true);
  const bTip = ctx.bundleTipLamports ?? tip;
  bAmounts.forEach((l, i) => push(bundle[i], l + HOLDER_BUFFER + (i === bAmounts.length - 1 ? bTip : 0n) + sell(bundle[i]), false));
  planAmounts(d).forEach((l, i) => push(d.plan[i], l + HOLDER_BUFFER + tip + sell(d.plan[i]), false));
  return out;
}

export const guardList = (d: Draft) => d.guardWhitelist.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);

/** Configuración que se envía al dry-run del servidor. */
export function toConfig(d: Draft) {
  const amounts = planAmounts(d);
  return {
    draftId: d.draftId,
    name: d.name.trim(),
    symbol: d.symbol,
    description: d.description,
    imageCid: d.upload.cid ?? "",
    links: d.links,
    devWalletId: d.devWalletId,
    devBuyLamports: toLamports(d.devBuy).toString(),
    mode: d.launchMode,
    bundle: buysAfterCreate(d) ? (d.bundle ?? []).map((id, i) => ({ walletId: id, lamports: bundleAmounts(d)[i].toString() })) : [],
    holders: buysAfterCreate(d) ? d.plan.map((id, i) => ({ walletId: id, lamports: amounts[i].toString(), delayMs: delayOf(d, id) || 0 })) : [],
    slippagePct: num(d.slippage),
    mayhem: d.mode === "mayhem",
    feeMode: d.feeMode,
    feeShares: d.feeMode === "shared" ? d.feeShares : [],
    guard: buysAfterCreate(d) && d.guardEnabled ? { thresholdLamports: toLamports(d.guardSol).toString(), windowSec: Number(d.guardSec), whitelist: guardList(d) } : null,
    sells: sellList(d),
  };
}

// ── Store con autoguardado en la API local (REQ-LAUNCH-004) ───────────
// El borrador vive en SQLite: sobrevive a reinicios, a otro navegador y se retoma desde /launches/drafts.
const LEGACY_KEY = "nebula.draft.v2";

type DraftStore = {
  draft: Draft;
  save: SaveState;
  hydrated: boolean;
  /** Carga el borrador `id`; sin id, retoma el último sin lanzar o empieza uno nuevo (`fresh`). */
  hydrate: (id?: string | null, fresh?: boolean) => Promise<void>;
  set: (patch: Partial<Draft> | ((d: Draft) => Partial<Draft>)) => void;
  /** Descarta el borrador actual en el servidor y empieza uno nuevo. */
  reset: () => Promise<void>;
  /** Guarda ya (sin esperar al autoguardado), p. ej. antes de cambiar la URL al borrador. */
  flush: () => Promise<void>;
};

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let loadSeq = 0;

const revive = (data: Partial<Draft>, id: string): Draft => {
  // Una subida en curso no sobrevive a un cierre
  const upload = data.upload?.status === "uploading" ? { status: "idle" as const, progress: 0 } : data.upload;
  const bundle = Array.isArray(data.bundle) ? data.bundle.filter((id) => typeof id === "string") : [];
  // Descarta la antigua casilla de comisiones, incluida su entrada en los pendientes del perfil.
  const saved: Partial<Draft> & { feeAck?: unknown } = { ...data };
  delete saved.feeAck;
  const review = Array.isArray(data.review) ? data.review.filter((r) => r === "devWallet" || r === "plan") : [];
  return { ...emptyDraft(), ...saved, draftId: id, review, bundle, sells: reviveSells(data.sells), devSell: reviveSell(data.devSell), upload: upload ?? { status: "idle", progress: 0 } };
};

/** Una venta guardada, en el formato actual (las antiguas en segundos pasan a ms); `undefined` si no es una venta. */
export function reviveSell(raw: unknown): SellDraft | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const v = raw as Partial<SellDraft>;
  const sec = num(String(v.sec ?? ""));
  return { on: !!v.on, by: v.by === "mc" ? "mc" : "time", ms: v.ms ?? (Number.isNaN(sec) ? "30000" : String(Math.round(sec * 1000))), mcK: v.mcK ?? "50", pct: v.pct ?? "100" };
}

/** Ventas guardadas (borrador o perfil) en el formato actual. */
export function reviveSells(raw: unknown): Draft["sells"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Draft["sells"] = {};
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const s = reviveSell(v);
    if (s) out[id] = s;
  }
  return out;
}

/** Lo que se guarda: la vista previa solo si es una imagen pequeña (un vídeo se vuelve a elegir). */
const persistable = (d: Draft) => ({ ...d, image: d.image && d.image.url.length < 1_500_000 ? d.image : d.image ? { ...d.image, url: "" } : undefined });

/**
 * El borrador que la versión local guardaba en el navegador no se importa: no tiene dueño y, con cuentas, iría a
 * parar a quien abriera el asistente primero en ese navegador. Solo se borra.
 */
async function migrateLegacy() {
  try {
    localStorage.removeItem(LEGACY_KEY);
  } catch {}
}

export const useDraft = create<DraftStore>((set, get) => ({
  draft: emptyDraft(),
  save: "saved",
  hydrated: false,
  hydrate: async (id, fresh) => {
    const seq = ++loadSeq;
    clearTimeout(saveTimer);
    set({ hydrated: false });
    await migrateLegacy();
    let next: Draft = emptyDraft();
    try {
      if (id) {
        const r = await api<{ id: string; data: Partial<Draft> }>(`/drafts/${id}`);
        next = revive(r.data, r.id);
      } else if (!fresh) {
        const r = await api<{ draft: { id: string } | null }>("/drafts/latest");
        if (r.draft) next = revive((await api<{ id: string; data: Partial<Draft> }>(`/drafts/${r.draft.id}`)).data, r.draft.id);
      }
    } catch {
      // borrador inexistente o API caída: se empieza uno nuevo (nada se pierde: el anterior sigue en el servidor)
    }
    if (seq === loadSeq) set({ draft: next, hydrated: true, save: "saved" });
  },
  set: (patch) => {
    const p = typeof patch === "function" ? patch(get().draft) : patch;
    const next = { ...get().draft, ...p };
    // Tocar un campo resaltado tras cargar un preset lo da por revisado
    if (!("review" in p) && next.review?.length) {
      const touched = new Set<string>();
      if ("devWalletId" in p) touched.add("devWallet");
      if (["plan", "bundle", "delaysMs", "amounts", "sells", "devSell", "amountMode", "fixedAmount", "rangeMin", "rangeMax"].some((k) => k in p)) touched.add("plan");
      if (touched.size) next.review = next.review.filter((r) => !touched.has(r));
    }
    set({ draft: next, save: "unsaved" });
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      const d = get().draft;
      set({ save: "saving" });
      try {
        await api(`/drafts/${d.draftId}`, { method: "PUT", body: persistable(d) });
        if (get().draft.draftId === d.draftId) set((st) => ({ save: st.draft === d ? "saved" : st.save }));
      } catch {
        set({ save: "error" });
      }
    }, 500);
  },
  flush: async () => {
    clearTimeout(saveTimer);
    const d = get().draft;
    set({ save: "saving" });
    try {
      await api(`/drafts/${d.draftId}`, { method: "PUT", body: persistable(d) });
      set((st) => ({ save: st.draft === d ? "saved" : "unsaved" }));
    } catch {
      set({ save: "error" });
    }
  },
  reset: async () => {
    clearTimeout(saveTimer);
    const id = get().draft.draftId;
    await api(`/drafts/${id}`, { method: "DELETE" }).catch(() => {});
    set({ draft: emptyDraft(), save: "saved" });
  },
}));
