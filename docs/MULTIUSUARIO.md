# Nox multiusuario (plan)

Estado: **bloques 1 a 6 hechos en la rama `multiusuario`** (2026-12-15); la revisión de Codex de 1 a 3 está cerrada y la del bloque 4 también (visto bueno en la ronda 3). Falta el despliegue: Nicol cambió de cuenta de Railway y hay que rehacer el servicio en la nueva (`docs/HOSTING.md`). Plan original del 2026-12-14. Sustituye a la opción A2 de `docs/HOSTING.md`: Nicol eligió la **B** (un solo Nox en Railway con cuentas), simplificada.

## Decisiones de Nicol (2026-12-14)

- **Login con usuario y contraseña.** Sin bóveda que abrir ni bloqueo: «un sistema normal», porque ya no es local.
- **Aislamiento:** cada wallet (y su private key) solo la ve y la usa quien la creó o la importó. Nadie más, tampoco el admin desde la interfaz.
- **Ver la private key no pide la contraseña otra vez.** Es un producto de prueba.
- **Sin comisiones.** Nox no cobra nada (hoy tampoco: solo existen las fees de red, Pump.fun y la propina de Jito que elige cada usuario).
- **Solo por invitación:** Nicol crea las cuentas. Sin registro público.
- **Panel de administrador** para Nicol.
- **La infraestructura la pone Nicol** (2026-12-14): el RPC de Shyft (Build), Pinata, Jito y lo que haga falta para que la app funcione se configuran una sola vez como ajustes globales del admin. Los usuarios no ven ni configuran nada de eso: entran y operan. Sus claves van cifradas en la base (como hoy en `setting_secret`) y nunca se muestran a usuarios normales.
- Es un **producto de prueba**: se prioriza la sencillez frente a protecciones extra, pero sin dejar huecos entre usuarios.

## Arquitectura

### Usuarios y sesiones
- Tablas nuevas: `user` (id, username único sin distinguir mayúsculas, hash Argon2id de la contraseña, `role` admin | user, `disabled`, `must_change_password`, fechas) y `session` (hash SHA-256 del token, user_id, caduca, último uso, IP y agente para el panel).
- Sesión en cookie `nox_session`: `HttpOnly`, `Secure` (salvo en local), `SameSite=Lax`, 30 días deslizantes. Sustituye al token de `<meta>` y a la cabecera `x-nebula-session`.
- Protección CSRF: se mantiene la comprobación exacta de `Origin` en peticiones que modifican (ya existe) y se exige `Origin` del dominio configurado.
- Login con el retardo creciente que ya existe (`retryInSec`), por usuario y por IP. Mensaje de error genérico (no dice si el usuario existe).
- Primer acceso con contraseña temporal: obliga a cambiarla (`must_change_password`).
- Cambiar la propia contraseña desde Ajustes (pide la actual). Cerrar sesión borra la sesión del servidor.

### Claves privadas: de la bóveda a una clave maestra del servidor
- Se conserva el cifrado actual (`signer.ts`: AES-256-GCM por fila con AAD, DEK envuelta). Cambia **qué envuelve la DEK**: en lugar de una KEK derivada de la contraseña del operador, una **clave maestra** de 32 bytes en la variable `NOX_MASTER_KEY` de Railway (nunca en el volumen ni en el repositorio). Al arrancar se desenvuelve la DEK y el `Vault` queda abierto siempre.
- Si falta `NOX_MASTER_KEY` el servidor no arranca (error claro). Robar solo el volumen o una copia de seguridad no permite leer las claves.
- Se eliminan: pantallas de setup, desbloqueo y bloqueo, el bloqueo automático, Ctrl+Shift+L y el «step-up» (reconfirmar contraseña) en exportar, retirar, borrar y ver la clave.
- `Vault.onLock` deja de dispararse; lo que hoy se pausa al bloquear se pausa solo al apagar o reiniciar el proceso (las reglas actuales de reinicio se mantienen: lo RUNNING pasa a PAUSED, las ventas programadas se omiten tras un reinicio, los programados se lanzan a su hora).
- La firma comprueba el dueño: `signMessage` recibe el `userId` de la orden y rechaza si la wallet no es de ese usuario (defensa en profundidad además del filtro en las consultas).
- Ver la clave: `GET /wallets/:id/secret` del dueño, sin contraseña.

### Separación de datos (`user_id`)
Clasificación de las 30 tablas de `db.ts`:

