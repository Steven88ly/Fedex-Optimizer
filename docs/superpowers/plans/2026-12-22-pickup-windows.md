# Pickup Windows Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Scan pickups with their time window and route them so no pickup is done outside its window and the van rarely waits.

**Architecture:** `RouteStop` gains `kind` and `windowStartMinutes` (pickup close stays in `commitTimeMinutes`). The parser reads whole cards (a time-only line attaches to the address below it). The whole-day search gains an "early" side: service starts at `max(arrival, open)`, waiting costs like driving, arriving after close costs `CLOSE_PENALTY`; pricing stays exact around waits. Screens: a Deliveries | Pickups switch on Scan, From/To in the edit sheet, a Pickups section on Load, pickup colour and "Wait until" on Drive.

**Tech Stack:** TypeScript, Expo / React Native, expo-sqlite, Jest + ts-jest (`npx jest`, `npx tsc --noEmit`).

**Spec:** `docs/superpowers/specs/2026-12-22-pickup-windows-design.md` (builds on `2026-12-04-route-algorithm-design.md`)

## Global Constraints

- `WAIT_WEIGHT = 1`; `COMMIT_WEIGHT = 0.2` (deliveries only); `CLOSE_PENALTY = 1000` for business closing (deliveries) and pickup window close. Service 3.5 min for every stop.
- Pickup: `kind = 'pickup'`, `commitTimeMinutes` = window close, `windowStartMinutes` = window open, `null` = incomplete (routed as open from the shift start, shown red "set window").
- Pickups skip the business-hours lookup; never merged with anything in `consolidateStops`; never deduped into a delivery.
- Pickups take no shelf band.
- Copy: "Deliveries" / "Pickups" switch; "set window"; "Pickup 13:00–16:00"; "Wait until 13:00"; "Picked up"; alerts "N pickups can't be made in their window", "N pickups need a window", "Plan waits N min in total" (only when total wait > 5 min).
- Search-speed tests keep passing (1 s of Node time within 15% of converged, delivery-only day and a ~15-pickup day).

## Review Focus

1. **A company-name line between the time line and the address** (cards often name the business): the time still attaches to that address — test in Task 2.
2. **Re-optimizing mid-shift after a pickup's window has closed:** the pickup is reported in `missedWindowStopIds`, the route stays complete — test in Task 3.
3. **Two pickups at one address with different windows:** both stay, each served in its own window — test in Task 3.
4. **Rescanning a pickup whose card now shows only one time:** the complete window from the earlier scan is kept — test in Task 4.
5. **A delivery card pasted while the switch is on Pickups at an address already captured as a delivery:** a new pickup is added, the delivery is untouched — test in Task 4.

---

### Task 1: Stop kind and window in the model and database

**Files:**
- Modify: `src/types/models.ts`, `src/db/database.ts`, `src/db/repositories.ts`
- Test: `__tests__/repositories.test.ts`

**Interfaces:**
- Produces: `type StopKind = 'delivery' | 'pickup'`; `RouteStop.kind: StopKind`; `RouteStop.windowStartMinutes: number | null`; `createStop` defaults `kind: 'delivery'`, `windowStartMinutes: null`; `isPickup(s: Pick<RouteStop, 'kind'>): boolean`; `pickupNeedsWindow(s): boolean` (pickup with `windowStartMinutes == null`).
- Migration v5: `ALTER TABLE route_stop ADD COLUMN kind TEXT NOT NULL DEFAULT 'delivery'` and `ADD COLUMN window_start_minutes INTEGER`.

- [ ] **Step 1: Failing tests:** `stops keep kind and window through save and load` (a pickup with window 780–960 round-trips via `replaceStops`/`listStops`); `an existing database gains the pickup columns with deliveries as default` (DB at `user_version = 4` with a stop row inserted raw → after load, `listStops` returns it with `kind: 'delivery'`, `windowStartMinutes: null`).
- [ ] **Step 2:** `npx jest repositories` — FAIL.
- [ ] **Step 3:** Implement model fields, helpers, migration, `toStop`/`upsert`.
- [ ] **Step 4:** `npx jest` and `npx tsc --noEmit` — all pass (other tests use `createStop`, so defaults keep them green).
- [ ] **Step 5:** Commit `feat: stop kind and pickup window in model and database`.

### Task 2: Card-aware parsing and pickup windows

**Files:**
- Modify: `src/services/forgeOcrParser.ts`
- Test: `__tests__/forgeOcrParser.test.ts`

