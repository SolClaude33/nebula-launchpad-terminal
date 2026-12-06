"use client";

// Perfiles de lanzamiento, en el paso Parámetros: una configuración guardada que se elige de un vistazo —dev buy,
// cuántas wallets van al bundle y cuántas al snipe, cuánto compra cada una, con qué espera y cuándo vende— y se
// carga de un clic. También guarda el modo y el Launch Guard.
// Son los mismos presets de REQ-LAUNCH-018 (API local `/presets`): nunca guardan nombre, imagen, enlaces ni la
// confirmación de comisiones.
import { useEffect, useState } from "react";
import { BookmarkPlus, FolderOpen, Loader2, Trash2 } from "lucide-react";
import { useDraft } from "@/lib/draft";
import { applyLaunchPreset, deletePreset, launchPresetFrom, listPresets, savePreset, type Preset } from "@/lib/presets";
import { toast } from "@/lib/toast";
import { ApiError } from "@/lib/api";
import { useLaunchData } from "./use-launch-data";

const MODE: Record<string, string> = { quick: "Quick", pro: "Pro", manual: "Manual" };
const sol = (v: unknown) => String(v ?? "").replace(".", ",");

/** Lo que contiene un perfil, en fichas: dev buy, wallets por papel, montos, esperas y ventas. */
export function profileFacts(data: Record<string, unknown>): { label: string; tone?: string }[] {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  const plan = Array.isArray(data.plan) ? (data.plan as string[]) : [];
  const amounts = (data.amounts ?? {}) as Record<string, string>;
  const delays = (data.delaysMs ?? {}) as Record<string, string>;
  const sells = Object.values((data.sells ?? {}) as Record<string, { on?: boolean; by?: string }>).filter((s) => s?.on);
  const amount = data.amountMode === "range" ? `${sol(data.rangeMin)}–${sol(data.rangeMax)} SOL` : data.amountMode === "custom" ? [...new Set([...(Array.isArray(data.bundle) ? (data.bundle as string[]) : []), ...plan].map((id) => sol(amounts[id] ?? data.fixedAmount)))].slice(0, 4).join(" · ") + " SOL" : `${sol(data.fixedAmount)} SOL c/u`;
  const waits = data.launchMode === "pro" ? [...new Set(plan.map((id) => Number(delays[id] ?? 0) || 0))].sort((a, b) => a - b) : [];
  const byMc = sells.filter((s) => s.by === "mc").length;
  const devSell = !!(data.devSell as { on?: boolean } | undefined)?.on && !!data.devWalletId;
  return [
    { label: `Modo ${MODE[String(data.launchMode)] ?? "—"}`, tone: "chip-violet" },
    { label: `Dev buy ${sol(data.devBuy)} SOL` },
    ...(data.launchMode === "manual" ? [] : [{ label: `${n(data.bundle)} bundle`, tone: n(data.bundle) ? "chip-cyan" : undefined }, { label: `${plan.length} snipe`, tone: plan.length ? "chip-buy" : undefined }, { label: `Compra ${amount}` }]),
    ...(waits.length ? [{ label: waits.length === 1 ? `Espera ${waits[0].toLocaleString("es-ES")} ms` : `Esperas ${waits[0].toLocaleString("es-ES")}–${waits.at(-1)!.toLocaleString("es-ES")} ms` }] : []),
    ...(sells.length ? [{ label: `${sells.length} venta${sells.length === 1 ? "" : "s"}${byMc ? ` · ${byMc} por mcap` : ""}`, tone: "chip-sell" }] : []),
    ...(devSell ? [{ label: "La dev vende", tone: "chip-sell" }] : []),
    ...(data.guardEnabled ? [{ label: "Launch Guard" }] : []),
  ];
}

/** Resumen de un perfil para elegirlo sin abrirlo: modo y cuántas wallets lleva en cada papel. */
export function profileSummary(data: Record<string, unknown>) {
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  const sells = Object.values((data.sells as Record<string, { on?: boolean }> | undefined) ?? {}).filter((s) => s?.on).length;
  const devSell = !!(data.devSell as { on?: boolean } | undefined)?.on && !!data.devWalletId;
  return [MODE[String(data.launchMode)] ?? "—", n(data.bundle) ? `${n(data.bundle)} bundle` : "", n(data.plan) ? `${n(data.plan)} snipe` : "", sells ? `${sells} venta${sells === 1 ? "" : "s"}` : "", devSell ? "la dev vende" : ""].filter(Boolean).join(" · ");
}