| Tipo | Tablas | Regla |
|---|---|---|
| **Del usuario** (columna `user_id` NOT NULL + índice) | `wallet`, `folder`, `task`, `mint_key`, `operation`, `address_book`, `launch`, `launch_draft`, `preset`, `tracked`, `trade_order`, `claim`, `reclaim`, `activity_log`, `tx` | Toda consulta filtra por el usuario de la sesión o del trabajo |
| **Hijas** (heredan el dueño de la madre) | `wallet_folder`, `operation_item`, `launch_buy`, `launch_sell`, `trade_order_item`, `claim_item`, `reclaim_item`, `task_run` | Solo se leen a través de su madre ya filtrada; los `wallet_id` que entran se validan contra el usuario |
| **Compartidas** (datos públicos de la cadena o caché) | `live_trade`, `live_sig`, `live_mint`, `ipfs_local` | Sin dueño. Lo «propio» (`own`, P&L, entrada media) se calcula con las wallets del usuario que pide, nunca se guarda por usuario |
| **Globales del sistema** (solo admin) | `vault_meta`, `setting_secret`, `kv` (parte) | RPC, Pinata, Jito (endpoint y UUID), límites del RPC |

- Unicidades que pasan a ser por usuario: `folder.name`, `preset (kind, name)`, `address_book.address`, `tracked.mint`.
- `wallet.address` y `mint_key.address` siguen únicas en todo el sistema: una dirección no puede ser de dos usuarios. Importar una que ya existe en otra cuenta da un error genérico.
- Ajustes: se separan en **globales** (admin: RPC principal y de respaldo, límites, Pinata, pasarela IPFS, Jito endpoint/UUID/fan-out, snipe anticipado permitido) y **de usuario** (`user_setting`: slippage, priority fee, propina de Jito, tema, teclado, presets del Live, funder predeterminado).
- Claves kv que llevan id de borrador o perfil (`launchMint:<borrador>`, `vanityMint:<borrador>`, `launchAlt*`) se resuelven a través del borrador o lanzamiento del usuario. **La tabla de direcciones del lanzamiento (`chain/alt.ts`) pasa a ser por usuario** (la paga su wallet).
- Motores (`trading`, `launches`, `automations`, `rewards`, `reclaim`, `operations`, `vanity`, `pnl`, `token-ops`): cada trabajo guarda su `user_id` y todas sus lecturas de wallets lo usan. Las idempotency keys no cambian (llevan ids únicos).
- `diagnostics.ts` y `backups.ts`: solo admin. **Restaurar una copia** reemplaza la base entera: queda solo para el admin y con confirmación fuerte, o se quita del panel.

### Recursos compartidos
- El cupo del RPC (Shyft Build: 100 req/s) y de Jito es de todos. El limitador global de `rpc.ts` se mantiene; se añade un reparto justo sencillo: como mucho **1 lanzamiento en curso por usuario** y un tope de órdenes simultáneas por usuario (p. ej. 3).
- El indexer del Live es por mint y se comparte entre usuarios que miren el mismo token (ya lo es).
- Vanity: como mucho 1 búsqueda a la vez por usuario y 2 en todo el sistema (CPU de Railway se paga).

### Panel de administrador (`/admin`, solo `role = admin`)
- **Usuarios:** lista (usuario, rol, estado, fecha de alta, último acceso, nº de wallets, lanzamientos y órdenes; **sin direcciones ni saldos**). Crear usuario (usuario + contraseña temporal generada, que se muestra una vez), restablecer contraseña (nueva temporal + cierra sus sesiones), desactivar/activar (cierra sesiones y pausa sus automatizaciones y programados), cambiar rol.
- **Sistema:** los ajustes globales de arriba, estado del RPC y de Jito, carga (lanzamientos en curso, órdenes, indexers activos) y el registro de actividad del sistema (logins, altas, cambios de ajustes; sin datos de wallets).
- El admin es un usuario más para sus propias wallets.
- Arranque: si no hay usuarios, el servidor crea el admin desde `NOX_ADMIN_USERNAME` y `NOX_ADMIN_PASSWORD` (variables de Railway) con `must_change_password`; después se pueden borrar las variables.

### Web
- Pantalla de login (sustituye a las de bóveda, con la misma estética `vault-frame.tsx`). Cambio de contraseña obligatorio en el primer acceso.
- El usuario en la barra superior con menú (Ajustes de cuenta, Cerrar sesión). «Bloquear» desaparece de la barra de estado.
- Ajustes dividido: «Mi cuenta» y preferencias para todos; «Sistema» solo admin (o dentro de `/admin`).
- `src/proxy.ts`: Host y Origin del dominio configurado (`NOX_PUBLIC_ORIGIN`), CSP igual con nonce.
- Wallets: «Ver private key» directo.

### Despliegue en Railway
- Bloque 5 preparado en local. Un servicio `nox` en US East, una réplica y SQLite con WAL en el volumen `/data`. Configuración, variables, copias y verificaciones en [HOSTING.md](HOSTING.md).
- `railway.json` usa Railpack, comprueba SQLite y libsodium y compila Next. `node scripts/start-prod.mjs` espera a la API en loopback antes de abrir Next en `0.0.0.0:$PORT`. Si cae cualquiera, detiene al otro y termina con error.
- Next reescribe `/api/*` al puerto interno en tiempo de ejecución. Solo admite el Host público y, para `GET /api/health`, el de Railway. El login exige el Origin público exacto. Next sustituye X-Forwarded-For por la IP del cliente que comunica Railway en X-Real-IP.
- Pendiente de autorización de Nicol para desplegar. No habilitar otras cuentas antes de verificar el aislamiento de los bloques 1 a 3.

