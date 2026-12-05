# Route Algorithm Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the bucketed optimizer with one whole-day search over real road times that never reaches a business after closing when an order avoids it.

**Architecture:** `optimizeRoute` stays pure and synchronous; it takes a `TravelTimes` lookup and a map of closing times as input. Two new async services build those inputs (`roadMatrix.ts` from OSRM, `businessHours.ts` from Overpass + a SQLite cache, parsing through `openingHours.ts`); `load.tsx` calls them before optimizing. Every network failure degrades to straight-line times / no hours.

**Tech Stack:** TypeScript, Expo / React Native, expo-sqlite, Jest + ts-jest (`npx jest`, `npx tsc --noEmit`).

**Spec:** `docs/superpowers/specs/2026-12-04-route-algorithm-design.md`

## Global Constraints

- `COMMIT_WEIGHT = 0.2`, `CLOSE_PENALTY = 1000` (per minute), module-level named constants in `commitRouteOptimizer.ts`.
- `SERVICE_MINUTES` stays 3.5; straight-line fallback stays haversine × 32 km/h.
- Default time budget 3000 ms (was 1500); best order so far kept when it runs out.
- Business with no or unparseable hours closes at 17:00 (1020). Several places at one address: earliest closing wins.
- Cache entries older than 90 days are looked up again; "no business found" is cached too (name NULL); failed lookups are not cached.
- OpenStreetMap-based services only (OSRM `router.project-osrm.org`, Overpass main + one mirror). Generic User-Agent `RouteCompanion/0.1`, no personal details.
- Busy text: "Getting road times…" / "Checking business hours…". Offline alert: "No connection: used straight-line distances".
- `commitBucket` stays (pin/badge colours only).

## Review Focus

1. **Co-located points** (two suites in one tower, start point equal to a stop): the matrix must dedupe by coordinate and give 0 travel between them — test in Task 2.
2. **OSRM returns `null` for an unroutable pair** (island, private road): that pair falls back to straight-line, the rest stays road time — test in Task 2.
3. **Overpass answers 200 with a non-JSON / `remark` error body** (timeout under load): treat as failure, try the mirror, cache nothing — test in Task 4.
4. **Every place at an address closed today** vs **one of two tenants closed**: all-closed → listed as closed today, no closing applied; one closed → the other's closing applies — test in Task 3.
5. **Overloaded day where a business cannot be saved**: the route is still complete and the business is reported in `closedLateStopIds`, not dropped — test in Task 1.

---

### Task 1: Whole-day optimizer with honest costs

**Files:**
- Modify: `src/services/commitRouteOptimizer.ts`
- Test: `__tests__/commitRouteOptimizer.test.ts`

**Interfaces:**
- Produces:
  - `interface TravelTimes { minutes(a: LatLng, b: LatLng): number }`
  - `const straightLine: TravelTimes` (uses `travelMinutes`)
  - `function coordKey(c: LatLng): string` — `${lat},${lng}` exact, used by Task 2.
  - `OptimizeOptions` gains `travel?: TravelTimes` (default `straightLine`) and `closingMinutes?: Record<string, number>` keyed by `normalizedAddress`; `timeBudgetMs` default 3000.
  - `OptimizedRoute` gains `closedLateStopIds: string[]`.
  - `COMMIT_WEIGHT`, `CLOSE_PENALTY` exported.

