# Route algorithm redesign

Date: 2026-12-04. Replaces the bucketed optimizer in `src/services/commitRouteOptimizer.ts`.

## Why

The driver's real day doesn't follow the current rules:

- **Commit times are a guide, not a rule.** A 10:30 stop delivered at 11:15 is fine if it saves a detour.
- **The one firm rule: a business must get its package before it closes.** A house has no deadline.
- **Work an area, then move on.** Today's strict groups (all ≤12:00, then ≤17:00, then EOD) skip a 17:00 stop next
  door to a 10:30 stop and send the driver back hours later.
- Straight-line distance at 32 km/h ignores Highway 20, the rail lines and the airport, which split Dorval and Pointe-Claire.

## Goals

1. Order the whole day as one route with the least driving time, using real road driving times.
2. Never arrive at a business after it closes when some order avoids that.
3. Prefer meeting commit times, but trade a few minutes of lateness for a big saving in driving.
4. Work offline: everything degrades, nothing fails.
5. Stay free. Hours and road data come from OpenStreetMap-based services only.

## Non-goals

- Arriving before a business opens (shift starts 09:00; rare).
- Traffic, per-stop service times (stays 3.5 min), visible sector labels, a manual closing-time override, Google Places.
  Each can be added later on top.

## Anti-goals (a failure even if it technically works)

- A business reached after closing when a feasible order existed.
- Optimize freezing the UI, or failing outright with no signal at the depot.
- Hammering the free servers (each has a usage policy; one optimize = a handful of requests).

## Approaches considered

- **A. Areas first, then stops.** Cluster stops into areas, order the areas, then the stops inside. Predictable, but
  the borders are arbitrary and recreate the backtracking problem at a smaller scale.
- **B. One whole-day search with honest costs. Chosen by the driver.** No groups. Local search over the whole route,
  minimising drive time + a small cost for missing a commit + a very large cost for arriving after closing. Areas emerge
  because returning to a street costs driving. Reuses the existing 2-opt code.

## Design

### Cost of a route

For each stop in order, with the arrival clock computed from road driving times + 3.5 min service per stop:

```
cost = Σ drive minutes
     + COMMIT_WEIGHT  × Σ max(0, arrival − commit)          // COMMIT_WEIGHT = 0.2 (5 min late ≈ 1 min of driving)
     + CLOSE_PENALTY  × Σ max(0, arrival − closing)         // CLOSE_PENALTY = 1000, businesses only
```

Driver: "a late commit isn't worth much in practice", so commits only break near-ties in driving time. Constants are
module-level and named, so they can be tuned after real driving.

### Search

- Start: nearest neighbour over all undelivered, located stops, from the start point (unchanged rule: last delivered
  stop's location mid-shift, else Dorval Station).
- Improve with **2-opt** (reverse a stretch) and **or-opt** (move a run of 1–3 stops to another position) until no
  move improves or the time budget runs out. Or-opt is what pulls the "17:00 next door to a 10:30" into place.
- **Road times are not symmetric** (one-ways, highway ramps). The current 2-opt shortcut that only re-prices the two
  boundary edges assumes symmetry; with a real matrix a reversed stretch must be re-priced fully (still with the
  existing early exit once the partial cost passes the best).
- Time budget: 3 s (was 1.5 s); the route is ~100–150 stops. Best order so far is kept when it runs out.
- Unlocated stops go at the end in commit order. Delivered stops stay first in delivery order (unchanged).

### Road driving times

- One OSRM table request (`router.project-osrm.org/table/v1/driving/…`) per optimize gives the full stop-to-stop
  matrix. The public server caps coordinates per request (100), so larger routes are fetched in blocks with
  `sources`/`destinations`. *(Builder: block size.)*
- Offline or on error: fall back to today's straight-line × 32 km/h for the whole matrix, and say so in the
  result alert ("No connection: used straight-line distances").
- Not cached: stops change daily. *(Our call.)*

### Business closing times

- **Source:** OpenStreetMap via Overpass. For uncached stops, one batched query finds named places (shop, office,
  amenity, craft, company, industrial) within ~25 m of each stop, or tagged with the same civic number and street.
- **Which stops are businesses:** a stop with at least one such place. Several places at one address (a mall, a
  multi-tenant building): use the **earliest** closing, since the package could be for any of them.
- **Closing time:** from the place's `opening_hours` for today's weekday. A small parser covers common forms
  (`Mo-Fr 08:00-17:00`, `Mo-Fr 08:00-17:00; Sa 09:00-12:00`, `24/7`, `off`). Unparseable → treated as known business
  with unknown hours. A business with no or unparseable hours closes at **17:00** by default (confirmed by the driver). Closed today (`off`, or
  day not listed): no order can fix that, so no closing time is applied and the stop is listed in the result alert
  ("3 businesses closed today"). *(Our calls.)*
- **Cache:** new SQLite table `business_hours(normalized_address PK, name, opening_hours NULL, fetched_at)`, written
  for every looked-up stop, including "no business found" (name NULL). Entries older than 90 days are looked up again.
  Added as the next migration in `src/db/database.ts`.
- **Servers:** try the main Overpass server, then one mirror; on failure, continue without hours for uncached stops
  and don't cache them, so the next optimize retries. Send a generic User-Agent, no personal details.

### App changes

- `optimizeRoute` stays pure and synchronous, taking the matrix and closing times as input, so it stays fast to test.
  A new async step in `load.tsx` (`optimize`) fetches the matrix and hours first, with busy text
  "Getting road times…" / "Checking business hours…".
- Result alert adds "N businesses reached after closing" (should be 0) next to the existing late-commit count.
- `commitBucket` remains for pin/badge colours only.

### Tests

- Replace the bucket-order tests with:
  - a 17:00 stop next to a 10:30 stop is served in passing;
  - a business closing at 12:00 is reached before 12:00 even when it is far;
  - a house with a 10:30 commit may be late when that saves much more driving;
  - asymmetric matrix: the result uses the cheaper direction;
  - offline fallback gives a complete route;
  - opening-hours parser cases above; cache-age logic; earliest closing wins for several places.
- Keep the mid-shift, consolidation, unlocated and time-budget tests.
- `SPEC.md` line 163 (10:30/17:00 never after 20:00) is superseded by this design; update it.

## Left to the builder

Block size for the OSRM table; exact Overpass query; search radius tuning (~25 m); or-opt implementation details.