export function ProfileBar() {
  const d = useDraft((s) => s.draft);
  const set = useDraft((s) => s.set);
  const { wallets } = useLaunchData();
  const [items, setItems] = useState<Preset[] | null>(null);
  const [pick, setPick] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<"save" | "del" | null>(null);

  useEffect(() => {
    let alive = true;
    listPresets("launch").then(
      (r) => alive && setItems(r),
      () => alive && setItems([]),
    );
    return () => {
      alive = false;
    };
  }, []);

  const chosen = items?.find((p) => p.id === pick) ?? null;

  const load = () => {
    if (!chosen) return;
    const active = new Set(wallets.filter((w) => !w.archived).map((w) => w.id));
    const { patch, dropped, devMissing } = applyLaunchPreset(d, chosen.data, active);
    set(patch);
    toast({ tone: dropped || devMissing ? "warn" : "info", title: `Perfil «${chosen.name}» cargado`, body: [dropped ? `${dropped} wallet${dropped === 1 ? "" : "s"} del perfil ya no existe${dropped === 1 ? "" : "n"}` : "", devMissing ? "la wallet dev del perfil ya no existe" : "", "revisa lo resaltado antes de lanzar"].filter(Boolean).join(" · ") });
  };

  const save = async () => {
    const n = name.trim();
    if (!n) return;
    setBusy("save");
    try {
      const same = items?.find((p) => p.name.toLowerCase() === n.toLowerCase());
      const saved = await savePreset("launch", n, launchPresetFrom(d), same?.id);
      toast({ tone: "info", title: same ? "Perfil actualizado" : "Perfil guardado", body: `«${n}»: modo, wallets, montos, esperas, ventas programadas y Launch Guard (sin nombre, imagen ni confirmación de comisiones).` });
      setName("");
      setItems(await listPresets("launch"));
      setPick(saved.id);
    } catch (e) {
      toast({ tone: "error", title: "No se pudo guardar el perfil", body: (e as ApiError).message });
    }
    setBusy(null);
  };

  const remove = async () => {
    if (!chosen || !confirm(`¿Borrar el perfil «${chosen.name}»? Los lanzamientos y borradores no cambian.`)) return;
    setBusy("del");
    await deletePreset(chosen.id).catch(() => {});
    setItems((list) => list?.filter((x) => x.id !== chosen.id) ?? null);
    setPick("");
    setBusy(null);
  };

  return (
    <section aria-label="Perfiles de lanzamiento" className="flex flex-wrap items-end gap-x-4 gap-y-2.5">

      <div className="min-w-[230px] flex-1">
        <label htmlFor="profile-pick" className="mb-1 block text-[12px] font-medium">
          Cargar un perfil
        </label>
        <div className="flex gap-1.5">
          <select id="profile-pick" value={pick} onChange={(e) => setPick(e.target.value)} disabled={!items?.length} className="field h-8 min-w-[132px] flex-1 py-0 text-[12.5px] disabled:opacity-60">
            <option value="">{items === null ? "Cargando…" : items.length ? "Elige un perfil…" : "Aún no hay perfiles"}</option>
            {items?.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · {profileSummary(p.data)}
              </option>
            ))}
          </select>
          <button type="button" onClick={load} disabled={!chosen} className="btn btn-primary h-8 gap-1.5 px-3 text-[12.5px]">
            <FolderOpen className="size-3.5" aria-hidden /> Cargar
          </button>
          <button type="button" onClick={remove} disabled={!chosen || busy === "del"} aria-label={chosen ? `Borrar el perfil ${chosen.name}` : "Borrar el perfil elegido"} className="btn btn-ghost size-8 p-0">
            {busy === "del" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Trash2 className="size-3.5" aria-hidden />}
          </button>
        </div>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="min-w-[230px] flex-1"
      >
        <label htmlFor="profile-name" className="mb-1 block text-[12px] font-medium">
          Guardar la configuración actual
        </label>
        <div className="flex gap-1.5">
          <input id="profile-name" value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder={chosen ? `p. ej. ${chosen.name}` : "Nombre del perfil"} className="field h-8 min-w-0 flex-1 text-[12.5px]" />
          <button type="submit" disabled={!name.trim() || busy === "save"} className="btn h-8 gap-1.5 px-3 text-[12.5px]">
            {busy === "save" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <BookmarkPlus className="size-3.5" aria-hidden />} Guardar
          </button>
        </div>
        {items?.some((p) => p.name.toLowerCase() === name.trim().toLowerCase()) && <p className="mt-1 text-[11px] text-warn">Ya existe un perfil con ese nombre: al guardar se actualiza.</p>}
      </form>

      {chosen && (
        <div className="flex w-full flex-wrap items-center gap-1.5">
          <span className="telemetry mr-1 text-[9.5px]">«{chosen.name}» trae</span>
          {profileFacts(chosen.data).map((f) => (
            <span key={f.label} className={`chip num h-6 text-[11px] ${f.tone ?? ""}`}>
              {f.label}
            </span>
          ))}
        </div>
      )}
      <p className="w-full text-[11.5px] leading-snug text-faint">Guarda modo, wallets por papel, montos, esperas, ventas y Launch Guard; nunca el nombre, la imagen ni la confirmación de comisiones.</p>
    </section>
  );
}
