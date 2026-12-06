import { LiveLoading } from "./live-loading";

// Con este límite de carga, abrir el Live no espera al servidor: la ruta se precarga hasta aquí y la pantalla cambia en
// el mismo clic (lo necesita «Lanzar», que abre el Live del token al instante).
export default function Loading() {
  return <LiveLoading />;
}
