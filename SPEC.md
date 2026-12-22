# SPEC.md — Air-Gapped FedEx Express Route & Load Companion (Expo / React Native for iOS)

## 1. Project Overview & Constraints

* **Objective:** Build an offline-capable iOS companion app (React Native + Expo + TypeScript) for a FedEx Express casual courier operating out of Montreal (Dorval station), developed entirely on Windows and deployed to iPhone via Expo Go / EAS Build.
* **Hard Security Constraint:** Zero integration with FedEx internal APIs, MDM, USB, or Bluetooth. All manifest ingestion happens strictly via the iPhone camera scanning the screen of the company's handheld device (**Forge** app).
* **Target Device & Stack:**
  * **Framework:** React Native with **Expo SDK 52+** (TypeScript strict mode, Expo Router)
  * **OCR & Camera:** `react-native-vision-camera` + `react-native-vision-camera-ocr-plus` (or `expo-camera` + on-device ML Kit / Apple Vision OCR frame processor)
  * **Mapping & Geocoding:** `react-native-maps` (Apple Maps provider on iOS) + Nominatim / Photon / MapKit geocoding bounded to Greater Montreal + on-device Time-Window TSP/VRPTW solver
  * **Local Persistence:** `expo-sqlite` (offline-first SQLite database for instant lookup in underground garages and industrial buildings)
  * **Testing & Verification (Windows):** `Jest` + `ts-jest` + `tsc --noEmit` for 100% local Windows verification without macOS/Xcode.

---

## 2. Core User Workflow (3 Tabs / Screens)

### Screen 1: Scroll-Capture Manifest Scanner (`app/(tabs)/scan.tsx`)

* **User Action:** User points iPhone camera at the Forge handheld screen and scrolls slowly through the digital manifest list.
* **System Behavior:**
  1. Process camera frames at ~6–8 FPS using a VisionCamera frame processor (with photo-burst fallback mode for Expo Go compatibility).
  2. **Spatial Row Grouping:** Group recognized OCR text blocks by vertical Y-axis proximity ($\Delta Y < 0.04$ normalized screen height) to reconstruct individual stop rows.
  3. **Field Extraction (Regex/Heuristics in `src/services/forgeOcrParser.ts`):**
     * **Street Address:** Extract civic number + street name + optional unit/suite (supporting English and French Quebec prefixes: `Boul`, `Blvd`, `Rue`, `Ave`, `Ch`, `Chemin`, `Place`, `Aut`, `Côte`).
     * **Commit Time:** Extract timestamps (`10:30`, `12:00`, `17:00`, `20:00`, `5:00 PM`, `8:00 PM`, or `EOD`). Default to `20:00` (`1200` minutes from midnight) if omitted.
     * **Package Count:** Extract integer count if displayed (default `1`).
  4. **Real-Time Deduplication:** Normalize addresses (lowercase, strip punctuation, standardize `boul`/`blvd`, `st`/`saint`, `ste`/`sainte`) and deduplicate against already-captured stops using Levenshtein similarity $\ge 0.85$.
  5. **Feedback:** Trigger `expo-haptics` (`Haptics.impactAsync(ImpactFeedbackStyle.Light)`) and increment live badge (`"X Stops Captured"`) only when a net-new unique stop locks in.
  6. **Manual Edit Modal:** Allow tapping any captured stop before routing to fix OCR typos, adjust commit times, add a stop manually, or delete false positives.

### Screen 2: Commit-Window Optimizer & Van Shelf Mapper (`app/(tabs)/load.tsx`)

