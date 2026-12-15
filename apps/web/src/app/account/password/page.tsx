import type { Metadata } from "next";
import { Suspense } from "react";
import { PasswordScreen } from "./password-screen";

export const metadata: Metadata = { title: "Contraseña" };

export default function PasswordPage() {
  return (
    <Suspense>
      <PasswordScreen />
    </Suspense>
  );
}
