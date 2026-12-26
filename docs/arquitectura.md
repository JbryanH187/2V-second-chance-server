# Arquitectura del servidor

[← Volver al README](../README.md) · Decisiones y números: [ADR](../ADR.md) · Planes de consulta: [performance.md](performance.md)

## Piezas

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
flowchart TB
  tel["Teléfono<br/>PWA del cliente"] -->|"/api y /media"| web["nginx<br/>imagen del cliente"]
  web --> api["API Express<br/>con barrido cada 15 s"]
  api -->|"TypeORM"| pg[("PostgreSQL 16")]
  pg -.->|"outbox_events"| ev["events<br/>relay y worker"]
  ev <-.->|"perfil events"| mq{{"RabbitMQ"}}
  classDef lit fill:#ff7a30,stroke:#ff7a30,color:#16100c,font-weight:bold
  class api lit
```

| Pieza | Qué hace | Dónde vive |
|---|---|---|
| **API** | Express 5 con TypeScript. Autenticación con JWT (8 horas, `exp` obligatorio), validación con Zod, límites de peticiones con `express-rate-limit` | `api/src/` |
| **PostgreSQL 16** | Fuente de verdad. El esquema cambia solo por migraciones (`synchronize` está apagado) | `api/src/db/migrations/` |
| **Barrido** | Dentro de la API: cada `RESERVATION_SWEEP_MS` (15 s) libera lo que pasó de `hold_until` | `api/src/events/expiry.ts` |
| **events** | Proceso aparte: relay del outbox hacia RabbitMQ y worker de vencimientos. Es opcional (`--profile events`) | `api/src/events/` |
| **RabbitMQ** | Solo transporta `item.reserved` y lo devuelve al vencer su TTL | `api/src/events/topology.ts` |
| **Web** | La imagen del cliente: nginx con la PWA y el proxy de `/api` y `/media` | repositorio del cliente |

La API no depende del broker. Si RabbitMQ se cae, las reservas siguen venciendo por el barrido; el relay reintenta con espera creciente.

## Reservar: un `UPDATE` es el candado

Reservar es **una sola sentencia** (`reserveItem` en `api/src/items/repository.ts`):

```sql
UPDATE items SET status = 'reserved', reserved_by = $2, reserved_at = now(), version = version + 1
 WHERE id = $1 AND status = 'published' AND seller_id <> $2
RETURNING ...
```

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
sequenceDiagram
  participant A as Ana
  participant B as Beto
  participant API
  participant PG as Postgres
  A->>API: apartar
  B->>API: apartar
  API->>PG: UPDATE si<br/>está publicado
  API->>PG: UPDATE si<br/>está publicado
  Note over PG: una fila, un candado
  PG-->>API: 1 fila
  API-->>A: 200 y chat
  Note over PG: ya no es publicado
  PG-->>API: 0 filas
  API-->>B: 409
```

Con `READ COMMITTED` (el nivel por defecto de PostgreSQL), dos `UPDATE` sobre la misma fila se serializan: el segundo espera el candado y, cuando el primero confirma, **vuelve a evaluar el `WHERE`** contra la fila ya confirmada. Ya no es `published`, así que toca 0 filas y la API responde `409`. El dueño recibe `403 cannot_reserve_own_item`. El evento `item.reserved`, la conversación y el cambio de estado salen en la misma transacción.

**Qué más usa este criterio**

- *Cancelar y vender* bloquean la fila (`FOR UPDATE`) con el actor en el `WHERE` y cambian el estado en la misma transacción.
- *Editar* usa bloqueo optimista: `PATCH` exige `If-Match: <version>`. Si no coincide, `409 version_conflict`; sin cabecera, `428`.
- *Crear y editar* aceptan `Idempotency-Key`: la cola sin conexión del cliente reintenta con la misma llave y el servidor repite la respuesta guardada. El mismo cuerpo repite; otro cuerpo da `422`.
- *Vencer una reserva* hace `UPDATE … WHERE reserved_by = comprador AND reserved_at ≈ instante del evento AND hold_until <= now()`. Si se canceló, se vendió o se volvió a apartar, toca 0 filas.

## La vida de un artículo

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
flowchart TB
  b(["borrador"]) -->|"publicar"| p(["publicado"])
  p -->|"apartar"| a(["apartado"])
  a -->|"vender"| v(["vendido"])
  a -->|"cancela o vence"| p
  p -->|"pausar"| z(["pausado"])
  z -->|"publicar"| p
  p -.->|"admin pausa"| za(["pausado<br/>por admin"])
  za -.->|"solo admin"| p
  b ~~~ z
  v ~~~ za
  classDef lit fill:#ff7a30,stroke:#ff7a30,color:#16100c,font-weight:bold
  class a lit
