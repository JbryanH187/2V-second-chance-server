# ADR: decisiones de 2V · Second Chance

Marketplace C2C de artículos reacondicionados. Primero las cuatro decisiones que más pesan (concurrencia, índices, escala y qué se corrigió); después, lo demás en breve. Cada número sale de [`docs/performance.md`](docs/performance.md), del código o de una corrida propia. Cómo correrlo: [`README.md`](README.md).

## 1. Concurrencia: el `UPDATE` condicional es el candado

**Decisión.** Reservar es una sola sentencia (`api/src/items/repository.ts`, `reserveItem`). La arma el QueryBuilder de TypeORM y equivale a:

```sql
UPDATE items SET status = 'reserved', reserved_by = $2, reserved_at = now(), version = version + 1
 WHERE id = $1 AND status = 'published' AND seller_id <> $2
RETURNING ...
```

Con `READ COMMITTED` (el nivel por defecto de PostgreSQL, que el código no cambia), dos `UPDATE` sobre la misma fila se serializan: el segundo espera el candado de fila y, cuando el primero confirma, **vuelve a evaluar el `WHERE` contra la fila ya confirmada**. Ya no es `published`, así que toca 0 filas y la API responde `409`. No hay lectura previa ni candado en memoria. El dueño recibe `403`; el `item.reserved` se escribe en la misma transacción.

**Por qué no las otras.** `SELECT` y luego `UPDATE` es el TOCTOU (dos peticiones leen `published`, las dos escriben). `SELECT … FOR UPDATE` es correcto, pero cuesta un viaje más y mantiene el candado mientras corre código de la aplicación. Un mutex en memoria no sirve con dos contenedores. Redis parte la verdad en dos motores y pierde la atomicidad con el resto del anuncio; con stock = 1 la contención es de **una fila**, y PostgreSQL la resuelve.

**Evidencia.**
- `api/test/reservations.test.ts`: 10 compradores en paralelo contra PostgreSQL real, 5 rondas seguidas; exactamente uno gana y 9 reciben `409`.
- Una verificación independiente: 30 reservas en paralelo, un único ganador en 10 de 10 rondas; una tormenta de 480 operaciones mezcladas no violó ningún `CHECK`. Sus 3 tests de regresión quedaron en la suite.
- **Prueba de mutación:** si se introduce una lectura previa a la escritura, el test de carrera falla. El test sí detecta el TOCTOU.

**El mismo criterio en el resto.**
- *Cancelar y vender* bloquean la fila (`findOne` con `pessimistic_write`, es decir `FOR UPDATE`, con el estado y el actor en el `WHERE`) y la cambian en la misma transacción: el `UPDATE` borra `reserved_by` y el evento necesita saber quién era el comprador. Cancelar algo visible que ya no está apartado es `409` para cualquiera: no queda una reserva que autorizar.
- *Editar* usa bloqueo optimista: `PATCH` exige `If-Match: <version>` y el `UPDATE` lleva `WHERE version = $2`. Si no coincide, `409 version_conflict` (sin cabecera, `428`).
- *Crear y editar* aceptan `Idempotency-Key` (la cola sin conexión reintenta). La llave se reclama con `INSERT … ON CONFLICT DO NOTHING` en la misma transacción; el mismo cuerpo repite la respuesta guardada y otro cuerpo da `422`.
- *Vencer una reserva* (worker) hace `UPDATE … WHERE reserved_by = comprador AND reserved_at ≈ instante del evento`: si se canceló, vendió o volvió a apartar, toca 0 filas.

## ORM: qué hace TypeORM y qué queda en SQL

**Regla.** El ORM es un requisito del proyecto: repositorio o QueryBuilder por defecto. Se escribe SQL solo si TypeORM no puede expresar la consulta o si se perdería una garantía medida.

