# Cambio de RPC: de Helius a Shyft

Estado: **plan; retoques de código hechos en parte el 2026-12-15** (rama `multiusuario`: `shyft` en Ctrl+K, tests de `splitRpcKey` y del PUT con `?api_key=`, y comentarios del servidor). Falta el preset `shyftBuild`, que espera al cupo real de envíos/s del panel, y la comprobación en mainnet. Plan del 2026-12-13. Nicol se quedó sin Helius y prefiere Shyft (recomendado por otros devs). Este documento dice qué cambia, qué no, en qué orden hacerlo y cómo comprobarlo. Nada de esto está hecho todavía.

Fuentes: docs.shyft.to, shyft.to/#pricing y shyft.to/solana-rpc-grpc-pricing, leídas el 2026-12-13. Los precios y límites pueden cambiar: confirmarlos en el panel de Shyft con el plan real antes de fijar nada.

## Resumen

- **Nox no depende de Helius en el código.** Habla JSON-RPC estándar con web3.js v1 (`chain/rpc.ts`, failover entre principal y respaldo). Solo hay tres dependencias reales de Helius: los presets de límites (`RPC_PRESETS`), `simulateBundle` antes del bundle de lanzamiento y comentarios/documentación.
- **Jito no cambia.** La propina va dentro de la tx y el envío al Block Engine (`chain/jito.ts`) es independiente del RPC.
- **El cambio mínimo es de configuración** (pegar las URL de Shyft en Ajustes). El resto son retoques pequeños (presets, textos, tests, checklist) y una comprobación en mainnet.
- **Plan elegido: Build** (Nicol, 2026-12-13). Trae WebSocket, así que el Live y el snipe anticipado funcionan igual que con Helius; la tabla de abajo describe también el Free solo como referencia. Pendiente de comprobar: `simulateBundle` y los envíos/s reales.
- **La clave de Shyft no se pasa por el chat ni va a ningún documento**: se pega en Ajustes, que la guarda cifrada en la bóveda. En el perfil `test` el RPC tiene que ser local, así que Shyft solo se toca en mainnet.

## Planes de Shyft (pricing, 2026-12-13)

| Plan | Precio/mes | RPC req/s | sendTransaction/s (*) | WebSocket | Yellowstone gRPC |
|---|---|---|---|---|---|
| Free | 0 $ | 10 | 1 | No | No |
| Build | 199 $ | 100 | 20 | Sí | Sí (10 conexiones) |
| Grow | 349 $ | 150 | 40 | Sí | Sí (20) |
| Accelerate | 649 $ | 400 | 80 | Sí | Sí (50) |

(*) La columna de la tabla no se leyó del todo clara: comprobar en el panel. Los planes nuevos tienen créditos ilimitados (Helius contaba créditos por método); los antiguos (Hack 49 $, Launch, Scale) siguen con créditos.

URL: `https://rpc.shyft.to?api_key=<clave>`. WebSocket (planes de pago): confirmar la URL exacta en el panel; se espera `wss://rpc.shyft.to?api_key=<clave>`.

## Qué pasa con cada parte de Nox

| Parte | Con Helius | Con Shyft Free | Con Shyft de pago |
|---|---|---|---|
| Lecturas y envíos | igual | igual, 10 req/s y 1 envío/s (como Helius Free) | más cupo |
| Clave en la bóveda | `?api-key={key}` | `splitRpcKey` ya reconoce `api_key` (`KEY_PARAMS` = `api[-_]?key`): queda `?api_key={key}` | igual |
| Live (`live.ts`) | WS de logs + sondeo de 2 s | **sin WS**: solo el sondeo de firmas cada 2 s (los trades llegan algo más tarde; el Live ya lo soporta, `live.ws = false`) | igual que ahora |
| Confirmaciones (`sender.watchSignature`) | WS `onSignature` + estados | sin WS: solo consulta de estados | igual que ahora |
| Snipe anticipado (creación suelta) | `onLanded` lo dispara el WS en `processed` | **no se dispara antes**: sin WS las compras esperan a la confirmación normal (más lento, pero seguro) | igual que ahora |
| Bundle de lanzamiento | `simulateBundle` en Helius | **comprobar**: si Shyft no lo ofrece, `sender` cae a «solo se simuló la creación» y lo anota (no se rompe) | Shyft lista «Jito simulateBundle» en su tabla de planes: comprobar |
| Aterrizaje del bundle | estados cada 150 ms | igual (no usa WS) | igual |
| Holders sin getProgramAccounts | ya desactivado fuera de `test` | igual | igual |
| Jito | independiente | independiente | independiente |

Conclusión: **Shyft Free funciona, pero el Live y el snipe anticipado pierden velocidad** por la falta de WebSocket. Con un plan de pago queda igual que ahora. Con Free se podría poner en «Principal · WebSocket» el WS público de Solana (`wss://api.mainnet-beta.solana.com`, sin clave, así que no choca con el `{key}` de Shyft), pero es lento y limitado y mezcla dos nodos distintos: probarlo antes de fiarse de él para el snipe.

## Pasos

### 1. Configuración (sin código; lo hace Nicol en mainnet)