```

| Transición | Quién | Respuesta si no se puede |
|---|---|---|
| borrador o pausado → publicado | el dueño (`POST /api/items/:id/publish`) | `409 invalid_transition` |
| publicado → pausado | el dueño o un admin (`/pause`) | `409 invalid_transition` |
| pausado por admin → publicado | solo un admin | al dueño: `403 paused_by_admin` |
| publicado → apartado | cualquiera que no sea el dueño | `409 not_available`, `403 cannot_reserve_own_item` |
| apartado → publicado | el comprador, el dueño o un admin (`/cancel-reservation`), o el vencimiento | `409` si ya no hay reserva |
| apartado → vendido | solo el dueño (`/sell`) | `403` / `409` |

Borrar solo se puede en borrador, publicado o pausado. Un artículo apartado o vendido no se borra.

## Apartar, platicar, quedar y soltar

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
sequenceDiagram
  participant C as Comprador
  participant API
  participant PG as Postgres
  participant EV as events
  C->>API: apartar
  API->>PG: artículo, chat<br/>y outbox
  API-->>C: 200, 15 minutos
  C->>API: mensajes y cita<br/>(se lee cada 4 s)
  API->>PG: cita aceptada:<br/>hold_until + 2 h
  EV->>PG: lee el outbox
  Note over PG,EV: con RabbitMQ, el aviso<br/>llega al vencer el TTL
  EV->>PG: UPDATE guardado:<br/>vuelve a publicado
  Note over API,PG: sin events, lo hace<br/>el barrido de la API
```

1. **Apartar** abre una conversación entre comprador y vendedor (una abierta por artículo, garantizado por un índice único parcial).
2. **Platicar.** El chat es *polling* (el cliente lee cada 4 s): para dos personas, un WebSocket no se justifica. Los mensajes llevan `Idempotency-Key`.
3. **Quedar.** Cualquiera propone lugar y hora (hasta 7 días); la otra persona acepta. Al aceptar, `hold_until` pasa a **la cita más 2 horas** y se escribe `item.meeting_accepted`.
4. **Soltar.** Sin cita, el apartado dura `RESERVATION_TTL_MS` (15 min). Al vencer, cancelar o vender, la conversación se cierra en la misma transacción (`409 conversation_closed` si alguien sigue escribiendo).

**Orden de bloqueos.** Reservar, cancelar, vender, vencer y aceptar una cita bloquean **primero el artículo y después la conversación**; escribir y proponer bloquean solo la conversación. El mismo orden en todos evita ciclos de espera.

## Outbox, RabbitMQ y el barrido

Cada cambio importante escribe una fila en `outbox_events` **dentro de la misma transacción**: nunca hay un evento sin cambio ni un cambio sin evento (adiós al *dual-write*). Con el perfil `events`:

```text
relevo.events (topic) --item.reserved--> reservations.delay.<ttl>   (sin consumidores)
                                            | vence el TTL del mensaje y se redirige con la llave "expire"
                                            v
relevo.expiry (direct) --expire--> reservations.expire --(5 fallos)--> reservations.expire.dlq
```

- **Relay:** lee `outbox_events` con `FOR UPDATE SKIP LOCKED` (varios relays no se pisan), publica con confirmación y marca como publicado en la misma transacción. Entrega *at-least-once*: los consumidores son idempotentes.
- **TTL en el nombre de la cola:** RabbitMQ no deja redeclarar una cola con otros argumentos; por eso cambiar `RESERVATION_TTL_MS` crea otra cola (`reservations.delay.<ttl>`) en vez de reventar.
- **Fallos:** espera exponencial, reenvío con `x-attempts` y, tras 5 intentos, la DLQ. Nadie reprocesa la DLQ, pero ya no deja nada colgado: el barrido de la API vuelve a publicar todo lo que pasó de `hold_until`, con o sin RabbitMQ.
- **Honestidad:** a esta escala bastaría un `UPDATE` periódico. El broker se justifica por el patrón y porque el núcleo no depende de él.

## Búsqueda

`GET /api/items` es público. Hace 6 consultas por petición (página, total y 4 facetas), con paginación por cursor (sin `OFFSET`). El texto pasa por tres pasos, y cada uno corre solo si el anterior no encontró nada:

1. **Literal**, con apodos (`ps5`) y palabras de categoría (`consola`).
2. **Corrección** contra los nombres que sí están a la venta, por letras y por cómo suena en español, con un mínimo de 60 %. Los números nunca se corrigen.
3. **Trigramas** (`pg_trgm`, operador `<%`).

El detalle de los índices y de los planes está en el [ADR](../ADR.md#2-índices-y-por-qué) y en [performance.md](performance.md).

## Límites de peticiones

Cinco límites con `express-rate-limit`, con el máximo configurable y la ventana fija: entrar (solo intentos **fallidos**, por IP), subir foto, mandar mensaje, proponer cita y crear anuncio (estos cuatro, por usuario y **después** de verificar el token). Pasado el tope responde `429 {"error":"too_many_requests"}` con `Retry-After`. La IP real solo se lee de `X-Forwarded-For` si `TRUST_PROXY` dice cuántos *proxies* propios hay. Más en el [ADR](../ADR.md#límites-de-peticiones).

## Qué no hace (todavía)

Lo que se midió y lo que no, en el [ADR](../ADR.md#límites-conocidos-y-lo-que-no-se-verificó). Lo importante: con millones de anuncios el total y las facetas serían lo primero que se rompe, y un motor de búsqueda aparte sería el siguiente paso; el outbox ya está listo para alimentarlo.
