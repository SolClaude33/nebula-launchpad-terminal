"use client";

// /settings (REQ-SET-001/002, §8.2): conexión, IPFS, trading, apariencia, cuenta y (solo admin) diagnóstico.
// Multiusuario: RPC, IPFS, la tabla de direcciones, Jito (activado y endpoint), el snipe anticipado y el diagnóstico
// son globales y solo los ve el admin. Cada cuenta ajusta sus slippages, priority fee, propinas, tema y teclado.
// Los secretos (claves de RPC y de Pinata) se escriben aquí y se guardan cifrados en el servidor, que
// nunca los devuelve, solo dice si están configurados. Una URL de RPC pegada con su clave se parte sola.
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Eye, EyeOff, KeyRound, Loader2, Lock, Moon, Plug, Radio, RotateCcw, Save, ShieldCheck, Sun, TriangleAlert, Volume2, XCircle } from "lucide-react";
import { JITO_DEFAULT_ENDPOINT, JITO_MAX_BUNDLE_TIP_SOL, JITO_MIN_TIP_SOL, parsePlainDecimal, RPC_KEY_PLACEHOLDER, RPC_PRESETS, SlippagePct, SLIPPAGE_RANGE, type SettingsDto } from "@nebula/shared";
import { api, ApiError } from "@/lib/api";
import { CANDLE_PALETTES, playFeedbackSound, useAppearance, type CandlePalette, type ChartDefaultFrame, type Density, type FontScale, type InstantPos, type LiveLayout } from "@/lib/appearance";
import { useChain } from "@/lib/chain";
import { useTheme } from "@/lib/theme";
import { useSession } from "@/lib/session";
import { toast } from "@/lib/toast";
import { AltPanel } from "./alt-panel";
import Link from "next/link";
import { LogOut, ScrollText } from "lucide-react";
import { DiagnosticsButton } from "@/components/settings/diagnostics-button";
import { BRAND } from "@/lib/brand";

type Patch = Partial<Omit<SettingsDto, "ipfsKeySet" | "rpcKeySet" | "rpcBackupKeySet" | "grpcTokenSet">> & { ipfsKey?: string; rpcKey?: string; rpcBackupKey?: string; grpcToken?: string; grpcExpectedOrigin?: string };

const numOf = (s: string) => Number(String(s).replace(",", "."));

export function SettingsView() {
  const [s, setS] = useState<SettingsDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const profile = useSession((v) => v.status?.profile);
  const isAdmin = useSession((v) => v.status?.user.role === "admin");

  const load = useCallback(() => {
    api<SettingsDto>("/settings").then(
      (r) => (setS(r), setError(null)),
      (e) => setError((e as ApiError).message),
    );
  }, []);
  useEffect(load, [load]);

  const save = useCallback(async (patch: Patch, what: string) => {
    try {
      const r = await api<SettingsDto>("/settings", { method: "PUT", body: patch });
      setS(r);
      toast({ tone: "buy", title: `${what} guardado`, body: "Queda registrado en la actividad local." });
      return true;
    } catch (e) {
      toast({ tone: "error", title: `No se pudo guardar: ${what}`, body: (e as ApiError).message });
      return false;
    }
  }, []);

  return (
    <div className="mx-auto max-w-[980px] p-6 pb-20 min-[106rem]:max-w-[1160px]">
      <p className="telemetry">Sistema</p>
      <h1 className="font-display mt-1 text-[22px] tracking-[-0.01em]">Ajustes</h1>
      <p className="mt-1 max-w-[78ch] text-[13px] leading-relaxed text-muted">
        {isAdmin ? (
          <>
            Slippage, priority fee, propinas, tema y teclado son personales. El resto se aplica a todas las cuentas.
            <span className="block">Las claves de RPC, Yellowstone gRPC y Pinata se cifran en el servidor y no vuelven a mostrarse.</span>
            {profile === "test" && <span className="block">En pruebas, el RPC y los metadatos son locales.</span>}
          </>
        ) : (
          "Personaliza tus operaciones y la interfaz. El administrador gestiona la conexión y los servicios."
        )}
      </p>

      {error && <p className="mt-4 rounded-[var(--radius-sm)] border border-sell/30 bg-[var(--sell-soft)] p-3 text-[12.5px] text-sell">{error}</p>}
      {!s ? (
        <div className="mt-6 space-y-4">
          <div className="skeleton h-56" aria-busy="true" />
          <div className="skeleton h-40" aria-busy="true" />
        </div>
      ) : (
        <div className="mt-6 space-y-5">
          {isAdmin && <GrpcSection s={s} save={save} profile={profile} />}
          {isAdmin && <RpcSection s={s} save={save} />}
          {isAdmin && <IpfsSection s={s} save={save} profile={profile} />}
          <TradingSection s={s} save={save} admin={isAdmin} />
          <JitoSection s={s} save={save} profile={profile} admin={isAdmin} />
          <SecuritySection s={s} save={save} />
          {isAdmin && <AltPanel />}
          <AccountSection />
          {isAdmin && <DiagnosticsSection />}
        </div>
      )}
    </div>
  );
}

function Section({ id, title, kicker, children, aside }: { id: string; title: string; kicker: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <section aria-labelledby={`${id}-t`} className="panel reticle p-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="telemetry">{kicker}</p>
          <h2 id={`${id}-t`} className="font-display mt-0.5 text-[17px]">
            {title}
          </h2>
        </div>
        {aside}
      </div>
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: React.ReactNode; error?: string | null; children: React.ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-[12.5px] font-medium">
        {label}
      </label>
      {children}
      {(error || hint) && <p className={`mt-1 text-[12px] ${error ? "text-sell" : "text-muted"}`} role={error ? "alert" : undefined}>{error || hint}</p>}
    </div>
  );
}

function SaveBtn({ busy, disabled, onClick, label = "Guardar" }: { busy: boolean; disabled?: boolean; onClick: () => void; label?: string }) {
  return (
    <button onClick={onClick} disabled={busy || disabled} className="cta flex h-9 items-center gap-2 px-4 text-[12.5px] font-semibold disabled:opacity-50">
      {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Save className="size-3.5" aria-hidden />}
      {label}
    </button>
  );
}

