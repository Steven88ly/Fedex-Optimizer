# Pickups with strict time windows

Date: 2026-12-22. Builds on `2026-12-04-route-algorithm-design.md` (whole-day search, commit and closing costs).

## Why

Besides deliveries, the driver does pickups. They change the day heavily:

- **A pickup can only be done inside its window** (e.g. 13:00–16:00), printed on its card in the manifest. Not before,
  not after. Missing it is a failed pickup.
- **Delivery times are not that strict.** Some delivery cards show a time, but proximity decides the delivery order.
- **Pickups rule higher** than anything else in the day.
- **Waiting is waste.** If the van reaches a pickup before its window opens, the time until it opens should be filled
  with nearby deliveries, not spent parked.

Today the app has no idea what a pickup is. The Forge handheld shows pickups in a **separate tab**, with cards that
look **exactly like delivery cards**; the time sits at the **top left of the card**, on its own line above the address.
The scanner reads one stop per line (address and time together), so a time on its own line is dropped and the address
below it gets the 20:00 default: a pickup window is lost entirely (`parseManifestText` / `parseRow` in
`src/services/forgeOcrParser.ts`).

## Goals

1. Scan pickups as pickups, with their window (open and close).
2. Never arrive at a pickup after its window closes when some order avoids it; never do a pickup before it opens.
3. Keep waiting near zero: idle minutes cost the same as driving minutes, so the search fills the slack before a pickup
   with nearby deliveries.
4. Deliveries stay ordered by proximity; their commit times only break near-ties (unchanged, `COMMIT_WEIGHT = 0.2`).
5. Everything still works offline and stays fast enough on the phone (same 3 s budget).

## Non-goals

- Van capacity / volume of picked-up freight.
- Different service time for pickups (stays 3.5 min, like deliveries; tune later).
- Pickups added during the day by dispatch (they can be added manually and re-optimized, as today).
- Reading the Forge tab name automatically: the driver says which list they are scanning.

## Anti-goals (a failure even if it technically works)

- A pickup reached outside its window when an order existed that made it.
- The plan parks the van for a long wait while deliveries next door are still undone.
- A pickup merged into a delivery at the same address (or deduped away on scan) and disappearing from the route.
- A pickup taking a van shelf, or pushing deliveries into the wrong shelf band.
- Delivery commit times turning back into rules.

## Approaches considered

- **A. Extend today's whole-day search. Chosen by the driver.** The clock gains an "early" side: arriving before a
  window opens means waiting until it opens; each waiting minute costs like a driving minute; arriving after it closes
  costs like a missed business closing. The existing moves (or-opt, 2-opt) already place stops into gaps, which is
  exactly "do a nearby delivery while the pickup isn't open yet". Cost: the pricing shortcut added in the last round
  assumes nothing ever waits and must be reworked to stay exact around pickups.
- **B. Pickups first, deliveries poured in.** Fix pickups in window order, insert each delivery into the cheapest gap,
  then smooth. Windows are safe by construction, but pickups dictate the shape of the day and nearby deliveries can
  land in different gaps: the backtracking the driver rejected when choosing a whole-day search over areas.

## Design

### What a stop is

- `RouteStop` gains `kind: 'delivery' | 'pickup'` and `windowStartMinutes: number | null`.
- For a pickup, `commitTimeMinutes` holds the **window close** and `windowStartMinutes` the **window open**. Deliveries
  keep `windowStartMinutes = null`. *(Our call: one new time column instead of two; pins, sorting and the existing
  edit flow keep working off `commitTimeMinutes`.)*
- A pickup scanned with only one time is **incomplete**: that time is the close, the open is missing (null). It is
  shown in red ("set window"), like an unlocated address, and routed as if it opened at the start of the shift.
- SQLite: next migration adds `kind TEXT NOT NULL DEFAULT 'delivery'` and `window_start_minutes INTEGER` to `route_stop`.
- "Delivered" (`isDelivered`, `deliveredAt`) also means "picked up" for a pickup; the UI says "Picked up".

### Scanning

- **Deliveries | Pickups** switch above the paste box on the Scan tab. Everything added while it is on Pickups is saved
  as a pickup. Default Deliveries; the switch stays where the driver left it until the screen is left.
