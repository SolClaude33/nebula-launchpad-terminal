import type { Metadata } from "next";
import { Suspense } from "react";
import { UnlockScreen } from "./unlock-screen";

export const metadata: Metadata = { title: "Desbloquear" };

export default function UnlockPage() {
  return (
    <Suspense>
      <UnlockScreen />
    </Suspense>
  );
}