- [ ] **Step 1: Replace bucket-order tests with the spec's cases** (in `describe('optimizeRoute')`):
  - `serves a 17:00 stop next door to a 10:30 stop in passing` — A(10:30) and B(17:00, ~100 m from A) on the way to D(10:30) further out: B's index is adjacent to A's, D last.
  - `reaches a business closing at 12:00 before 12:00 even when it is far` — start 11:00 at Dorval, 10 EOD houses within ~300 m of Dorval, business EOD-commit ~24 km north with `closingMinutes = { biz: 720 }`: `etaMinutes.biz < 720`, `closedLateStopIds` empty; without `closingMinutes` the business is last (control).
  - `lets a 10:30 house be late when that saves much more driving` — start 10:20, three EOD stops at +1/+2/+3 km and the 10:30 house at +4 km on one line: order E1,E2,E3,H and `lateStopIds` = `['h']`.
  - `prices an asymmetric matrix in the cheap direction` — stops A,B,C with `travel` from a hand-built table: S→A=A→B=B→C=1, reverse edges 10, S→C=0.9, all others 10: order A,B,C.
  - `reports a business it cannot save and keeps the route complete` — business closing 09:05 two hours away: in `closedLateStopIds`, every stop present.
  - Update kept tests: un-geocoded stops go at the end of the whole route in commit order (`['am','eod','am-missing']` style); NaN test expects `['a','nan']`; time-budget test asserts 25 stops with all ids present (drop bucket assertion); sample-manifest test asserts 25 stops and non-decreasing ETAs.
- [ ] **Step 2: Run** `npx jest commitRouteOptimizer` — expected: new tests FAIL.
- [ ] **Step 3: Implement.** Remove buckets/`LATE_PENALTY_PER_MIN`. Node 0 = start, 1..n = located undelivered stops; `T[i][j] = travel.minutes(pts[i], pts[j])`; `due[k]`, `close[k]` (Infinity when no entry). Cost per stop = `T + COMMIT_WEIGHT·max(0, arrive−due) + CLOSE_PENALTY·max(0, arrive−close)`. Nearest neighbour by `T` from the start. Then loop until a full pass finds nothing or the deadline passes: 2-opt pass (reverse `order[i..j]`, re-price fully from `i` using prefix clock/cost arrays, early exit once partial ≥ best) then or-opt pass (move run of length 1–3 starting at `i` to every other gap, re-price from `min(i, gap)` with early exit). First improvement is applied and prefixes rebuilt. Final ETAs/late lists computed with the same `T`.
- [ ] **Step 4: Run** `npx jest commitRouteOptimizer` — PASS.
- [ ] **Step 5: Commit** `feat: whole-day route search with commit and closing-time costs`.

### Task 2: Road travel-time matrix (OSRM table)

**Files:**
- Create: `src/services/roadMatrix.ts`
- Test: `__tests__/roadMatrix.test.ts`

**Interfaces:**
- Consumes: `TravelTimes`, `straightLine`, `coordKey`, `travelMinutes` (Task 1); `Fetcher` from `montrealGeocoder.ts`.
- Produces:
  - `function matrixTimes(points: LatLng[], seconds: (number | null)[][]): TravelTimes` — lookup by `coordKey`; same key → 0; unknown pair or `null` → straight-line.
  - `async function fetchTravelTimes(points: LatLng[], opts?: { fetcher?: Fetcher; sleep?: (ms: number) => Promise<void>; blockSize?: number }): Promise<{ times: TravelTimes; offline: boolean }>`
- Block size 50: dedupe points, chunk into blocks of 50; one request per unordered pair of blocks (or one request when there is a single block) on the union of the two blocks (≤ 100 coordinates), all-to-all, `?annotations=duration`. 1100 ms sleep between requests (public server ~1 req/s). Any failed request (`!ok`, throw, `code !== 'Ok'`, missing `durations`) → `{ times: straightLine, offline: true }`.

- [ ] **Step 1: Write failing tests:** `matrixTimes` reads seconds as minutes (120 s → 2) and is asymmetric; co-located points → 0; `null` cell → `travelMinutes`; one block → one request whose URL contains `/table/v1/driving/` and `lon,lat` order; 120 points → 3 blocks → 3 requests, every pair filled (spot-check a cross-block pair); fetcher throws → `offline: true` and `optimizeRoute` with the returned times still returns every stop; `code: 'InvalidQuery'` → offline.
- [ ] **Step 2: Run** `npx jest roadMatrix` — FAIL (module missing).
- [ ] **Step 3: Implement** `src/services/roadMatrix.ts`.
- [ ] **Step 4: Run** `npx jest roadMatrix` — PASS.
- [ ] **Step 5: Commit** `feat: OSRM road-time matrix with straight-line fallback`.