### Local y pruebas
- Un solo modo (multiusuario) también en local: `pnpm dev` crea un admin de desarrollo si no hay usuarios. Se mantiene el perfil `test` (Surfpool, mock) y sus reglas.
- **Tests de aislamiento** (lo más importante): con dos usuarios A y B, para cada ruta que recibe un id (wallets, carpetas, lanzamientos, borradores, órdenes, tareas, reclamos, rent, presets, tracker, agenda, enviar/quemar, vanity, P&L, actividad) B recibe 404 con los ids de A, y las listas de B no incluyen nada de A. Además: el motor no firma con una wallet de otro usuario aunque el id llegue en el cuerpo; el Live marca como propios solo los trades de las wallets de quien pide; ajustes globales rechazados para un usuario normal.
- Tests de sesión: login, contraseña incorrecta con retardo, cookie inválida, usuario desactivado, cambio de contraseña obligatorio, Origin incorrecto.
- E2E: los 12 specs pasan a iniciar sesión; uno nuevo con dos usuarios y el panel de admin.

### Migración de los datos actuales
- Base nueva en Railway por defecto.
- Opcional: script `scripts/migrate-multiuser.mjs` que, con la contraseña actual de la bóveda de Nicol, vuelve a envolver su DEK con `NOX_MASTER_KEY` y asigna todas las filas al admin. Se corre en local sobre una copia.

## Orden de trabajo (bloques)
1. Usuarios, sesiones, login y clave maestra (Vault siempre abierto). Web: login y cambio de contraseña.
2. `user_id` en todas las tablas y rutas, ajustes globales/de usuario, y tests de aislamiento.
3. Motores con `user_id`, firma con comprobación de dueño, límites por usuario.
4. Panel de administrador.
5. Railway: arranque, variables, Host/Origin, healthcheck; prueba completa en local con build de producción.
6. Docs: `AGENTS.md` (la premisa cambia: ya no es local ni de un operador), `REQUERIMIENTOS.md`, `docs/SMOKE-MAINNET.md` para el servidor.

Estado: bloque 1 hecho el 2026-12-14 en la rama `multiusuario`. Sin bóveda con contraseña (setup, unlock, bloqueo, step-up y copias en la web fuera); `/login` y `/account/password`; el proxy de Next manda al login sin cookie; exportar, borrar y retirar ya no piden la contraseña. Bloques 2 y 3 hechos el 2026-12-15 (detalle abajo). Aun así, **no se crean cuentas para otros** hasta que Codex revise el código de los bloques 1 a 3 y exista el panel de admin.

Cada bloque con `launchpad-verify`. Codex revisa este plan antes del bloque 1 y el código de los bloques 1 a 3 antes de desplegar.

## Cambios tras la revisión de Codex (2026-12-14, ronda 1)

Codex revisó el plan contra el código (solo lectura): 6 bloqueantes y 5 importantes. Veredicto: listo para implementar con estos cambios, y **sin abrir a otros usuarios hasta tener juntos los bloques 1 a 3 con sus tests de aislamiento**. Se incorporan así (rutas relativas a `apps/server/src`):