/** Campo de secreto: nunca muestra el valor guardado; vacío = no cambia. */
function SecretInput({ id, label, set, value, onChange, onClear, hint }: { id: string; label: string; set: boolean; value: string; onChange: (v: string) => void; onClear?: () => void; hint?: React.ReactNode }) {
  const [show, setShow] = useState(false);
  return (
    <Field id={id} label={label} hint={hint}>
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <input id={id} type={show ? "text" : "password"} autoComplete="off" spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} placeholder={set ? "•••••••• (guardada; escribe para sustituirla)" : "Sin configurar"} className="field num h-9 pr-10 text-[12.5px]" />
          <button type="button" onClick={() => setShow((v) => !v)} aria-label={show ? "Ocultar" : "Mostrar"} className="btn-ghost absolute top-1/2 right-1 grid size-7 -translate-y-1/2 place-items-center rounded-md">
            {show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </button>
        </div>
        {set && (
          <span className="chip h-7 shrink-0 border-buy/30 text-buy">
            <Lock className="size-3" aria-hidden /> cifrada
          </span>
        )}
        {set && onClear && (
          <button type="button" onClick={onClear} className="btn btn-ghost h-8 px-2 text-[12px]">
            Quitar
          </button>
        )}
      </div>
    </Field>
  );
}

const httpOk = (v: string) => v === "" || /^https?:\/\/\S+$/.test(v);
const wsOk = (v: string) => v === "" || /^wss?:\/\/\S+$/.test(v);

function RpcSection({ s, save }: { s: SettingsDto; save: (p: Patch, what: string) => Promise<boolean> }) {
  const st = useChain((c) => c.status);
  const [f, setF] = useState({ ph: s.rpcPrimaryHttp ?? "", pw: s.rpcPrimaryWs ?? "", bh: s.rpcBackupHttp ?? "", bw: s.rpcBackupWs ?? "", key: "", bkey: "", rps: String(s.rpcMaxRps ?? 0), send: String(s.rpcSendPerSec ?? 0).replace(".", ",") });
  const [busy, setBusy] = useState(false);
  const rps = Number(f.rps);
  const sendPs = Number(f.send.replace(",", "."));
  const errs = {
    ph: !f.ph ? "Obligatorio" : !httpOk(f.ph) ? "URL http(s):// completa" : null,
    pw: !wsOk(f.pw) ? "URL ws(s):// completa" : null,
    bh: !httpOk(f.bh) ? "URL http(s):// completa" : null,
    bw: !wsOk(f.bw) ? "URL ws(s):// completa" : null,
    rps: Number.isInteger(rps) && rps >= 0 && rps <= 1000 ? null : "Entero de 0 a 1.000",
    send: Number.isFinite(sendPs) && sendPs >= 0 && sendPs <= 100 ? null : "De 0 a 100",
  };
  const bad = Object.values(errs).some(Boolean);
  const dirty = f.ph !== s.rpcPrimaryHttp || f.pw !== s.rpcPrimaryWs || f.bh !== s.rpcBackupHttp || f.bw !== s.rpcBackupWs || f.key !== "" || f.bkey !== "" || rps !== s.rpcMaxRps || sendPs !== s.rpcSendPerSec;
  const submit = async () => {
    setBusy(true);
    const ok = await save({ rpcPrimaryHttp: f.ph, rpcPrimaryWs: f.pw, rpcBackupHttp: f.bh, rpcBackupWs: f.bw, rpcMaxRps: rps, rpcSendPerSec: sendPs, ...(f.key ? { rpcKey: f.key } : {}), ...(f.bkey ? { rpcBackupKey: f.bkey } : {}) }, "RPC");
    setBusy(false);
    if (ok) setF((x) => ({ ...x, key: "", bkey: "" }));
  };
  // tras guardar, el servidor puede haber partido la URL ({key}): se reflejan los valores guardados
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sincroniza el formulario con lo guardado
    setF((x) => ({ ...x, ph: s.rpcPrimaryHttp ?? "", pw: s.rpcPrimaryWs ?? "", bh: s.rpcBackupHttp ?? "", bw: s.rpcBackupWs ?? "" }));
  }, [s.rpcPrimaryHttp, s.rpcPrimaryWs, s.rpcBackupHttp, s.rpcBackupWs]);
  const needsKey = (u: string) => u.includes(RPC_KEY_PLACEHOLDER);
  // REVIEW-F1 P2-8: una URL remota guardada sin {key} puede llevar la clave en un sitio que no se detecta
  const unsplit = [s.rpcPrimaryHttp, s.rpcPrimaryWs, s.rpcBackupHttp, s.rpcBackupWs].filter((u) => {
    try {
      return !!u && !u.includes(RPC_KEY_PLACEHOLDER) && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(u).hostname);
    } catch {
      return false;
    }
  });
  return (
    <Section
      id="rpc"
      kicker="Conexión"
      title="RPC de Solana"
      aside={
        st && (
          <span className={`chip num h-7 ${st.mode === "off" ? "border-warn/30 text-warn" : st.healthy ? "border-buy/30 text-buy" : "border-sell/30 text-sell"}`} title={st.error ?? st.host ?? ""}>
            <Plug className="size-3" aria-hidden />
            {st.mode === "off" ? "Desconectado" : st.healthy ? `${st.host ?? ""} · ${st.latencyMs ?? "N/D"} ms${st.usingBackup ? " · respaldo" : ""}` : "Caído"}
          </span>
        )
      }
    >
      {st?.mode === "off" && st.error && (
        <p className="mb-4 flex items-start gap-2 rounded-[var(--radius-sm)] border border-warn/30 bg-[var(--warn-soft,transparent)] p-2.5 text-[12.5px] text-warn">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {st.error}
        </p>
      )}
      <div className="grid grid-cols-2 gap-x-4 gap-y-3.5">
        <Field id="rpc-ph" label="Principal · HTTP" error={errs.ph}>
          <input id="rpc-ph" value={f.ph} onChange={(e) => setF({ ...f, ph: e.target.value.trim() })} spellCheck={false} className="field num h-9 text-[12.5px]" aria-invalid={!!errs.ph} />
        </Field>
        <Field id="rpc-pw" label="Principal · WebSocket" error={errs.pw} hint="Vacío: se sondea sin WebSocket (más latencia en el Live).">
          <input id="rpc-pw" value={f.pw} onChange={(e) => setF({ ...f, pw: e.target.value.trim() })} spellCheck={false} className="field num h-9 text-[12.5px]" aria-invalid={!!errs.pw} />
        </Field>
        <Field id="rpc-bh" label="Respaldo · HTTP (opcional)" error={errs.bh} hint="Si el principal cae, se cambia en ≤ 3 s.">
          <input id="rpc-bh" value={f.bh} onChange={(e) => setF({ ...f, bh: e.target.value.trim() })} spellCheck={false} className="field num h-9 text-[12.5px]" aria-invalid={!!errs.bh} />
        </Field>
        <Field id="rpc-bw" label="Respaldo · WebSocket (opcional)" error={errs.bw}>
          <input id="rpc-bw" value={f.bw} onChange={(e) => setF({ ...f, bw: e.target.value.trim() })} spellCheck={false} className="field num h-9 text-[12.5px]" aria-invalid={!!errs.bw} />
        </Field>
        <SecretInput
          id="rpc-key"
          label="Clave del RPC principal"
          set={!!s.rpcKeySet}
          value={f.key}
          onChange={(v) => setF({ ...f, key: v })}
          onClear={() => save({ rpcKey: "" }, "Clave del RPC")}
          hint={needsKey(f.ph) ? <>La URL usa <span className="num">{RPC_KEY_PLACEHOLDER}</span>: aquí va la clave.</> : <>Puedes pegar la URL completa del proveedor: la clave se separa sola y la URL queda con <span className="num">{RPC_KEY_PLACEHOLDER}</span>.</>}
        />
        <SecretInput id="rpc-bkey" label="Clave del RPC de respaldo" set={!!s.rpcBackupKeySet} value={f.bkey} onChange={(v) => setF({ ...f, bkey: v })} onClear={() => save({ rpcBackupKey: "" }, "Clave del RPC de respaldo")} />
        <Field id="rpc-rps" label="Límite de peticiones por segundo" error={errs.rps} hint="0 = sin límite. Evita los 429 de los planes gratuitos.">
          <input id="rpc-rps" inputMode="numeric" value={f.rps} onChange={(e) => setF({ ...f, rps: e.target.value.trim() })} className="field num h-9 text-[12.5px]" aria-invalid={!!errs.rps} />
        </Field>
        <Field
          id="rpc-send"
          label="Envíos de transacciones por segundo"
          error={errs.send}
          hint={
            <>
              0 = sin límite. Las órdenes multi-wallet se espacian solas.{" "}
              {Object.values(RPC_PRESETS).map((p, i) => (
                <span key={p.label}>
                  {i > 0 && " · "}
                  <button type="button" onClick={() => setF({ ...f, rps: String(p.rpcMaxRps), send: String(p.rpcSendPerSec) })} className="text-accent underline-offset-2 hover:underline">
                    Usar el preset {p.label} ({p.rpcMaxRps} y {p.rpcSendPerSec})
                  </button>
                </span>
              ))}
            </>
          }
        >
          <input id="rpc-send" inputMode="decimal" value={f.send} onChange={(e) => setF({ ...f, send: e.target.value.trim() })} className="field num h-9 text-[12.5px]" aria-invalid={!!errs.send} />
        </Field>
      </div>
      {unsplit.length > 0 && (
        <p role="note" className="mt-3 rounded-[var(--radius-sm)] border border-warn/30 bg-[var(--warn-soft)] p-2.5 text-[12px] text-warn">
          {unsplit.length === 1 ? "Una URL remota no lleva" : `${unsplit.length} URL remotas no llevan`} <span className="num">{RPC_KEY_PLACEHOLDER}</span>. Si tu proveedor puso la clave dentro de la URL y {BRAND} no la detectó, sustitúyela por <span className="num">{RPC_KEY_PLACEHOLDER}</span> y pega la clave en su campo: si no, queda en claro en la base y en las copias. Una URL pública sin clave (p. ej. api.mainnet-beta.solana.com) está bien así.
        </p>
      )}
      <div className="mt-4 flex items-center justify-between gap-3">
        <p className="text-[11.5px] text-faint">Al guardar se reconecta y se reinician los vigilantes del Live.</p>
        <SaveBtn busy={busy} disabled={!dirty || bad} onClick={submit} />
      </div>
    </Section>
  );
}