* **User Action:** User taps **"Optimize Route"** after finishing the Forge scan.
* **System Behavior:**
  1. **Bounded Batch Geocoding (`src/services/montrealGeocoder.ts`):** Geocode all unique addresses biased/bounded to Greater Montreal (`45.40, -73.98` to `45.70, -73.45`). Cache resolved coordinates in `expo-sqlite` so repeat addresses resolve offline in `< 5ms`. Flag unresolved addresses in red for quick manual correction.
  2. **Multi-Package Consolidation:** Automatically merge stops sharing identical normalized addresses/coordinates into a single `RouteStop` with summed `packageCount`.
  3. **Time-Window Route Optimization (`src/services/commitRouteOptimizer.ts`):**
     * Partition stops into strict commit buckets:
       * **Bucket 1:** $\le 12:00$ (`10:30 AM` / `12:00 PM` Priority Overnight)
       * **Bucket 2:** $12:01 - 17:00$ (`5:00 PM` Commercial)
       * **Bucket 3:** $> 17:00$ (`8:00 PM` / `EOD` Residential)
     * Starting from Dorval Station (`45.4695, -73.7449`), run nearest-neighbor initialization followed by **2-opt local search** within each bucket, chaining the end of Bucket $N$ to the nearest start of Bucket $N+1$ while penalizing any transition that violates commit deadlines (assuming average urban speed of $32\text{ km/h} + 3.5\text{ min}$ per stop).
  4. **Van Shelf Zone Assignment (`src/services/shelfAssigner.ts`):**
     * Divide the sorted stop list ($1 \dots N$) into 6 physical van zones:
       * `Front-Left Shelf` (First ~20% of stops)
       * `Front-Right Shelf` (Next ~20%)
       * `Mid-Left Shelf` (Next ~20%)
       * `Mid-Right Shelf` (Next ~20%)
       * `Rear-Left Shelf` (Final ~20%)
       * `Rear-Floor` (Manual toggle for oversized/heavy boxes)
     * Display a searchable/filterable **Load Checklist** so the driver can search any street during morning sort and see its assigned `Stop #` and `Shelf Zone`.

### Screen 3: Active Route & "Last-50-Feet" Intel (`app/(tabs)/route.tsx`)

* **User Action:** User executes deliveries sequentially on the road.
* **System Behavior:**
  1. **Split Map + Ordered Stop Card List:** Show numbered pins color-coded by commit tier (Red = $\le 12:00$, Orange = $17:00$, Blue = $20:00$).
  2. **One-Tap External Navigation:** Button on each stop card to open turn-by-turn navigation directly in Apple Maps or Google Maps (`maps://?daddr=...` or `comgooglemaps://?daddr=...`).
  3. **Persistent "Last-50-Feet" Drop Notes (`stop_intel` SQLite table):**
     * Store notes keyed by `normalized_address` and `coordinate_hash` (rounded to 4 decimal places).
     * Automatically display a high-contrast banner whenever a stop matches a saved note from a previous shift (e.g., `"Buzzer #4021 • Rear dock off Pitfield"`).
     * Include a quick-add input on every stop card to save gate codes, loading dock instructions, or reception hours for future shifts.
  4. **Live Pace Metrics:** Calculate current Stops Per Hour (SPH) from the first completed stop and display estimated finish time.

---

## 3. Data Models & SQLite Schema (`src/types/models.ts` & `src/db/schema.ts`)

```typescript
export type ShelfZone =
  | 'Front-Left Shelf'
  | 'Front-Right Shelf'
  | 'Mid-Left Shelf'
  | 'Mid-Right Shelf'
  | 'Rear-Left Shelf'
  | 'Rear-Floor';

export interface RouteSession {
  id: string;
  createdAt: string;
  stationName: string; // Default: "Dorval (YUL)"
  isCompleted: boolean;
}

export interface RouteStop {
  id: string;
  sessionId: string;
  sequenceNumber: number;
  rawAddress: string;
  normalizedAddress: string;
  latitude: number | null;
  longitude: number | null;
  commitTimeMinutes: number; // Minutes from midnight (10:30 = 630, 17:00 = 1020, 20:00 = 1200)
  packageCount: number;
  shelfZone: ShelfZone;
  isOversized: boolean;
  isDelivered: boolean;
  deliveredAt: string | null;
  geocodeFailed: boolean;
}

export interface StopIntel {
  id: string;
  normalizedAddress: string;
  coordinateHash: string;
  noteText: string;
  updatedAt: string;
}
```

---

## 4. Directory Structure