### Task 3: Opening-hours parser and closing-time rules

**Files:**
- Create: `src/services/openingHours.ts`
- Test: `__tests__/openingHours.test.ts`

**Interfaces:**
- Produces:
  - `function closingMinutes(openingHours: string, weekday: number): number | 'closed' | null` — `weekday` is JS `getDay()` (0 = Sunday). `null` = unparseable. `24/7` → 1440.
  - `interface BusinessEntry { name: string | null; openingHours: string | null; fetchedAt: string }` — `openingHours` holds one line per place (`\n`-separated, empty line = place without hours); `name` NULL = no business.
  - `function businessClosing(entry: BusinessEntry, weekday: number): number | 'closed' | null` — `null` = not a business; earliest closing over open places; place without/unparseable hours → 1020; all places closed → `'closed'`.
  - `function isStale(entry: BusinessEntry, now: Date): boolean` — older than 90 days.
- Grammar: rules split on `;`, later rules override earlier for the days they cover; a rule is `[days] (times | off | closed)`, days = comma list of `Mo`…`Su` or ranges (wrapping, e.g. `Fr-Mo`), `PH`/`SH` tokens ignored; times = comma list of `HH:MM-HH:MM` (closing = last end; end < start means past midnight → +1440). Rule with no days applies to every day. Day not covered → `'closed'`. Anything else → `null`.

- [ ] **Step 1: Write failing tests:** `Mo-Fr 08:00-17:00` Monday → 1020, Saturday → `'closed'`; `Mo-Fr 08:00-17:00; Sa 09:00-12:00` Saturday → 720; `24/7` → 1440; `Mo-Su off` → `'closed'`; `Mo-Fr 08:00-12:00,13:00-16:30` → 990; `Mo-Fr 08:00-17:00; We off` Wednesday → `'closed'`; `Fr-Mo 10:00-18:00` Sunday → 1080; `sunrise-sunset` → `null`; `garbage` → `null`. `businessClosing`: two places 17:00 and 12:00 → 720; one place `off` + one `Mo-Fr 09:00-15:00` on Monday → 900; all off → `'closed'`; name NULL → `null`; unparseable or empty line → 1020. `isStale`: 89 days → false, 91 days → true.
- [ ] **Step 2: Run** `npx jest openingHours` — FAIL.
- [ ] **Step 3: Implement** `src/services/openingHours.ts`.
- [ ] **Step 4: Run** `npx jest openingHours` — PASS.
- [ ] **Step 5: Commit** `feat: opening_hours parser and business closing rules`.

### Task 4: Business-hours lookup (Overpass + cache) and SQLite table

**Files:**
- Create: `src/services/businessHours.ts`
- Modify: `src/db/database.ts` (append migration v4), `src/db/repositories.ts`
- Test: `__tests__/businessHours.test.ts`, `__tests__/repositories.test.ts`

**Interfaces:**
- Consumes: `BusinessEntry`, `businessClosing`, `isStale` (Task 3); `normalizeAddress` from `forgeOcrParser.ts`; `haversineKm`.
- Produces:
  - `interface BusinessHoursCache { get(addr: string): Promise<BusinessEntry | null>; put(addr: string, e: BusinessEntry): Promise<void> }`
  - `type HttpFetcher = (url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => Promise<{ ok: boolean; json(): Promise<unknown> }>`
  - `function overpassQuery(stops: HoursTarget[]): string` with `HoursTarget = { normalizedAddress: string; latitude: number; longitude: number }`
  - `function matchPlaces(stop: HoursTarget, elements: OsmElement[]): BusinessEntry` (fetchedAt filled by caller)
  - `async function lookupBusinessHours(stops: HoursTarget[], cache: BusinessHoursCache, opts?: { fetcher?: HttpFetcher; now?: Date }): Promise<{ entries: Map<string, BusinessEntry>; offline: boolean }>`
  - `function closingsForDay(entries: Map<string, BusinessEntry>, weekday: number): { closing: Record<string, number>; closedToday: string[] }`
  - Repositories: `getBusinessHours(addr): Promise<BusinessEntry | null>`, `putBusinessHours(addr, e: BusinessEntry): Promise<void>`.