1. **Restablecer contraseña desde el admin** da acceso a la cuenta y a sus claves. Con clave maestra el servidor puede leerlas de todos modos (riesgo aceptado abajo), así que se mantiene, pero: queda en la auditoría del sistema, cierra todas las sesiones del usuario y este ve un aviso «tu contraseña fue restablecida por el administrador» al entrar. **Confirmado por Nicol el 2026-12-14.**
2. **Copias y diagnóstico** (`routes/vault.ts:79-91,125-148`, `routes/settings.ts:98-103`, `diagnostics.ts:128-134`): fuera del panel la descarga y la restauración de la base entera. Las copias son las del volumen de Railway; restaurar se hace fuera de línea, invalidando sesiones y revisando trabajos antes de reabrir. El diagnóstico solo con agregados (sin direcciones, firmas ni actividad).
3. **IDs del cliente** (`drafts.ts:49-60`, `presets.ts:49-55`, `launches.ts:28,769`, `trading.ts:179-198`): todos los ids los asigna el servidor; una referencia que llega del cliente se valida contra el dueño antes de reservar mint, iniciar vanity o reutilizar por idempotencia. Test: dos cuentas mandan el mismo id a la vez sin pisarse.
4. **Live y metadatos** (`live.ts:90-102,257-267,279-305`, `tracker.ts:38`, `clone.ts:166-188,239-249`): se comparten solo eventos y metadatos públicos; posiciones, holders etiquetados, ids de lanzamiento y promesas en memoria se separan por usuario y mint. Las imágenes de borradores no publicados no van a la caché común. Tests con peticiones simultáneas y caché caliente.
5. **Costes y tabla de direcciones** (`chain/index.ts:261-263,305,338-367`, `chain/sender.ts:194-209`, `routes/settings.ts:73-75`): la ALT es por usuario (su clave de creación incluye al pagador); priority fee y propina se fijan por operación al crearla (no se leen después de un `await`), por usuario; cambiar la priority fee de un usuario no reinicia el RPC de todos. La autoridad entra en la clave de idempotencia. Test fuera del mock: dos usuarios en el mismo slot con tarifas distintas.
6. **Claves y cuentas desactivadas** (`signer.ts:246-247,270-291`, `db.ts:22,45`, `launches.ts:374-390`, `chain/sender.ts:266-268,366,504`): una dirección tiene un solo dueño entre `wallet` y `mint_key` (comprobado al importar, revelar y firmar). Desactivar una cuenta: cancela vanity, omite ventas programadas, pausa todos sus motores, y antes de emitir o reenviar cualquier tx (también las prefirmadas y bundles) se comprueba que la cuenta sigue activa; lo ya emitido se concilia sin reactivarlo.
7. **Estado en kv** (`tasks.ts:7-29`, `launches.ts:209,566,892-899`, `chain/sender.ts:544-549,671-683`): `paused` y su acuse, `launch-landed`, `launch-bundle` y `jito-bundle` pasan a tener dueño y entran en la conciliación. La auditoría del sistema va en su tabla, separada de `activity_log`.
8. **Operaciones entre cuentas** (`operations.ts:81-91`, `token-ops.ts:55-56`, `launches.ts:524-529`, `pnl.ts:69-83,343`, `routes/wallets.ts:192`, `rewards.ts:43`): una wallet de B es externa para A (sin mostrar etiquetas de B); `own_delta` se calcula por el dueño de la tx. Tests: transferencia A→B, Launch Guard y cambio de funder sin afectar a B.
9. **Clave maestra y reinicio** (`db.ts:9-16,314-330`, `signer.ts:54-64,222-229`, `app.ts:180-238`, `token-ops.ts:115`, `launches.ts:915-921`): envoltura versionada; detectar una base antigua antes de migrar; validar que la clave tiene 32 bytes y que descifra (GCM) antes de arrancar RPC y motores; ante error, abortar sin regenerar nada. La contraseña de login no toca la DEK. Fuera el step-up también en `token-ops.ts`. `onLock` se sustituye por un cierre explícito al apagar. Tests: reinicio abrupto, ventas omitidas y programados que llegan tarde.
10. **Sesión** (`app.ts:244-262`, `apps/web/src/proxy.ts:34-37`, `apps/web/src/lib/draft.ts:452-473,501-505`): Origin exacto también en el login; la IP del cliente solo de cabeceras del proxy de Railway; el límite de intentos antes de calcular Argon2; con contraseña temporal la API solo permite cambiarla o salir; la sesión se rota tras cambiarla; `Cache-Control: no-store` en respuestas con secretos. Test: cambiar de usuario A→B en dos pestañas cancela el autoguardado del borrador y no lo mezcla.
11. **Producción** (`apps/server/package.json:8,18,28-31`, `apps/web/package.json:8`, `packages/shared/src/node.ts:6-15`): conservar `tsx` en producción o compilar la API; comprobar `better-sqlite3` en Linux y cambiar `sodium-native` por `libsodium-wrappers-sumo` si da problemas; Next en `$PORT` con una réplica; prueba de que los datos persisten en `/data/mainnet` tras redeploy; alta del admin inicial atómica, sin credenciales de desarrollo fuera de `test`.

## Revisión de Codex del código del bloque 1 (2026-12-14, ronda 1)

Sobre `c2ce8e4`: 2 bloqueantes, 10 importantes y 3 menores. Estado:
- Arreglados en `multiusuario`, con tests en `apps/server/test/auth-hardening.test.ts`:
  - 1: nunca una DEK nueva si hay claves en `wallet`, `mint_key` o `setting_secret`; se crea en una transacción.
  - 2: cada petición lleva `x-nox-user`; si la cuenta cambió en otra pestaña, la API responde `SESSION_CHANGED` y la pestaña se recarga. El borrador local antiguo ya no se importa.
  - 3: una base local antigua se rechaza antes de tocar el esquema.
  - 5: el éxito no limpia los fallos de la IP y los contadores caducan a los 15 min.
  - 6: Argon2id con `crypto.argon2` de Node, que es asíncrono y no frena a los motores; como mucho 2 a la vez y cola de 32.
  - 8: `safeNext` rechaza barras invertidas y caracteres de control.
  - 9: no se sale sin confirmar el cierre de sesión.
  - 10: la cookie se renueva al deslizar la caducidad.
  - 11: con la contraseña temporal no se enseña lo pausado.
  - 12: los mismos límites de longitud al crear cuentas, al arrancar y en el login.
  - 13: base64 canónico y la clave maestra borrada al parar.
  - 14: textos y diagnóstico solo para el admin.