**Interfaces:**
- Produces: `ParsedStop.times: number[]` (distinct minutes found on the card, ascending; `[]` when none); `attachTimeLines(rows: string[]): string[]`; `pickupWindow(p: Pick<ParsedStop, 'times'>): { windowStartMinutes: number | null; commitTimeMinutes: number }` — two or more times → first/last; one → `{ null, that time }`; none → `{ null, DEFAULT_COMMIT_MINUTES }`. `parseManifestText` and `parseOcrBlocks` run `attachTimeLines` before `parseRow`.
- `attachTimeLines` rule: a row with time(s) and no address carries its times forward over rows that are neither an address nor a time line, and is prefixed to the first address row that has no time of its own; a new time-only row replaces a pending one; an address row with its own time drops the pending one.
- Window range forms: `13:00-16:00`, `13:00 – 16:00`, `1:00 PM - 4:00 PM`, `13h-16h`, `13h00 à 16h00` (all already matched by `TIME_RE`; the range dash/à between them must be stripped from the address).

- [ ] **Step 1: Failing tests** in `describe('cards')`:
  - `a time line above the address belongs to it` — `parseManifestText('10:30\n1234 Boul Hymus, Pointe-Claire')` → one stop, `commitTimeMinutes: 630`, `times: [630]`.
  - `reads a pickup window in each form` — each form above on its own line above `55 Ave Avro` → `times: [780, 960]`.
  - `carries the time over a company-name line` — `'13:00 - 16:00\nACME INC\n1234 Boul Hymus'` → `times: [780, 960]`.
  - `an address line with its own time keeps it` — `'13:00\n1234 Boul Hymus 10:30'` → `times: [630]`.
  - `pickupWindow` — `[780, 960]` → `{780, 960}`; `[960]` → `{null, 960}`; `[]` → `{null, 1200}`.
  - Existing same-line rows keep passing (`parseRow('1234 Boul. St-Jean 10:30').times` = `[630]`).
- [ ] **Step 2:** `npx jest forgeOcrParser` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx jest forgeOcrParser` — PASS; `npx tsc --noEmit` clean.
- [ ] **Step 5:** Commit `feat: read whole manifest cards and pickup windows`.

### Task 3: Windows in the whole-day search

**Files:**
- Modify: `src/services/commitRouteOptimizer.ts`
- Test: `__tests__/commitRouteOptimizer.test.ts`

**Interfaces:**
- Consumes: `RouteStop.kind`, `windowStartMinutes` (Task 1).
- Produces: `WAIT_WEIGHT = 1` exported; `OptimizedRoute.waitMinutes: Record<string, number>` (only entries > 0) and `OptimizedRoute.missedWindowStopIds: string[]`; `lateStopIds` and `closedLateStopIds` cover deliveries only; `closingMinutes` ignored for pickups; `consolidateStops` merges only deliveries (pickups pass through unchanged).
- Node data: `open` (pickup start, else −∞; null start → −∞), `due` (delivery commit, pickup +∞), `close` (delivery business closing or +∞; pickup window close). Service starts at `max(arrive, open)`.
- Pricing exactness: the "rest just shifts by d" shortcut uses the clock shift *after* each node at and past the rejoin point; return exactly when the shift is 0; apply the slack shortcut and the d ≥ 0 lower bound only when no later node has a finite `open` (precompute `lastWaitable`); otherwise keep walking.

- [ ] **Step 1: Failing tests** in `describe('pickups')`:
  - `never serves a pickup before its window opens` — pickup next to the start with open 600, close 960; start 540; ETA arrival may be before 600 but service waits: `waitMinutes` or another stop first; assert reported start of service ≥ 600 via `etaMinutes[p] + (waitMinutes[p] ?? 0) >= 600`.
  - `does nearby deliveries instead of waiting` — start 540, pickup opening 600 at ~1 km, eight deliveries within 1 km: pickup not first and `Object.values(waitMinutes)` sums to < 5.
  - `waits when nothing can fill the gap` — only a pickup opening 600 near the start: `waitMinutes.p` ≈ 60 − drive, route complete.
  - `serves a far pickup before its window closes` — like the business test: houses near start, pickup ~24 km away open 660 close 720, start 660 → `etaMinutes.p < 720`, `missedWindowStopIds` empty.
  - `reports a pickup it cannot make and keeps the route` — window closes 545, two hours away.
  - `reports a closed window when re-optimizing mid-shift` (Review Focus 2) — `startMinutes: 1000`, pickup close 960 → in `missedWindowStopIds`.
  - `keeps two pickups at one address with different windows` (Review Focus 3) — same normalizedAddress and coords, windows 600–660 and 900–960, plus deliveries: both present after `consolidateStops`, each service start inside its window.
  - `never merges a pickup into a delivery at the same address` — `consolidateStops` keeps both.
  - `delivery commit times only break ties` — two deliveries at equal drive from start in opposite directions, 10:30 and EOD: the 10:30 one first.
  - `pricing stays exact around a later pickup's wait` — hand-built `travel` table like the existing closing-time guard, where skipping the suffix would mis-price because a later pickup absorbs (or fails to absorb) the shift; 60 s budget; asserts the window-respecting order. Verify by mutating the `lastWaitable` condition away that this test fails.
  - `search speed with pickups` — same clustered day as the existing speed test with 15 of the 150 stops turned into pickups with 2–3 h windows between 10:00 and 17:00: 1 s budget within 15% of converged cost (cost function in the test includes waits and window misses).
