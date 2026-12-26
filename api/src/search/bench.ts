// Latency of GET /api/items: 50 sequential requests per query shape, p50 / p95 / max.
//   npx tsx src/search/bench.ts [baseUrl]        (default http://localhost:3000)
// Each request varies a harmless parameter value so no layer can answer from a cached response.

const BASE = process.argv[2] ?? "http://localhost:3000";
const RUNS = 50;

const SHAPES: Array<{ name: string; qs: (i: number) => string }> = [
  { name: "feed (recent, limit 24)", qs: () => "limit=24" },
  { name: "category + price filter + price_asc", qs: (i) => `category=phones&minPrice=${1000 + i}&sort=price_asc&limit=24` },
  { name: "full text q=iphone, relevance", qs: () => "q=iphone&sort=relevance&limit=24" },
  { name: "fuzzy typo q=samsumg", qs: () => "q=samsumg&limit=24" },
  { name: "clothing size+sleeve+occasion", qs: () => "size=M,L&sleeve=long&occasion=sea&limit=24" },
];

function percentile(sorted: number[], p: number): number {
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx]!;
}

async function main(): Promise<void> {
  console.log(`| Shape | p50 (ms) | p95 (ms) | max (ms) |\n|---|---|---|---|`);
  for (const shape of SHAPES) {
    // Warm-up: connection, JIT and plan caches.
    for (let i = 0; i < 3; i++) await (await fetch(`${BASE}/api/items?${shape.qs(i)}`)).arrayBuffer();
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      const res = await fetch(`${BASE}/api/items?${shape.qs(i)}`);
      await res.arrayBuffer();
      if (res.status !== 200) throw new Error(`${shape.name}: HTTP ${res.status}`);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const f = (n: number) => n.toFixed(1);
    console.log(
      `| ${shape.name} | ${f(percentile(times, 50))} | ${f(percentile(times, 95))} | ${f(times[times.length - 1]!)} |`,
    );
  }
}

await main();
