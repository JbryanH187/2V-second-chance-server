# Search performance

Evidence for `GET /api/items` and `GET /api/facets/brands`. Measured on PostgreSQL 16 (the compose `db` service) with the schema from `api/src/db/migrations`. Nothing was tuned: default `postgresql.conf`.

## How a request is served

| Query | Count | Purpose |
|---|---|---|
| Items page | 1 | `LIMIT limit+1` (the extra row only tells whether there is a next page), keyset condition, no `OFFSET` |
| Total | 1 | `count(*)` with the same filters |
| Facets | 4 | One `GROUP BY` per facet (`category`, `condition`, `size`, `colorFamily`) |

That is 6 queries per request, whatever the page size, so there is no N+1. Total and facets run concurrently on the pool (`Promise.all`). A text query whose full-text first page is empty adds one more items query (the fuzzy fallback).

**Facets: four `GROUP BY` queries, not `GROUPING SETS`.** Disjunctive faceting needs each facet's counts to *ignore that facet's own filter* but honour all the others. `GROUPING SETS` aggregates one filtered row set, so it cannot apply a different `WHERE` per facet. Four small queries can, and each uses the index that fits its own filter set. Values with a count of 0 are omitted.

**Parameterized SQL only.** Every user value is a bind parameter (`$n`). `api/src/search/query.ts` builds the SQL text from constants only (column names, sort directions) and collects the values separately. Enums are validated before they get that far.

**Keyset pagination.** The cursor is the base64url JSON of the last row's sort keys plus the sort and the query: `recent` `(published_at, id)`, `price_*` `(price_cents, id)`, `relevance` `(rank, published_at, id)`. The next page is a row comparison (`(published_at, id) < ($1, $2)`) that Postgres answers by seeking into the index when one provides the order: `recent`, and `price_*` within a single category or the clothing filters. `price_*` without a single category has no matching index, so every page reads and sorts all the matches; `relevance` is never indexable (see below). A malformed cursor, or one issued for another sort or query, is a 400. Because the cursor is a position and not an offset, a row published after page 1 cannot shift later pages (covered by a test).

## Choices that came out of the plans