- En el worker de Railway (bloque 5): 4 (X-Forwarded-For), 7 (Origin y https en modo público) y 15 (presupuesto de JS).
- Pendiente:
  - ~~El E2E de dos pestañas con dos cuentas espera al panel de admin.~~ Hecho en el bloque 4 (`e2e/06-admin.spec.ts`).
  - ~~La restauración fuera de línea tiene que vaciar `app_session` antes de reabrir.~~ Hecho en `4c3e870` (las copias ya no llevan sesiones).

## Bloques 2 y 3 (2026-12-15)

Commits `533fe80` en adelante. Checks: `pnpm typecheck`, `pnpm lint`, `pnpm test` (388 tests, incluidos los 161 de aislamiento de Codex en `test/isolation.test.ts` y los de `test/accounts.test.ts`), `pnpm check:owner` sin consultas sin dueño y E2E 13/13 en la segunda pasada. La primera dio 11/13 con Surfpool ya respondiendo, así que no es el arranque en frío documentado: E2E-25 (venta programada de la dev rechazada por el mínimo exento de rent) y E2E-11 (lanzamiento PAUSED con una compra en SENT). No se reprodujeron en dos pasadas más. **Explicado el 2026-12-15:** E2E-11 volvió a fallar igual y el log de la API dice «RPC inalcanzable» (tiempo agotado de Surfpool trayendo cuentas del fork de mainnet): la compra queda pendiente y el lanzamiento se pausa, que es lo correcto; el siguiente spec (06) choca entonces con el aviso de pausas. Repetidos 01 + 04 + 06, 8/8.

- **Datos por cuenta:** todas las tablas con dueño llevan `user_id`. Las rutas y los motores filtran por él. Un id ajeno o inexistente da el mismo 404 (`NOT_FOUND`), también al borrar. `owner.ts` centraliza el acceso: `uid`, `ownedWallets`, `ownAddresses` y `notFound`. `scripts/check-owner-sql.mjs` (dentro de `pnpm test`) marca cualquier consulta sobre una tabla con dueño que no filtre por `user_id` ni lleve un comentario `// owner:` justificándolo.
- **Ids elegidos por el cliente (desviación del punto 3 de la revisión, aprobada por Nicol el 2026-12-15):** se mantienen el borrador, el preset, la orden, la tarea y el envío de tokens, porque la web los genera para tener idempotencia. En su lugar:
  - un upsert condicionado al dueño (`ON CONFLICT … WHERE user_id = excluded.user_id`) da 404 si el id ya es de otra cuenta;
  - un id de envío o quema de tokens que ya usó otra cuenta también da 404;
  - en el tx-sender (real y mock), una clave de idempotencia que es de otra cuenta da 404 antes de nada: no se devuelve su firma como «reutilizada» y el upsert de `tx` solo pisa filas del mismo dueño.
- **kv por cuenta:** `paused:<cuenta>`, `launchMint:<cuenta>:<borrador>` y `vanityMint:<cuenta>:<borrador>`. Al arrancar, `assignOrphans` pasa al admin más antiguo las filas con `user_id` vacío y las claves kv antiguas.
- **Firma con dueño:** cada envío lleva `owner`, que se registra en `tx.user_id`. La bóveda no firma una clave de otra cuenta (responde `NO_KEY`, igual que si no existiera). El P&L mide el Δ SOL con las wallets del dueño de cada tx.
- **Una dirección, un dueño:** importar como mint una clave que ya es de otra cuenta da 409 `KEY_IN_USE`. En la importación en bloque de wallets, esa fila sale como «Ya existe», igual que un duplicado propio, sin decir de quién es.
- **Cuentas desactivadas:** `Ctx.setUserDisabled` cierra las sesiones, cancela el vanity, omite las ventas programadas y pausa lanzamientos, programados, órdenes, operaciones, reclamos, rent y automatizaciones. La bóveda (al firmar) y el tx-sender (antes de emitir, también lo prefirmado y los bundles) rechazan con `ACCOUNT_DISABLED`, y una tx ya emitida no se reenvía. No se puede desactivar la propia cuenta ni dejar el sistema sin un admin activo. La ruta llega con el panel (bloque 4).
- **Límites por cuenta (429 `LIMIT`):**
  - 1 lanzamiento en curso;
  - 3 órdenes manuales en marcha;
  - 1 búsqueda de vanity (2 en total en el servidor).