function GrpcSection({ s, save, profile }: { s: SettingsDto; save: (p: Patch, what: string) => Promise<boolean>; profile?: string }) {
  const g = useChain((c) => c.status?.grpc);
  const refreshStatus = useChain((c) => c.refreshStatus);
  const [endpoint, setEndpoint] = useState(s.grpcEndpoint ?? "");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sincroniza el formulario con lo guardado
    setEndpoint(s.grpcEndpoint ?? "");
  }, [s.grpcEndpoint]);

  const epErr = httpOk(endpoint) ? null : "URL http(s):// completa";
  const dirty = endpoint !== (s.grpcEndpoint ?? "") || token !== "";
  const run = async () => {
    setBusy("test");
    try {
      setTest(await api<{ ok: boolean; message: string }>("/settings/grpc/test", { method: "POST", body: { ...(endpoint ? { endpoint } : {}), ...(token ? { token } : {}) } }));
    } catch (e) {
      setTest({ ok: false, message: (e as ApiError).message });
    }
    setBusy(null);
  };
  return (
    <Section
      id="grpc"
      kicker="Canal principal · Streaming"
      title="Yellowstone gRPC"
      aside={
        g?.configured ? (
          <span className={`chip num h-7 ${g.connected ? "border-buy/30 text-buy" : "border-warn/30 text-warn"}`} title={g.error ?? g.host ?? ""}>
            <Radio className="size-3" aria-hidden />
            {g.connected ? `${g.host ?? "gRPC"} · ${g.latencyMs ?? "N/D"} ms` : "Reconectando"}
          </span>
        ) : (
          <span className="chip h-7 text-muted">Apagado</span>
        )
      }
    >
      <p className="mb-3.5 text-[12.5px] text-muted">
        Canal principal en tiempo real (Geyser, p. ej. Shyft Build): entrega transacciones completas en el Live, acelera el snipe/bundles y suministra blockhashes recientes sin pasar por el WebSocket. El RPC HTTP de abajo se usa para enviar/simular transacciones, historial y respaldo automático si gRPC cae.
        {profile === "test" && " En el perfil de pruebas solo admite direcciones locales (127.0.0.1)."}
      </p>
      {g?.configured && !g.connected && g.error && (
        <p className="mb-3.5 flex items-start gap-2 rounded-[var(--radius-sm)] border border-warn/30 bg-[var(--warn-soft,transparent)] p-2.5 text-[12.5px] text-warn">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden /> {g.error}
        </p>
      )}
      <div className="grid grid-cols-2 gap-x-4 gap-y-3.5">
        <Field id="grpc-endpoint" label="Endpoint gRPC" error={epErr} hint="URL regional del panel de Shyft (p. ej. https://grpc.ny.shyft.to). Vacío = apagado.">
          <input id="grpc-endpoint" value={endpoint} onChange={(e) => (setEndpoint(e.target.value.trim()), setTest(null))} placeholder="https://grpc.ny.shyft.to" spellCheck={false} className="field num h-9 text-[12.5px]" aria-invalid={!!epErr} />
        </Field>
        <SecretInput
          id="grpc-token"
          label="Token gRPC (x-token)"
          set={!!s.grpcTokenSet}
          value={token}
          onChange={(v) => (setToken(v), setTest(null))}
          onClear={async () => {
            if (await save({ grpcToken: "" }, "Token de gRPC")) void refreshStatus();
          }}
          hint="Se envía en la cabecera x-token y queda cifrado en el servidor."
        />
      </div>
      <div className="mt-4 flex items-center justify-between gap-3">
        <p aria-live="polite" className={`flex items-center gap-1.5 text-[12px] ${test ? (test.ok ? "text-buy" : "text-sell") : "text-faint"}`}>
          {test ? (test.ok ? <CheckCircle2 className="size-3.5" aria-hidden /> : <XCircle className="size-3.5" aria-hidden />) : null}
          {test?.message ?? "«Probar» envía un ping gRPC sin guardar los cambios."}
        </p>
        <div className="flex gap-2">
          <button type="button" onClick={run} disabled={busy !== null || !!epErr || (!endpoint && !s.grpcEndpoint)} className="btn h-9 px-3 text-[12.5px]">
            {busy === "test" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <ShieldCheck className="size-3.5" aria-hidden />} Probar
          </button>
          <SaveBtn
            busy={busy === "save"}
            disabled={!dirty || !!epErr}
            onClick={async () => {
              setBusy("save");
              const ok = await save(
                {
                  grpcEndpoint: endpoint,
                  ...(token ? { grpcToken: token, grpcExpectedOrigin: s.grpcEndpoint ?? "" } : {}),
                },
                "Yellowstone gRPC",
              );
              setBusy(null);
              if (ok) {
                setToken("");
                // Si se pegó una URL con query del mismo origen, limpiar el input al origen sin query
                try {
                  setEndpoint(endpoint ? new URL(endpoint).origin : "");
                } catch {}
                void refreshStatus();
              }
            }}
          />
        </div>
      </div>
    </Section>
  );
}