1. **`column = $1` for one value, `= ANY($1)` for several.** With `category = ANY('{phones}')` the planner did not use `(category, price_cents, id)` to return rows already ordered; it fetched ~5,500 rows and sorted them (11.5 ms, 2,972 buffers at 50k rows). With `category = 'phones'` it walks the index and stops after 25 rows (0.1 ms, 28 buffers). Multi-value filters still use `ANY`.
2. **Text queries are fenced in a `MATERIALIZED` CTE.** Without the fence the planner assumed a rare word matched many rows and walked `items_published_feed_idx` newest-first looking for them: for a word in 20 of 50,000 rows it read 100,848 buffers (31.6 ms). Fenced, it starts from the GIN index and the cost follows the number of matches (query 4b: 115 buffers, 0.6 ms). The price: a very common word materializes all its matches before sorting (query 4, 11 ms at 4,168 matches).
3. **Relevance is not indexable.** `sort=relevance` ranks the matches (`ts_rank_cd`, or `word_similarity` in fuzzy mode) and sorts them; the cost grows with the number of matches, never with the table size.
4. **Spelling correction runs before the fuzzy fallback** (`api/src/search/understanding.ts`), so a typo such as `samsumg` is now usually answered by a second full-text query instead of the trigram plan (#5), which remains as the last resort. The figures below were measured before that step existed and were not measured again.
5. **Fuzzy fallback.** `<%` (word similarity) is the operator `items_trgm_gin` serves. It only runs when the full-text first page is empty, and the mode is stored in the cursor so later pages never mix the two result sets. With the default `pg_trgm.word_similarity_threshold = 0.6`, "samsumg" finds Samsung.

## 1. The compose database (`relevo`: 1,000 seeded rows, 850 published)

`npx tsx src/search/explain.ts` (from `api/`).

Published rows: 850

### 1. Feed (recent)
`GET /api/items?limit=24`

```
Limit  (cost=0.28..17.25 rows=25 width=240) (actual time=0.108..0.426 rows=25 loops=1)
  Buffers: shared hit=27
  ->  Index Scan using items_published_feed_idx on items  (cost=0.28..577.27 rows=850 width=240) (actual time=0.107..0.422 rows=25 loops=1)
        Buffers: shared hit=27
Planning:
  Buffers: shared hit=101
Planning Time: 0.997 ms
Execution Time: 0.499 ms
```

### 2. Category + price sort
`GET /api/items?category=phones&sort=price_asc&limit=24`

```
Limit  (cost=0.28..77.65 rows=25 width=240) (actual time=0.024..0.346 rows=25 loops=1)
  Buffers: shared hit=26
  ->  Index Scan using items_published_category_price_idx on items  (cost=0.28..269.53 rows=87 width=240) (actual time=0.024..0.343 rows=25 loops=1)
        Index Cond: (category = 'phones'::text)
        Buffers: shared hit=26
Planning:
  Buffers: shared hit=13
Planning Time: 0.140 ms
Execution Time: 0.379 ms
```

### 3. Clothing size + sleeve + occasion
`GET /api/items?size=M,L&sleeve=long&occasion=sea&sort=price_asc&limit=24`

```
Limit  (cost=12.94..12.95 rows=1 width=240) (actual time=0.443..0.445 rows=17 loops=1)
  Buffers: shared hit=31
  ->  Sort  (cost=12.94..12.95 rows=1 width=240) (actual time=0.442..0.443 rows=17 loops=1)
        Sort Key: price_cents, id
        Sort Method: quicksort  Memory: 33kB
        Buffers: shared hit=31
        ->  Index Scan using items_published_clothing_idx on items  (cost=0.27..12.93 rows=1 width=240) (actual time=0.059..0.348 rows=17 loops=1)
              Index Cond: ((size = ANY ('{M,L}'::text[])) AND (sleeve = 'long'::text) AND (occasion = 'sea'::text))
              Buffers: shared hit=25
Planning:
  Buffers: shared hit=51
Planning Time: 0.745 ms
Execution Time: 0.499 ms
```

### 4. Full text (q=iphone)
`GET /api/items?q=iphone&limit=24`

```
Limit  (cost=79.21..79.26 rows=20 width=512) (actual time=0.323..0.326 rows=22 loops=1)
  Buffers: shared hit=31
  CTE matched
    ->  Bitmap Heap Scan on items  (cost=17.18..78.38 rows=20 width=240) (actual time=0.112..0.255 rows=22 loops=1)
          Recheck Cond: (search_vector @@ '''iphon'''::tsquery)
          Filter: (status = 'published'::text)
          Rows Removed by Filter: 2
          Heap Blocks: exact=24
          Buffers: shared hit=28
          ->  Bitmap Index Scan on items_search_vector_gin  (cost=0.00..17.17 rows=24 width=0) (actual time=0.100..0.100 rows=24 loops=1)
                Index Cond: (search_vector @@ '''iphon'''::tsquery)
                Buffers: shared hit=4
  ->  Sort  (cost=0.83..0.88 rows=20 width=512) (actual time=0.323..0.324 rows=22 loops=1)
        Sort Key: matched.published_at DESC, matched.id DESC
        Sort Method: quicksort  Memory: 30kB
        Buffers: shared hit=31
        ->  CTE Scan on matched  (cost=0.00..0.40 rows=20 width=512) (actual time=0.116..0.277 rows=22 loops=1)
              Buffers: shared hit=28
Planning:
  Buffers: shared hit=44
Planning Time: 2.537 ms
Execution Time: 0.417 ms
```

### 5. Fuzzy typo (q=samsumg)
`GET /api/items?q=samsumg&limit=24`

```
Limit  (cost=212.74..212.81 rows=25 width=512) (actual time=1.513..1.516 rows=25 loops=1)
  Buffers: shared hit=69
  CTE matched
    ->  Bitmap Heap Scan on items  (cost=78.19..209.90 rows=59 width=240) (actual time=0.189..1.390 rows=61 loops=1)
          Filter: ((status = 'published'::text) AND ('samsumg'::text <% f_unaccent(lower(((((title || ' '::text) || brand) || ' '::text) || model)))))
          Rows Removed by Filter: 7
          Heap Blocks: exact=51
          Buffers: shared hit=69
          ->  Bitmap Index Scan on items_trgm_gin  (cost=0.00..78.18 rows=69 width=0) (actual time=0.126..0.126 rows=68 loops=1)
                Index Cond: (f_unaccent(lower(((((title || ' '::text) || brand) || ' '::text) || model))) %> 'samsumg'::text)
                Buffers: shared hit=18
  ->  Sort  (cost=2.84..2.99 rows=59 width=512) (actual time=1.512..1.514 rows=25 loops=1)
        Sort Key: matched.published_at DESC, matched.id DESC
        Sort Method: top-N heapsort  Memory: 36kB
        Buffers: shared hit=69
        ->  CTE Scan on matched  (cost=0.00..1.18 rows=59 width=512) (actual time=0.191..1.470 rows=61 loops=1)
              Buffers: shared hit=69
Planning:
  Buffers: shared hit=20
Planning Time: 2.183 ms
Execution Time: 1.726 ms
```

### Facet count (condition, category=phones)

```
HashAggregate  (cost=133.06..133.10 rows=3 width=12) (actual time=0.231..0.232 rows=3 loops=1)
  Group Key: condition
  Batches: 1  Memory Usage: 24kB
  Buffers: shared hit=70
  ->  Bitmap Heap Scan on items  (cost=8.95..132.63 rows=87 width=8) (actual time=0.061..0.208 rows=93 loops=1)
        Recheck Cond: ((category = 'phones'::text) AND (status = 'published'::text))
        Filter: (condition IS NOT NULL)
        Heap Blocks: exact=67
        Buffers: shared hit=70
        ->  Bitmap Index Scan on items_published_category_price_idx  (cost=0.00..8.93 rows=87 width=0) (actual time=0.022..0.022 rows=93 loops=1)
              Index Cond: (category = 'phones'::text)
              Buffers: shared hit=3
Planning:
  Buffers: shared hit=5
Planning Time: 0.100 ms
Execution Time: 0.285 ms
```

| # | Query | Index used | Why |
|---|---|---|---|
| 1 | Feed | `items_published_feed_idx` | Partial index on `status = 'published'`, stored in `(published_at DESC, id DESC)` order: the scan stops after 25 rows. |
| 2 | Category + price sort | `items_published_category_price_idx` | `(category, price_cents, id)` is already ordered by the requested sort inside one category. |
| 3 | Clothing size + sleeve + occasion | `items_published_clothing_idx` | `(size, fit, sleeve, occasion, price_cents, id)`, partial on `status = 'published' AND category = 'clothing'`. The implied `category = 'clothing'` literal is what lets the planner prove the partial predicate. |
| 4 | Full text | `items_search_vector_gin` | `search_vector @@ websearch_to_tsquery('spanish', f_unaccent(...))`, accent-insensitive. |
| 5 | Fuzzy typo | `items_trgm_gin` | `'samsumg' <% f_unaccent(lower(title \|\| ' ' \|\| brand \|\| ' ' \|\| model))` is the indexed expression, so the trigram GIN applies. |

## 2. Scale: 50,000 synthetic published rows (`relevo_test`)

`DATABASE_URL=postgres://relevo:relevo@localhost:5440/relevo_test npx tsx src/search/explain.ts --synthetic 50000` inserts 50,000 published rows with `generate_series`, runs `ANALYZE`, prints the plans, deletes the rows and runs `ANALYZE` again. It refuses to run on a database whose name does not end in `_test`. The synthetic data is skewed on purpose: "iPhone" and "Samsung" are in ~8 % of the rows, "Zenbook" in ~0.04 %, to show a common and a rare term (4b and 5b).

Published rows: 50000

### 1. Feed (recent)
`GET /api/items?limit=24`

```
Limit  (cost=0.29..4.68 rows=25 width=215) (actual time=0.062..0.094 rows=25 loops=1)
  Buffers: shared hit=4
  ->  Index Scan using items_published_feed_idx on items  (cost=0.29..8787.53 rows=50000 width=215) (actual time=0.061..0.092 rows=25 loops=1)
        Buffers: shared hit=4
Planning:
  Buffers: shared hit=70
Planning Time: 0.520 ms
Execution Time: 0.115 ms
```

### 2. Category + price sort
`GET /api/items?category=phones&sort=price_asc&limit=24`

```
Limit  (cost=0.41..53.12 rows=25 width=215) (actual time=0.028..0.075 rows=25 loops=1)
  Buffers: shared hit=28
  ->  Index Scan using items_published_category_price_idx on items  (cost=0.41..11507.13 rows=5458 width=215) (actual time=0.027..0.073 rows=25 loops=1)
        Index Cond: (category = 'phones'::text)
        Buffers: shared hit=28
Planning:
  Buffers: shared hit=5
Planning Time: 0.105 ms
Execution Time: 0.102 ms
```

### 3. Clothing size + sleeve + occasion
`GET /api/items?size=M,L&sleeve=long&occasion=sea&sort=price_asc&limit=24`

```
Limit  (cost=24.47..24.47 rows=1 width=215) (actual time=3.393..3.396 rows=25 loops=1)
  Buffers: shared hit=1424
  ->  Sort  (cost=24.47..24.47 rows=1 width=215) (actual time=3.392..3.394 rows=25 loops=1)
        Sort Key: price_cents, id
        Sort Method: top-N heapsort  Memory: 31kB
        Buffers: shared hit=1424
        ->  Index Scan using items_published_clothing_idx on items  (cost=0.28..24.46 rows=1 width=215) (actual time=0.194..2.849 rows=1389 loops=1)
              Index Cond: ((size = ANY ('{M,L}'::text[])) AND (sleeve = 'long'::text) AND (occasion = 'sea'::text))
              Buffers: shared hit=1424
Planning Time: 0.108 ms
Execution Time: 3.434 ms
```

### 4. Full text (q=iphone)
`GET /api/items?q=iphone&limit=24`

```
Limit  (cost=3805.53..3805.59 rows=25 width=512) (actual time=10.784..10.788 rows=25 loops=1)
  Buffers: shared hit=912
  CTE matched
    ->  Bitmap Heap Scan on items  (cost=434.10..3604.55 rows=4168 width=215) (actual time=0.965..6.934 rows=4163 loops=1)
          Recheck Cond: (search_vector @@ '''iphon'''::tsquery)
          Filter: (status = 'published'::text)
          Heap Blocks: exact=816
          Buffers: shared hit=912
          ->  Bitmap Index Scan on items_search_vector_gin  (cost=0.00..433.05 rows=4168 width=0) (actual time=0.883..0.883 rows=4163 loops=1)
                Index Cond: (search_vector @@ '''iphon'''::tsquery)
                Buffers: shared hit=96
  ->  Sort  (cost=200.98..211.40 rows=4168 width=512) (actual time=10.784..10.785 rows=25 loops=1)
        Sort Key: matched.published_at DESC, matched.id DESC
        Sort Method: top-N heapsort  Memory: 31kB
        Buffers: shared hit=912
        ->  CTE Scan on matched  (cost=0.00..83.36 rows=4168 width=512) (actual time=0.976..10.135 rows=4163 loops=1)
              Buffers: shared hit=912
Planning:
  Buffers: shared hit=12
Planning Time: 0.261 ms
Execution Time: 11.071 ms
```

### 5. Fuzzy typo (q=samsumg)
`GET /api/items?q=samsumg&limit=24`

```
Limit  (cost=5531.64..5531.70 rows=25 width=512) (actual time=51.839..51.844 rows=25 loops=1)
  Buffers: shared hit=917
  CTE matched
    ->  Bitmap Heap Scan on items  (cost=960.31..5312.48 rows=4545 width=215) (actual time=3.179..47.257 rows=4167 loops=1)
          Filter: ((status = 'published'::text) AND ('samsumg'::text <% f_unaccent(lower(((((title || ' '::text) || brand) || ' '::text) || model)))))
          Heap Blocks: exact=684
          Buffers: shared hit=917
          ->  Bitmap Index Scan on items_trgm_gin  (cost=0.00..959.18 rows=4545 width=0) (actual time=3.064..3.065 rows=4167 loops=1)
                Index Cond: (f_unaccent(lower(((((title || ' '::text) || brand) || ' '::text) || model))) %> 'samsumg'::text)
                Buffers: shared hit=233
  ->  Sort  (cost=219.16..230.52 rows=4545 width=512) (actual time=51.839..51.841 rows=25 loops=1)
        Sort Key: matched.published_at DESC, matched.id DESC
        Sort Method: top-N heapsort  Memory: 31kB
        Buffers: shared hit=917
        ->  CTE Scan on matched  (cost=0.00..90.90 rows=4545 width=512) (actual time=3.185..50.954 rows=4167 loops=1)
              Buffers: shared hit=917
Planning:
  Buffers: shared hit=15
Planning Time: 1.071 ms
Execution Time: 52.209 ms
```

### 4b. Full text, rare term (q=zenbook)
`GET /api/items?q=zenbook&limit=24`

```
Limit  (cost=1180.60..1180.66 rows=25 width=512) (actual time=0.507..0.510 rows=20 loops=1)
  Buffers: shared hit=115
  CTE matched
    ->  Bitmap Heap Scan on items  (cost=409.40..1168.55 rows=250 width=215) (actual time=0.430..0.475 rows=20 loops=1)
          Recheck Cond: (search_vector @@ '''zenbook'''::tsquery)
          Filter: (status = 'published'::text)
          Heap Blocks: exact=20
          Buffers: shared hit=115
          ->  Bitmap Index Scan on items_search_vector_gin  (cost=0.00..409.34 rows=250 width=0) (actual time=0.421..0.421 rows=20 loops=1)
                Index Cond: (search_vector @@ '''zenbook'''::tsquery)
                Buffers: shared hit=95
  ->  Sort  (cost=12.05..12.68 rows=250 width=512) (actual time=0.507..0.508 rows=20 loops=1)
        Sort Key: matched.published_at DESC, matched.id DESC
        Sort Method: quicksort  Memory: 30kB
        Buffers: shared hit=115
        ->  CTE Scan on matched  (cost=0.00..5.00 rows=250 width=512) (actual time=0.431..0.495 rows=20 loops=1)
              Buffers: shared hit=115
Planning:
  Buffers: shared hit=1
Planning Time: 0.177 ms
Execution Time: 0.599 ms
```

### 5b. Fuzzy typo, rare term (q=zenbok)
`GET /api/items?q=zenbok&limit=24`

```
Limit  (cost=940.34..940.35 rows=5 width=512) (actual time=2.155..2.158 rows=20 loops=1)
  Buffers: shared hit=231
  CTE matched
    ->  Bitmap Heap Scan on items  (cost=919.39..940.18 rows=5 width=215) (actual time=1.873..2.119 rows=20 loops=1)
          Filter: ((status = 'published'::text) AND ('zenbok'::text <% f_unaccent(lower(((((title || ' '::text) || brand) || ' '::text) || model)))))
          Heap Blocks: exact=20
          Buffers: shared hit=231
          ->  Bitmap Index Scan on items_trgm_gin  (cost=0.00..919.39 rows=5 width=0) (actual time=1.786..1.787 rows=20 loops=1)
                Index Cond: (f_unaccent(lower(((((title || ' '::text) || brand) || ' '::text) || model))) %> 'zenbok'::text)
                Buffers: shared hit=211
  ->  Sort  (cost=0.16..0.17 rows=5 width=512) (actual time=2.154..2.155 rows=20 loops=1)
        Sort Key: matched.published_at DESC, matched.id DESC
        Sort Method: quicksort  Memory: 30kB
        Buffers: shared hit=231
        ->  CTE Scan on matched  (cost=0.00..0.10 rows=5 width=512) (actual time=1.876..2.140 rows=20 loops=1)
              Buffers: shared hit=231
Planning:
  Buffers: shared hit=1
Planning Time: 0.884 ms
Execution Time: 2.303 ms
```

### Facet count (condition, category=phones)

```
HashAggregate  (cost=3284.96..3285.00 rows=3 width=11) (actual time=4.815..4.816 rows=1 loops=1)
  Group Key: condition
  Batches: 1  Memory Usage: 24kB
  Buffers: shared hit=2972
  ->  Bitmap Heap Scan on items  (cost=190.71..3257.67 rows=5458 width=7) (actual time=1.055..3.932 rows=5555 loops=1)
        Recheck Cond: ((category = 'phones'::text) AND (status = 'published'::text))
        Filter: (condition IS NOT NULL)
        Heap Blocks: exact=2936
        Buffers: shared hit=2972
        ->  Bitmap Index Scan on items_published_category_price_idx  (cost=0.00..189.35 rows=5458 width=0) (actual time=0.733..0.734 rows=5555 loops=1)
              Index Cond: (category = 'phones'::text)
              Buffers: shared hit=36
Planning Time: 0.133 ms
Execution Time: 4.942 ms
```

What the 50k plans show:

- **Feed, category + price, clothing** (1–3): index scans, order provided by the index, no `Seq Scan`. Feed and category touch 5 and 28 buffers for 50,000 rows, so the cost of the **items page** does not depend on the table size. The total and the four facets of the same request do grow with the matches; for the unfiltered feed that is every published row (not measured here). The clothing query reads 1,389 rows because the filter matches 1,389 rows (size M or L, long sleeve, sea occasion) and then sorts them by price: the cost of a broad filter, and still entirely index-driven.
- **Common word** (4, 5): the GIN index returns ~4,200 candidates (8 % of the table) that are ranked and sorted: 11 ms for full text, 52 ms for the fuzzy case (the trigram condition is rechecked on every candidate). This is the worst case of the synthetic set; it is bounded by the number of matches.
- **Rare word** (4b, 5b): 0.6 ms and 2.3 ms, 115 and 231 buffers. The cost follows the matches, not the table.
- **Facets**: the facet `GROUP BY` reads the ~5,500 rows of the selected category (4.9 ms). It is the most expensive part of a category request at this scale; the next step at 10 M rows would be a materialized count table or approximate counts (ADR).

`api/test/search.test.ts` (`query plans`) also asserts, with `enable_seqscan = off` over ~20,000 synthetic rows, that each filter family uses the index named above.

## 3. End-to-end latency

`npx tsx src/search/bench.ts` (from `api/`): 50 sequential requests per shape (after 3 warm-up requests) against `localhost:3000` (compose API, 1,000 seeded rows, Docker in WSL). It is the whole HTTP round trip: the 6 queries, JSON encoding and Docker's port forwarding.

| Shape | p50 (ms) | p95 (ms) | max (ms) |
|---|---|---|---|
| feed (recent, limit 24) | 4.5 | 8.0 | 9.0 |
| category + price filter + price_asc | 4.3 | 5.3 | 5.9 |
| full text q=iphone, relevance | 5.8 | 8.6 | 11.1 |
| fuzzy typo q=samsumg | 10.4 | 11.3 | 12.0 |
| clothing size+sleeve+occasion | 4.2 | 6.3 | 7.7 |

The fuzzy shape is the slowest because it first runs the full-text query (empty) and then the trigram query, and its count and facets run in fuzzy mode too.

## Reproduce

```bash
npm run seed:items -w api                       # 1,000 deterministic rows (compose DB)
cd api
npx tsx src/search/explain.ts                   # section 1
DATABASE_URL=postgres://relevo:relevo@localhost:5440/relevo_test npx tsx src/search/explain.ts --synthetic 50000   # section 2
npx tsx src/search/bench.ts                     # section 3 (API on :3000)
```
