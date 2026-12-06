"use client";

// La foto de un token en el Live. La web no carga imágenes de otros orígenes (CSP), así que la descarga la API local
// (acotada, como al clonar) y aquí se pide con el token de sesión y se pinta desde un blob. Una vez por mint.
import { useEffect, useState } from "react";
import { api } from "@/lib/api";

const cache = new Map<string, Promise<string | null>>();

function load(mint: string) {
  let p = cache.get(mint);
  if (!p) {
    p = api<Blob>(`/live/${mint}/image`, { raw: true })
      .then((b) => URL.createObjectURL(b))
      .catch(() => null);
    cache.set(mint, p);
    // sin imagen (o la pasarela falló): se puede volver a intentar pasado un minuto
    void p.then((v) => {
      if (!v) setTimeout(() => cache.delete(mint), 60_000);
    });
  }
  return p;
}

/** URL (blob:) de la imagen del token, o `null` mientras carga o si no tiene. */
export function useTokenImage(mint: string | null | undefined) {
  const [got, setGot] = useState<{ mint: string; url: string | null } | null>(null);
  useEffect(() => {
    if (!mint) return;
    let alive = true;
    void load(mint).then((url) => alive && setGot({ mint, url }));
    return () => {
      alive = false;
    };
  }, [mint]);
  return got && got.mint === mint ? got.url : null;
}

const tints = new Map<string, Promise<string | null>>();

/**
 * Color dominante de una imagen, para la luz ambiental: media de los píxeles con color (los grises, los casi negros
 * y los casi blancos no cuentan), llevada a una saturación y una luz fijas para que cualquier foto dé un resplandor
 * parecido. `null` si la imagen apenas tiene color (se queda la luz por defecto).
 */
function tintOf(url: string): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onerror = () => resolve(null);
    img.onload = () => {
      try {
        const n = 24;
        const cv = document.createElement("canvas");
        cv.width = cv.height = n;
        const g = cv.getContext("2d", { willReadFrequently: true });
        if (!g) return resolve(null);
        g.drawImage(img, 0, 0, n, n);
        const d = g.getImageData(0, 0, n, n).data;
        let r = 0;
        let gr = 0;
        let b = 0;
        let w = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] < 128) continue;
          const R = d[i] / 255;
          const G = d[i + 1] / 255;
          const B = d[i + 2] / 255;
          const max = Math.max(R, G, B);
          const min = Math.min(R, G, B);
          const l = (max + min) / 2;
          const sat = max === min ? 0 : (max - min) / (1 - Math.abs(2 * l - 1));
          if (sat < 0.2 || l < 0.12 || l > 0.92) continue;
          const k = sat * (1 - Math.abs(l - 0.5));
          r += R * k;
          gr += G * k;
          b += B * k;
          w += k;
        }
        if (w < 8) return resolve(null);
        r /= w;
        gr /= w;
        b /= w;
        const max = Math.max(r, gr, b);
        const min = Math.min(r, gr, b);
        if (max - min < 0.04) return resolve(null);
        const dlt = max - min;
        const h = max === r ? ((gr - b) / dlt + 6) % 6 : max === gr ? (b - r) / dlt + 2 : (r - gr) / dlt + 4;
        resolve(`hsl(${Math.round(h * 60)} 78% 58%)`);
      } catch {
        resolve(null);
      }
    };
    img.src = url;
  });
}

/** Color dominante de la foto del token (`hsl(...)`), o `null` mientras carga o si no tiene foto o color. */
export function useTokenTint(mint: string | null | undefined) {
  return useImageTint(useTokenImage(mint));
}

/** Color dominante de una imagen por su URL (blob:, data: o del mismo origen); `null` mientras carga o sin color. */
export function useImageTint(url: string | null | undefined) {
  const [got, setGot] = useState<{ url: string; tint: string | null } | null>(null);
  useEffect(() => {
    if (!url) return;
    let alive = true;
    let p = tints.get(url);
    if (!p) tints.set(url, (p = tintOf(url)));
    void p.then((tint) => alive && setGot({ url, tint }));
    return () => {
      alive = false;
    };
  }, [url]);
  return got && got.url === url ? got.tint : null;
}

/** Mientras el componente esté montado, la luz ambiental de la app toma este color (`null`: la de por defecto). */
export function useAmbient(color: string | null) {
  useEffect(() => {
    if (!color) return;
    const root = document.documentElement;
    root.style.setProperty("--ambient", color);
    return () => {
      root.style.removeProperty("--ambient");
    };
  }, [color]);
}