**Con TypeORM:** crear, editar, borrar, publicar y pausar; reservar, cancelar, vender y vencer; detalle y apartados con su vendedor (relación `seller`, un solo `JOIN`); mis anuncios; login; idempotencia; outbox y relay (`FOR UPDATE SKIP LOCKED`); marcas; y las semillas (el *upsert* de usuarios apunta al índice `lower(username)` con `orUpdate` y `disableEscaping()`).

**En SQL, y por qué:**

| Dónde | Qué | Por qué no el ORM |
|---|---|---|
| `search/query.ts` (lo ejecuta `search/repository.ts`) | Página, total y facetas del catálogo | Usa `websearch_to_tsquery`, `<%` de `pg_trgm`, `ts_rank_cd` y comparación de tuplas, que el QueryBuilder no modela: quedaría SQL en cadenas dentro del builder. La forma exacta decide el plan (`=` frente a `= ANY`, CTE `MATERIALIZED`; medido en §2). Las tres consultas comparten un solo `conditions()` y así no se contradicen |
| `db/migrations/` | Esquema | Índices parciales, GIN y de expresión, columna `tsvector` generada y `CHECK`. `synchronize` está apagado: el esquema cambia solo por migraciones revisables |
| `app.ts` | `SELECT 1` de salud | Solo prueba la conexión: no hay nada que mapear |
| `search/explain.ts` | `EXPLAIN`, `ANALYZE` y carga sintética | Herramienta de diagnóstico, no acceso a datos de la aplicación |

**Fragmentos de SQL dentro del QueryBuilder**, porque no tiene operador para eso: el cursor de «mis anuncios» (`(created_at, id) < (…)` y `to_char` con microsegundos, que un `Date` de JS truncaría) y las dos condiciones de tiempo del vencimiento (`interval` contra `now()` de la base).

**Por qué QueryBuilder y no `save()`.** `save()` lee y después escribe: en una reserva eso es el TOCTOU que §1 evita. El `UPDATE … WHERE … RETURNING` del QueryBuilder conserva la condición dentro de la sentencia. Por lo mismo, `version` se incrementa de forma explícita.

**Cómo se mantiene.** `api/test/orm-usage.test.ts` falla si un archivo nuevo llama a `.query()` sin estar en la lista de excepciones con su razón.

## 2. Índices y por qué

Esquema en `api/src/db/migrations/`. Los parciales llevan `WHERE status = 'published'`, porque el catálogo público solo ve publicados.

| Índice | Atiende |
|---|---|
| `items_published_feed_idx (published_at DESC, id DESC)` parcial | Catálogo reciente con cursor: se detiene tras 25 filas (4 *buffers* con 50,000 filas) |
| `items_published_category_price_idx (category, price_cents, id)` parcial | Categoría + orden/rango de precio, y los conteos de facetas |
| `items_published_clothing_idx (size, fit, sleeve, occasion, price_cents, id)` parcial en ropa | Filtros de ropa combinados (talla, corte, manga, ocasión) |
| `items_published_clothing_color_idx (color_family, price_cents, id)` parcial en ropa | Familia de color |
| `items_search_vector_gin` sobre `search_vector` (`tsvector` generado, `spanish` + `f_unaccent`) | Texto: título y marca/modelo pesan `A`; color y material `B`; descripción `C`. No distingue acentos |
| `items_trgm_gin` (`gin_trgm_ops` sobre `f_unaccent(lower(título ‖ marca ‖ modelo))`) | Respaldo con errores de tipeo (`samsumg` encuentra Samsung), con `<%` |
| `items_seller_created_idx (seller_id, created_at DESC)` | `GET /api/me/items` con cursor |
| `outbox_events_unpublished_idx (id)` parcial en `published_at IS NULL` | El relay solo recorre lo pendiente |
| `users_username_lower_uq (lower(username))` · PK `(user_id, key)` en `idempotency_keys` | Login sin distinguir mayúsculas y *upsert* de usuarios · reclamar la llave de idempotencia |