- Migration v4: `CREATE TABLE IF NOT EXISTS business_hours (normalized_address TEXT PRIMARY KEY NOT NULL, name TEXT, opening_hours TEXT, fetched_at TEXT NOT NULL)`.
- Query (POST `data=` to `https://overpass-api.de/api/interpreter`, then `https://overpass.kumi.systems/api/interpreter`): `[out:json][timeout:60];(` then per stop `nwr(around:25,LAT,LNG)[name][~"^(shop|office|amenity|craft|company|industrial)$"~"."];` and, when the address starts with a civic number, `nwr(around:300,LAT,LNG)["addr:housenumber"="N"][name];` then `);out tags center;`.
- Matching: an element (node `lat/lon` or `center`) belongs to a stop if it is a business-category element within 25 m, or its `addr:housenumber` equals the stop's civic number, its `normalizeAddress(addr:street)` is contained in the stop's `normalizedAddress`, and it has a business-category tag. Amenity values `parking`, `parking_entrance`, `post_box`, `bench` are ignored. Names joined `; `, hours one line per place.
- Lookup: fresh cache hits used as-is; the rest go in one query; on full failure (both servers `!ok`/throw/no `elements` array) → `offline: true`, those stops absent from `entries`, nothing cached.

- [ ] **Step 1: Write failing tests:** query contains `around:25,45.47,-73.8` and `"addr:housenumber"="1234"`; `matchPlaces` picks a 10 m shop, ignores a 200 m shop without the same address, accepts a 200 m office with `addr:housenumber=1234` + `addr:street=Boulevard Hymus` for `1234 boul hymus pointe claire`, ignores a named parking; two places → names joined and hours two lines; nothing → name null. `lookupBusinessHours`: fresh cached entry → no fetch; stale entry → refetched and re-cached; main server `ok:false` → mirror used; main returns `{ remark: 'runtime error' }` → mirror used; both fail → `offline: true`, `put` never called, stale entry not returned as fresh (absent). `closingsForDay`: business at 12:00 in `closing`, house absent, all-off business in `closedToday`. Repository: put then get round-trips a `BusinessEntry` including null name.
- [ ] **Step 2: Run** `npx jest businessHours repositories` — FAIL.
- [ ] **Step 3: Implement** migration, repository functions, `src/services/businessHours.ts`.
- [ ] **Step 4: Run** `npx jest businessHours repositories` — PASS.
- [ ] **Step 5: Commit** `feat: business hours from Overpass with 90-day SQLite cache`.

### Task 5: Wire into the Load screen; update SPEC

**Files:**
- Modify: `app/(tabs)/load.tsx`, `SPEC.md:163`

**Interfaces:**
- Consumes: `fetchTravelTimes` (Task 2), `lookupBusinessHours`, `closingsForDay` (Task 4), `getBusinessHours`/`putBusinessHours`, `optimizeRoute` options (Task 1).

- [ ] **Step 1:** In `optimize`, after locating: busy "Getting road times…" → `fetchTravelTimes([DORVAL_STATION, ...located coords])`; busy "Checking business hours…" → `lookupBusinessHours(undelivered located stops, cache)` → `closingsForDay(entries, new Date().getDay())`; busy "Optimizing…" then yield one tick (`await new Promise(r => setTimeout(r, 0))`) so the text renders before the synchronous search; pass `travel` and `closingMinutes`. Alert lines added: "No connection: used straight-line distances." when road offline; "Business hours not checked (no connection)." when hours offline; `${n} businesses reached after closing.`; `${n} businesses closed today.`
- [ ] **Step 2:** Replace SPEC.md line 163 with the closing-time rule and a pointer to the design doc.
- [ ] **Step 3: Verify** `npx tsc --noEmit` (no errors) and `npx jest` (all pass).
- [ ] **Step 4: Commit** `feat: fetch road times and business hours before optimizing`.