- **Ajustes:**
  - Globales, solo admin (403 para el resto): RPC y sus claves, límites, Pinata, pasarela, Jito activado y su Block Engine, y snipe anticipado.
  - De cada cuenta (`user_setting`; los valores globales antiguos hacen de valor por defecto): slippages, priority fee, propinas, tema y teclado.
  - Una cuenta normal no recibe URLs del RPC ni si hay claves guardadas.
  - El tx-sender fija la priority fee y la propina del dueño al armar cada tx, y cambiarlas no reconecta el RPC.
- **Tabla de direcciones (desviación del punto 5 de la revisión, aprobada por Nicol el 2026-12-15):** es **global**, no por usuario. Solo contiene cuentas fijas de programas, no datos de nadie. La crea, ve, desactiva y cierra solo el admin (403 para el resto). El prevuelo de una cuenta normal avisa si falta y que la tiene que crear el admin.
- **Otros:**
  - La foto de un mint aún no publicado solo la recibe su dueño y nunca entra en la caché compartida.
  - El diagnóstico (solo admin) lleva recuentos agregados de todas las cuentas y, con detalle, solo lo del propio admin.
  - Los cambios de ajustes globales y la copia automática van a `audit_log`.

## Revisión de Codex, ronda 1 (2026-12-15)

4 bloqueantes, 10 importantes y 3 menores; arreglados en `7b191fe` y `fe4ccf9`, con un test por escenario en `test/review-r1.test.ts`.
- **Registro de ids (`client_id`, `src/client-ids.ts`):** cada id que elige el cliente (borrador = lanzamiento, preset, orden, tarea, envío o quema de tokens) queda reservado para su cuenta con `claimId`, de forma síncrona y antes de la primera espera. No se libera al borrar la fila: otra cuenta nunca hereda lo que colgaba de él. Los ids de tarea son de un solo uso, porque sus ejecuciones y órdenes hijas siguen existiendo.
- **Generación por cuenta (`src/active.ts`):** desactivar una cuenta sube su generación en memoria. Todo lo que estaba esperando (cupo del RPC, blockhash, comprobación previa, confirmación) se para, aunque la cuenta se reactive antes de que acabe la espera. El sender la comprueba justo antes de cada envío físico, en cada reintento, en cada región de Jito y en los reenvíos. Lanzamientos, programados y automatizaciones la comprueban tras cada espera, y una transición del motor nunca pisa un PAUSED.
- **Una sola instancia:** las reservas en memoria y la generación suponen un único proceso del servidor. Con SQLite ya es así: en Railway, una réplica.
- **Diagnóstico:** solo lleva direcciones del admin, y el log del servidor ya no incluye el símbolo de los prevuelos.

## Revisión de Codex, ronda 2 (2026-12-15)

2 bloqueantes nuevos y varios arreglos de la ronda 1 cerrados a medias. Tests en `test/review-r2.test.ts`; cada uno se comprobó quitando su arreglo y viéndolo fallar.
- **La generación se toma al autorizar, no al enviar.** La captura quien autoriza el trabajo (`execute`, `resume`, el alta de una orden, cada disparo del programador, las rutas) y la pasa hasta el envío: `gen` es obligatorio en `send` y `sendBundle`. Desactivar y reactivar una cuenta mientras se arma una compra o una creación ya no deja salir nada.
- **Programados:** el programador fotografía cada lanzamiento vencido (hora, huella, generación) antes de cualquier espera, y lo dispara por orden de hora. Uno en pausa solo sale si el operador lo confirma. Reanudar uno vencido con otro lanzamiento en curso responde 429 y lo deja en pausa. La comprobación previa recibe una guarda que se mira justo antes de guardar su resultado.
- **Ids de lanzamiento, orden y tarea, exclusivos entre sí** (también dentro de una cuenta): la lista de pausas, su botón y su acuse pueden seguir yendo por id. Una migración reserva además los ids de tareas ya borradas que dejaron órdenes hijas. Consultar el vanity de un id libre ya no lo reserva.
- **Otros:**
  - El alta de una automatización reserva, valida e inserta en una sola transacción: un 400 no gasta el id.
  - La cola de la tabla de direcciones es del proceso, no de cada cadena, para que un cambio de RPC no cree una segunda.
  - El vanity no liga un mint si la búsqueda se canceló o la cuenta cambió mientras se miraba la cadena.
  - Cambiar la contraseña comprueba la generación del principio.
  - Una tx que no llegó a salir porque la cuenta se desactivó (sin Jito) queda EXPIRED con su motivo, en vez de «pendiente».
  - Un envío pendiente dice ya la causa real (timeout, corte…).
  - El diagnóstico ya no exporta el log técnico, que es de todas las cuentas.
  - El bundle fija la priority fee junto con la propina.
- **Sin test automático:** la cola única de la tabla de direcciones y la priority fee del bundle. Los dos son arreglos de una línea, revisados a mano.

## Cierre de la ronda 3 (2026-12-15, Codex en su worktree, revisado por Claude)

