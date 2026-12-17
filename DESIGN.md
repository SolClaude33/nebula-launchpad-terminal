# DESIGN.md | Nox v0.8.0 (Cristal negro)

Dirección visual del producto real de Nox (`apps/web`). Toma como base las decisiones de Nicol en `AGENTS.md` y formaliza el refinamiento de la versión v0.8.0.

## Concept Card
- **Identidad:** Terminal privado de lanzamiento y trading en Solana (Pump.fun) bajo lenguaje **Cristal negro**: negro puro predominante, profundidad por planos de superficie y rellenos translúcidos en lugar de sombras, un único acento azul para lo interactivo y colores semánticos estrictos para el mercado.
- **Idioma y redacción:** Interfaz 100 % en español. Prohibido usar rayas largas o medias en texto visible y metadatos; usar `:`, `|`, `,`, `.` o `·`.
- **Protagonismo del dato:** Las velas y las cifras operativas mandan. Menos tinte azul ambiental, menos bordes y cápsulas redundantes, jerarquía numérica tabular clara y acciones seguras.

## Paleta y Tokens (`apps/web/src/app/globals.css`)
- **Base oscura (por defecto):**
  - Fondo puro: `--bg: #000000`
  - Superficies: `--surface-1: #0c0c0e`, `--surface-2: #151518`, `--surface-3: #1f1f23`
  - Bordes contenidos: `--border: rgba(255, 255, 255, 0.065)`, `--border-strong: rgba(255, 255, 255, 0.13)`
  - Rellenos translúcidos: `--field`, `--fill`, `--fill-hi`
  - Texto (contraste >= 4.5:1): `--text: #f5f5f7`, `--text-muted: #aeaeb4`, `--text-faint: #98989e`
  - Luz ambiental discreta: velo suave (`<= 9 %` en fondo y `<= 6 %` en `.isle-lit`) para mantener el negro predominante sin lavar la pantalla de azul.
- **Acento y semántica:**
  - Interacción y foco: `--primary: #0071e3`, `--accent: #2997ff`, `--pick: #2997ff`
  - Mercado: compra `--buy: #30d158`, venta `--sell: #ff5f57`, aviso `--warn: #ff9f0a`
  - Velas por defecto (paleta Esmeralda): subida `--candle-up: #10b981`, bajada `--candle-down: #f43f5e`, mechas nítidas, volumen discreto (`0.26` alfa), cuadrícula tenue (`rgba(255, 255, 255, 0.045)`). Paletas opcionales en Apariencia: Esmeralda, Clásica, Daltónico (azul/naranja) y Monocromo.
  - Papeles de wallet: dev `--accent-a: #bf5af2`, bundle `--accent-b: #63e6e2`, snipe `--buy`.
- **Tema claro:** Mismos nombres de tokens en `:root[data-theme="light"]`, preservando contraste >= 4.5:1.

## Tipografía, Densidad y Escala
- **Fuentes:** Inter (`--font-inter`) con tamaño óptico y tracking apretado (`-0.011em` cuerpo, `-0.028em` `.font-display`). Todas las cifras usan `.num` (tabular-nums en sans). `Geist Mono` solo para direcciones o `font-mono` explícito.
- **Densidad y escala tipográfica por usuario (`Ajustes > Apariencia`):**
  - Densidad: `compact` | `normal` (defecto) | `comfortable` (`data-density` en `html`).
  - Tipografía: `sm` | `md` (defecto) | `lg` (`data-font-scale` en `html`).
- **Resoluciones objetivo:**
  - `1920x1080` (referencia): escala global `1.14` (`--ui-zoom: 1.14`, lienzo de gráficos compensado con zoom inverso y `uiZoom()`).
  - `1280x720`: Live y Wallets sin scroll de página ni scroll horizontal; cabecera del asistente en una línea.
  - `1024x768`: 0 scroll horizontal y accesibilidad WCAG 2.1 AA (axe sin violaciones serias ni críticas).

