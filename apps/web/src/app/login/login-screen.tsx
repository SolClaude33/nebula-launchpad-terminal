"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, Eye, EyeOff, LogIn } from "lucide-react";
import type { SessionStatus } from "@nebula/shared";
import { api, ApiError, safeNext } from "@/lib/api";
import { useSession } from "@/lib/session";
import { VaultFrame, Wordmark } from "@/components/vault-frame";

type Phase = "idle" | "checking" | "error" | "done";

export function LoginScreen() {
  const router = useRouter();
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const setStatus = useSession((s) => s.set);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState("");
  const [wait, setWait] = useState(0);
  const [caps, setCaps] = useState(false);
  const userRef = useRef<HTMLInputElement>(null);

  // Con una sesión abierta no hace falta entrar otra vez.
  useEffect(() => {
    fetch("/api/auth/me", { cache: "no-store", credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((s: SessionStatus | null) => {
        if (s) router.replace(s.user.mustChangePassword ? `/account/password?next=${encodeURIComponent(next)}` : next);
      })
      .catch(() => {});
    router.prefetch(next);
    userRef.current?.focus();
  }, [router, next]);

  useEffect(() => {
    if (wait <= 0) return;
    const id = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(id);
  }, [wait]);

  const locked = wait > 0;
  const canSubmit = username.trim().length > 0 && password.length > 0 && !locked && phase !== "checking" && phase !== "done";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setPhase("checking");
    try {
      const s = await api<SessionStatus>("/auth/login", { method: "POST", body: { username: username.trim(), password } });
      setPassword("");
      setStatus(s);
      setPhase("done");
      const to = s.user.mustChangePassword ? `/account/password?next=${encodeURIComponent(next)}` : next;
      setTimeout(() => router.push(to), 650);
    } catch (err) {
      const e = err as ApiError;
      setPhase("error");
      setPassword("");
      setMessage(e.code === "RETRY_LATER" ? "Demasiados intentos." : e.message);
      setWait(e.retryInSec ?? 0);
    }
  }

  return (
    <VaultFrame warp={phase === "done"} leaving={phase === "done"}>
      <p className="telemetry rise mb-5 flex items-center gap-2" style={{ animationDelay: "60ms" }}>
        <LogIn className="size-3" aria-hidden /> Acceso solo por invitación
      </p>
      <Wordmark sub="Entra con el usuario y la contraseña que te dio el administrador." />

      <form onSubmit={submit} className={`rise glass mt-9 w-full rounded-[var(--radius-xl)] p-5 ${phase === "checking" || phase === "done" ? "corona" : ""}`} style={{ animationDelay: "260ms" }}>
        <label htmlFor="username" className="mb-2 block text-[13px] font-medium">
          Usuario
        </label>
        <input
          ref={userRef}
          id="username"
          name="username"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          value={username}
          disabled={phase === "checking" || phase === "done"}
          onChange={(e) => {
            setUsername(e.target.value);
            if (phase === "error") setPhase("idle");
          }}
          className="field h-11 rounded-[var(--radius-md)] text-[15px]"
        />

        <label htmlFor="password" className="mt-4 mb-2 block text-[13px] font-medium">
          Contraseña
        </label>
        <div className={`relative ${phase === "error" ? "animate-[shake_380ms_var(--ease)]" : ""}`} key={message + wait}>
          <input
            id="password"
            name="password"
            type={show ? "text" : "password"}
            autoComplete="current-password"
            spellCheck={false}
            value={password}
            disabled={locked || phase === "checking" || phase === "done"}
            aria-invalid={phase === "error"}
            aria-describedby="login-status"
            onChange={(e) => {
              setPassword(e.target.value);
              if (phase === "error") setPhase("idle");
            }}
            onKeyUp={(e) => setCaps(e.getModifierState("CapsLock"))}
            placeholder="••••••••••••"
            className="field num h-12 rounded-[var(--radius-md)] pr-11 text-base tracking-wide"
          />
          <button type="button" onClick={() => setShow((s) => !s)} aria-label={show ? "Ocultar contraseña" : "Mostrar contraseña"} className="btn-ghost absolute top-1/2 right-1.5 grid size-9 -translate-y-1/2 place-items-center rounded-full text-muted hover:text-fg">
            {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
          </button>
        </div>

        <div id="login-status" aria-live="polite" className="mt-2 min-h-5 text-[12.5px]">
          {phase === "error" && (
            <span className="text-sell">
              {message}
              {locked ? ` Próximo intento en ${wait} s.` : ""}
            </span>
          )}
          {phase !== "error" && locked && <span className="text-muted">Próximo intento en {wait} s.</span>}
          {phase === "checking" && <span className="text-muted">Comprobando…</span>}
          {phase === "done" && <span className="text-buy">Dentro.</span>}
          {phase === "idle" && !locked && caps && <span className="text-warn">Bloq Mayús está activado.</span>}
        </div>

        <button type="submit" disabled={!canSubmit} className="cta mt-4 flex h-12 w-full items-center justify-center gap-2 text-[14px] font-semibold">
          {phase === "checking" ? "Entrando…" : "Entrar"}
          {phase !== "checking" && <ArrowRight className="size-4" aria-hidden />}
        </button>
      </form>

      <p className="rise mt-6 max-w-sm text-center text-[12.5px] leading-relaxed text-faint" style={{ animationDelay: "340ms" }}>
        ¿No tienes cuenta? Pídesela al administrador. Cada intento fallido alarga la espera.
      </p>
    </VaultFrame>
  );
}