function IpfsSection({ s, save, profile }: { s: SettingsDto; save: (p: Patch, what: string) => Promise<boolean>; profile?: string }) {
  const [key, setKey] = useState("");
  const [gw, setGw] = useState(s.ipfsGateway ?? "");
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);
  const gwErr = /^https:\/\/\S+\/$/.test(gw) ? null : "URL https:// que acabe en /";
  const run = async () => {
    setBusy("test");
    try {
      setTest(await api<{ ok: boolean; message: string }>("/settings/ipfs/test", { method: "POST", body: key ? { key } : {} }));
    } catch (e) {
      setTest({ ok: false, message: (e as ApiError).message });
    }
    setBusy(null);
  };
  return (
    <Section id="ipfs" kicker="Metadatos" title="IPFS · Pinata">
      <p className="mb-3.5 text-[12.5px] text-muted">
        Pump.fun exige una URI de metadatos. En mainnet, la imagen y el JSON se suben a Pinata como <strong className="font-medium text-fg">públicos</strong> y la URI se forma con la pasarela. La clave es un JWT con permiso de subida de archivos.
        {profile === "test" && " En el perfil de pruebas no se usa: los metadatos van al almacén local."}
      </p>
      <div className="grid grid-cols-2 gap-x-4 gap-y-3.5">
        <SecretInput id="ipfs-key" label="JWT de Pinata" set={!!s.ipfsKeySet} value={key} onChange={(v) => (setKey(v), setTest(null))} onClear={() => save({ ipfsKey: "" }, "Clave de Pinata")} />
        <Field id="ipfs-gw" label="Pasarela pública" error={gwErr} hint="La URI que va en cadena: pasarela + CID (≤ 200 caracteres).">
          <input id="ipfs-gw" value={gw} onChange={(e) => setGw(e.target.value.trim())} spellCheck={false} className="field num h-9 text-[12.5px]" aria-invalid={!!gwErr} />
        </Field>
      </div>
      <div className="mt-4 flex items-center justify-between gap-3">
        <p aria-live="polite" className={`flex items-center gap-1.5 text-[12px] ${test ? (test.ok ? "text-buy" : "text-sell") : "text-faint"}`}>
          {test ? (test.ok ? <CheckCircle2 className="size-3.5" aria-hidden /> : <XCircle className="size-3.5" aria-hidden />) : null}
          {test?.message ?? "«Probar» comprueba la clave contra Pinata sin subir nada."}
        </p>
        <div className="flex gap-2">
          <button onClick={run} disabled={busy !== null || (!key && !s.ipfsKeySet && profile !== "test")} className="btn h-9 px-3 text-[12.5px]">
            {busy === "test" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <ShieldCheck className="size-3.5" aria-hidden />} Probar
          </button>
          <SaveBtn
            busy={busy === "save"}
            disabled={(!key && gw === s.ipfsGateway) || !!gwErr}
            onClick={async () => {
              setBusy("save");
              if (await save({ ...(key ? { ipfsKey: key } : {}), ...(gw !== s.ipfsGateway ? { ipfsGateway: gw } : {}) }, "IPFS")) setKey("");
              setBusy(null);
            }}
          />
        </div>
      </div>
    </Section>
  );
}

