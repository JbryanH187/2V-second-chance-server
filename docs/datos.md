# Modelo de datos

[← Volver al README](../README.md) · Migraciones: `api/src/db/migrations/` · Entidades: `api/src/db/entities.ts`

Seis tablas (más la de migraciones). Las restricciones, los índices parciales y la columna de búsqueda generada viven en las migraciones, no en el ORM.

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
erDiagram
  users ||--o{ items : "vende"
  items ||--o{ conversations : "tiene"
  conversations ||--o{ messages : "contiene"
  users {
    uuid id PK
    text username
    text role
  }
  items {
    uuid id PK
    uuid seller_id FK
    uuid reserved_by FK
    text status
    timestamptz hold_until
    int version
  }
  conversations {
    uuid id PK
    uuid item_id FK
    uuid buyer_id FK
    timestamptz closed_at
  }
  messages {
    bigint id PK
    text kind
    text meeting_status
  }
```

```mermaid
%%{init: {"theme":"base","fontFamily":"Helvetica, Arial, sans-serif","themeVariables":{"background":"#231913","primaryColor":"#231913","primaryTextColor":"#f0e2d0","primaryBorderColor":"#8a7461","lineColor":"#8a7461","secondaryColor":"#3a2b21","tertiaryColor":"#231913","tertiaryTextColor":"#f0e2d0","textColor":"#8a7461","fontFamily":"Helvetica, Arial, sans-serif","fontSize":"15px","edgeLabelBackground":"#231913","labelBackground":"#231913","noteBkgColor":"#3a2b21","noteTextColor":"#f0e2d0","noteBorderColor":"#8a7461","actorBkg":"#231913","actorTextColor":"#f0e2d0","actorBorder":"#8a7461","actorLineColor":"#8a7461","signalColor":"#8a7461","signalTextColor":"#8a7461","labelBoxBkgColor":"#231913","labelBoxBorderColor":"#8a7461","labelTextColor":"#f0e2d0","loopTextColor":"#8a7461","activationBkgColor":"#3a2b21","activationBorderColor":"#8a7461","stateBkg":"#231913","stateLabelColor":"#f0e2d0","altBackground":"#231913","compositeBackground":"#231913","labelColor":"#f0e2d0","transitionColor":"#8a7461","transitionLabelColor":"#f0e2d0","rowOdd":"#231913","rowEven":"#2c2018","attributeBackgroundColorOdd":"#231913","attributeBackgroundColorEven":"#2c2018"},"flowchart":{"curve":"basis","padding":10},"sequence":{"mirrorActors":false,"wrap":true,"width":96,"actorMargin":18,"boxMargin":6,"messageMargin":26,"noteMargin":8,"diagramMarginX":8}}}%%
erDiagram
  items ||--o{ outbox_events : "escribe"
  users ||--o{ idempotency_keys : "reintenta"
  outbox_events {
    bigint id PK
    uuid aggregate_id
    text event_type
    timestamptz published_at
  }
  idempotency_keys {
    uuid user_id PK
    text key PK
    int response_status
  }
```

## Tablas

| Tabla | Para qué |
|---|---|
| `users` | Personas. `username` es único sin distinguir mayúsculas (índice sobre `lower(username)`). `role` es `admin` o `user` |
| `items` | Anuncios. Un artículo, un renglón: el estado (`draft`, `published`, `paused`, `reserved`, `sold`) y, si está apartado, quién (`reserved_by`), desde cuándo (`reserved_at`) y hasta cuándo (`hold_until`) |
| `conversations` | Una por apartado. A lo más **una abierta por artículo** (índice único parcial). Guarda hasta qué mensaje leyó cada quien |
| `messages` | `kind` es `text` (1 a 500 caracteres) o `meeting` (lugar, hora y estado: `proposed`, `accepted` o `superseded`) |
| `outbox_events` | Un renglón por evento, escrito en la misma transacción que el cambio. `published_at` queda vacío hasta que el relay lo manda |
| `idempotency_keys` | Llave `(user_id, key)` con la huella de la petición y la respuesta guardada, para repetir en vez de duplicar |

## Lo que la base garantiza por sí sola

- `CHECK` de `items`: `version >= 1`, `price_cents > 0`, el precio original nunca es menor que el actual; publicado exige `published_at`, apartado exige `reserved_at`, y `reserved_by` existe **si y solo si** el estado es `reserved`.
- `CHECK` de ropa: talla, corte, color y material son obligatorios en la ropa, y talla y corte deben estar vacíos en todo lo demás; ocasión, manga y familia de color, lo mismo.
- Un *trigger* pone `hold_until = reserved_at + 15 min` cuando quien apartó no sabía del plazo (un cliente viejo o un script).
- `paused_by_admin` distingue lo que pausó un administrador de lo que pausó su dueño.
- `conversations`: comprador y vendedor no pueden ser la misma persona.

## Índices que importan

Los parciales llevan `WHERE status = 'published'`, porque el catálogo público solo ve publicados.

| Índice | Atiende |
|---|---|
| `items_published_feed_idx (published_at DESC, id DESC)` | El feed reciente con cursor: se detiene tras 25 filas |
| `items_published_category_price_idx (category, price_cents, id)` | Categoría con orden o rango de precio, y conteos de facetas |
| `items_published_clothing_idx` y `items_published_clothing_color_idx` | Filtros de ropa (talla, corte, manga, ocasión) y familia de color |
| `items_search_vector_gin` | Texto en español sin acentos: título y marca/modelo pesan `A`, color y material `B`, descripción `C` |
| `items_trgm_gin` | Respaldo para errores de tipeo (`samsumg` encuentra Samsung) |
| `items_reserved_hold_idx (hold_until)` parcial en apartados | El barrido solo lee lo apartado y vencido |
| `conversations_one_open_uq (item_id)` parcial | A lo más una conversación abierta por artículo |
| `outbox_events_unpublished_idx (id)` parcial | El relay solo recorre lo pendiente |

Por qué cada uno, con los planes `EXPLAIN (ANALYZE, BUFFERS)`: [ADR](../ADR.md#2-índices-y-por-qué) y [performance.md](performance.md).

## Datos de muestra

La semilla es determinista (misma entrada, mismos renglones y mismos UUID): **1,000 artículos**, 750 de electrónica y hogar y 250 de ropa. 850 publicados, 40 borradores, 40 pausados, 40 reservados y 30 vendidos. Los 40 reservados nacen con el plazo ya vencido, así que el primer barrido de la API los vuelve a publicar. Un modelo sin foto guarda `image_path = NULL` y la web muestra su nombre en tipografía.
