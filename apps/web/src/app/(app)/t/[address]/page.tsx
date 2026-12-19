import type { Metadata } from "next";
import { Suspense } from "react";
import { primeLive } from "@/lib/prime";
import { Workspace, WorkspaceSkeleton } from "./workspace";

export const metadata: Metadata = { title: "Live" };

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export default async function LivePage({ params, searchParams }: PageProps<"/t/[address]">) {
  const { address } = await params;
  // Recién lanzado el token aún no existe: ahí manda la tira del lanzamiento y no hay nada que adelantar
  const primed = (await searchParams).launch === undefined && MINT.test(address) ? primeLive(address) : null;
  return (
    <Suspense fallback={<WorkspaceSkeleton />}>
      <Workspace primed={primed} />
    </Suspense>
  );
}
