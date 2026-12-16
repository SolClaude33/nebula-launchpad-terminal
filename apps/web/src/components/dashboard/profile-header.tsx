"use client";

// Cabecera de perfil del Dashboard (referencia de Nicol, 2026-12-15): banner, avatar, nombre visible y @usuario,
// con «Lanzar» a la derecha. El banner no es una imagen: es la luz ambiental de la app (dos resplandores suaves)
// del color dominante del avatar, o el azul por defecto. El perfil es de la cuenta y solo lo ve ella.
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Camera, Check, Loader2, Pencil, Rocket, Trash2, X } from "lucide-react";
import { api, type ApiError } from "@/lib/api";
import { toast } from "@/lib/toast";
import { useImageTint } from "@/lib/token-image";

export type Profile = { username: string; displayName: string; avatarVersion: number | null };
const MAX = 512 * 1024;
const TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export const avatarUrl = (p: Profile | null) => (p?.avatarVersion ? `/api/profile/avatar?v=${p.avatarVersion}` : null);

export function useProfile() {
  const [profile, setProfile] = useState<Profile | null>(null);
  useEffect(() => {
    let alive = true;
    api<Profile>("/profile").then(
      (p) => alive && setProfile(p),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);
  return [profile, setProfile] as const;
}

export function ProfileHeader() {
  const [profile, setProfile] = useProfile();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<"name" | "avatar" | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const url = avatarUrl(profile);
  const tint = useImageTint(url) ?? "var(--primary)";
  const shown = profile?.displayName || profile?.username || "";

  const saveName = async () => {
    setBusy("name");
    try {
      setProfile(await api<Profile>("/profile", { method: "PUT", body: { displayName: name } }));
      setEditing(false);
    } catch (e) {
      toast({ tone: "error", title: "No se pudo guardar el nombre", body: (e as ApiError).message });
    }
    setBusy(null);
  };

  const upload = async (f: File) => {
    if (!TYPES.includes(f.type)) return toast({ tone: "error", title: "Formato no admitido", body: "Usa PNG, JPEG, WebP o GIF." });
    if (f.size > MAX) return toast({ tone: "error", title: "Imagen demasiado grande", body: "El avatar admite como mucho 512 KB." });
    setBusy("avatar");
    try {
      const b64 = await new Promise<string>((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
        r.onerror = () => reject(r.error);
        r.readAsDataURL(f);
      });
      setProfile(await api<Profile>("/profile/avatar", { method: "PUT", body: { fileB64: b64 } }));
    } catch (e) {
      toast({ tone: "error", title: "No se pudo subir el avatar", body: (e as ApiError).message });
    }
    setBusy(null);
  };

  const removeAvatar = async () => {
    setBusy("avatar");
    try {
      setProfile(await api<Profile>("/profile/avatar", { method: "DELETE" }));
    } catch (e) {
      toast({ tone: "error", title: "No se pudo quitar el avatar", body: (e as ApiError).message });
    }
    setBusy(null);
  };

  return (
    <section aria-label="Tu perfil" className="relative">
      {/* Banner: la luz del color del avatar sobre la superficie */}
      <div
        aria-hidden
        className="h-[132px] overflow-hidden rounded-[22px] bg-surface-1 transition-[background] duration-500"
        style={{
          background: `radial-gradient(120% 140% at 12% 0%, color-mix(in oklab, ${tint} 55%, transparent) 0%, transparent 60%), radial-gradient(90% 120% at 88% 100%, color-mix(in oklab, ${tint} 32%, transparent) 0%, transparent 65%), var(--surface-1)`,
        }}
      />
      <div className="flex items-end gap-4 px-5">
        {/* Avatar: clic para cambiarlo */}
        <div className="group relative -mt-11 shrink-0">
          <button
            type="button"
            onClick={() => file.current?.click()}
            disabled={busy === "avatar"}
            aria-label={url ? "Cambiar avatar" : "Subir avatar"}
            title="PNG, JPEG, WebP o GIF · hasta 512 KB"
            className="relative grid size-[88px] place-items-center overflow-hidden rounded-full bg-surface-2 ring-4 ring-[var(--bg)] outline-offset-4"
          >
            {url ? (
              // eslint-disable-next-line @next/next/no-img-element -- imagen privada servida por la API con la sesión
              <img src={url} alt="" className="size-full object-cover" />
            ) : (
              <span className="font-display text-[34px] text-muted uppercase">{shown.slice(0, 1) || "·"}</span>
            )}
            <span className="absolute inset-0 grid place-items-center bg-black/55 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
              {busy === "avatar" ? <Loader2 className="size-5 animate-spin text-white" aria-hidden /> : <Camera className="size-5 text-white" aria-hidden />}
            </span>
          </button>
          {url && (
            <button type="button" onClick={removeAvatar} disabled={busy === "avatar"} aria-label="Quitar avatar" title="Quitar avatar" className="btn absolute -right-1 bottom-0 grid size-7 place-items-center p-0 opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100">
              <Trash2 className="size-3.5" aria-hidden />
            </button>
          )}
          <input
            ref={file}
            type="file"
            accept={TYPES.join(",")}
            className="sr-only"
            tabIndex={-1}
            aria-hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void upload(f);
            }}
          />
        </div>

        <div className="min-w-0 flex-1 pb-1">
          {editing ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void saveName();
              }}
            >
              <input autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={32} placeholder={profile?.username} aria-label="Nombre visible" className="field h-9 w-[260px] text-[15px]" onKeyDown={(e) => e.key === "Escape" && setEditing(false)} />
              <button type="submit" disabled={busy === "name"} aria-label="Guardar nombre" className="btn btn-primary grid size-9 place-items-center p-0">
                {busy === "name" ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Check className="size-4" aria-hidden />}
              </button>
              <button type="button" onClick={() => setEditing(false)} aria-label="Cancelar" className="btn grid size-9 place-items-center p-0">
                <X className="size-4" aria-hidden />
              </button>
            </form>
          ) : (
            <div className="flex items-center gap-1.5">
              <p className="truncate text-[20px] leading-tight font-semibold tracking-[-0.02em]">{shown || <span className="skeleton inline-block h-6 w-40" />}</p>
              {profile && (
                <button
                  type="button"
                  onClick={() => {
                    setName(profile.displayName);
                    setEditing(true);
                  }}
                  aria-label="Cambiar el nombre visible"
                  title="Cambiar el nombre visible"
                  className="btn btn-ghost grid size-7 place-items-center p-0"
                >
                  <Pencil className="size-3.5 text-muted" aria-hidden />
                </button>
              )}
            </div>
          )}
          {profile && <p className="text-[13px] text-muted">@{profile.username}</p>}
        </div>

        <Link href="/launch/new" className="cta mb-1 inline-flex h-9 shrink-0 items-center gap-2 px-4 text-[13px] font-semibold">
          <Rocket className="size-4" aria-hidden /> Lanzar token
        </Link>
      </div>
    </section>
  );
}