## Gráficos (Live y Simulación del plan)
- **Lógica compartida (`apps/web/src/lib/chart-math.ts` y `chart-theme.ts`):**
  - Escala Y adaptativa honesta: rango mínimo del 8 % del valor para no exagerar microcambios, y solo integra objetivos cercanos (`+35 %` / `-30 %`) para no aplastar las velas.
  - Formateo dinámico de eje Y y precio unificado (`formatTokenPrice` / `formatAxisValue`) sin etiquetas repetidas por redondeo.
- **Gráfico Live (`price-chart.tsx`, `live-chart-math.ts`, `live-chart-theme.ts`):**
  - Acabado profesional de trading separado de la simulación e inspirado en Axiom y GMGN: fondo carbón oscuro (`#0b0d11`), velas finas sin bordes gruesos (`borderVisible: false`, mechas centradas de 1 px, turquesa `#12b896` y rojo `#f23645` en la paleta por defecto respetando Apariencia y tema claro), centros separados 5 a 7 px (cuerpos 3 a 5 px) incluso con pocas operaciones y 2 a 4 px en historiales largos sin tope artificial de 115 slots (`maxBarSpacing: 15`, `minBarSpacing: 1.5`), volumen estrecho y discreto en la franja inferior (`0.28` alfa), cuadrícula gris muy fina, línea punteada del último precio, cruz segmentada, leyenda OHLC compacta sin caja arriba a la izquierda y eje derecho limpio sin colisiones.
  - Marco automático por defecto: `1s` en tokens nuevos (< 20 min) y `15s` en anteriores; conserva `Todo` con historial paginado, horas locales y no recentra al recibir trades ni al redimensionar tras zoom/arrastre manual.
  - Selector `MCap` | `Precio` con unidades, líneas horizontales y tooltip coherentes con `TokenBar`.
  - Marcadores agrupados y discretos que no tapan velas, con detalle de wallet/lado/SOL al pasar el ratón. Maximizable y restaurable.
- **Gráfico de simulación (`plan-chart.tsx`):**
  - Espaciado uniforme limitado en píxeles (`maxBarSpacing: 15`) incluso con 1 a 5 operaciones: nunca bloques gigantes de `fitContent`.
  - Vistas `1 s` (tiempo real honesto con huecos) y `Por operación` (separa eventos del mismo segundo).
  - Reproducción `1x` | `2x` | `5x` | `10x` con pausa y reinicio, maximizable, detalle de wallet y market cap tras cada operación, y aviso permanente `Simulación · sin otros compradores`.

## Live Workspace y Asistente
- **Live Workspace:** Tres distribuciones guardadas por cuenta: `Clásica` (defecto: gráfico grande, actividad abajo con Mis wallets, Holders y Todos los trades, Operar a la derecha), `Pro` (conserva lista lateral de trades y separadores ajustables) y `Focus` (gráfico maximizado con salida obvia y `Escape`). Instant Trade minimizado nunca tapa el gráfico; expandido es redimensionable en ancho y alto por bordes/esquinas o teclado, permite plegar/desplegar su lista de wallets sin mutar `useLive.picked` e incluye ajustes personales de trading reales (slippage compra/venta, priority fee, propina Jito y montos rápidos compartidos).
- **Asistente:** Modo `Guiado` (5 pasos) y modo `Compacto` opcional de una pantalla compartiendo exactamente el mismo borrador, validaciones, guardas de seguridad y prevuelo. Edición múltiple explícita en Wallets que protege la dev y nunca activa ventas imprevistas.
- **Errores accionables (6002/6003):** Tarjeta estructurada con wallet, causa, código, estimación, límite, slippage, cotización al ejecutar (solo si documentada) y enlace a tx si existe. Botón manual «Nueva cotización» separado de «Ejecutar», sin reenvíos ni órdenes automáticas, y diferenciación estricta entre pendiente y fallida.

## Movimiento, Foco y Accesibilidad
- Transiciones rápidas (`120-220 ms`, `--ease`), anuladas bajo `prefers-reduced-motion: reduce`.
- Foco visible en todos los controles interactivos (`outline: 2px solid var(--accent)`).
- Teclado completo en selectores segmentados, separadores, diálogos y salida de `Focus` / maximizado con `Escape`.