function TradingSection({ s, save, admin }: { s: SettingsDto; save: (p: Patch, what: string) => Promise<boolean>; admin: boolean }) {
  const [f, setF] = useState({ buy: String(s.slippageBuyPct).replace(".", ","), sell: String(s.slippageSellPct).replace(".", ","), prio: String(s.priorityFeeSol).replace(".", ","), early: s.snipeEarly ?? true });
  const [busy, setBusy] = useState(false);
  const v = { buy: parsePlainDecimal(f.buy, 1), sell: parsePlainDecimal(f.sell, 1), prio: parsePlainDecimal(f.prio, 9) };
  const errs = {
    buy: Number.isFinite(v.buy) && SlippagePct.safeParse(v.buy).success ? null : SLIPPAGE_RANGE,
    sell: Number.isFinite(v.sell) && SlippagePct.safeParse(v.sell).success ? null : SLIPPAGE_RANGE,
    prio: Number.isFinite(v.prio) && v.prio >= 0 && v.prio <= 0.1 ? null : "Entre 0 y 0,1 SOL (hasta 9 decimales)",
  };
  const dirty = v.buy !== s.slippageBuyPct || v.sell !== s.slippageSellPct || v.prio !== s.priorityFeeSol || (admin && f.early !== (s.snipeEarly ?? true));
  return (
    <Section id="trading" kicker="Órdenes" title={admin ? "Slippage, priority fee y snipe" : "Slippage y priority fee"}>
      <div className="grid grid-cols-3 gap-4">
        <Field id="slip-buy" label="Slippage de compra (%)" error={errs.buy} hint={v.buy === 100 ? "Al 100 % puedes gastar hasta el doble en la compra." : "De 0,1 % a 100 % en pasos de 0,1 % (resolución real de la curva Pump.fun)."}>
          <input id="slip-buy" inputMode="decimal" value={f.buy} onChange={(e) => setF({ ...f, buy: e.target.value })} className="field num h-9" aria-invalid={!!errs.buy} />
        </Field>
        <Field id="slip-sell" label="Slippage de venta (%)" error={errs.sell} hint={v.sell === 100 ? "Al 100 % puedes vender sin mínimo de SOL." : "De 0,1 % a 100 % en pasos de 0,1 % para ventas programadas y de un clic."}>
          <input id="slip-sell" inputMode="decimal" value={f.sell} onChange={(e) => setF({ ...f, sell: e.target.value })} className="field num h-9" aria-invalid={!!errs.sell} />
        </Field>
        <Field id="prio" label="Priority fee (SOL por transacción)" error={errs.prio} hint="Se reparte por unidad de cómputo (límite de 400.000 CU).">
          <input id="prio" inputMode="decimal" value={f.prio} onChange={(e) => setF({ ...f, prio: e.target.value })} className="field num h-9" aria-invalid={!!errs.prio} />
        </Field>
      </div>
      {admin && (
      <div className="mt-4 border-t border-line pt-3.5">
        <label htmlFor="snipe-early" className="flex w-fit cursor-pointer items-center gap-2.5 text-[12.5px] font-medium">
          <input id="snipe-early" type="checkbox" checked={f.early} onChange={(e) => setF({ ...f, early: e.target.checked })} className="size-4 accent-[var(--accent)]" aria-describedby="snipe-early-hint" />
          Snipe anticipado: salir sin esperar la confirmación de la creación
        </label>
        <p id="snipe-early-hint" className="mt-1.5 max-w-[680px] text-[12px] text-muted">
          En modo Pro, las compras del snipe salen a su hora contada desde que la creación entra en un bloque, unos 0,3 a 0,5 s antes de que esté confirmada. Si ese bloque se descarta (raro), la compra falla en la cadena y se paga su fee (la propina de Jito no). Con Launch Guard activo no se usa. Apagado: nada sale antes de la confirmación. Vale para todas las cuentas.
        </p>
      </div>
      )}
      <div className="mt-4 flex justify-end">
        <SaveBtn
          busy={busy}
          disabled={!dirty || Object.values(errs).some(Boolean)}
          onClick={async () => {
            setBusy(true);
            useChain.getState().beginSettingsSave();
            const ok = await save({ slippageBuyPct: v.buy, slippageSellPct: v.sell, priorityFeeSol: v.prio, ...(admin ? { snipeEarly: f.early } : {}) }, "Trading");
            if (ok) await useChain.getState().refreshStatusStrict();
            else useChain.getState().abortSettingsSave();
            setBusy(false);
          }}
        />
      </div>
    </Section>
  );
}

/**
 * REQ-SET-001 · F2 bloque 5: Jito como vía de envío opcional. Cada compra, venta y creación lleva una propina dentro de
 * la MISMA transacción y los mismos bytes salen por el RPC y por el Block Engine. Sin bundles (§2.3).
 */
