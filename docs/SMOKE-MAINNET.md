# Prueba de humo en mainnet (TEST-ENV-007)

Checklist manual con montos mínimos. **La ejecuta Nicol**: Claude no envía transacciones de mainnet. Al terminar, Nicol devuelve los datos de la sección «Qué devolver» y Claude los verifica solo en lectura.

La primera pasada (F1, 2026-11-07, con $BOB) se hizo en local con Helius y una bóveda con contraseña. **Desde el multiusuario (2026-12-15) la prueba se hace en el servidor de Railway**, con cuentas, la clave maestra y Shyft: esta versión de la checklist es para eso. Hay que hacer cuatro operaciones: lanzar con un dev buy mínimo, comprar, vender y reclamar; y comprobar que una segunda cuenta no ve nada de la primera.

## 0. Antes de empezar

- **Servidor.** El servicio de Railway está creado en la cuenta nueva y desplegado con autorización de Nicol (`docs/HOSTING.md`, «Cambio de cuenta de Railway»), con `NOX_MASTER_KEY`, `NOX_PUBLIC_ORIGIN` y el admin inicial (`NOX_ADMIN_USERNAME` y `NOX_ADMIN_PASSWORD`). No desplegar durante la prueba: cada despliegue reinicia los motores.
- **RPC de mainnet: Shyft Build** (Nicol, 2026-12-13; detalle en `docs/SHYFT.md`).
  - **La clave nunca va por el chat, ni a notas, ni a variables de Railway.** Se pega solo en Ajustes, que la guarda cifrada en el servidor y no la devuelve.
  - URL HTTP: `https://rpc.shyft.to?api_key=TU_CLAVE`. URL WebSocket: la `wss://` **copiada tal cual del panel de Shyft**.
  - Nox separa la clave sola: las URL quedan con `?api_key={key}`. La clave solo la usa la API (Node); nunca llega al navegador.
  - Límites: peticiones/s **80** (100 del plan menos margen). Envíos/s: **el valor del panel de Shyft** menos margen; la tabla pública no se leyó clara, así que no fijarlo sin verlo. Si llega un 429 al enviar, se reenvía la misma transacción firmada (nunca duplica).
  - **Respaldo (opcional):** el RPC público `https://api.mainnet-beta.solana.com`, con WS `wss://api.mainnet-beta.solana.com`. Muy limitado, pero vale para el failover.
- **Pinata.**
  - Crea una clave (JWT) con permiso de subida de archivos (`files: write`).
  - Los metadatos se suben como **públicos**. La URI se forma con la pasarela de Ajustes (por defecto `https://ipfs.io/ipfs/`).
- **Jito (opcional).** Sin UUID, el cupo del Block Engine es de 1 envío/s por IP y la IP de Railway es compartida. Para esta prueba puede quedar apagado.
- **Presupuesto.** Lleva unos **0,15 SOL** al funder. Se reparten así (valores orientativos; el resumen y la comprobación previa dan las cifras exactas):

  | Concepto | SOL |
  |---|---|
  | Tabla de direcciones de Nox (rent, una sola vez para todo el servidor, la paga la wallet que elija el admin) | ≈ 0,0044 |
  | Creación del token: cuentas del mint y de la curva, fees y priority fee | ≈ 0,02–0,03 |
  | Dev buy mínimo | 0,01 |
  | Compra de prueba | 0,005 |
  | Fees de red y cuentas de token | ≈ 0,005 |
  | Colchón para fees, comisiones de Pump.fun y slippage | resto |

- **Comisiones de creador.** Con este volumen tan pequeño, lo reclamable puede ser menor que la fee del reclamo. La vista previa enseña el **neto**: si sale negativo, no se reclama y se anota.
- No uses wallets con fondos importantes. Crea wallets nuevas en la cuenta de mainnet.

## 1. Primer acceso (admin)