**Entender lo que se escribe** (`api/src/search/understanding.ts`). Cada paso corre solo si el anterior no encontró nada: (1) literal, con apodos (`ps5`) y palabras de categoría (`consola`); (2) corrección contra los nombres que están a la venta, por letras que coinciden y por cómo suena en español, con un mínimo de 60 %; (3) trigramas. Todas las palabras se corrigen dentro de **un mismo** nombre, así que la sugerencia siempre existe, y los números nunca se corrigen: un iPhone 13 no es un 14 mal escrito. Los nombres distintos se leen solo cuando hace falta y quedan 1 minuto en memoria: crecen con los modelos, no con los anuncios. El cursor guarda lo entendido para no mezclar resultados entre páginas.

`unaccent()` es solo `STABLE`; se envuelve en `f_unaccent` (`IMMUTABLE`) para poder usarla en la columna generada y en los índices.

**Hallazgos de los planes** (detalle en [`docs/performance.md`](docs/performance.md)):
- `col = $1` con un valor y `= ANY($1)` con varios. `category = ANY('{phones}')` no usaba el índice ordenado: 11.5 ms y 2,972 *buffers*; con `=`, 0.1 ms y 28.
- La búsqueda de texto va en un CTE `MATERIALIZED`. Sin él, una palabra rara leía 100,848 *buffers* (31.6 ms) recorriendo el feed; con él, 115 *buffers* (0.6 ms).
- Paginación por cursor sobre las llaves de orden (nada de `OFFSET`) y 6 consultas por petición (página, total y 4 facetas), sin N+1. Las facetas son 4 `GROUP BY` y no `GROUPING SETS`, porque cada faceta ignora su propio filtro.

**No indexado a propósito:** `city`, `brand`, `condition` y `reserved_by` (con 1,000 filas no se nota). El primero que dolería es `reserved_by` (`/api/me/reservations`): un índice parcial `WHERE status = 'reserved'`. Tampoco hay uno para **ordenar por precio sin elegir una sola categoría**: ahí se leen y ordenan todas las coincidencias en cada página; se resolvería con `(price_cents, id)` parcial en publicados. `tech_features` se filtra sobre las filas de ropa, sin índice GIN propio.

## 3. Qué cambiaría con 10 M de anuncios

Lo que **ya** escala: cursor (`keyset`), índices parciales (el costo de **la página** del feed no depende del tamaño: 4 *buffers* con 50,000 filas; el total y las facetas de la misma petición sí crecen, punto 1) y el `UPDATE` de una fila. Lo que se rompe, en este orden:

1. **Facetas y total.** Los 4 `GROUP BY` y el `count(*)` leen todas las filas que coinciden: ya son 4.9 ms para ~5,500 filas de una categoría. Crecen en línea recta con las coincidencias; con millones, son segundos (extrapolación, no medida).
2. **Palabras comunes.** El CTE materializa todas las coincidencias antes de ordenar: 11 ms con 4,168 (texto) y 52 ms con error de tipeo. Con 10 M, esa palabra tiene cientos de miles.
3. **El relay por *polling*** (cada 500 ms) y la tabla `outbox_events`, que hoy nunca se purga.

- **Motor de búsqueda.** Lo habitual es ubicar PostgreSQL hasta ~500 K–1 M anuncios y Meilisearch/Typesense de 1 M a 10 M; con 10 M ya conviene OpenSearch. El cambio se justifica por facetas con conteo, autocompletado < 20 ms o competencia con las escrituras. PostgreSQL sigue siendo la fuente de verdad.
- **Sincronización.** El outbox **ya existe**: el indexador lo consume y usa `version` para ser idempotente. Para quitar el *polling*, **CDC con Debezium** (WAL → Kafka). Nunca `commit()` y luego `engine.remove()`: es el *dual-write*, y un fallo en medio deja vendidos en el buscador.
- **Facetas.** Conteos aproximados o cacheados (Redis con *jitter* contra estampidas) o una tabla de conteos; en el motor de búsqueda son agregaciones nativas.
- **Lecturas.** Réplicas para el catálogo y PgBouncer delante (el *pool* de `pg` es de 10 por defecto). Las reservas siguen en el primario.
- **Tablas.** Archivar vendidos y viejos, y purgar `outbox_events` e `idempotency_keys`. Partir por `status` no sirve: cada cambio de estado mueve la fila entre particiones (`DELETE` + `INSERT`); es mejor por fecha.
- **Imágenes.** Hoy van en el repo y las sirve la API. A 10 M: almacenamiento de objetos + CDN con AVIF/WebP.