function JitoSection({ s, save, profile, admin }: { s: SettingsDto; save: (p: Patch, what: string) => Promise<boolean>; profile?: string; admin: boolean }) {
  const [f, setF] = useState({ on: s.jitoEnabled, ep: s.jitoEndpoint || JITO_DEFAULT_ENDPOINT, tip: String(s.jitoTipSol).replace(".", ","), btip: String(s.jitoBundleTipSol ?? 0).replace(".", ",") });
  const [busy, setBusy] = useState(false);
  const tip = numOf(f.tip);
  const btip = numOf(f.btip);
  const errs = {
    ep: f.on && !/^https:\/\/[^\s/]+(\/\S*)?$/.test(f.ep) ? "URL https:// del Block Engine" : null,
    tip: !(tip >= (f.on ? JITO_MIN_TIP_SOL : 0) && tip <= 1) ? `Entre ${JITO_MIN_TIP_SOL.toLocaleString("es-ES", { maximumFractionDigits: 9 })} SOL (mínimo de Jito) y 1 SOL` : null,
    btip: !(btip === 0 || (btip >= JITO_MIN_TIP_SOL && btip <= JITO_MAX_BUNDLE_TIP_SOL)) ? `0 (la misma que la general) o entre ${JITO_MIN_TIP_SOL.toLocaleString("es-ES", { maximumFractionDigits: 9 })} y ${JITO_MAX_BUNDLE_TIP_SOL.toLocaleString("es-ES")} SOL` : null,
  };
  const dirty = (admin && (f.on !== s.jitoEnabled || f.ep !== (s.jitoEndpoint || JITO_DEFAULT_ENDPOINT))) || tip !== s.jitoTipSol || btip !== (s.jitoBundleTipSol ?? 0);
  const high = f.on && tip > 0.01;
  const chip = <span className={`chip h-6 text-[11px] ${s.jitoEnabled ? "border-buy/25 text-buy" : ""}`}>{s.jitoEnabled ? (profile === "test" ? "activo · simulado" : "activo") : "desactivado"}</span>;
  const saveTips = (
    <SaveBtn
      busy={busy}
      disabled={!dirty || Object.values(errs).some(Boolean)}
      onClick={async () => {
        setBusy(true);
        await save({ ...(admin ? { jitoEnabled: f.on, jitoEndpoint: f.ep } : {}), jitoTipSol: tip, jitoBundleTipSol: btip }, "Jito");
        await useChain.getState().refreshStatus();
        setBusy(false);
      }}
    />
  );
  // Cuenta normal: Jito (activado y Block Engine) lo decide el admin; aquí solo sus dos propinas
  if (!admin)
    return (
      <Section id="jito" kicker="Envíos" title="Jito · tu propina" aside={chip}>
        <p className="mb-3.5 max-w-[680px] text-[12.5px] text-muted">
          {s.jitoEnabled
            ? "Jito está activado para todas las cuentas. Cada compra, venta y creación tuya lleva esta propina dentro de la misma transacción y solo se paga si la operación entra. La del bundle de lanzamiento va en su última compra y solo se cobra si el bundle aterriza; 0 = la misma que la general."
            : "El administrador no tiene Jito activado: tus envíos salen solo por el RPC y no llevan propina. Puedes dejarla preparada para cuando lo active."}
        </p>
        <div className="grid grid-cols-2 gap-4">
          <Field id="jito-tip" label="Propina (SOL por transacción)" error={errs.tip} hint={high ? "Más de 0,01 SOL por transacción: revisa que sea lo que quieres." : "Se suma en cada vista previa, en el dry-run y en el P&L."}>
            <input id="jito-tip" inputMode="decimal" value={f.tip} onChange={(e) => setF({ ...f, tip: e.target.value })} className="field num h-9" aria-invalid={!!errs.tip} />
          </Field>
          <Field id="jito-btip" label="Propina del bundle de lanzamiento (SOL)" error={errs.btip} hint={f.on && btip > 0.01 ? "Más de 0,01 SOL: solo se cobra si el bundle aterriza." : "Se ve en el resumen de costes y en el dry-run."}>
            <input id="jito-btip" inputMode="decimal" value={f.btip} onChange={(e) => setF({ ...f, btip: e.target.value })} className="field num h-9" aria-invalid={!!errs.btip} />
          </Field>
        </div>
        <div className="mt-4 flex items-center justify-between gap-3">
          <p className="text-[11.5px] text-faint">Se aplica desde tu siguiente envío. Un lanzamiento ya simulado pide repetir el dry-run si cambia la propina.</p>
          {saveTips}
        </div>
      </Section>
    );
  return (
    <Section
      id="jito"
      kicker="Envíos"
      title="Jito · vía de envío y propina"
      aside={chip}
    >
      <p className="mb-3.5 max-w-[680px] text-[12.5px] text-muted">
        Con Jito, cada compra, venta y creación lleva una propina dentro de la misma transacción (si la operación falla, no se paga) y la transacción sale a la vez por el RPC y por el Block Engine de Jito. Ayuda a que entre antes en los slots de validadores con Jito. Como también sale por el RPC, la protección frente a sándwiches es parcial. El bundle de lanzamiento (si lo usas en el asistente) sale solo por el Block Engine, todo o nada.
      </p>
      <label htmlFor="jito-on" className="mb-3.5 flex w-fit cursor-pointer items-center gap-2.5 text-[12.5px] font-medium">
        <input id="jito-on" type="checkbox" checked={f.on} onChange={(e) => setF({ ...f, on: e.target.checked })} className="size-4 accent-[var(--accent)]" />
        Enviar por Jito (para todas las cuentas; la propina es de cada una)
      </label>
      <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-4">
        <Field id="jito-ep" label="Block Engine" error={errs.ep} hint="El global reparte por región. También sirven los regionales (amsterdam., frankfurt., ny., tokyo.…).">
          <input id="jito-ep" value={f.ep} onChange={(e) => setF({ ...f, ep: e.target.value.trim() })} spellCheck={false} disabled={!f.on} className="field num h-9 text-[12.5px] disabled:opacity-60" aria-invalid={!!errs.ep} />
        </Field>
        <Field id="jito-tip" label="Propina (SOL por transacción)" error={errs.tip} hint={high ? "Más de 0,01 SOL por transacción: revisa que sea lo que quieres." : "Se suma en cada vista previa, en el dry-run y en el P&L."}>
          <input id="jito-tip" inputMode="decimal" value={f.tip} onChange={(e) => setF({ ...f, tip: e.target.value })} disabled={!f.on} className="field num h-9 disabled:opacity-60" aria-invalid={!!errs.tip} />
        </Field>
      </div>
      <div className="mt-4 grid grid-cols-[minmax(0,2fr)_minmax(0,1fr)] gap-4">
        <p className="self-center text-[12px] text-muted">
          El bundle de lanzamiento (creación + compras del bundle) compite en la subasta de Jito con otros lanzamientos de Pump.fun. Su propina va aparte, en la última compra del bundle, y solo se paga si aterriza. Las compras, ventas y snipes siguen con la general. 0 = la misma que la general.
        </p>
        <Field id="jito-btip" label="Propina del bundle de lanzamiento (SOL)" error={errs.btip} hint={f.on && btip > 0.01 ? "Más de 0,01 SOL: solo se cobra si el bundle aterriza." : "Se ve en el resumen de costes y en el dry-run."}>
          <input id="jito-btip" inputMode="decimal" value={f.btip} onChange={(e) => setF({ ...f, btip: e.target.value })} disabled={!f.on} className="field num h-9 disabled:opacity-60" aria-invalid={!!errs.btip} />
        </Field>
      </div>
      {f.on && profile === "test" && (
        <p role="note" className="mt-3 rounded-[var(--radius-sm)] border border-warn/30 bg-[var(--warn-soft)] p-2.5 text-[12px] text-warn">
          Perfil de pruebas: Jito no existe en Surfpool. La propina va en la transacción (así se ven el tamaño, los costes y el P&L reales), pero el envío al Block Engine se simula: no sale nada hacia Jito.
        </p>
      )}
      <div className="mt-4 flex items-center justify-between gap-3">
        <p className="text-[11.5px] text-faint">Se aplica desde el siguiente envío. Un lanzamiento ya simulado pide repetir el dry-run si cambia la propina.</p>
        {saveTips}
      </div>
    </Section>
  );
}