Codex dio la ronda 3 sin visto bueno: quedaban 2 bloqueantes y 1 menor. Los cerró él en `fbdcd68`, `0c1a3af`, `d1edbb8` y `4c3e870`, con los tests en `test/review-r3.test.ts` y `test/backups.test.ts`. Cada test falla si se quita su arreglo.
- **Ids de las vistas previas:** operación, reclamo y rent entran en el registro (`client_id`) y son exclusivos con lanzamiento, orden y tarea. Una migración reserva los que ya existían. Si en la lista de pausas un id corresponde a más de un tipo (choques de antes de la migración), reanudar o acusar responde 409 `AMBIGUOUS_PAUSE` sin tocar nada, y el diálogo muestra el error.
- **Tabla de direcciones y migración de prueba:** `ensure`, `deactivate`, `close` y `/dev/migrate` toman la generación al entrar. En `chain/types.ts` ya no tiene valor por defecto.
- **Snipes preparados:** `presign` fija la priority fee y la propina antes de esperar el blockhash.
- **Copias sin sesiones:** las copias automáticas se guardan sin `app_session`. Una copia se restaura fuera de línea con `pnpm --filter server exec tsx scripts/restore-backup.ts <copia> <directorio-nuevo>`, que escribe en un directorio nuevo y deja la base sin ninguna sesión.

Checks en Claude: `pnpm typecheck` y `pnpm lint` limpios; `pnpm test` 441 pasan y 9 omitidos. Una de las mutaciones se repitió por separado y confirmó el resultado.

## Bloque 4: panel de administrador (2026-12-15)

- **API** (`routes/admin.ts`, `admin.ts`, `auth.ts`), todo con `requireAdmin` (403 para el resto):
  - `GET /admin/users`: cuentas con rol, estado, alta, último acceso, sesiones abiertas y recuentos (wallets activas, lanzamientos, órdenes, automatizaciones y lo que tiene en marcha). Sin direcciones, saldos ni claves.
  - `POST /admin/users` `{username, role}`: el servidor genera una contraseña temporal (20 caracteres, 120 bits) y la devuelve una sola vez en `password` (el log la redacta; la API ya responde con `no-store`). La cuenta tiene que cambiarla al entrar.
  - `POST /admin/users/:id/reset-password`: temporal nueva, `password_reset_by_admin`, cierra todas sus sesiones y limpia su retardo de login. No sobre la propia cuenta (esa se cambia en Mi cuenta con la actual).
  - `POST /admin/users/:id/disable|enable`: siempre por `ctx.setUserDisabled` (pausa motores y corta lo que esperaba). Reactivar limpia el retardo de login de la cuenta y no reanuda nada.
  - `POST /admin/users/:id/role`: no el propio rol y nunca sin un admin activo (en transacción). El rol se lee en cada petición.
  - `GET /admin/system`: carga (lanzamientos en curso y programados, órdenes, automatizaciones, vanity, indexers del Live, sesiones) y límites por cuenta. `GET /admin/audit?limit=`: registro del sistema con el nombre de quien lo hizo.
- **Web:** `/admin` (Sistema › Administración, solo visible para el admin; también en Ctrl+K): carga del servidor, tabla de cuentas con sus acciones y confirmación, diálogo de alta y aviso de la temporal (solo en el estado del componente; se olvida al cerrarlo) y registro con filtros. Los ajustes globales siguen en Ajustes. A 1280 × 720 la tabla cabe sin scroll horizontal (por debajo de 90rem los botones van solo con icono).
- **Tests:** `test/admin.test.ts` (8) y 4 casos de cobertura en `isolation.test.ts`; 10 mutaciones de las guardas, todas fallan sin su arreglo. E2E-25 (`e2e/06-admin.spec.ts`): alta, entrar con la temporal, aislamiento, desactivar, restablecer con aviso; dos pestañas (un borrador nuevo sin guardar no se crea en la otra cuenta: comprobado quitando la cabecera `x-nox-user`, el test falla); montos del Live por cuenta en el mismo navegador. `/admin` entra en el axe de E2E-24.
- Checks: typecheck, lint y `check:owner` limpios; `pnpm test` 453 pasan y 9 omitidos; `pnpm test:e2e` 16/16 en una pasada; capturas a 1920 × 1080 y 1280 × 720 en el navegador de Orca, consola y red limpias.

## Revisión de Codex del bloque 4, ronda 1 (2026-12-15)

Sin visto bueno: la autorización del admin se tomaba al llegar la petición y valía para todo lo que venía después.

