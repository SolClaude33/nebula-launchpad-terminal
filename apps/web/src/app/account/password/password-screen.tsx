"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, Eye, EyeOff, KeyRound, ShieldAlert } from "lucide-react";
import { MIN_PASSWORD, type SessionStatus } from "@nebula/shared";
import { api, ApiError, safeNext } from "@/lib/api";
import { useSession } from "@/lib/session";
import { strength, STRENGTH_LABEL, VaultFrame, Wordmark } from "@/components/vault-frame";

const BAR = ["var(--sell)", "var(--sell)", "var(--warn)", "var(--buy)", "var(--buy)"];

/** Cambio de la propia contraseña. Obligatorio con la contraseña temporal que da el administrador. */
export function PasswordScreen() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const status = useSession((s) => s.status);
  const refresh = useSession((s) => s.refresh);
  const setStatus = useSession((s) => s.set);
  const logout = useSession((s) => s.logout);
  const [current, setCurrent] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);

  useEffect(() => {
    refresh().then((s) => {
      if (!s) router.replace(`/login?next=${encodeURIComponent(next)}`);
    });
  }, [refresh, router, next]);

  const user = status?.user;
  const forced = !!user?.mustChangePassword;
  const score = strength(pw);
  const tooShort = pw.length > 0 && pw.length < MIN_PASSWORD;
  const mismatch = pw2.length > 0 && pw !== pw2;
  const reasons = [
    !current && "Escribe la contraseña actual",
    pw.length < MIN_PASSWORD && `Mínimo ${MIN_PASSWORD} caracteres`,
    pw !== pw2 && "Las contraseñas no coinciden",
    pw && pw === current && "Tiene que ser distinta de la actual",
  ].filter(Boolean) as string[];

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (reasons.length || busy) return;
    setBusy(true);
    setError("");
    try {
      const s = await api<SessionStatus>("/auth/password", { method: "POST", body: { currentPassword: current, newPassword: pw } });
      setCurrent("");
      setPw("");
      setPw2("");
      setStatus(s);
      setDone(true);
      setTimeout(() => router.push(next), 650);
    } catch (err) {
      const e = err as ApiError;
      setError(e.retryInSec ? `${e.message} Prueba de nuevo en ${e.retryInSec} s.` : e.message);
      setBusy(false);
    }
  }

  return (
    <VaultFrame warp={done} leaving={done}>
      <p className="telemetry rise mb-5 flex items-center gap-2" style={{ animationDelay: "60ms" }}>
        <KeyRound className="size-3" aria-hidden /> {user ? `Cuenta ${user.username}` : "Tu cuenta"}
      </p>
      <Wordmark sub={forced ? "Antes de entrar, elige tu propia contraseña." : "Cambia la contraseña de tu cuenta."} />

      <form onSubmit={submit} className="rise glass mt-8 w-full space-y-4 rounded-[var(--radius-xl)] p-5" style={{ animationDelay: "260ms" }}>
        {user?.passwordResetByAdmin && (
          <p role="status" className="flex items-start gap-2 rounded-[var(--radius-sm)] border border-warn/35 bg-[var(--warn-soft)] p-3 text-[12.5px] leading-relaxed">
            <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden />
            <span>Tu contraseña fue restablecida por el administrador. Se cerraron tus otras sesiones.</span>
          </p>
        )}
        <div>
          <label htmlFor="current" className="mb-1.5 block text-[13px] font-medium">
            {forced ? "Contraseña temporal" : "Contraseña actual"}
          </label>
          <input id="current" type={show ? "text" : "password"} autoComplete="current-password" spellCheck={false} value={current} onChange={(e) => setCurrent(e.target.value)} className="field num h-11" />
        </div>
        <div>
          <label htmlFor="pw" className="mb-1.5 block text-[13px] font-medium">
            Nueva contraseña
          </label>
          <div className="relative">
            <input id="pw" type={show ? "text" : "password"} autoComplete="new-password" spellCheck={false} value={pw} onChange={(e) => setPw(e.target.value)} aria-invalid={tooShort} aria-describedby="pw-meter" className="field num h-11 pr-11" />
            <button type="button" onClick={() => setShow((s) => !s)} aria-label={show ? "Ocultar contraseñas" : "Mostrar contraseñas"} className="btn-ghost absolute top-1/2 right-1.5 grid size-8 -translate-y-1/2 place-items-center rounded-md">
              {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
          <div id="pw-meter" className="mt-2" aria-live="polite">
            <div className="flex gap-1" aria-hidden>
              {[0, 1, 2, 3].map((i) => (
                <span key={i} className="h-1 flex-1 rounded-full transition-colors duration-200" style={{ background: pw && i < Math.max(1, score) ? BAR[score] : "var(--surface-3)" }} />
              ))}
            </div>
            <p className="mt-1.5 flex justify-between text-[12px]">
              <span className={tooShort ? "text-sell" : "text-faint"}>{tooShort ? `Faltan ${MIN_PASSWORD - pw.length} caracteres` : `Mínimo ${MIN_PASSWORD} caracteres · mejor una frase larga`}</span>
              {pw && <span style={{ color: BAR[score] }}>{STRENGTH_LABEL[score]}</span>}
            </p>
          </div>
        </div>
        <div>
          <label htmlFor="pw2" className="mb-1.5 block text-[13px] font-medium">
            Repite la nueva contraseña
          </label>
          <input id="pw2" type={show ? "text" : "password"} autoComplete="new-password" spellCheck={false} value={pw2} onChange={(e) => setPw2(e.target.value)} aria-invalid={mismatch} className="field num h-11" />
          {mismatch && <p className="mt-1.5 text-[12px] text-sell">No coincide.</p>}
        </div>

        <p aria-live="polite" className="min-h-4 text-[12.5px] text-sell">
          {error}
        </p>
        <button type="submit" disabled={reasons.length > 0 || busy} aria-describedby="pw-why" className="cta flex h-12 w-full items-center justify-center gap-2 text-[14px] font-semibold">
          {busy ? "Guardando…" : forced ? "Guardar y entrar" : "Cambiar contraseña"}
          {!busy && <ArrowRight className="size-4" aria-hidden />}
        </button>
        <p id="pw-why" className="text-center text-[11.5px] text-faint">
          {reasons.length ? reasons.join(" · ") : "Se cerrarán tus otras sesiones."}
        </p>
      </form>

      <div className="rise mt-5 flex gap-4 text-[12.5px]" style={{ animationDelay: "340ms" }}>
        {!forced && user && (
          <button type="button" onClick={() => router.push(next)} className="text-accent hover:underline">
            Volver
          </button>
        )}
        <button type="button" onClick={() => logout()} className="text-faint hover:text-fg">
          Cerrar sesión
        </button>
      </div>
    </VaultFrame>
  );
}