- [ ] **Step 2:** `npx jest commitRouteOptimizer` — new tests FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx jest` — all pass; `npx tsc --noEmit` clean.
- [ ] **Step 5:** Commit `feat: pickup windows and waiting cost in the route search`.

### Task 4: Capture merge by kind, and the Scan tab switch

**Files:**
- Create: `src/services/captureMerge.ts`
- Modify: `app/(tabs)/scan.tsx`
- Test: `__tests__/captureMerge.test.ts`

**Interfaces:**
- Consumes: `ParsedStop.times`, `pickupWindow` (Task 2); `StopKind`, `createStop` (Task 1).
- Produces: `mergeScanned(existing: RouteStop[], parsed: ParsedStop[], kind: StopKind, sessionId: string): { stops: RouteStop[]; added: number }` — the merge logic now inline in `scan.tsx` `ingestText`, moved here unchanged for deliveries; compares only stops of the same `kind`; new pickups get `pickupWindow(p)`; a rescanned pickup takes the new window when it is complete, else keeps the stored one; any window change resets `sequenceNumber` to 0.
- Scan tab: a two-segment switch "Deliveries | Pickups" above the paste box (state in the screen, default Deliveries) passed to `mergeScanned`; list rows show "PU 13:00–16:00" for pickups and "set window" in red for `pickupNeedsWindow`.

- [ ] **Step 1: Failing tests:** `adds deliveries and merges rescans as before` (commit min, package max, cut-city adoption); `a pickup at a delivery's address is added, the delivery untouched` (Review Focus 5); `a new pickup gets its window`; `a one-time pickup rescan keeps the full window` (Review Focus 4); `a full-window rescan fixes an incomplete pickup and resets the route order`.
- [ ] **Step 2:** `npx jest captureMerge` — FAIL.
- [ ] **Step 3:** Implement `captureMerge.ts`; switch `scan.tsx` to it and add the switch and row badges.
- [ ] **Step 4:** `npx jest` and `npx tsc --noEmit` — pass.
- [ ] **Step 5:** Commit `feat: scan pickups with a Deliveries/Pickups switch`.

### Task 5: Load tab, shelves and the edit sheet

**Files:**
- Modify: `src/services/shelfAssigner.ts`, `app/(tabs)/load.tsx`, `src/components/StopEditModal.tsx`
- Test: `__tests__/shelfAssigner.test.ts`

**Interfaces:**
- Consumes: `isPickup`, `pickupNeedsWindow` (Task 1); `OptimizedRoute.waitMinutes`, `missedWindowStopIds` (Task 3).
- `assignShelves`: bands over non-oversized deliveries only; pickups keep their stored `shelfZone` untouched.
- Load: hours lookup over undelivered located **deliveries** only; checklist sections: shelf zones (deliveries), then "Pickups" (stop number, address, "13:00–16:00"); alert lines per Global Constraints.
- Edit sheet: "Pickup" switch; when on, "From" and "To" fields (parsed like the commit field; To required, From blank = incomplete); toggling kind or changing the window resets `sequenceNumber` to 0.

- [ ] **Step 1: Failing test:** `pickups take no shelf band` — 10 deliveries + 3 pickups interleaved in route order: deliveries split 2 per shelf over the 5 shelves, pickups' `shelfZone` unchanged.
- [ ] **Step 2:** `npx jest shelfAssigner` — FAIL.
- [ ] **Step 3:** Implement `assignShelves` change, Load screen, edit sheet.
- [ ] **Step 4:** `npx jest` and `npx tsc --noEmit` — pass.
- [ ] **Step 5:** Commit `feat: pickups on the Load tab and in the edit sheet`.

### Task 6: Drive tab

**Files:**
- Modify: `src/ui/theme.ts`, `app/(tabs)/route.tsx`

**Interfaces:**
- Consumes: `isPickup` (Task 1).
- `theme.ts`: palette gains `pickup` (light `#AF52DE`, dark `#BF5AF2`, iOS purple); `tierColor` returns it for pickups.
- Drive: pins and badges via `tierColor`; focus card meta reads "Pickup 13:00–16:00" instead of "Due …" and adds "· Wait until 13:00" when the current time is before the window; slide label "Slide when picked up"; list checkbox label "Picked up …".

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** `npx tsc --noEmit` clean and `npx jest` pass.
- [ ] **Step 3:** Commit `feat: pickups on the Drive tab`.