- [ ] Abre el dominio del servicio (`NOX_PUBLIC_ORIGIN`). Te lleva a `/login` y **no** sale el banner «PERFIL DE PRUEBAS».
- [ ] Entra con el admin inicial. La app te obliga a cambiar la contraseña: pon una nueva (12 caracteres o más) y guárdala en tu gestor de contraseñas.
- [ ] Comprueba que entras con la nueva y que la barra superior dice tu cuenta. Después, en una ventana sin operaciones, quita `NOX_ADMIN_USERNAME` y `NOX_ADMIN_PASSWORD` de Railway.
- [ ] `/admin` carga: tu cuenta como admin, la carga del sistema a cero y el registro con tu acceso.
- En local (sin Railway) sigue existiendo `pnpm mainnet`, pero necesita las mismas variables (`NOX_MASTER_KEY` y el admin inicial) y deja los datos en `~/.nebula/mainnet`.

## 2. Ajustes globales (`/settings`, como admin)

El RPC, IPFS, la tabla de direcciones, Jito (activado y endpoint), el snipe anticipado y el diagnóstico son globales y solo los ve el admin. Cada cuenta ajusta sus slippages, priority fee y propinas.

- [ ] **RPC principal (Shyft).**
  - En «Principal · HTTP» pega `https://rpc.shyft.to?api_key=…` y en «Principal · WebSocket» la URL del panel, con tu clave. Guarda.
  - Tras guardar, las URL muestran `?api_key={key}` y la clave aparece como «cifrada».
  - El chip de la barra de estado muestra `rpc.shyft.to` y la latencia en verde, y sale el precio de SOL.
  - Si dice «Falta la clave del RPC principal», pégala en el campo «Clave del RPC principal».
  - Peticiones/s = 80 y envíos/s = el valor del panel menos margen. Guarda.
- [ ] Opcional: respaldo con el RPC público (HTTP y WS de arriba). Sin clave.
- [ ] **IPFS.** Pega el JWT de Pinata y pulsa **Probar** («Pinata acepta la clave»). Después, Guardar.
- [ ] **Jito.** Apagado para esta prueba, o encendido con el Block Engine por defecto y la propina mínima.
- [ ] Revisa tus slippages (15 % en compra, 5 % en venta) y la priority fee (0,0001 SOL por defecto).
- [ ] La **tabla de direcciones** se crea en el paso 3, cuando ya haya una wallet con SOL.
- Ya no hay «Bloquear» ni bóveda que desbloquear: con la clave maestra las claves están disponibles mientras el servidor corre.

## 3. Fondos (`/wallets`; el funder está en su carpeta «Funders» y en la tarjeta de arriba)

- [ ] Crea un funder y 2 wallets: una con rol **dev** y otra con rol **holder**.
- [ ] Deposita unos 0,15 SOL en el funder con su dirección o QR desde tu wallet externa. El saldo se actualiza en 5 s o menos.
- [ ] Desde el funder, transfiere 0,08 SOL a la wallet dev y 0,02 SOL a la holder.
  - La vista previa desglosa la fee de red.
  - **Anota la fee mostrada.**
- [ ] **Tabla de direcciones** (Ajustes, solo admin): créala pagando con el funder y anota su coste. Es una para todo el servidor; las demás cuentas la usan sin pagarla.

## 4. Lanzamiento Manual con dev buy mínimo (`/launch/new`)

- [ ] **Token.** Nombre, símbolo, descripción e imagen (PNG pequeña); la subida a Pinata termina sin errores. Solana y Pump.fun, modo **Classic** y destino de las comisiones a la wallet dev (el aviso de irreversibilidad es informativo, sin confirmación).
- [ ] **Modo.** **Manual** (solo la dev).
- [ ] **Wallets.** La wallet dev y un dev buy de **0,01 SOL**.
- [ ] **Parámetros.** Slippage del 15 %.
- [ ] **Revisar y lanzar.** Los cinco pasos en verde. Si falta la tabla de direcciones, vuelve al paso 3.
- [ ] **Lanzar.** Se abre el Live del token con «Lanzando…» y después «Creando…», y queda operable.
- [ ] **Anota** el mint y la firma de creación (en Lanzamientos o en el registro).
- [ ] Abre el token en pump.fun desde otro navegador. Tienen que coincidir el nombre, el símbolo y la imagen (la imagen puede tardar unos minutos en propagarse por IPFS).

