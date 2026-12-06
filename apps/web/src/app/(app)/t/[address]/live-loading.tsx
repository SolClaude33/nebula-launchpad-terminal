"use client";

// Lo que se ve en el Live mientras llega la página: si se acaba de pulsar «Lanzar», ya «Lanzando $SYM…» (la misma
// pantalla que pinta después el Live); si no, el esqueleto de siempre.
import { useParams } from "next/navigation";
import { useLaunchRun } from "@/lib/launch-run";
import { LaunchPending } from "@/components/live/launch-strip";
import { WorkspaceSkeleton } from "./workspace";

export function LiveLoading() {
  const { address } = useParams<{ address: string }>();
  const pending = useLaunchRun((s) => (s.pending && s.pending.mint === address ? s.pending : null));
  if (pending && pending.phase === "checking") return <LaunchPending view={null} refresh={() => {}} pending={pending} id={pending.id} />;
  return <WorkspaceSkeleton />;
}