- **B1 · permiso caducado.** El preHandler de `/admin/*` vuelve a mirar en la base, tras leer el cuerpo, que la sesión sigue abierta y su cuenta sigue siendo admin activo (`auth.assertAdminSession`); alta y restablecer lo vuelven a mirar dentro de su transacción, tras el hash (`still`). Lo mismo en las rutas globales de Ajustes, `/settings/ipfs/test`, `/diagnostics` y las de la tabla de direcciones. Si falla: 403 `NOT_ADMIN` y nada cambia.
- **I1 · registro fuera de la transacción.** El `audit_log` va dentro de la misma transacción que el cambio (alta, alta inicial, restablecer, desactivar y reactivar, rol y cambio de la propia contraseña): si no se puede registrar, no cambia nada.
- **I2 · la tabla de direcciones tras perder el rol.** `ensure`, `deactivate` y `close` llevan una guarda de admin (`isActiveAdmin`) hasta el sender, que la mira antes de registrar el envío, en cada intento y en los reenvíos (sin tocar la generación de la cuenta, que sigue siendo suya). También el mock.
- **M1 · la temporal reaparecía** al quitar y devolver el rol: el panel es un componente aparte (`AdminPanel`, con `key` de la cuenta) que se desmonta al perder el rol y se lleva su estado.
- **M2 · E2E de dos pestañas.** Con el reloj de Playwright parado, se escribe y el autoguardado queda pendiente; después se cambia de cuenta en el mismo navegador (por la API del contexto: el reloj es de todo el contexto y otra pestaña no terminaría su login; entrando como la otra cuenta sin cerrar antes la sesión, porque en ese hueco las peticiones reciben 401 y la recarga va por el login). La pestaña recibe un 409 `SESSION_CHANGED` (a veces en el autoguardado, a veces en otra petición que sale antes: las dos valen), ningún PUT del borrador sale bien, se recarga como la otra cuenta, que lee sus borradores con 200, y lo escrito no está en ninguna de las dos. Quitando la comprobación `x-nox-user` del servidor, el test falla.
- **Tests:** `test/review-b4.test.ts` (9 casos: hash detenido con `gate` mientras se quita el rol o se cierra la sesión, cuerpo que llega en dos trozos, `audit_log` renombrado, ALT por las tres rutas con el sender real y la guarda en el sender real y en el mock). Matriz de 12 mutaciones: todas fallan sin su arreglo.
- **Restos de los bloques 2 y 3,** en el mismo archivo: reanudar una orden en pausa y enviar o quemar tokens, desactivando y reactivando la cuenta mientras se arma la transacción: no sale nada (3 casos; dos mutaciones que toman la generación al enviar en vez de al autorizar los hacen fallar). Los casos de Shyft (`?api_key=`) en `settings.test.ts`.

## Revisión de Codex del bloque 4, ronda 2 (2026-12-15)

Sin bloqueantes; dos importantes y un menor, arreglados:
- **Microtarea entre el preHandler y el handler.** El preHandler asíncrono deja una microtarea en la que otra petición puede quitarle el rol al admin. Desactivar, reactivar y cambiar el rol vuelven a llamar a `assertAdminSession` justo antes del cambio, sin esperas entre los dos. Test: tras la comprobación del preHandler, otro admin le quita el rol; la acción da 403 y no cambia nada (3 casos).
- **Vista de ajustes con la foto del rol.** `GET` y `PUT /settings` deciden si devuelven lo global mirando en la base que la sesión sigue siendo de un admin activo (`adminSessionAlive`). Test: PUT de solo preferencias con el cuerpo en dos trozos y el rol quitado en medio; la respuesta no lleva URL del RPC ni indicadores de claves.
- **E2E:** el `fetch` envuelto guarda el cuerpo del 409 antes de devolver la respuesta.
- Mutaciones: quitar cada una de las tres comprobaciones y la de la vista de ajustes hace fallar su test. E2E completo: 14/16 en la pasada completa (el de dos pestañas cayó por el hueco 401 descrito arriba y arrastró al siguiente); arreglado, 01 + 06 tres veces seguidas en verde, y sin la comprobación `x-nox-user` falla.
- **Comprobación en el navegador con una cuenta nueva** (perfil `test`, datos temporales): Dashboard y Wallets vacíos, sin «Administración» en la barra, y Revisar con la lista de lo que falta; a 1920 × 1080 y 1280 × 720 sin scroll de página en Dashboard y Wallets; consola sin errores.

## Revisión de Codex del bloque 4, ronda 3 (2026-12-15)

Visto bueno sin hallazgos nuevos: los tres manejadores revalidan sin esperas antes de escribir, Ajustes comprueba la sesión vigente para la vista global y el E2E guarda el 409 antes de la recarga. Bloque 4 cerrado.

## Riesgos aceptados
- El servidor puede descifrar todas las claves (custodio). Quien controle Railway o `NOX_MASTER_KEY` controla los fondos. Nicol debe tener 2FA en Railway.
- Ver la private key sin reconfirmar: quien robe una sesión abierta puede llevarse las claves de ese usuario.
- Producto de prueba con fondos reales de terceros: conviene que los usuarios usen poco SOL.