1. Ajustes → RPC principal: «Principal · HTTP» = `https://rpc.shyft.to?api_key=<clave>` y «Principal · WebSocket» = la URL `wss://` **copiada tal cual del panel de Shyft** (Build la incluye).
2. Guardar y comprobar que las URL muestran `?api_key={key}`, la clave «cifrada» y el chip con `rpc.shyft.to` y latencia en verde.
3. Límites (Build): peticiones/s **80** (100 del plan menos margen). Envíos/s: **el valor que diga el panel de Shyft** menos margen; la tabla pública no se leyó con claridad (parece 20), así que no fijarlo sin verlo.
4. Respaldo opcional: el RPC público (`https://api.mainnet-beta.solana.com` y `wss://api.mainnet-beta.solana.com`).

### 2. Retoques de código (pequeños; una sesión)

1. `packages/shared/src/index.ts`: añadir a `RPC_PRESETS` `shyftBuild` (80 y los envíos/s confirmados en el panel), con la fuente y la fecha en el comentario. Decidir si se quitan los de Helius o se dejan (dejarlos no molesta).
2. Comentarios que nombran Helius como si fuera el único: `settings.ts` (l. 30 y 58), `chain/rpc.ts` (l. 25), `chain/sender.ts` (l. 38, 476, 516), `tracker.ts` (l. 3), `chain/index.ts` (l. 90), `packages/shared` (l. 115).
3. `command-palette.tsx`: añadir `shyft` a las palabras clave de Ajustes.
4. `apps/server/test/settings.test.ts`: un caso para `splitRpcKey("https://rpc.shyft.to?api_key=…")` (separa y recompone la clave) y otro para el PUT de ajustes con esa URL.
5. Opcional: aviso en Ajustes si el principal no tiene WebSocket («el Live irá por sondeo y el snipe anticipado no se adelanta»).
6. Docs: `docs/SMOKE-MAINNET.md` §2 (sustituir el bloque de Helius y quitar «Jito próximamente · F2», que ya no es cierto), `AGENTS.md`, `docs/HANDOFF.md` y la nota de Obsidian. `REQUERIMIENTOS.md` Q-05 pasa a «Shyft».

Verificación: `pnpm typecheck`, `pnpm lint`, `pnpm test`; Ajustes revisado a ojo con la skill `launchpad-verify` (perfil `test`).

### 3. Comprobación en mainnet (Nicol, con poco SOL)

- Chip del RPC en verde y precio de SOL en la barra de estado.
- Abrir un token ajeno en el Live: trades y holders aparecen (con Free, con hasta ~2 s de retraso).
- Compra pequeña y venta desde el ticket: «entró», P&L con la fee real (y la propina de Jito si está activo).
- Lanzamiento de prueba pequeño en modo Pro con un snipe: en el log de la comprobación previa mirar si dice «La simulación del bundle completo (simulateBundle) fue correcta» o «simulateBundle no disponible en el RPC». Lo segundo no impide lanzar, pero hay que saberlo.
- Exportar diagnóstico y comprobar que la clave de Shyft no aparece.

### 4. Vuelta atrás

Pegar otra vez las URL anteriores (o el RPC público) en Ajustes. No hay migración de datos ni cambios en la base.

## Yellowstone gRPC (implementado)

**Yellowstone gRPC** (incluido en Shyft Build, 10 conexiones) está integrado como capa opcional de streaming en `apps/server/src/chain/grpc.ts` (paquete `@triton-one/yellowstone-grpc@4.0.2`, JS puro sobre `@grpc/grpc-js`):

- **Configuración (solo admin):** en Ajustes → **Yellowstone gRPC**, pegar el endpoint regional del panel de Shyft (para Railway US East: New York, p. ej. `https://grpc.ny.shyft.to`) y el `x-token` de gRPC (guardado cifrado en `setting_secret` como `grpcToken`). El botón **Probar** verifica la conexión con `ping` y `getVersion` antes de guardar.
- **Cómo opera (canal principal):** multiplexa todos los tokens abiertos del Live en un único stream `CONFIRMED` (`transactions.accountInclude`), traduciendo Protobuf a `RawTx` completo (logs, `innerInstructions` con ALT, fee y deltas) sin llamadas extra de `getTransaction`, y espacia el sondeo HTTP de respaldo en `live.ts` a 15 s mientras gRPC está sano. También suministra `getLatestBlockhash` al `sender` (evitando esa petición JSON-RPC al firmar/lanzar) y abre un segundo stream ligero `PROCESSED` (`transactionsStatus`) para `watchSignature` / `onLanded` sin abrir suscripciones WebSocket redundantes. El RPC HTTP de Shyft queda para las llamadas que Geyser no expone (`sendTransaction`, `simulateTransaction`, `getAccountInfo`, historial) y como respaldo automático si gRPC cae.
- **Respaldo automático:** si se deja vacío, se desconecta o se corre en el perfil `test` (Surfpool), Nox usa automáticamente el WebSocket y el sondeo de 2 s sin duplicar trades. En el perfil `test` se bloquean endpoints gRPC remotos.