- **Card-aware parsing** for both kinds (paste path and camera row path): a line that holds only time(s) and no address
  belongs to the next address line that has no time of its own. One time = a delivery's commit (or a pickup's close),
  two times = a pickup's window, earlier = open, later = close. Window forms to accept: `13:00-16:00`,
  `13:00 – 16:00`, `1:00 PM - 4:00 PM`, `13h-16h`, `13h00 à 16h00`. A time on the same line as the address keeps
  working as today.
- Dedup (`isSameStop`, `mergeCaptured`) only compares stops of the same kind: a pickup never dedupes into a delivery.
  Two scans of the same pickup merge, keeping the window from the latest scan.
- The edit screen gets a Pickup switch and **From / To** fields for pickups.

### Route

Cost of a route (adds the two pickup lines to the current one):

```
cost = Σ drive minutes
     + WAIT_WEIGHT    × Σ max(0, windowStart − arrival)        // WAIT_WEIGHT = 1: a parked minute = a driving minute
     + COMMIT_WEIGHT  × Σ max(0, arrival − commit)             // deliveries only, unchanged (0.2)
     + CLOSE_PENALTY  × Σ max(0, arrival − closing)            // businesses (deliveries) and pickup window close (1000)
```

- Service starts at `max(arrival, windowStart)`; the clock after a stop is that + 3.5 min.
- Pickups skip the business-hours lookup: their window is the authority.
- **Consolidation** (`consolidateStops`) only merges stops of the same kind; pickups are never merged (two pickups at
  one address with different windows stay two stops). A pickup and a delivery at the same address are two stops with
  zero drive between them; the search does them together when the window allows.
- **Pricing stays exact.** The shortcut "the rest of the route just shifts by d" no longer holds once a later pickup
  can absorb the shift in its wait. The builder reworks it so it is still exact (for example, only shortcut when no
  stop after the rejoin point has a window open, or carry the shift through and stop at the first stop that absorbs it).
  A targeted test (like the closing-time one) proves the shortcut cannot accept a move that makes a later pickup miss
  its window.
- Result gains `waitMinutes: Record<string, number>` (per stop, > 0 only when the plan waits) and
  `missedWindowStopIds: string[]` (pickups reached after close). ETA stays the arrival time.
- Mid-shift re-optimize, delivered-first order, unlocated stops at the end: unchanged, and they apply to pickups too.
- The search-speed test keeps passing; a second benchmark day with ~15 pickups must also get within 15% of converged
  cost in 1 s of Node time.

### Load tab

- Pickups take no shelf: `assignShelves` / `relayout` split the bands over deliveries only (their stored `shelfZone`
  is ignored).
- The checklist shows a **Pickups** section after the shelf sections: stop number, address, window.
- Result alert adds "N pickups can't be made in their window" (should be 0) and "N pickups need a window" when any is
  incomplete. The total-wait line ("Plan waits 12 min in total") appears when total wait is over 5 min.

### Drive tab

- Pickup pins and cards in their own colour (`theme.ts`; purple, distinct from red/orange/blue commit tiers).
- The stop card shows "Pickup 13:00–16:00", and "Wait until 13:00" when the planned arrival is before the window.
- The "Delivered" action reads "Picked up" for pickups.

### Tests

- Parser: time line above the address attaches to it; two-time windows in each form above; a delivery card with a
  single time line; a card with the time on the address line still works; a pickup with one time is incomplete.
- Dedup and consolidation keep a pickup and a delivery at one address apart.
- Optimizer:
  - a pickup opening at 13:00 is never served before 13:00, and never after its close when an order exists;
  - with slack before a pickup and deliveries nearby, the plan does those deliveries first instead of waiting;
  - when nothing can fill the gap, the plan waits and reports it in `waitMinutes`;
  - a pickup that cannot be made is reported in `missedWindowStopIds` and the route stays complete;
  - delivery commit times still only break ties (two deliveries at equal drive: the 10:30 one first);
  - exact-pricing guard around a later pickup's wait;
  - speed on a pickup-heavy day.
- Shelves: pickups don't count in the bands.
- Migration: an existing database gains the two columns with deliveries as default.

## Left to the builder

The exact card-grouping rule for odd OCR output (blank lines, a stray header between time and address); how the
pricing shortcut is made exact; the purple shade; where the Pickups section sits if a route has no deliveries.
