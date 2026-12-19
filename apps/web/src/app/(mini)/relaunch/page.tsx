import type { Metadata } from "next";
import { Suspense } from "react";
import { Relaunch } from "@/components/launch/relaunch";

export const metadata: Metadata = { title: "Relanzar" };

export default function RelaunchPage() {
  return (
    <Suspense fallback={<div className="skeleton m-3 h-[60vh]" aria-busy="true" />}>
      <Relaunch />
    </Suspense>
  );
}
