# Roadmap

Planned improvements to **FBSimCity**, grouped into four areas:

1. **[Engine Accuracy (`js/sim.js` vs `src/jrd/`)](#part-1--engine-accuracy-jssimjs-vs-srcjrd)** — closing the gap between [`js/sim.js`](../js/sim.js) and Firebird's actual C++ implementation in `src/jrd/`.
2. **[Simulation & Interactive Features](#part-2--simulation--interactive-features)** — new districts, controls, scenarios, and tighter integration with the [`firebird-wasm`](https://github.com/mariuz/electric-firebird) engine in the [machine room](../machine/).
3. **[Rendering & Visual Readouts (`js/render.js`)](#part-3--rendering--visual-readouts-jsrenderjs)** — sharper isometric picking, depth sorting, and on-canvas subsystem visualisations.
4. **[Interface & UX (`js/ui.js`, `css/style.css`)](#part-4--interface--ux-jsuijs-cssstylecss)** — non-overlapping panels, custom query tracing, time-series scrubbing, and shareable deep-links.

Every accuracy item in Part 1 corresponds to a simplification currently recorded in
[`docs/KNOBS.md`](KNOBS.md).

---

## Part 1 — Engine Accuracy (`js/sim.js` vs `src/jrd/`)

### 1. [x] Real OIT / OAT / OST progression & gap-triggered sweep (`tra.cpp`, `vio.cpp`) — *Completed*
- **Today in `sim.js`:** When no long-running transaction or `gbak` pins the
  markers, `refreshMarkers()` sets `s.oit = s.oat` immediately on every commit,
  and automatic sweep runs on a wall-clock timer (`sweepTimer >= sweepInterval`)
  even when the transaction gap is zero.
- **In Firebird (`src/jrd/tra.cpp`):**
  - **OAT** (Oldest Active) advances as soon as the oldest active transaction
    commits.
  - **OST** (Oldest Snapshot) tracks the oldest `OAT` observed when any still-running
    snapshot transaction started — the true visibility horizon below which
    record versions are unreachable.
  - **OIT** (Oldest Interesting) stays pinned at the oldest rolled-back (or
    uncommitted) transaction in the TIP until **sweep** completes a full pass
    and advances the header page's `hdr_oldest_transaction` up to `OST`.
  - Automatic sweep is triggered when `OST − OIT` crosses `MON$SWEEP_INTERVAL`
    (default `20 000` transactions, scaled in the model), not by a wall clock.
- **Improvement:** Track `ost` alongside `oit`, `oat`, and `next`; advance
  `oit` only when sweep finishes (or when no rollbacks occurred in the gap);
  trigger automatic sweep from `ost − oit >= sweepInterval`.

### 2. [x] Back-version chain traversal cost for readers (`VIO_chase_record_version`) — *Completed*
- **Today in `sim.js`:** A pinned OIT grows the `Record Version Towers` and
  paints them red, but a `SELECT` particle pays the same dwell time and page
  fetches against a 26-version chain as against a 1-version chain. As a result,
  a stuck OIT does not slow down `SELECT` queries in the **Latency** panel.
- **In Firebird (`src/jrd/vio.cpp`):** Every reader that touches a row with
  back versions must walk the delta chain (`MON$BACKVERSION_READS`) until it
  reaches a version visible to its snapshot, often fetching extra data pages
  when back versions spill off-page.
- **Improvement:** Have each `SELECT` and `UPDATE` target a specific table
  (`s.tables[i]`) and add back-version walk latency (`version` + extra
  `cacheAccess` fetches) proportional to the number of versions newer than the
  reader's snapshot or awaiting GC. Watching `SELECT` p95 climb in the Latency
  panel as towers redden makes the consequence of a stuck OIT quantitative.

### 3. [x] Cooperative vs background garbage collection (`GCPolicy`) — *Completed*
- **Today in `sim.js`:** `coopGC()` removes one version from a random table on
  35% of cache hits if nothing pins the OIT, at zero I/O or latency cost to the
  reader.
- **In Firebird (`src/jrd/vio.cpp`):**
  - **`cooperative`** (Classic default, and the policy `firebird-wasm` sets in
    the DPB): the reader that trips over dead back versions (`txn < OST`)
    purges them inline, paying the page mark and dirty-buffer cost itself.
  - **`background`** (SuperServer component of `combined`): readers flag pages
    in `gc_record` bitmaps and a background GC thread cleans them asynchronously.
- **Improvement:** Add a `GCPolicy` control (`cooperative`, `background`,
  `combined`) and charge inline cooperative purges to the reader's `version`
  latency bucket and dirty-page marks.

### 4. [x] Careful writes precedence graph & `Forced Writes` switch (`cch.cpp`, `pio`) — *Completed*
- **Today in `sim.js`:** `flushDirty(s, 1)` flushes the first dirty buffer at
  commit, and forced writes are permanently on.
- **In Firebird (`src/jrd/cch.cpp`):**
  - Crash safety without a WAL relies on a **precedence graph**
    (`CCH_precedence`): before writing page `B` (e.g. a pointer page, index
    split, or primary record pointing to a back-version page `A`), `CCH` must
    flush page `A` first so no on-disk pointer ever dangles.
  - **`MON$FORCED_WRITES`** (`on` / `off`) controls whether writes are
    synchronous (`O_SYNC` / `FILE_FLAG_WRITE_THROUGH`) or buffered by the OS
    and flushed periodically by the cache writer.
- **Improvement:** Track parent→child precedence edges between dirtied cache
  slots (visualised as brief arcs in `Page Cache Plaza` when a commit flushes a
  dependency chain) and expose a **Forced writes** toggle so users can see the
  trade-off between commit latency and crash exposure.

### 5. [x] Real per-table lock queues, `WAIT` / `NO WAIT`, and wait-for cycles (`lock.cpp`) — *Completed*
- **Today in `sim.js`:** Lock contention at `Lock Manager Tower` is a flat 22%
  probability per write, and deadlocks are a flat 6% of waits.
- **In Firebird (`src/jrd/lock/lock.cpp`):** Writers conflict only when
  updating the same record/relation, wait in an actual lock queue (`WAIT`
  with optional `LOCK TIMEOUT`) or abort immediately (`NO WAIT`), and deadlocks
  arise only when two transactions form a cycle in the wait-for graph, which
  the deadlock scan resolves after `DeadlockTimeout`.
- **Improvement:** Assign each writer a target table (with configurable
  hot-row skew), queue conflicting writers behind the actual lock holder on
  that table, detect real two-party wait cycles for deadlock rollbacks, and
  add a `WAIT` / `NO WAIT` transaction option.

### 6. [x] Cost-based optimizer choice & index selectivity (`opt.cpp`, `btr.cpp`) — *Completed*
- **Today in `sim.js`:** Whether a `SELECT` visits `B-Tree Gardens` or the
  `Sort Yard` is a 50/50 coin flip.
- **In Firebird (`src/jrd/opt.cpp`):** The optimizer inspects index
  selectivity (`RDB$STATISTICS`) and query predicates to choose between index
  bitmap scans (`Index … Scan -> Bitmap -> Table Access By ID`), navigational
  index walks, or natural scans followed by an external merge sort.
- **Improvement:** Tie index vs natural-scan-plus-sort routing to table index
  selectivity (including stale statistics after bulk writes and `SET STATISTICS
  INDEX`).

### 7. [x] Commit-order snapshots (`READ COMMITTED READ CONSISTENCY` in Firebird 4+) — *Completed*
- **Today in `sim.js`:** Visibility is modeled as a simple `txn < OIT`
  comparison.
- **In Firebird 4+:** `READ COMMITTED READ CONSISTENCY` is the default
  isolation mode for read-committed transactions, guaranteeing statement-level
  snapshot consistency even in the presence of concurrent writes, and restarting
  a write conflict against the newly committed version.
- **Improvement:** Model statement-level snapshot reads and write-conflict
  restarts under `READ COMMITTED READ CONSISTENCY` vs `SNAPSHOT` (`CONCURRENCY`).

---

## Part 2 — Simulation & Interactive Features

### 8. [x] Prepared statement cache (`StatementCacheSize`) — *Completed*
- **Why:** Currently every particle walks `Lexer → Parser → BLR Generator →
  Compiler & Optimizer`, so `Parse & compile` takes ~47% of every query's work
  time. Since Firebird 3.0+ (and `firebird-wasm`'s 64-entry statement cache and
  `db.prepare()`), repeated statements hit the compiled statement cache and
  jump straight from `Y-Valve Gate` to `Execution Hall` with pre-compiled BLR.
- **What you will see:** A **Statement cache** slider (`off` .. `100% hit`).
  Cached particles turn violet at the Y-valve and take a shortcut expressway
  straight to `Execution Hall`, collapsing the `Parse & compile` bar in the
  Latency panel.

### 9. [x] Server architecture switch: SuperServer vs Classic / SuperClassic — *Completed*
- **Why:** Firebird's three server architectures (`SuperServer`,
  `SuperClassic`, `Classic`) behave very differently in the cache and lock
  districts:
  - **SuperServer:** One shared `Page Cache Plaza`, in-process lock table,
    background GC thread.
  - **Classic / SuperClassic:** Each attachment has its own private page cache
    (drawn as partitioned mini-plazas), cooperative GC, and cross-connection
    cache coherence enforced by the `Lock Manager Tower` via **ASTs
    (Asynchronous System Traps)** — when attachment A wants to modify a page
    cached by attachment B, a blocking AST forces B to flush and release the
    page first.
- **What you will see:** Switching to **Classic** partitions the cache plaza,
  lights up AST signals between the `Lock Manager Tower` and `Page Cache
  Plaza`, and adds a new operator decision (*"SuperServer vs SuperClassic under
  a memory budget"*).

### 10. [x] Live telemetry bridge from the Machine Room (`firebird-wasm` 0.12.0) — *Completed*
- **Why:** With `firebird-wasm` 0.12.0 exposing `db.databaseInfo()`
  (`oldestTransaction`, `oldestActive`, `oldestSnapshot`, `nextTransaction`,
  `fetches`, `reads`, `writes`, `marks`, `allocatedPages`) and
  `db.explain(sql, { detailed: true })`, the city no longer has to stay completely
  disconnected from the real engine.
- **What you will see:** An optional **"Live engine mode"** dock that boots the
  `firebird-wasm` worker inside the city page itself:
  - Typing a query (or clicking a preset workload) calls `db.explain()` to
    route the particle through the exact districts the real optimizer chose
    (`B-Tree Gardens` for `INDEX`, `Sort Yard` for `SORT`, `Record Version
    Towers` for `UPDATE`/`INSERT`/`DELETE`).
  - The Transaction Hall facade and stats bar display the real engine's
    `OIT / OAT / OST / Next` and `MON$IO_STATS` / `databaseInfo()` deltas after
    each statement.

### 11. [x] Additional Operator Decisions — *Completed*
- **Stale index statistics after bulk load:** Run `SET STATISTICS INDEX` now
  (brief metadata lock + scan) or let queries keep choosing a bad plan.
- **Temp space exhaustion under concurrent sorts:** Raise `TempCacheLimit`
  (risking OS memory pressure) or throttle report queries spilling to disk.
- **Unindexed foreign key on child table:** Add the supporting index online or
  suffer table-scan lock waits on parent deletes.

---

## Part 3 — Rendering & Visual Readouts (`js/render.js`)

### 12. [x] Exact isometric polygon hit-testing & per-tower MVCC inspection — *Completed*
- **Today in `render.js`:** `pick()` tests a 2D axis-aligned bounding box
  (`x0..x1`, `y0..y1`) around the 8 projected vertices of each building, and
  only attaches `building` metadata to the first `Record Version Tower`
  (`i === 0 ? m : null`). Clicking near diagonal edges of adjacent buildings
  (`lexer` / `parser` / `blrgen`) or clicking one of the other 11 MVCC towers
  either mis-picks a neighbour or opens the generic `mvcc` building card.
- **Improvement:**
  - Replace the 2D AABB check in `pick()` with point-in-polygon tests against
    the three visible isometric quads (top, left, right faces) in reverse
    painter order.
  - Make each of the 12 `Record Version Towers` (`s.tables[0..11]`) individually
    hoverable and clickable, showing a tooltip and inspector breakdown of that
    table's current version count, oldest `minTx`, and how many versions are
    eligible for GC (`tx < OIT`).

### 13. [x] Discrete version-slab rendering on `Record Version Towers` — *Completed*
- **Today in `render.js`:** Each tower in `Record Version Towers` is drawn as a
  single solid-coloured box of height `0.5 + t.versions * 0.28` that shifts
  uniformly from blue to amber to red as `t.versions` grows.
- **Improvement:** Render each record version as a stacked horizontal slab (like
  floors of a skyscraper), colouring the primary head version cyan/blue,
  visible snapshot back-versions (`tx >= OIT`) amber, and dead unreachable
  back-versions (`tx < OIT`) crimson. When cooperative GC or the sweeper cleans
  a table, the dead bottom slabs visibly crumble/dissolve while live slabs
  settle down.

### 14. [x] On-canvas subsystem micro-visualisations (`btr`, `sort`, `lock`, `cache`) — *Completed*
- **Today in `render.js`:** Several key districts (`B-Tree Gardens`, `Sort Yard`,
  `Lock Manager Tower`) are rendered as static decorative roofs whose visual
  state barely changes under load.
- **Improvement:**
  - **`B-Tree Gardens` (`btr`):** Draw a glowing root → internal → leaf node
    fanout tree on the garden terrace that lights up the traversed path whenever
    a `SELECT` particle performs an index lookup (and flashes an index-split
    pulse on heavy `UPDATE`/`INSERT` traffic).
  - **`Sort Yard` (`sort`):** Render merge-sort run stacks in the yard; when
    concurrent sorts exceed `TempCacheLimit`, draw an animated spill chute sending
    temporary run blocks down to `Disk & OS Cache` (`pio`).
  - **`Lock Manager Tower` (`lock`):** Render waiting writer particles orbiting
    or queued in holding bays around the tower base, and draw glowing red
    wait-for arcs between contending transactions when a deadlock cycle forms.
  - **`Page Cache Plaza` (`cache`):** Overlay LRU heat borders on hot slots, a
    pin icon on buffers currently held by an active cursor, and brief precedence
    arcs between dirty slots when `flushDirty` writes ordered pages to `pio`.

### 15. [x] Particle motion trails, shape encoding, and topological depth sorting *(Completed)*
- **Today in `render.js`:**
  - Queries are plain circles distinguished only by fill colour (`SELECT` blue,
    `UPDATE` orange, `ROLLBACK` red), which is harder to distinguish under
    colour-vision deficiency or at high `Time warp` (`2×` / `4×`).
  - `collectDrawables()` sorts buildings and particles by a single scalar sum
    (`key = x + w + y + d`), which can occasionally cause particles on adjacent
    roads to clip through elongated building facades (`Transaction Hall` or
    `Page Cache Plaza`).
- **Improvement:**
  - Give particles short tapered motion tails and distinct silhouettes / badges
    (circle for `SELECT`, diamond/chevron for `UPDATE`, hollow ring for
    `Sweep`, X-burst for `ROLLBACK` / deadlock abort).
  - Use an isometric interval / topological depth sort so road particles never
    clip behind buildings that are geometrically behind them.

---

## Part 4 — Interface & UX (`js/ui.js`, `css/style.css`)

### 16. [x] Unified right-hand inspector drawer & collision-free dock layout *(Completed)*
- **Today in `ui.js` & `style.css`:**
  - `#info-panel` and `#decide-dock` both anchor at `top: 60px; right: 12px` and
    forcibly close each other when opened, so you cannot read a building's
    `src/jrd/` notes while evaluating an Operator Decision.
  - `#latency-dock` (`left: 12px; bottom: 46px`) overlaps the bottom of
    `#controls` (`top: 60px; left: 12px`) on viewports shorter than ~820 px.
- **Improvement:** Consolidate the right-hand overlays into a docked,
  collapsible inspector rail with tabs (**District Info**, **Decisions**,
  **Latency**, **Trace**) and allow panels to stack cleanly without covering
  `#controls` or the city center.

### 17. [x] Selectable query trace profiles & step-by-step replay controls *(Completed)*
- **Today in `ui.js`:** Clicking **Trace** (`#btn-trace`) always spawns a
  generic `UPDATE` (`spawnQuery(s, true)`) with `deadlock = false`, and the
  trace bar only follows the particle in real time until it exits.
- **Improvement:**
  - Add a trace selector dropdown next to **Trace**:
    - *`SELECT` (Index lookup via `B-Tree Gardens`)*
    - *`SELECT` (Natural scan + `Sort Yard` merge)*
    - *`UPDATE` (Cache miss + dirty-page mark + TIP commit)*
    - *`UPDATE` (Lock wait / deadlock rollback at `Lock Manager Tower`)*
  - Add **Step back / Step forward / Pause at next district** buttons on the
    `#trace-bar` so learners can freeze the city at each stage of a query's life
    and click directly into that building's C++ source references.

### 18. [x] Expandable time-series telemetry drawer & hover readouts *(Completed)*
- **Today in `ui.js`:** The bottom `#stats` bar draws three `64×18` px
  sparklines (`#sp-qps`, `#sp-hit`, `#sp-vers`) with no axis labels, hover
  values, or correlation view.
- **Improvement:** Allow clicking any metric in `#stats` to expand a
  time-series telemetry drawer plotting synchronized 3-minute histories of
  **QPS**, **Cache hit %**, **OIT / OAT / OST gap**, **Total record versions**,
  and **p50 / p95 latency**, complete with vertical markers showing where a
  scenario started, a sweep ran, or an Operator Decision was applied.

### 19. [x] One-click "Copy shareable link" button & live URL sync *(Completed)*
- **Today in `ui.js`:** `applyDeepLink()` supports rich URL parameters
  (`?scenario=...&theme=...&warp=...&panel=...&dock=...&lock=1`), and the
  machine room supports `?seq=...`, but there is no button in the UI to export
  the current simulation state as a shareable link.
- **Improvement:** Add a **Share / Copy link** button in `#topbar` that serialises
  the active scenario, theme, time warp, open dock/panel, and slider overrides
  into the URL (`history.replaceState`) and copies it to the clipboard with a
  toast confirmation.

### 20. [x] District quick-jump bar & responsive mobile bottom-sheet layout *(Completed)*
- **Today in `style.css`:** On narrow/tablet screens (`< 900 px`), `#topbar nav`
  and `#stats` wrap into multiple rows, leaving a cramped viewport between the
  floating `#controls` and `#info-panel` overlays.
- **Improvement:**
  - Add a compact keyboard/click **District jump bar** (`1–9` hotkeys or pill
    strip) that smoothly pans and zooms the camera to any of the 15 engine
    buildings.
  - On narrow viewports, collapse `#controls` and `#info-panel` into swipeable
    bottom sheets so the isometric canvas keeps full screen height.

---

## Part 5 — Engine Accuracy & `firebird-wasm` `0.13.0+` Integration (`js/sim.js`, `machine/`)

### 21. [x] Live `db.sweep()`, `db.introspect()`, and Firebird 6 schema-qualified plan bridge (`firebird-wasm` `0.13.0`) *(Completed)*
- **What `firebird-wasm` `0.13.0` adds:**
  - `db.sweep()` (`isc_dpb_sweep` via `IAttachment`): invokes garbage-collection
    sweep directly inside the WebAssembly engine and advances `OIT` to `OST`.
  - `db.introspect()` & `migrate()`: queries `RDB$RELATIONS`,
    `RDB$RELATION_FIELDS`, and `RDB$INDICES` to return structured catalog
    metadata.
  - Firebird 5.0 LTS & Firebird 6.0 WASM build matrix, where Firebird 6 plans
    emit schema-qualified identifiers (`Table "PUBLIC"."MGA_DEMO"`) and
    `db.databaseInfo()` normalizes `OAT`/`OST` to `OIT` before the first
    transaction starts.
- **Improvement:**
  - Add a **Sweep** button (`#sweep` calling `db.sweep()`) and an **Introspect
    catalog** sequence (`db.introspect()`) in `machine/`, broadcasting sweep and
    catalog telemetry over `BroadcastChannel('fbsimcity-telemetry')` so the
    city's sweep truck and `Metadata Library (RDB$)` react in real time.
  - Parse Firebird 6 schema-qualified table names (`"PUBLIC"."TABLE"`) in
    `Sim.spawnExplainedQuery()` and map them deterministically to the city's 12
    tables (`T0..T11`).

### 22. [x] Cursor batch streaming (`PreparedStatement.queryStream()`) & segmented BLOB I/O (`IBlob`) — *Completed*
- **Today in `sim.js`:** Every `SELECT` returns a single monolithic result
  particle from `Execution Hall` → `Y-Valve Gate` → `Client Harbor`, and BLOB
  pages are not distinguished from regular data pages.
- **Completed:**
  - Modeled `PreparedStatement.queryStream({ fetchSize })` (`firebird-wasm`
    `0.13.0`) via `Sim.spawnCursorStream()` and cursor batch sub-particles:
    long-running cursor queries hold their snapshot (`OST`) open while emitting
    a train of batch-fetch sub-particles (`s.cursorBatches`) between `EXE`,
    `Y-VALVE`, and `REMOTE`.
  - Modeled segmented BLOB reads/writes (`openBlobStream` / `createBlobStream` in
    `src/jrd/blb.cpp`) via `Sim.spawnBlobStream()`: large payloads allocate
    dedicated BLOB pages on the `Database File (PIO)` (`s.blobSegments`,
    `s.blobFlash`) and stream segments without evicting hot relational index
    pages.

### 23. [x] Durable write-queue (`FB_WRITE_QUEUE$`) & optimistic pre-image rollback modeling — *Completed*
- **What `firebird-wasm` `0.13.0` adds:** `createWriteQueue()` persists pending
  offline mutations in `FB_WRITE_QUEUE$` and rolls back local optimistic
  state using captured pre-images when a server conflict occurs.
- **Completed:** Added an interactive **Local-first write queue** mode at `Client
  Harbor` (`Sim.setWriteQueueMode`, `Sim.enqueueWrite`, `Sim.flushWriteQueue`)
  showing mutations staged in `FB_WRITE_QUEUE$` (`s.writeQueue`), flushed in
  ordered batches through `Y-Valve Gate` (`s.writeQueueFlushed`), and rolled
  back cleanly via pre-image restoration (`s.preimageRollbacks`) when a conflict
  or `NO WAIT` abort occurs.

### 24. [x] Firebird 5.0 parallel sweep / index workers & Firebird 6.0 SQL schemas (`PUBLIC`) — *Completed*
- **Today in `sim.js`:** Sweep is always a single truck touring `T0..T11`
  sequentially over 4 seconds, and `Metadata Library` treats all tables as a
  flat namespace.
- **Completed:**
  - Modeled Firebird 5.0's `ParallelWorkers` (`firebird.conf`, `Sim.setParallelWorkers(s, 1..4)`):
    allows `1–4` parallel sweep / index-build workers that partition the 12
    `Record Version Towers` concurrently (drawn as parallel sweep trucks on the
    canvas), cutting sweep duration proportionally at the cost of higher `Page
    Cache Plaza` & `Database File` I/O pressure (`s.sweepPageReads`).
  - Added Firebird 6.0 `SCHEMA` namespaces (`PUBLIC`, `APP`, `AUDIT` via
    `Sim.setActiveSchema` and `t.qualifiedName`) displayed across the `Metadata
    Library (RDB$)`, `Compiler & Optimizer (CMP)`, and `Record Version Towers`
    inspector panels and hover readouts.

### 33. [x] `firebird-wasm` 0.20.3 logical replication, journal compaction, DDL guard & telemetry in the Machine Room & Journal Yard — *Completed*
- **What `firebird-wasm` 0.20–0.20.3 adds:** library-level logical replication —
  `replicateDatabases()`, PSQL capture triggers writing `FB_REPL_JOURNAL$`
  with LSNs (`installTriggers: true` on `>= 0.20.2`), subscriber watermarks
  (`FB_REPL_WATERMARKS$`), replication slots and `pruneAcked()`
  (`FB_REPL_SLOTS$`), `compactJournal()` / `applyRetentionPolicy()` (`0.20.3`),
  `checkReplicationSchemaCompatibility()` / `resolveDdlConflict()` (`0.20.3`),
  `createReplicationMetricsCollector()` / `formatPrometheusReplicationMetrics()`
  (`0.20.3`), `promoteReplica()`, `rewindToLsn()`, a dead-letter queue
  (`FB_REPL_DLQ$`) and AES-256-GCM + gzip segments.
- **Machine Room:** **Replicate**, **Promote** and **Rewind** buttons run
  the real API between two separate engine databases (own worker, own
  IndexedDB store), verify schema alignment via
  `checkReplicationSchemaCompatibility()`, capture writes into the journal via
  the PSQL trigger `FB_REPL_TRG_REPL_DEMO$`, coalesce superseded per-row
  mutations via `compactJournal()`, render `replicator.stats()` lag
  before/after, slots and the prune horizon, sample telemetry via
  `createReplicationMetricsCollector().collect()`, and compute every verdict
  from the returned numbers. Each run broadcasts `{ replication }` telemetry to
  the city.
- **City model (`sim.js`):** the Journal Yard tracks head LSN, replica
  watermark, retained entries, compacted mutations (`Sim.replCompactJournal`),
  DDL schema drift & remediation (`Sim.replCheckSchema`), and structured
  telemetry snapshots (`Sim.replMetricsSnapshot`), alongside `Sim.replPruneAcked`,
  `Sim.toggleLaggingSlot`, `Sim.replPromote` (refused while lagging unless
  forced), `Sim.replRewind` (not replicated — leaves the replica diverged),
  `Sim.setReplPoison` / `Sim.replRetryDlq` and `Sim.setReplEncryption`, all
  operable from the Journal Yard and Replica Database inspectors.
- **Honesty note:** this is distinct from Firebird 4+'s engine replication
  (`replication.conf`, `Publisher.cpp`), which the Journal Yard still models
  for segment shipping and `disable_on_error`; both pages say so.
- **Upstream engine fixes (`0.20.2` / `0.20.3`):** the real-engine issues found
  while wiring `0.20.1` (`"PUBLICATION"` reserved-word quoting, `SET TERM ^ ;`
  wrapping for PSQL triggers, and `FB_REPL_LSN_GEN$` coordination between
  triggers and `captureTableChanges()`) were fixed upstream in `firebird-wasm`
  `0.20.2`, and `0.20.3` added pre-publish engine verification along with
  compaction, DDL compatibility checks, and Prometheus/OTel metrics.
  `firebirdSafe()` remains in `machine/machine.js` as an idempotent fallback
  for older `0.20.1` bundles.

---

## Part 6 — Next-Gen 3D Rendering: Three.js & WebGPU (`js/render-webgpu.js`, `js/render.js`)

### 25. [x] Pluggable Three.js `WebGPURenderer` backend with seamless WebGL2 / Canvas2D fallback — *Completed*
- **Today in `render.js`:** The entire city is drawn in immediate-mode 2D
  Canvas (`ctx.beginPath` / `ctx.fill` per prism face), which limits lighting,
  shadows, and high-entity counts.
- **Improvement:**
  - Introduce a clean renderer adapter (`Render.setBackend("webgpu" | "canvas2d")`)
    backed by **Three.js `WebGPURenderer`** (automatically falling back to
    `WebGLRenderer` or the zero-dependency `Canvas2D` renderer when WebGPU is
    unavailable or in headless tests).
  - Match the orthographic isometric projection (`Render.TW = 20`,
    `Render.TH = 10`, `Render.TZ = 14`) 1:1 so `Camera`, `Render.pick`, and
    `Render.pickTower` coordinates stay identical across 2D and 3D modes.

- **Completed:** opt-in with `?renderer=webgpu`; the default page is unchanged
  and still makes no network calls. `Render.setBackend("webgpu" | "canvas2d")`
  switches backends; [`js/render-webgpu.js`](../js/render-webgpu.js) lazy-loads
  a vendored, minified Three.js bundle (`js/vendor/three.webgpu.min.js`, built
  from three r187 with esbuild, MIT licence alongside) and uses
  `WebGPURenderer`, which falls back to its WebGL 2 backend by itself. If the
  bundle cannot load or initialise, `Render3D.init()` resolves to `null` and
  Canvas2D keeps running.
- **Layers:** `#city` (2D ground and pits) → `#city-3d` (buildings, version
  towers and particles) → `#city-overlay` (roof micro-visualisations and
  labels). Only `#city` takes pointer events, so `Render.pick()` and
  `Render.pickTower()` are untouched.
- **1:1 projection:** the 3D camera's view matrix *is* `Render.proj()`
  (`TW = 24`, `TH = 12`, `TZ = 16`, read from the 2D renderer rather than
  duplicated) with depth `wx + wy + wz`, so the depth buffer orders geometry
  exactly like the painter's algorithm. Verified against Canvas2D screenshots.
- **Not yet:** one mesh per slab and particle (item 26 moves these to
  `InstancedMesh`); no glow, bloom or shadows (item 27); particle trails stay
  2D-only.
### 26. [x] GPU-instanced version slabs, cache buffers, and particles (`THREE.InstancedMesh` + WebGPU storage buffers) — *Completed (cache plaza stays 2D)*
- **Today in `render.js`:** Every cache slot (`128`), version slab (`12 × 26`),
  and particle (`300`) issues separate CPU path calls every frame.
- **Improvement:**
  - Batch all `Record Version Tower` slabs, `Page Cache Plaza` slots, `Database
    File` page cells, and query particles into `THREE.InstancedMesh` (and
    WebGPU storage/instance buffers updated via typed arrays), supporting
    `5,000+` concurrent particles at `120 fps` with zero per-frame garbage
    allocation.

- **Completed:** in `?renderer=webgpu` mode every box (buildings, tower plinths
  and each record-version slab) is one `InstancedMesh` (capacity 2048) and each
  particle shape (circle, diamond, X-burst) is another (6000 each), so a frame
  is four draw calls however many slabs and queries exist. Per-instance
  matrices and colours are written straight into the typed arrays — no
  per-frame objects — and face shading is baked into the box geometry as vertex
  colours so one material serves every colour. Verified at 5,000 simultaneous
  particles with nothing dropped. (Timing was measured on a software GL
  rasteriser only, so there is no fps claim here.)
- **Not done:** the Page Cache Plaza slots and Database File page cells are
  still drawn by the 2D ground pass; moving them to 3D means splitting that
  pass and is left for a later item.
### 27. [x] TSL (Three.js Shading Language) procedural shaders, soft shadows & emissive bloom — *Completed*
- **Improvement:**
  - Use Three.js Node Material / TSL shaders for:
    - Animated data-bus road lanes and `StatementCacheSize` expressway pulses,
    - Emissive selective bloom on `SQL` (cyan), `BLR` (violet), `Result`
      (emerald), and `Rollback` (crimson) particles (automatically toned down in
      Daylight and `prefers-reduced-motion` modes),
    - Real-time directional sun / moon shadow maps across the 12 `Record
      Version Towers` so tower height (version bloat) casts physical shadows
      across the JRD district.

---

- **Completed (in `?renderer=webgpu` mode and 2D):**
  - **Ground and roof-to-roof shadows:** every building and version tower casts
    a soft planar shadow along a fixed sun direction — the exact outline of the
    box swept along the sun vector (a convex hull), drawn as three rings of
    growing padding for a penumbra. Taller buildings and bloated `Record
    Version Towers` also clip their swept hulls (via zero-allocation
    Sutherland-Hodgman half-plane clipping) onto the roofs of shorter
    neighbours (`z = rh + 0.02`).
  - **Animated data-bus lanes & `StatementCacheSize` expressway pulses:** both
    the 2D ground pass and the 3D instanced glow layer travel directional
    data-bus pulses along `FB.roads` and bright violet shortcut pulses along
    the `Y-Valve → Execution Hall` `StatementCacheSize` expressway, suppressed
    automatically under `prefers-reduced-motion`.
  - **Emissive glow:** each query particle sits in an additive pool of light on
    the ground (a generated radial-gradient texture, additive blending), tinted
    by its phase colour: cyan SQL, violet BLR, green results, red rollbacks.
    Toned down on the Daylight theme and under `prefers-reduced-motion`.
- **Architecture note:** TSL node materials, lit materials, and a full-screen
  post-processing bloom pass are avoided deliberately: the 3D layer is a
  transparent canvas over the 2D ground (where full-screen bloom does not
  composite cleanly), and the isometric view matrix is non-orthonormal (which
  would skew view-space surface normals), so analytic swept-hull shadows and
  instanced additive glow pools achieve exact isometric parity without
  distortion.

## Part 7 — Code Review Findings & Architecture Hardening (`js/sim.js`, `js/ui.js`, `js/render.js`)

### 28. [x] Deterministic PRNG seeding (`Sim.create({ seed })`), state serialization & zero-allocation hot loops — *Completed*
- **Code review findings in `sim.js` & `render.js`:**
  1. `sim.js` calls `Math.random()` directly in 16 places (`pickPage`,
     `pickTable`, `spawnQuery`, `arrive`), making exact bug reproduction and
     seeded replay impossible.
  2. `moveParticles()` and `collectDrawables()` allocate fresh objects and
     arrays (`s.particles.filter(...)`, `list.push(boundsOf({...}))`) on every
     60 Hz frame.
- **Improvement:**
  - Replace direct `Math.random()` calls in `sim.js` with a fast seedable PRNG
    (`mulberry32` stored on `s.rng`, defaulting to random seed when omitted) so
    any simulation run or test failure can be replayed deterministically from a
    seed in the share URL (`?seed=...`).
  - Reuse pre-allocated drawable pools and in-place compaction in
    `moveParticles()` to eliminate 60 Hz GC pauses.

### 29. [x] DOM construction safety (`replaceChildren` vs `innerHTML`), CSP hardening & Web Worker simulation option — *Completed*
- **Code review findings in `ui.js` & `index.html`:**
  1. `ui.js` rebuilds `#info-body`, `#decide-body`, `#latency-body`, and
     `#event-log` via string concatenation and `innerHTML` inside `updateStats()`
     (every frame/tick when open), whereas `machine/machine.js` already uses
     safe `document.createElement` + `replaceChildren()`.
  2. `updateStats()` re-renders `#event-log` `innerHTML` on every frame even
     when `s.log` has not changed since the last frame.
- **Improvement:**
  - Guard `#event-log`, `#chain-live`, `#lock-live`, and `#opt-live` updates
    behind dirty-version checks so DOM nodes are only touched when model state
    changes.
  - Replace dynamic `innerHTML` string assembly with structured DOM builders
    and add a strict `<meta http-equiv="Content-Security-Policy">` header.

---

- **Found and fixed a real bug:** the city accepts telemetry from the machine
  room over `BroadcastChannel`, and the event log and optimizer panel put a
  live SQL statement / catalog name into `innerHTML`. A message containing
  `<img src=x onerror=…>` ran script in the city page. Reproduced before the
  fix (`window.__xss` became 1, two `<img>` elements injected) and after
  (0 and 0). The event log is now built from text nodes; every other value
  from outside the model goes through `esc()`. Regression tests cover both.
- **Content-Security-Policy** on `index.html`: `script-src 'self'` (no inline,
  no eval), `connect-src 'self'`, `object-src 'none'`, `base-uri 'none'`,
  `form-action 'none'`. Verified in a browser with zero violations and no
  console errors in 2D, `?renderer=webgpu`, `?sw=1` and `?devtools=1`.
  `style-src` still allows `'unsafe-inline'` because some panels set `style`
  attributes in markup.
- **Dirty-checked updates & structured DOM builders:** the live panels (version
  chain, locks, optimizer, write queue, replication) and the event log only
  touch the DOM when their content changed; `#event-log`, `#district-jump`,
  `#decide-body`, and `#latency-body` build structured DOM nodes via
  `document.createElement` + `replaceChildren()`.
- **State serialization & Web Worker simulation option (`?worker=1`):**
  `Sim.serialize(s)` and `Sim.deserialize(json)` deterministically snapshot and
  restore the entire simulation state (preserving `tracedQ`, `lockHolder`, and
  `waiters` particle references). Adding `?worker=1` boots [`js/sim-worker.js`](../js/sim-worker.js),
  stepping `Sim.tick` and running multi-second Operator Decision fast-forwards
  (`answerChallenge`) off the main thread while keeping `sim` synchronized.
- **All four pages carry a CSP:** `lifecycle.html`, `engine.html` and the
  machine room moved their inline `<style>` and `<script>` blocks to
  `css/lifecycle.css`, `css/engine.css` and `js/lifecycle.js`, so `script-src`
  stays `'self'`; the machine room adds only `wasm-unsafe-eval` and blob
  workers for the engine. Checked in a browser: the real engine boots and a
  full Replicate runs under the policy. The one thing the CSP does block is the
  engine's own `new Function()` row-builder; the engine catches that and falls
  back, so `unsafe-eval` is deliberately not granted.

## Part 8 — Google Chrome UX, Core Web Vitals & Modern Web Platform Practices (`index.html`, `css/style.css`, `js/ui.js`)

### 30. [x] Native HTML `<dialog>` modals, Popover API, and keyboard focus management — *Completed*
- **Today in `index.html` & `ui.js`:** `#help-overlay` and `#anatomy-overlay`
  are `<div class="overlay hidden">` elements without native focus trapping,
  `aria-modal`, or browser `CloseWatcher` integration.
- **Improvement:**
  - Upgrade `#help-overlay` and `#anatomy-overlay` to native `<dialog>` elements
    using `.showModal()` / `.close()`, giving Chrome users automatic top-layer
    rendering, background `inert` focus trapping, and hardware/gesture `Escape`
    dismissal (`CloseWatcher`).
  - Use the native HTML `popover="auto"` API for quick glossary/metric tooltips
    on `#stats` counters.

- **Completed:** `#help-overlay` and `#anatomy-overlay` are now `<dialog>`
  elements opened with `showModal()`: top-layer rendering, inert background,
  built-in focus trapping, focus moved to the close button on open and returned
  to the invoking control on close, and Escape handled by the browser
  (`CloseWatcher`). Each has an `aria-labelledby` name, and a click on the
  empty area around the box also closes it. The `Next`, `OAT`, `OST` and `OIT`
  counters are buttons that open `popover="auto"` glossary cards explaining
  each marker; they no longer toggle the telemetry drawer, which the other
  counters still do.
### 31. [x] View Transitions API, `ResizeObserver` (`devicePixelContentBoxSize`), and INP `< 16 ms` optimization — *Completed*
- **Today in `main.js` & `ui.js`:**
  - `frame()` checks `canvas.clientWidth` on every `requestAnimationFrame`
    tick (forcing synchronous layout reads in the render loop) instead of using
    `ResizeObserver`.
  - Switching tabs in `#inspector-rail` or scenarios snaps abruptly.
- **Improvement:**
  - Observe `#city` with `ResizeObserver` (reading `devicePixelContentBoxSize`
    when supported by Chrome for pixel-exact HiDPI rendering) and remove layout
    reads from `frame()`.
  - Wrap inspector tab switches and building panel transitions in
    `document.startViewTransition()` (with graceful fallback) and yield long
    decision fast-forwards (`runFor`) or heavy UI updates to keep Chrome's
    **Interaction to Next Paint (INP)** well under `16 ms`.

- **Completed:** `frame()` no longer reads `clientWidth` / `clientHeight`;
  a `ResizeObserver` on `#city` supplies the size once per change, using
  `devicePixelContentBoxSize` for an exact device-pixel backing store (capped
  at 2x as before, and only trusted when it agrees with `devicePixelRatio`,
  because device emulation can report CSS pixels). Measured: 0 layout reads of
  the canvas over 1.5 s of frames, and the backing store is correct at 1x,
  1.5x and 3x (capped to 2x) and follows window resizes.
- Inspector tab switches go through `document.startViewTransition()` (only the
  rail cross-fades, in 160 ms; the root swap is instant so the live city is
  not held behind an animation), and skip it under
  `prefers-reduced-motion`.
- A decision's `runFor` fast-forward (up to 40 model-seconds) now runs after the
  click has painted a "Measuring the consequence…" state instead of inside the
  click handler.
- **Not measured:** actual INP in field conditions. The code removes the long
  task from the click path; it does not prove a number.
### 32. [x] Chrome DevTools Performance Extensibility API (`performance.measure` tracks) & installable Offline PWA — *Completed*
- **Improvement:**
  - Instrument `Sim.tick` and `Render.draw` with Chrome DevTools Performance
    Extensibility markers (`performance.measure(..., { detail: { devtools: { dataType: 'track-entry', track: 'FBSimCity Engine' } } })`
    when enabled via `?devtools=1`), surfacing custom **Simulation** and
    **Isometric Render** flamechart tracks right inside Chrome DevTools
    Performance recordings.
  - Add `manifest.webmanifest`, `<meta name="color-scheme" content="dark light">`,
    and an offline-capable Service Worker so `FBSimCity` passes Chrome
    Lighthouse PWA / Best Practices / Accessibility audits at 100%.

- **Completed:** `?devtools=1` records `performance.measure` entries with
  `detail.devtools` (`track-entry`, group *FBSimCity*) so Chrome DevTools shows a
  **Simulation** track (`Sim.tick`) and an **Isometric Render** track
  (`Render.draw`, with the backend and drawable count); without the flag no
  measures are recorded and the frame loop pays only a flag check.
- `manifest.webmanifest` (192 / 512 PNG, a maskable icon and an SVG, all drawn
  from `icons/icon.svg`), `theme-color` (follows the day/night toggle),
  `color-scheme` (`:root` dark, `body.day` light, so native selects, checkboxes
  and scrollbars follow the app's theme rather than the OS's).
- `sw.js`: precaches the app shell and answers stale-while-revalidate. It only
  handles same-origin GETs, leaves `/electric-firebird/` (the 9 MB engine) and
  `/test/` alone, deletes old caches on activate, and its cache version must
  equal `FB.VERSION` (a test enforces it). It registers over https only, or on
  localhost with `?sw=1`, so local development is never served from a cache.
  Verified in a browser: shell precached, and an offline reload serves the city.
- **Not measured:** Lighthouse scores. Lighthouse was not run, so the roadmap's
  "100%" target is unverified.

---

## Part 9 — Automated CI Gate, `firebird-wasm` `1.1.0` & First-Class 3D (`test/ci-runner.mjs`, `machine/`, `js/render-webgpu.js`)

### 34. [x] GitHub Actions Playwright CI gate & `v0.15.0` release automation (`.github/workflows/ci.yml`, `test/ci-runner.mjs`) — *Completed*
- **Why:** `FBSimCity` has 480+ unit/surface assertions in `test/tests.js` and
  multi-mode browser invariants (2D, `?renderer=webgpu`, `?worker=1`, offline
  service worker, and strict Content-Security-Policy across all four HTML
  pages), but no repository-owned CI runner or GitHub Actions workflow to gate
  pushes and pull requests.
- **Improvement:**
  - Add a zero-config Node + Playwright runner (`test/ci-runner.mjs`) that
    serves the static tree and executes the full `/test/index.html` assertion
    suite plus headless E2E checks for 3D rendering, Web Worker simulation,
    offline Service Worker reload, and CSP compliance.
  - Add `.github/workflows/ci.yml` running `node test/ci-runner.mjs` on every
    push to `main` and every pull request.
- **Completed:** [`test/ci-runner.mjs`](../test/ci-runner.mjs) runs all 493
  `/test/index.html` unit/surface assertions, verifies the 3D WebGPU/WebGL2
  backend (boxes, shadows, roof shadows, 3D cache & storage slabs, and the live
  `#btn-3d` toggle), and verifies `?worker=1`, offline Service Worker reload
  (`?sw=1`), and zero CSP violations. Wired into
  [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) on `push` (`main`)
  and `pull_request`.

### 35. [x] `firebird-wasm` `1.1.0` statement cancellation (`fb_cancel_raise` / `MON$STATEMENTS`) & ODS template cloning (`DB_GUID`) — *Completed*
- **What `firebird-wasm` `1.0.3`–`1.1.0` adds:**
  - **UTC replication journal timestamps (`1.0.3`):** PSQL capture triggers use
    `TIMESTAMP '1970-01-01 00:00:00 UTC'` on Firebird 4+.
  - **Fast ODS `.fdb` template cloning & `DB_GUID` refresh (`M41`):**
    `createDatabase()` clones a cached pristine catalog image and stamps a
    fresh RFC 4122 v4 `Ods::header_page` `DB_GUID` (`RDB$GET_CONTEXT('SYSTEM', 'DB_GUID')`).
  - **Out-of-band statement cancellation & zero-loss Worker respawn (`M42`):**
    `db.cancelOperation()` and `AbortSignal` / `timeoutMs` interrupt runaway
    queries via `IAttachment::cancelOperation(fb_cancel_raise)` (or
    `SharedCancelChannel` + preemptive Worker respawn from the last checkpoint
    with zero committed data loss).
- **Improvement:**
  - **Machine Room (`machine/`):** Switch `FirebirdBrowser` to a worker factory
    so preemptive Worker respawn works automatically; add a **Cancel** button
    (`#cancel`) that aborts an in-flight query (or runs a live runaway
    recursive-CTE cancellation demo proving committed rows survive intact); and
    surface primary vs. replica `DB_GUID` isolation in **Replicate**.
  - **City model (`js/sim.js`, `js/render.js`, `js/ui.js`):** Model
    `Sim.cancelStatement(s)` (`DELETE FROM MON$STATEMENTS` /
    `fb_cancel_raise`), sending an interrupt signal to abort the oldest
    in-flight `SELECT` scan/sort (`s.cancelledStatements`, `s.cancelFlash`)
    without killing the attachment or rolling back unrelated writers, operable
    from `Y-Valve Gate` and `Execution Hall`.
- **Completed:** Verified end-to-end against `Firebird 6.0.0 · firebird-wasm 1.1.0`:
  - **Cancel (`#cancel`):** switches `FirebirdBrowser` to a worker factory
    (`engineWorkerOption`) on `>= 1.1.0` so preemptive Worker respawn works
    automatically; interrupts a 1,000,000,000-row recursive cross-join in ~96 ms
    via `AbortSignal` / `cancelOperation()` while proving previously committed
    rows in `CANCEL_DEMO` survive intact, and broadcasts `{ cancel }` telemetry
    to `Sim.cancelStatement(s)`.
  - **`DB_GUID` isolation:** `runReplicate()` queries
    `RDB$GET_CONTEXT('SYSTEM', 'DB_GUID')` on both primary and replica and
    verifies distinct RFC 4122 `Ods::header_page` GUIDs.

### 36. [x] First-class 2D / 3D & Worker UI toggles + 3D-instanced `Page Cache Plaza` & `Database File` — *Completed*
- **Today in `ui.js` & `render-webgpu.js`:**
  - Switching to the 3D backend (`?renderer=webgpu`) or Web Worker simulation
    (`?worker=1`) requires editing the URL by hand, and `buildShareUrl()` does
    not include `renderer=webgpu` or `worker=1`.
  - In `?renderer=webgpu` mode, `Page Cache Plaza` buffer slots and `Database
    File` page stripes are still flat 2D polygons on `#city` (noted as the
    deferred follow-up in Item 26).
- **Improvement:**
  - Add a **3D** toggle button (`#btn-3d`) in `#topbar` (and a **Web Worker
    sim** toggle in the Control Room) allowing live runtime switching between
    `Canvas2D` and `Three.js WebGPU/WebGL2`, plus `renderer=webgpu` and
    `worker=1` serialization in `UI.buildShareUrl()`.
  - Render all `Page Cache Plaza` buffer slots (`s.cache[0..127]`, rising and
    glowing on hits, misses, and dirty marks) and `Database File` page stripes
    (including disk-access and BLOB-zone pulses at `z = -1.2`) as GPU-instanced
    3D slabs in `js/render-webgpu.js`.
- **Completed:** `#btn-3d` in `#topbar` toggles live between `Canvas2D` and
  `WebGPURenderer` (lazy-loading `js/vendor/three.webgpu.min.js` on first click),
  `#ctl-worker` in `#controls` toggles `js/sim-worker.js` at runtime, and
  `UI.buildShareUrl()` serializes `renderer=webgpu` and `worker=1` when active.
  `addCacheAndStorage()` in `js/render-webgpu.js` renders all `Page Cache Plaza`
  buffer cells (`cacheSlabs`) and `Database File` page stripes (`storageSlabs`,
  including disk-access and BLOB-zone pulses) into the shared `InstancedMesh`
  with zero extra draw calls.