function SecuritySection({ s, save }: { s: SettingsDto; save: (p: Patch, what: string) => Promise<boolean> }) {
  const [layout, setLayout] = useState(s.keyboardLayout);
  const theme = useTheme((t) => t.theme);
  const setTheme = useTheme((t) => t.set);
  const prefs = useAppearance((a) => a.prefs);
  const update = useAppearance((a) => a.update);
  const resetAppearance = useAppearance((a) => a.reset);
  const [busy, setBusy] = useState(false);
  const dirty = layout !== s.keyboardLayout;
  const resetAll = () => {
    resetAppearance();
    setTheme("dark");
    toast({ tone: "info", title: "Apariencia restablecida", body: "Se restauraron los valores predeterminados de tu cuenta." });
  };
  return (
    <Section
      id="security"
      kicker="Interfaz por cuenta"
      title="Apariencia"
      aside={
        <button type="button" onClick={resetAll} className="btn btn-ghost h-8 px-2.5 text-[12px]">
          <RotateCcw className="size-3.5" aria-hidden /> Restablecer valores predeterminados
        </button>
      }
    >
      <p className="mb-4 max-w-[70ch] text-[12.5px] text-muted">
        Estas preferencias se guardan en este navegador de forma aislada para tu cuenta y se aplican al momento.
      </p>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div>
          <p id="theme-l" className="mb-1.5 text-[12.5px] font-medium">
            Tema
          </p>
          <div role="radiogroup" aria-labelledby="theme-l" className="seg inline-flex">
            {(
              [
                ["dark", "Oscuro", Moon],
                ["light", "Claro", Sun],
              ] as const
            ).map(([k, l, Icon]) => (
              <button key={k} type="button" role="radio" aria-checked={theme === k} onClick={() => setTheme(k)} className="flex h-7 items-center gap-1.5 px-3 text-[12.5px] font-medium">
                <Icon className="size-3.5" aria-hidden /> {l}
              </button>
            ))}
          </div>
        </div>

        <div>
          <p id="density-l" className="mb-1.5 text-[12.5px] font-medium">
            Densidad
          </p>
          <div role="radiogroup" aria-labelledby="density-l" className="seg inline-flex">
            {(
              [
                ["compact", "Compacta"],
                ["normal", "Normal"],
                ["comfortable", "Cómoda"],
              ] as [Density, string][]
            ).map(([k, l]) => (
              <button key={k} type="button" role="radio" aria-checked={prefs.density === k} onClick={() => update({ density: k })} className="h-7 px-2.5 text-[12px] font-medium">
                {l}
              </button>
            ))}
          </div>
        </div>

        <div>
          <p id="font-scale-l" className="mb-1.5 text-[12.5px] font-medium">
            Tipografía
          </p>
          <div role="radiogroup" aria-labelledby="font-scale-l" className="seg inline-flex">
            {(
              [
                ["sm", "Pequeña"],
                ["md", "Normal"],
                ["lg", "Grande"],
              ] as [FontScale, string][]
            ).map(([k, l]) => (
              <button key={k} type="button" role="radio" aria-checked={prefs.fontScale === k} onClick={() => update({ fontScale: k })} className="h-7 px-2.5 text-[12px] font-medium">
                {l}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Paleta de velas */}
      <div className="mt-5 border-t border-line pt-4">
        <p id="candles-l" className="mb-2 text-[12.5px] font-medium">
          Colores de velas
        </p>
        <div role="radiogroup" aria-labelledby="candles-l" className="grid grid-cols-2 gap-2 md:grid-cols-4">
          {(Object.keys(CANDLE_PALETTES) as CandlePalette[]).map((k) => {
            const p = CANDLE_PALETTES[k];
            const up = theme === "light" ? p.lightUp : p.darkUp;
            const down = theme === "light" ? p.lightDown : p.darkDown;
            return (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={prefs.candlePalette === k}
                onClick={() => update({ candlePalette: k })}
                className={`flex items-center gap-2.5 rounded-[var(--radius-sm)] border px-3 py-2 text-left text-[12px] transition-colors ${prefs.candlePalette === k ? "border-accent bg-[color-mix(in_oklab,var(--accent)_10%,var(--surface-2))] text-fg" : "border-line bg-surface-2/50 text-muted hover:text-fg"}`}
              >
                <span aria-hidden className="flex items-end gap-1">
                  <span className="h-4 w-1.5 rounded-[1px]" style={{ background: up }} />
                  <span className="h-3 w-1.5 rounded-[1px]" style={{ background: down }} />
                </span>
                <span className="font-medium">{p.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Gráfico y Live */}
      <div className="mt-5 grid grid-cols-1 gap-4 border-t border-line pt-4 md:grid-cols-3">
        <Field id="chart-frame-def" label="Marco temporal inicial" hint="Automático usa 1 s en lanzamientos nuevos y 15 s en anteriores.">
          <select id="chart-frame-def" value={prefs.chartFrame} onChange={(e) => update({ chartFrame: e.target.value as ChartDefaultFrame })} className="field h-9 text-[12.5px]">
            <option value="auto">Automático (1 s / 15 s)</option>
            <option value="Todo">Todo</option>
            <option value="1s">1s</option>
            <option value="5s">5s</option>
            <option value="15s">15s</option>
            <option value="1m">1m</option>
            <option value="5m">5m</option>
          </select>
        </Field>

        <Field id="live-layout-def" label="Distribución del Live" hint="Clásica prioriza el gráfico grande; Pro muestra el feed lateral.">
          <select id="live-layout-def" value={prefs.liveLayout} onChange={(e) => update({ liveLayout: e.target.value as LiveLayout })} className="field h-9 text-[12.5px]">
            <option value="classic">Clásica (predeterminada)</option>
            <option value="pro">Pro (con trades laterales)</option>
            <option value="focus">Focus (gráfico maximizado)</option>
          </select>
        </Field>

        <Field id="instant-pos-def" label="Posición de Instant Trade" hint="Minimizado nunca tapa las velas.">
          <select id="instant-pos-def" value={prefs.instantPos} onChange={(e) => update({ instantPos: e.target.value as InstantPos })} className="field h-9 text-[12.5px]">
            <option value="bottom-right">Abajo derecha</option>
            <option value="bottom-left">Abajo izquierda</option>
            <option value="top-right">Arriba derecha</option>
            <option value="custom">Personalizada (al arrastrar)</option>
          </select>
        </Field>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-2.5 text-[12.5px]">
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={prefs.chartGrid} onChange={(e) => update({ chartGrid: e.target.checked })} className="size-4 accent-[var(--accent)]" />
          Cuadrícula tenue en los gráficos
        </label>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="checkbox" checked={prefs.chartMarkers} onChange={(e) => update({ chartMarkers: e.target.checked })} className="size-4 accent-[var(--accent)]" />
          Marcadores de operaciones visibles por defecto
        </label>
      </div>

      {/* Sonidos opcionales y teclado */}
      <div className="mt-5 grid grid-cols-1 gap-4 border-t border-line pt-4 md:grid-cols-2">
        <div className="space-y-2.5">
          <p className="text-[12.5px] font-medium">Sonidos opcionales (apagados por defecto)</p>
          <div className="flex items-center gap-3 text-[12.5px]">
            <label className="flex cursor-pointer items-center gap-2">
              <input type="checkbox" checked={prefs.soundSuccess} onChange={(e) => update({ soundSuccess: e.target.checked })} className="size-4 accent-[var(--accent)]" />
              Confirmación de operación
            </label>
            <button type="button" onClick={() => playFeedbackSound("success", true)} className="btn btn-ghost h-7 px-2 text-[11.5px]" aria-label="Probar sonido de confirmación">
              <Volume2 className="size-3" aria-hidden /> Probar
            </button>
          </div>
          <div className="flex items-center gap-3 text-[12.5px]">
            <label className="flex cursor-pointer items-center gap-2">
              <input type="checkbox" checked={prefs.soundError} onChange={(e) => update({ soundError: e.target.checked })} className="size-4 accent-[var(--accent)]" />
              Error de operación
            </label>
            <button type="button" onClick={() => playFeedbackSound("error", true)} className="btn btn-ghost h-7 px-2 text-[11.5px]" aria-label="Probar sonido de error">
              <Volume2 className="size-3" aria-hidden /> Probar
            </button>
          </div>
        </div>

        <div>
          <Field id="layout" label="Distribución del teclado" hint="Preferencia guardada en el servidor para tu cuenta.">
            <div className="flex items-center gap-2">
              <select id="layout" value={layout} onChange={(e) => setLayout(e.target.value as SettingsDto["keyboardLayout"])} className="field h-9 flex-1">
                <option value="qwerty">QWERTY</option>
                <option value="azerty">AZERTY</option>
                <option value="qwertz">QWERTZ</option>
              </select>
              <SaveBtn
                busy={busy}
                disabled={!dirty}
                onClick={async () => {
                  setBusy(true);
                  await save({ keyboardLayout: layout }, "Apariencia");
                  setBusy(false);
                }}
              />
            </div>
          </Field>
        </div>
      </div>
    </Section>
  );
}

function AccountSection() {
  const user = useSession((v) => v.status?.user);
  const logout = useSession((v) => v.logout);
  return (
    <Section id="account" kicker="Cuenta" title={user ? `Tu cuenta: ${user.username}` : "Tu cuenta"}>
      <div className="flex items-center justify-between gap-4">
        <p className="max-w-[560px] text-[12.5px] text-muted">Solo tú ves tus wallets y sus claves. Al cambiar la contraseña se cierran tus otras sesiones. Si la olvidas, el administrador puede darte una temporal.</p>
        <div className="flex shrink-0 gap-2">
          <Link href="/account/password?next=/settings" className="btn h-9 px-3 text-[12.5px]">
            <KeyRound className="size-3.5" aria-hidden /> Cambiar la contraseña
          </Link>
          <button type="button" onClick={() => logout()} className="btn h-9 px-3 text-[12.5px]">
            <LogOut className="size-3.5" aria-hidden /> Cerrar sesión
          </button>
        </div>
      </div>
    </Section>
  );
}

function DiagnosticsSection() {
  return (
    <Section id="diag" kicker="Logs" title="Actividad y diagnóstico">
      <div className="flex items-center justify-between gap-4">
        <p className="max-w-[560px] text-[12.5px] text-muted">El registro de actividad guarda exportaciones, retiros, lanzamientos y cambios de ajustes. «Exportar diagnóstico» junta el estado de la app, la actividad y los logs técnicos en un archivo con los secretos redactados.</p>
        <div className="flex shrink-0 gap-2">
          <Link href="/activity" className="btn h-9 px-3 text-[12.5px]">
            <ScrollText className="size-3.5" aria-hidden /> Ver actividad
          </Link>
          <DiagnosticsButton />
        </div>
      </div>
    </Section>
  );
}
