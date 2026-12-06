// La escala de la interfaz (`--ui-zoom` en globals.css: 1, o 1,14 en pantallas grandes). Con `zoom` en la raíz, las
// coordenadas del ratón y las medidas de `getBoundingClientRect` / `innerWidth` van en píxeles de pantalla, y las de
// CSS (left, top, offsetWidth) en píxeles sin escalar: lo que mezcle unas con otras divide por esta escala.
export function uiZoom() {
  if (typeof document === "undefined") return 1;
  return Number(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;
}
