# tools

Seed-data tooling for Relevo. It is **not** an npm workspace: it has its own `package.json` and lockfile so it never touches the root one.

## Contents
| Path | What it is |
|---|---|
| `catalog/models.json` | Curated catalog of real refurbished-friendly models (`slug`, `category`, `brand`, `model`, `releaseYear`, `newPriceMxn`, `wikimediaQuery`). Categories: `phones`, `laptops`, `tablets`, `consoles`, `audio`, `cameras`, `wearables`, `appliances`. |
| `catalog/wear-notes.json` | Honest wear phrases (Mexican Spanish) per grade (`like_new`, `very_good`, `good`), generic and per category. `{battery}` is a placeholder for the generator. Never says "nuevo" or "sellado". |
| `catalog/clothing.json` | Source for the 250 clothing items: `templates` (garment kind, material, occasion, sleeve, fits, price, garment-specific wear notes), `colors` (palette: name, hex, color family), `kindQuota` (items per kind), `photoTypes` (garment groups, with Wikimedia searches only for the old ones) and `photoCuration` (the 28 hand-approved photos: exact Commons title, real colour name, sleeve, the template ids it can illustrate, visible brand, and `pin` for the ones fetched by exact title). `_photoExcluded` records what was left out on purpose. |
| `catalog/photo-rejects.json` | Commons titles of model photos that plainly do not show the product (title → why). The model fetch drops them from the manifest and never searches them again. |
| `catalog/cutouts.json` | Base names of the garment photos with an even white background; the web gives them the warm lamp. The client keeps a copy in `src/lib/cutouts.json`. |
| `images/fetch-images.mjs` | Downloads model photos from Wikimedia Commons into `assets/items/` and writes `assets/items/manifest.json` and `CREDITS.md`. |

## Rerun the image fetch
```bash
npm install --prefix tools/images     # once; installs sharp (pinned) only inside tools/images
node tools/images/fetch-images.mjs
```
Requires Node 22 (built-in `fetch`). Options:
- `--retry-misses`: retry models that previously found no image (they are listed in `assets/items/misses.json`; otherwise they are skipped).
- `--only=<slug>`: process a single model (with `--set=clothing`: a single garment group, e.g. `--only=utility`).
- `--credits-only`: regenerate `CREDITS.md` from the manifest without any network call.

### Behavior
- **Resumable and idempotent:** a model already in the manifest with both WebP files on disk is skipped, so a second run downloads 0 files. Manifest entries that no longer pass the title rules are dropped and refetched; orphaned `.webp` files are pruned.
- **Throttling:** at most one request every 600 ms (< 2 req/s, API calls and downloads together). `429` and `5xx` are retried with exponential backoff (honoring `Retry-After`).
- **User-Agent:** `RelevoSeedBot/0.1 (https://github.com/JbryanH187/2V-second-chance-server)`, as Wikimedia's policy requires.
- **Selection:** up to 3 distinct files per model, searched in Commons namespace 6 with `wikimediaQuery` and, if short of photos, with the bare model name and `brand + model`. Only `image/jpeg|png|webp`, at least 500 px wide, and titles that clearly name the model (no SVG, logos, screenshots, teardowns, other generations or variants).
- **Global de-dup:** the same Commons file is never used for two models.
- **Output:** `assets/items/<slug>-<n>-<width>.webp` at widths 400 and 800 (quality 74).
- Models with no image are left without one: the seed stores `image_path = NULL` for them and the web shows the name in type. The seed never stores a drawn silhouette.
- **Rejected photos:** `catalog/photo-rejects.json` lists photos found, by looking at contact sheets of every 400 px file, to be of something else (a man with a harmonica instead of a Legion laptop, a teardown, a logo, a church). They are removed from the manifest and never come back; a model left without a photo goes to `misses.json`.

## Clothing photos and seed
```bash
node tools/images/fetch-images.mjs --set=clothing   # garment photos -> assets/items/clothing-<type>-<n>-<w>.webp
npm run seed:items -w api                           # 1,000 items: 750 electronics/home + 250 clothing
```
- `--set=clothing` reads `photoCuration` from `catalog/clothing.json`. An entry with `"pin": true` is an exact Commons title: it is fetched by title (one API call per 20), with no search and no title heuristics, and the run **fails** if the file is missing, is not JPEG/PNG/WebP or has no accepted licence. The older entries still come from the searches in `photoTypes`. Only photos listed in `photoCuration` are kept. Same rules as the model fetch: throttle, User-Agent, WebP at 400 and 800, resumable (a second run downloads 0 files), manifest and `CREDITS.md` generated and never edited by hand.
- **Cut-outs:** a garment photo on a white or near-white even background gets the warm lamp in the web. The script samples every 4 px along the four borders of the 400 px file and, when at least 86 % of the samples are above 236 in all three channels, adds its base name to `tools/catalog/cutouts.json` (it only adds). Copy that file to `src/lib/cutouts.json` in the client and run its tests.
- **Excluded on purpose:** two Nazi garments (a brown shirt with an armband and an NSB black shirt), garments with unit patches and photos with measuring rulers. Of 333 candidates with a valid licence, 18 were picked by eye; with the 10 that were already there, 28 photos: 18 shirts, 9 jackets and 1 hoodie.
- **What a photo may illustrate:** `templates` (template ids), `sleeve` and `color` of the curation. The generator picks the **picture first**, in turns (each photo is used the same number of times, ±1), then one of the picture's templates; colour, sleeve and brand come from the picture, so title, material and picture cannot disagree. A photo with an empty `templates` list stays in the manifest but is not used (the guayabera is a pocket close-up).
- Spread: two published garments with the same picture are never within 24 consecutive results of the default (recent) order of the clothing category.
- `npm run seed:items -w api` is deterministic (same files, same rows and UUIDs), needs a migrated database (`DATABASE_URL`, default `localhost:5440`) and replaces the previous seed items.

## Licenses
Only files with licenses that permit reuse are accepted: CC0, Public domain, CC BY and CC BY-SA. NC, ND, GFDL-only, fair-use and unknown licenses are rejected. `CREDITS.md` (repo root) lists author, license (linked) and source for every image. The photos show the model, not the exact unit being sold.