## 4. Qué corregí de la IA

Se trabajó con IA bajo un criterio: **no se confía en lo que dice que hizo; se verifica**. Cada tarea cerró con corridas propias, y las de riesgo alto (autenticación y concurrencia) pasaron por un **verificador independiente** y por pruebas de mutación (se rompe el código a propósito para comprobar que el test falla).

| Qué salió mal | Cómo se detectó | Corrección |
|---|---|---|
| **JWT:** el secreto público de desarrollo se aceptaba sin aviso con `NODE_ENV=production`; un token sin `exp` valía para siempre; `passwordHash` se leía por defecto; faltaban `CHECK` (`version ≥ 1`, publicado ⇒ `published_at`, reservado ⇒ `reserved_at`); bcrypt ignora más de 72 bytes | Verificador independiente | Advertencia al arrancar, `exp` obligatorio, `select:false`, los `CHECK`, tope de 72 bytes y tests de regresión, antes del commit |
| **Relay:** `ORDER BY id` resolvía contra el alias de texto (`"10"` antes que `"9"`) | Tests del relay | `ORDER BY outbox_events.id` |
| **Expiración:** `reserved_at` tiene microsegundos y el evento milisegundos, así que la igualdad nunca coincidía | Tests del worker | Comparación con ±1 ms |
| **Planes:** `= ANY` con un valor rompía el orden por índice; una palabra rara leía 100,848 *buffers* | `EXPLAIN (ANALYZE, BUFFERS)` | `=` para un valor; CTE `MATERIALIZED` |
| **Fixtures:** la migración de ropa exigió ocasión, manga y familia de color y rompió los de `schema.test.ts` | Corrida de la suite | Se actualizaron los fixtures |
| **Tests en paralelo** sobre `relevo_test` se pisan entre sí; un fallo único en la API no se reprodujo | Varias corridas seguidas | Una sola corrida a la vez; 8 corridas limpias. La causa sigue siendo una hipótesis |
| **Test que se omitía en silencio:** el e2e de RabbitMQ salió "verde" con el broker caído | Corrida propia | Se levantó el broker: 4/4. El test avisa que se omite, pero **un omitido no es un verde** |
| **Test de carrera intermitente:** cancelar contra vender fallaba en 5 de 6 corridas. Si ganaba vender, se borraba `reserved_by` y el comprador legítimo recibía `403`. El ADR anterior lo tenía como "aviso abierto" | Auditoría con dos jueces ciegos y repetición de la suite | `409` cuando ya no hay reserva; 10 de 10 corridas sin tocar la aserción de la carrera |
| **TypeORM registrado pero sin usar:** todo el acceso era SQL a mano | La misma auditoría | Sección "ORM" de este documento y un test que lo vigila |
| **Filtro "Tecnología"** visible en la web e ignorado por la API; `500` con `%00` o un cursor con fecha imposible | La misma auditoría | Filtro real en la API, `400 validation_error` y tests |
| **Puerto 8080** ocupado en la máquina de desarrollo | Al levantar la web | `WEB_PORT`, por defecto 8090 |
| **`docker compose up` no sembraba datos:** migraba, pero dejaba la base sin usuarios ni artículos | Revisión del clon limpio | `api/src/seed/seed-on-start.ts` y test propio |

Las pruebas de mutación confirmaron que los tests detectan quitar `SKIP LOCKED` y quitar la condición de comprador/hora del vencimiento.

## Límites de peticiones

