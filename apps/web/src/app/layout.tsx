import type { Metadata } from "next";
import { Geist_Mono, Inter } from "next/font/google";
import { BRAND } from "@/lib/brand";
import "./globals.css";

// Inter con el eje de tamaño óptico: a tamaños grandes usa el corte «display» (el par SF Pro Text / Display).
const inter = Inter({ variable: "--font-inter", subsets: ["latin"], axes: ["opsz"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: { default: BRAND, template: `%s · ${BRAND}` },
  description: "Terminal para lanzar y operar tokens de Pump.fun. Acceso por invitación.",
};

// La CSP lleva un nonce por petición (src/proxy.ts): el HTML se genera siempre en el momento.
export const dynamic = "force-dynamic";

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="es"
      data-theme="dark"
      suppressHydrationWarning
      className={`${inter.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full">{children}</body>
    </html>
  );
}
