"use client";

import { useEffect } from "react";
import { startClone } from "@/lib/relaunch";

/** Va fuera de `SessionGate`, que no monta la ventana hasta tener la sesión: así la copia no espera por ella. */
export function RelaunchStart() {
  useEffect(startClone, []);
  return null;
}