```text
FedExCompanion/
├── app/
│   ├── _layout.tsx
│   └── (tabs)/
│       ├── _layout.tsx
│       ├── scan.tsx                # Forge OCR scroll-capture & manual stop review
│       ├── load.tsx                # Commit-window route optimizer & van shelf checklist
│       └── route.tsx               # Active map, sequential stops & Last-50-Feet notes
├── src/
│   ├── types/
│   │   └── models.ts
│   ├── db/
│   │   ├── database.ts             # expo-sqlite initialization & migrations
│   │   └── repositories.ts         # CRUD for RouteSession, RouteStop, StopIntel & geocode cache
│   ├── services/
│   │   ├── forgeOcrParser.ts       # Pure TS spatial grouping, regex extraction, Levenshtein dedup
│   │   ├── montrealGeocoder.ts     # Bounded Greater Montreal geocoding + SQLite cache
│   │   ├── commitRouteOptimizer.ts # Bucketed Nearest-Neighbor + 2-Opt VRPTW solver
│   │   └── shelfAssigner.ts        # Stop-to-shelf zone mapping logic
│   ├── components/
│   │   ├── StopRowCard.tsx
│   │   └── StopIntelModal.tsx
│   └── data/
│       └── sampleDorvalManifest.ts # 25 realistic West Island / Saint-Laurent / Lachine stops
├── __tests__/
│   ├── forgeOcrParser.test.ts
│   ├── commitRouteOptimizer.test.ts
│   └── shelfAssigner.test.ts
├── app.json
├── package.json
└── tsconfig.json
```

---

## 5. Execution & Verification Instructions for AI Agent (Windows Environment)

When implementing this specification autonomously on Windows:

1. **Project Initialization:** Scaffold an Expo TypeScript project (`npx create-expo-app@latest . --template tabs`) or configure `package.json` with `expo`, `expo-router`, `expo-sqlite`, `expo-camera`, `expo-haptics`, `react-native-maps`, and `jest` + `ts-jest`.
2. **Build Order:** Implement TypeScript Models $\rightarrow$ Pure Logic Services (`forgeOcrParser.ts`, `commitRouteOptimizer.ts`, `shelfAssigner.ts`) $\rightarrow$ Comprehensive Jest Unit Tests $\rightarrow$ SQLite Database Layer $\rightarrow$ Expo UI Screens.
3. **Test-Driven Verification Gate (Windows Native):**
   * Run `npx tsc --noEmit` and `npx jest` after completing the core services layer.
   * Unit tests must verify:
     * French/English Quebec address normalization and Levenshtein deduplication (`1234 Boul. St-Jean` vs `1234 Boul Saint-Jean`).
     * OCR spatial row grouping with noisy bounding boxes and commit time parsing (`10:30`, `5:00 PM`, `17:00`, `EOD`).
     * Route optimizer never reaching a business after its closing time when some order avoids it; commit times are a soft cost (superseded rule: see `docs/superpowers/specs/2026-12-04-route-algorithm-design.md`).
     * Pickups (scanned from Forge's Pickups tab with the Scan tab's Deliveries | Pickups switch) are served strictly inside the window printed top left on their card: never after it closes when some order avoids it, and arriving early means waiting, which costs like driving, so the route fills the gap with nearby deliveries. Pickups take no shelf band and are never merged with another stop (see `docs/superpowers/specs/2026-12-22-pickup-windows-design.md`).
     * Shelf zone distribution across all 6 van zones and oversized `Rear-Floor` overrides.
   * Fix all TypeScript errors and failing Jest tests before proceeding.
4. **Expo Go Compatibility & Mock Data Mode:**
   * Ensure the app runs cleanly in **Expo Go** on iOS without crashing if native custom dev-client modules aren't compiled yet (gracefully fall back to photo-capture OCR or mock scanner if VisionCamera native module is unavailable).
   * Include a prominent **"Load Sample Dorval Manifest (25 Stops)"** button on `scan.tsx` populated with real West Island / Saint-Laurent / Lachine addresses and mixed commit times so the entire routing, shelf-loading, and map workflow can be tested immediately on iPhone via Expo Go.