**Decisión.** `express-rate-limit` (mantenido, con `Retry-After` y cabeceras estándar) en lugar de un limitador a mano. Cinco límites, con el máximo configurable por variable y la ventana fija (tabla en el [README](README.md#variables-de-entorno)):

| Qué | Clave | Por defecto |
|---|---|---|
| Entrar (`POST /api/auth/login`) | IP, solo intentos **fallidos** | 30 por 15 min |
| Subir foto | usuario | 40 por hora |
| Mensaje de chat | usuario | 60 por minuto |
| Proponer lugar y hora | usuario | 20 por 10 min |
| Crear anuncio | usuario | 60 por hora |

Pasado el tope: `429 {"error":"too_many_requests"}` y `Retry-After`. Son generosos a propósito: varias personas prueban la demo detrás de una IP (por eso un login exitoso no cuenta).

**Almacén en memoria.** Hay un solo proceso de API, así que el almacén por defecto es el correcto: no hace falta que nadie más vea los contadores, y reiniciar la API los pone en cero (inofensivo). Con varias instancias cada una contaría aparte y el tope real sería `N × máximo`; ahí haría falta un almacén compartido (Redis), que hoy sería una pieza más sin razón.

**Por usuario, nunca por IP.** Los límites de subir, mensajes, propuestas y anuncios corren **después** de `requireAuth` y su clave es el `id` del token verificado: quien comparte IP no se estorba, y quien cambia de IP no se libra. Corren antes de leer el cuerpo o tocar la base: un mensaje rechazado no guarda nada ni gasta su `Idempotency-Key`, así que reintentarlo con la misma llave es seguro. Aceptar una propuesta, editar y leer no tienen tope.

**La IP real (`TRUST_PROXY`).** Apagado por defecto: la IP es la del *socket* y `X-Forwarded-For` se ignora, de modo que escribirla a mano no sirve para evadir el límite de entrar. Es un **número** de proxies propios contados desde el socket (el despliegue usa `2`: Caddy y luego nginx), no `true` ni una lista: Express toma la primera dirección que no sea de un salto confiable, y con `true` sería la del principio de la cabecera, la que escribe el cliente. Cada salto debe *añadir* a la cabecera (nginx: `$proxy_add_x_forwarded_for`; Caddy reemplaza la que trae el cliente). Un valor inválido impide arrancar. Se apaga también la validación de la librería sobre `X-Forwarded-For`, que con `TRUST_PROXY` apagado escribiría un error en el registro por cada petición con esa cabecera.

**En la web.** Un `429` no es un rechazo del dato: la pantalla lo dice con palabras (en español, de tú, con el tiempo de `Retry-After`) al entrar, en el chat, al proponer y al vender o subir una foto; el mensaje queda en pantalla y su reintento manda la misma `Idempotency-Key`; y la cola sin conexión lo trata como «reintentar luego» (el anuncio sigue en espera, se reenvía solo al pasar la espera que pidió el servidor, y nunca pasa a «Pendientes con problema»).

**Qué no cubre.** Un atacante con muchas IP, la búsqueda y las lecturas (sin tope), ni un tope compartido entre varias instancias. Para una demo detrás de una clave de acceso es suficiente.

## Decisiones menores

- **Stack.** Express + TypeScript + TypeORM, PostgreSQL y React están en la lista permitida. Se evaluó Flask + SQLAlchemy por la demanda de Python, y se eligió Express. FastAPI, NestJS y Prisma quedaron fuera de las tecnologías permitidas del proyecto. Las entidades usan `EntitySchema`, sin decoradores.
- **Outbox + RabbitMQ, por etapas.** El outbox se escribe en la misma transacción desde el día 1 (evita el *dual-write*). RabbitMQ entra después, **solo** en el perfil `events`, con un caso real: vencer reservas abandonadas (TTL + *dead-letter exchange*), que evita el secuestro de inventario. El consumidor es idempotente porque el relay entrega *at-least-once*. Honestamente, a esta escala bastaría un `UPDATE` periódico; el broker se justifica por el patrón y porque el núcleo no depende de él.
- **PWA primero en línea, no *offline-first*.** Caché de lectura persistida en IndexedDB y cola de crear/editar con `Idempotency-Key`. **Reservar exige red** (con stock = 1 decide el servidor) y, si hay choque, gana el servidor ("Pendientes con problema"). Se descartó RxDB: conflictos con stock = 1 y no cabía en 3 días.
- **Datos semilla.** 1,000 artículos deterministas (semilla fija): 750 de electrónica y hogar y 250 de ropa; 850 publicados, 40 borradores, 40 pausados, 40 reservados y 30 vendidos. Los 40 reservados nacen con el plazo ya vencido: el primer barrido de la API los vuelve a publicar. Se siembran en el primer arranque con la base vacía y nunca se pisan. Sin siluetas: un modelo sin foto guarda `image_path = NULL` y la web muestra su nombre; cada prenda toma primero su foto y de ella el tipo, el color y la manga, y dos prendas publicadas con la misma foto nunca quedan a menos de 24 resultados en el orden reciente.
- **Chat.** Se consulta cada pocos segundos (*polling*): una demo con dos personas no justifica un WebSocket. Reservar, cancelar, vender, vencer y aceptar un encuentro bloquean **primero el artículo y después la conversación** (mismo orden en todos, así no hay ciclos de espera); escribir y proponer bloquean solo la conversación. Al aceptar el encuentro, el apartado se guarda hasta la cita más 2 horas (`hold_until`); sin acuerdo dura el TTL de 15 min.
- **Imágenes.** Fotos de Wikimedia Commons (CC0, dominio público, CC BY y CC BY-SA; se rechazan NC/ND) descargadas al repo, con autor y licencia en [`CREDITS.md`](CREDITS.md). Muestran el modelo, no la unidad vendida.
- **Identidad.** Solo el sistema visual de 2V, descrito en el repositorio del cliente; no se usa ninguna marca ajena.

## Límites conocidos y lo que no se verificó

- **Sin verificar:** instalación de la PWA en iOS y Android; un ciclo real de "nueva versión" del *service worker*; un reinicio del broker con el worker corriendo; el foco del `<dialog>` en un navegador real; el **contraste** (se cuidó por tokens, pero `axe` no lo mide en jsdom).
- **Aviso abierto de la verificación independiente:** `/api/me/items` no expone `reservedByMe`.
- **Moderación:** lo que pausa un administrador solo lo vuelve a publicar un administrador (`paused_by_admin`; al vendedor le responde `403 paused_by_admin`). No hay pantalla de moderación: se hace por la API.
- **DLQ:** si la base no responde durante los 5 intentos de un vencimiento (~15 s), el mensaje va a `reservations.expire.dlq` y nadie lo reprocesa. Ya no deja la reserva colgada: el barrido de la API (`RESERVATION_SWEEP_MS`, 15 s por defecto, `0` lo apaga) vuelve a publicar todo lo que pasó de `hold_until`, con o sin RabbitMQ.
- Los 40 apartados de la semilla no tienen evento de RabbitMQ, pero sí `hold_until` (`reserved_at` + 15 min, lo pone un *trigger*): el barrido los libera.
- La interfaz dice "15 minutos" fijo ([`src/routes/ItemDetail.tsx` del cliente](https://github.com/JbryanH187/2V-second-chance-client/blob/main/src/routes/ItemDetail.tsx)), aunque `RESERVATION_TTL_MS` cambie. **Sin el perfil `events` las reservas sí vencen** (las libera el barrido de la API); lo único que falta sin él son los eventos de RabbitMQ.
- **Límite de peticiones:** solo lo de [Límites de peticiones](#límites-de-peticiones): contadores en memoria de un único proceso y topes pensados para una demo, no para tráfico hostil o distribuido (no frenan un ataque desde muchas IP, ni la búsqueda y las lecturas, que no tienen tope). El secreto JWT por defecto es público (la API lo advierte en producción).
