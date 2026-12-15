import { redirect } from "next/navigation";

// El funder vive ahora dentro de Wallets (carpeta «Funders» y la tarjeta de arriba): la ruta antigua lleva allí.
export default function FunderPage() {
  redirect("/wallets?folder=funders");
}