## 5. Comprar (Live Workspace, `/t/<mint>`)

- [ ] Ticket: **comprar 0,005 SOL** desde la wallet holder.
  - La vista previa desglosa la fee de red, la priority fee, la fee de Pump.fun y el rent de la cuenta de token.
  - **Anota el coste total mostrado.**
- [ ] El resultado por wallet dice «entró». El trade aparece en la lista en 2 s o menos.
- [ ] La posición se actualiza con el coste base.

## 6. Vender

- [ ] Vende el **100 %** de la holder con la vista previa (slippage del 5 %). Resultado «entró».
- [ ] Opcional: vende también el dev buy desde la wallet dev.

## 7. Reclamar comisiones (`/rewards`)

- [ ] **Escanear.** La wallet dev aparece con lo reclamable y el neto.
- [ ] Si el **neto es positivo**: reclama.
  - En la confirmación se ve el neto.
  - En el resultado, «recibido» tiene que ser igual a lo reclamable menos el coste, y la bóveda tiene que quedar en 0.
- [ ] Si el neto es negativo: **no reclames**.
  - Anota lo reclamable y el coste que muestra la vista previa.
  - Esto también cuenta: es la protección de REQ-REW-002.

## 8. Cierre

- [ ] Recolecta el SOL que quede en las wallets con MAX hacia el funder y retíralo a tu wallet externa. El retiro ya no pide la contraseña (la sesión identifica la cuenta), pero sigue avisando si la dirección es nueva: revisa la dirección dos veces.
- [ ] En Ajustes (solo admin), usa **Exportar diagnóstico**. Antes de enviarlo, ábrelo y comprueba que no lleva la clave de Shyft, el JWT de Pinata ni ninguna clave privada.
- [ ] En el Dashboard (`/`), el P&L del lanzamiento cuadra con lo que gastaste y recibiste, fees incluidas.

## 9. Segunda cuenta

- [ ] En `/admin`, **Nueva cuenta** (rol usuario). Copia la contraseña temporal: solo se ve una vez.
- [ ] En otro navegador (o una ventana privada), entra con ella: solo deja cambiarla. Cámbiala.
- [ ] Esa cuenta ve el Dashboard, Wallets y Lanzamientos vacíos, no ve `/admin` ni los ajustes globales, y abrir por URL el Live o el lanzamiento del admin no enseña sus wallets ni sus órdenes.
- [ ] Desactívala desde `/admin`: en su siguiente clic vuelve a `/login` y no puede entrar. El registro del sistema lo anota.

## Qué devolver a Claude

Solo datos públicos. **Nunca** las claves de RPC o Pinata, las contraseñas, las temporales, la clave maestra ni la base de datos.

1. El mint y las firmas: tabla de direcciones, creación, compra, venta(s), reclamo (si lo hubo), transferencias y retiro.
2. Los costes que mostró cada vista previa: transferencia, compra, venta y reclamo.
3. El archivo de diagnóstico (opcional).
4. Si la segunda cuenta vio algo de la primera: qué y dónde, con una captura.
5. Cualquier error o texto raro que aparezca, con una captura.

## Qué verifica Claude (solo lectura)

- **Cada firma.** Con `getTransaction` en un RPC público, que esté confirmada y sin error, el programa que la ejecutó (Pump.fun o PumpSwap) y la fee real.
- **REQ-COST-001.** Que el coste real coincida con el mostrado, con una diferencia de 1 % o menos más la priority fee.
- **Creación.** Que create y dev buy van en **la misma transacción** y que la URI de metadatos es `https://…/ipfs/<cid>` y responde con el JSON correcto (con la imagen pública).
- **Reclamo.** Que lo recibido es lo reclamable menos el coste, y que la bóveda del creador queda vacía.
- **Diagnóstico.** Que no lleva secretos (escaneo).

El resultado se anota en `docs/E2E.md` (fila «Prueba de humo en mainnet») y en la nota del proyecto.
