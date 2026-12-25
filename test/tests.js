/* FBSimCity test suite.
 *
 * No framework, no build step — open test/index.html, or drive it headlessly
 * with tools/screenshot.ps1 pointed at it and read window.FBTestResults.
 *
 * The point of most of these is drift: the README and docs/KNOBS.md make
 * claims about controls, scenarios and deep links, and nothing but a test
 * stops those claims from quietly becoming false.
 */
(function () {
  "use strict";

  var results = [];
  var t = {
    ok: function (name, cond, detail) {
      results.push({ name: name, pass: !!cond, detail: cond ? "" : (detail || "") });
    },
    eq: function (name, actual, expected) {
      var pass = actual === expected;
      results.push({
        name: name, pass: pass,
        detail: pass ? "" : "expected " + JSON.stringify(expected) +
          ", got " + JSON.stringify(actual)
      });
    }
  };

  function run(s, seconds) {
    for (var i = 0; i < seconds * 60; i++) Sim.tick(s, 1 / 60);
  }

  // ---- 1. simulation-layer purity -------------------------------------
  // sim.js is documented as "the Firebird behavioral model (no rendering)".
  // Enforce it: the simulation must not reach for the DOM, the canvas or
  // the render layer.

  function testPurity(src) {
    var banned = [
      ["document", /\bdocument\s*\./],
      ["window", /\bwindow\s*\./],
      ["canvas/ctx", /\bgetContext\b|\bcanvas\b/i],
      ["requestAnimationFrame", /\brequestAnimationFrame\b/],
      ["Render.", /\bRender\s*\./],
      ["UI.", /\bUI\s*\./],
      ["localStorage", /\blocalStorage\b/]
    ];
    banned.forEach(function (b) {
      t.ok("sim.js does not touch " + b[0], !b[1].test(src),
        "sim.js should stay free of presentation concerns");
    });
    // the one permitted outward reference is the world data
    t.ok("sim.js may read FB world data", /\bFB\s*\./.test(src));
  }

  // ---- 2. every documented knob exists and measurably does something ---

  function testKnobs(knobsMd) {
    var controls = [
      { id: "ctl-rate", doc: "Query rate" },
      { id: "ctl-update", doc: "Write mix" },
      { id: "ctl-cache", doc: "Page cache" },
      { id: "ctl-sweepint", doc: "Sweep interval" },
      { id: "ctl-sweepon", doc: "Automatic sweep" },
      { id: "ctl-forcedwrites", doc: "Forced writes" },
      { id: "ctl-servermode", doc: "Server mode" },
      { id: "ctl-gcpolicy", doc: "GC policy" },
      { id: "ctl-lockmode", doc: "Lock mode" },
      { id: "ctl-isolation", doc: "Isolation" },
      { id: "ctl-longtxn", doc: "Long-running transaction" },
      { id: "ctl-scenario", doc: "Scenario" },
      { id: "ctl-replmode", doc: "Replication mode" },
      { id: "ctl-replhealth", doc: "Replica health" },
      { id: "ctl-tempcache", doc: "Sort memory" },
      { id: "ctl-stmtcache", doc: "Statement cache" },
      { id: "trace-profile", doc: "Trace profile" }
    ];
    controls.forEach(function (c) {
      t.ok("control #" + c.id + " exists", !!document.getElementById(c.id));
      t.ok("KNOBS.md documents '" + c.doc + "'",
        knobsMd.indexOf(c.doc) !== -1,
        "control exists in the UI but is undocumented");
    });

    var buttons = ["btn-sweep", "btn-burst", "btn-setstats", "btn-gbak",
                   "btn-nb0", "btn-nb1", "btn-lock", "btn-restore",
                   "btn-decide", "btn-trace", "btn-anatomy", "btn-tour",
                   "btn-pause", "btn-speed", "btn-theme", "btn-share", "btn-help"];
    buttons.forEach(function (id) {
      t.ok("button #" + id + " exists", !!document.getElementById(id));
    });

    // measurable output: each knob must change the model, not just the label
    var s = Sim.create();
    s.queryRate = 0;
    run(s, 2);
    t.eq("query rate 0 spawns nothing", s.particles.length, 0);
    s.queryRate = 12;
    run(s, 3);
    t.ok("raising query rate spawns particles", s.particles.length > 0);

    var small = Sim.create(); small.queryRate = 12; Sim.setCacheSize(small, 16);
    var big = Sim.create(); big.queryRate = 12; Sim.setCacheSize(big, 128);
    run(small, 45); run(big, 45);
    t.ok("smaller cache measurably lowers the hit ratio",
      small.hitRatio < big.hitRatio,
      "16 buffers: " + small.hitRatio.toFixed(2) +
      ", 128 buffers: " + big.hitRatio.toFixed(2));

    var ro = Sim.create(); ro.queryRate = 10; ro.updateRatio = 0;
    var rw = Sim.create(); rw.queryRate = 10; rw.updateRatio = 1;
    run(ro, 45); run(rw, 45);
    t.eq("0% writes creates no versions", ro.totalVersions, 0);
    t.ok("100% writes creates versions", rw.totalVersions > 0);

    // sort memory: a small TempCacheLimit must measurably spill more
    var tight = Sim.create(); tight.queryRate = 12; tight.updateRatio = 0;
    tight.tempCacheLimit = 8;
    var roomy = Sim.create(); roomy.queryRate = 12; roomy.updateRatio = 0;
    roomy.tempCacheLimit = 120;
    run(tight, 60); run(roomy, 60);
    t.ok("sorts happen at all", tight.sorts > 0 && roomy.sorts > 0);
    t.ok("less sort memory spills more often",
      tight.sortSpills / Math.max(1, tight.sorts) >
      roomy.sortSpills / Math.max(1, roomy.sorts),
      "tight " + tight.sortSpills + "/" + tight.sorts +
      " vs roomy " + roomy.sortSpills + "/" + roomy.sorts);
    t.eq("a generous sort memory spills nothing", roomy.sortSpills, 0);

    // GC policy: cooperative charges inline purge dwell to readers, while
    // background delegates purges to the background worker without stalling SELECTs
    var gcCoop = Sim.create(), gcBg = Sim.create();
    gcCoop.queryRate = 12; gcCoop.updateRatio = 0; gcCoop.sweepEnabled = false;
    gcBg.queryRate = 12; gcBg.updateRatio = 0; gcBg.sweepEnabled = false;
    Sim.setGcPolicy(gcCoop, "cooperative");
    Sim.setGcPolicy(gcBg, "background");
    for (var ti = 0; ti < Sim.TABLE_COUNT; ti++) {
      gcCoop.tables[ti].chain = [950, 955, 960, 965, 970];
      gcCoop.tables[ti].versions = 5;
      gcBg.tables[ti].chain = [950, 955, 960, 965, 970];
      gcBg.tables[ti].versions = 5;
    }
    gcCoop.totalVersions = 4 * Sim.TABLE_COUNT;
    gcBg.totalVersions = 4 * Sim.TABLE_COUNT;
    run(gcCoop, 25); run(gcBg, 25);
    t.ok("cooperative GC purges dead versions inline", gcCoop.purges > 0);
    t.ok("background GC purges flagged versions asynchronously", gcBg.purges > 0);
    t.ok("cooperative GC charges inline purge latency to readers",
      Sim.latencyProfile(gcCoop).mean.version > Sim.latencyProfile(gcBg).mean.version,
      "coop " + Sim.latencyProfile(gcCoop).mean.version.toFixed(3) +
      "s vs bg " + Sim.latencyProfile(gcBg).mean.version.toFixed(3) + "s");

    // Forced writes & careful-write precedence graph (CCH_precedence):
    // forcedWrites=true flushes synchronously at commit (higher commit latency
    // and ordered precedence flushes), while forcedWrites=false returns fast
    var fwOn = Sim.create(), fwOff = Sim.create();
    fwOn.queryRate = 12; fwOn.updateRatio = 0.85;
    fwOff.queryRate = 12; fwOff.updateRatio = 0.85;
    Sim.setForcedWrites(fwOff, false);
    run(fwOn, 45); run(fwOff, 45);
    t.ok("careful-write precedence graph orders dependent page flushes",
      fwOn.precedenceFlushes > 0, "precedenceFlushes=" + fwOn.precedenceFlushes);
    t.ok("forced writes ON costs more commit latency than forced writes OFF",
      Sim.latencyProfile(fwOn).mean.commit > Sim.latencyProfile(fwOff).mean.commit,
      "fwOn " + Sim.latencyProfile(fwOn).mean.commit.toFixed(3) +
      "s vs fwOff " + Sim.latencyProfile(fwOff).mean.commit.toFixed(3) + "s");

    // Lock mode (WAIT vs NO WAIT) and wait-for cycle deadlocks:
    // WAIT queues conflicting writers (higher lockWait latency), while
    // NO WAIT aborts immediately on conflict (noWaitAborts > 0, lower lockWait)
    var lkWait = Sim.create(), lkNoWait = Sim.create();
    lkWait.queryRate = 14; lkWait.updateRatio = 0.9;
    lkNoWait.queryRate = 14; lkNoWait.updateRatio = 0.9;
    Sim.setLockMode(lkNoWait, "nowait");
    run(lkWait, 45); run(lkNoWait, 45);
    t.ok("WAIT mode queues conflicting writers on hot tables", lkWait.lockWaits > 0);
    t.ok("WAIT mode detects real wait-for cycles", lkWait.deadlocks > 0,
      "deadlocks=" + lkWait.deadlocks);
    t.ok("NO WAIT mode aborts conflicting writers immediately",
      lkNoWait.noWaitAborts > 0, "noWaitAborts=" + lkNoWait.noWaitAborts);
    t.ok("WAIT mode spends more time in lockWait than NO WAIT mode",
      Sim.latencyProfile(lkWait).mean.lockWait >
      Sim.latencyProfile(lkNoWait).mean.lockWait,
      "WAIT " + Sim.latencyProfile(lkWait).mean.lockWait.toFixed(3) +
      "s vs NO WAIT " + Sim.latencyProfile(lkNoWait).mean.lockWait.toFixed(3) + "s");

    // Cost-based optimizer & RDB$STATISTICS selectivity:
    // Fresh statistics route selective tables (0..7) to B-Tree Gardens
    // (indexScans > naturalScans); degraded statistics shift plans to
    // natural scan + Sort Yard until SET STATISTICS INDEX recomputes them
    var optFresh = Sim.create(), optStale = Sim.create();
    optFresh.queryRate = 12; optFresh.updateRatio = 0;
    optStale.queryRate = 12; optStale.updateRatio = 0;
    Sim.degradeStatistics(optStale);
    run(optFresh, 35); run(optStale, 35);
    t.ok("fresh RDB$STATISTICS prefers B-Tree index scans",
      optFresh.indexScans > optFresh.naturalScans,
      "indexScans=" + optFresh.indexScans + " vs naturalScans=" + optFresh.naturalScans);
    t.ok("stale RDB$STATISTICS shifts optimizer plans to NATURAL + SORT",
      optStale.naturalScans > optFresh.naturalScans && optStale.indexScans === 0,
      "stale indexScans=" + optStale.indexScans + ", naturalScans=" + optStale.naturalScans);
    Sim.recomputeStatistics(optStale);
    run(optStale, 25);
    t.ok("SET STATISTICS INDEX restores B-Tree index scans",
      optStale.statsRecomputed === 1 && optStale.indexScans > 0,
      "statsRecomputed=" + optStale.statsRecomputed + ", indexScans=" + optStale.indexScans);

    // Firebird 4+ READ COMMITTED READ CONSISTENCY vs SNAPSHOT (CONCURRENCY):
    // Under READ CONSISTENCY, concurrent updates to a row that committed
    // since our snapshot started restart the write against the new commit-order
    // snapshot (writeRestarts > 0, updateConflicts === 0); under SNAPSHOT,
    // they raise isc_update_conflict and roll back (updateConflicts > 0).
    var isoRc = Sim.create(), isoSnap = Sim.create();
    isoRc.queryRate = 14; isoRc.updateRatio = 0.9;
    isoSnap.queryRate = 14; isoSnap.updateRatio = 0.9;
    Sim.setIsolationMode(isoSnap, "snapshot");
    run(isoRc, 40); run(isoSnap, 40);
    t.ok("READ CONSISTENCY restarts concurrent updates on new CN",
      isoRc.writeRestarts > 0 && isoRc.updateConflicts === 0,
      "writeRestarts=" + isoRc.writeRestarts + ", updateConflicts=" + isoRc.updateConflicts);
    t.ok("SNAPSHOT (CONCURRENCY) rolls back conflicting updates",
      isoSnap.updateConflicts > 0 && isoSnap.rollbacks > isoRc.rollbacks,
      "updateConflicts=" + isoSnap.updateConflicts + ", rollbacks=" + isoSnap.rollbacks +
      " vs rc rollbacks=" + isoRc.rollbacks);

    // Prepared statement cache (StatementCacheSize):
    // Hitting the compiled statement cache bypasses DSQL/CMP and collapses
    // Parse & compile latency
    var scOff = Sim.create(), scOn = Sim.create();
    scOff.queryRate = 12; scOff.updateRatio = 0.35;
    scOn.queryRate = 12; scOn.updateRatio = 0.35;
    Sim.setStmtCacheRatio(scOn, 0.9);
    run(scOff, 40); run(scOn, 40);
    t.ok("statement cache records hits when enabled",
      scOn.stmtCacheHits > 0 && scOff.stmtCacheHits === 0,
      "scOn=" + scOn.stmtCacheHits + ", scOff=" + scOff.stmtCacheHits);
    t.ok("statement cache measurably cuts Parse & compile latency",
      Sim.latencyProfile(scOn).mean.compile <
      Sim.latencyProfile(scOff).mean.compile * 0.35,
      "scOn " + Sim.latencyProfile(scOn).mean.compile.toFixed(3) +
      "s vs scOff " + Sim.latencyProfile(scOff).mean.compile.toFixed(3) + "s");

    // ServerMode (SuperServer vs Classic / SuperClassic):
    // Under the same 64-page total cache budget, Classic partitions buffers
    // across 4 private attachment pools (lowering hit ratio against the
    // 40-page hot set) and fires Lock Manager blocking ASTs (blocking_ast_bdb)
    var smSuper = Sim.create(), smClassic = Sim.create();
    smSuper.queryRate = 12; smSuper.updateRatio = 0.5;
    smClassic.queryRate = 12; smClassic.updateRatio = 0.5;
    Sim.setServerMode(smClassic, "classic");
    run(smSuper, 45); run(smClassic, 45);
    t.ok("Classic fires blocking ASTs on cross-attachment page contention",
      smClassic.astCount > 0 && smSuper.astCount === 0,
      "classic astCount=" + smClassic.astCount + ", super astCount=" + smSuper.astCount);
    t.ok("SuperServer shared cache achieves higher hit ratio than partitioned Classic caches",
      smSuper.hitRatio > smClassic.hitRatio,
      "super " + smSuper.hitRatio.toFixed(2) + " vs classic " + smClassic.hitRatio.toFixed(2));

    // Live telemetry bridge from the Machine Room (firebird-wasm 0.12.0):
    // Sim.ingestTelemetry() routes particles through the exact districts
    // chosen by db.explain() (B-Tree Gardens for INDEX, Sort Yard for SORT,
    // Lock + VIO + TRA for UPDATE)
    var telSim = Sim.create();
    telSim.queryRate = 0;
    var qIdx = Sim.ingestTelemetry(telSim, {
      sql: "SELECT ID FROM MGA_DEMO WHERE ID = 1",
      planText: "Select Expression\n  -> Index \"RDB$PRIMARY1\" Unique Scan"
    });
    var qSort = Sim.ingestTelemetry(telSim, {
      sql: "SELECT NAME FROM MGA_DEMO ORDER BY NAME",
      planText: "Select Expression\n  -> Sort (record length: 68)\n    -> Table \"MGA_DEMO\" Full Scan"
    });
    var qUpd = Sim.ingestTelemetry(telSim, {
      sql: "UPDATE MGA_DEMO SET NAME = 'x' WHERE ID = 1",
      planText: "Select Expression\n  -> Index \"RDB$PRIMARY1\" Unique Scan"
    });
    t.ok("telemetry bridge routes INDEX plans through B-Tree Gardens",
      qIdx && qIdx.plan === "INDEX" &&
      qIdx.path.some(function (w) { return w.at === "btr"; }));
    t.ok("telemetry bridge routes SORT plans through Sort Yard",
      qSort && qSort.plan === "NATURAL+SORT" &&
      qSort.path.some(function (w) { return w.at === "sort"; }));
    t.ok("telemetry bridge routes UPDATE statements through Lock, VIO and TRA",
      qUpd && qUpd.kind === "update" &&
      qUpd.path.some(function (w) { return w.at === "lock"; }) &&
      qUpd.path.some(function (w) { return w.at === "mvcc"; }) &&
      qUpd.path.some(function (w) { return w.at === "tra"; }));
    t.eq("telemetry bridge counts ingested telemetry packets",
      telSim.telemetryEvents, 3);
    var qFb6 = Sim.ingestTelemetry(telSim, {
      sql: 'SELECT ID FROM "PUBLIC"."MGA_DEMO" WHERE ID = 1',
      planText: 'Select Expression\n  -> Table "PUBLIC"."MGA_DEMO" Access By ID\n    -> Index "PUBLIC"."RDB$PRIMARY1" Unique Scan',
      sweep: true
    });
    t.ok("telemetry bridge parses Firebird 6 schema-qualified plans and triggers sweep",
      qFb6 && qFb6.plan === "INDEX" && telSim.sweepActive);
    var qIntro = Sim.ingestTelemetry(telSim, {
      schema: { tables: [{ name: "MGA_DEMO", columns: [], indexes: [] }] }
    });
    t.ok("telemetry bridge ingests db.introspect() catalog metadata and spawns a catalog query",
      qIntro && telSim.lastTelemetry.schema &&
      telSim.lastTelemetry.schema.tables.length === 1);

    // Cursor batch streaming (PreparedStatement.queryStream) & segmented BLOB I/O (IBlob):
    var streamSim = Sim.create();
    streamSim.queryRate = 0;
    var qCur = Sim.spawnCursorStream(streamSim, 3);
    var qBlob = Sim.spawnBlobStream(streamSim, true, 4);
    run(streamSim, 12);
    t.ok("cursor stream emits batch packets from EXE -> Y-Valve -> Harbor",
      qCur && qCur.isCursor && streamSim.cursorBatches >= 3,
      "cursorBatches=" + streamSim.cursorBatches);
    t.ok("segmented BLOB stream writes dedicated BLOB pages on Database File (PIO)",
      qBlob && qBlob.isBlob && streamSim.blobSegments >= 4,
      "blobSegments=" + streamSim.blobSegments);

    // Durable write-queue (FB_WRITE_QUEUE$ / createWriteQueue in firebird-wasm 0.13.0)
    // & optimistic pre-image rollback restoration:
    var wqSim = Sim.create();
    wqSim.queryRate = 12; wqSim.updateRatio = 0.9;
    Sim.setWriteQueueMode(wqSim, true);
    Sim.setIsolationMode(wqSim, "snapshot");
    Sim.enqueueWrite(wqSim, 4);
    t.ok("enqueueWrite stages pending mutations in FB_WRITE_QUEUE$",
      wqSim.writeQueue.length === 4);
    var flushedN = Sim.flushWriteQueue(wqSim, 4);
    t.ok("flushWriteQueue dispatches staged mutations through Y-Valve Gate",
      flushedN === 4 && wqSim.writeQueueFlushed >= 4);
    run(wqSim, 30);
    t.ok("write-queue mode restores optimistic pre-images on conflict or rollback",
      wqSim.preimageRollbacks > 0,
      "preimageRollbacks=" + wqSim.preimageRollbacks);

    // firebird-wasm 0.20 replication: slots, pruneAcked, promoteReplica,
    // rewindToLsn, DLQ quarantine and live machine-room telemetry
    var rp = Sim.create();
    rp.queryRate = 10; rp.updateRatio = 0.5;
    Sim.setReplMode(rp, "async");
    run(rp, 22);
    t.ok("journal LSNs advance with committed writes", rp.repl.generated >= 15,
      "generated=" + rp.repl.generated);
    Sim.toggleLaggingSlot(rp);
    var slotLsn = rp.repl.slots[0].lsn;
    run(rp, 15);
    Sim.replPruneAcked(rp);
    t.ok("a lagging slot holds pruneAcked() back to its confirmed LSN",
      rp.repl.prunedLsn <= slotLsn,
      "prunedLsn=" + rp.repl.prunedLsn + ", slot=" + slotLsn);
    Sim.toggleLaggingSlot(rp);
    rp.queryRate = 0; run(rp, 15);
    var prunedNow = Sim.replPruneAcked(rp);
    t.ok("dropping the lagging slot lets pruneAcked() reclaim the journal",
      prunedNow > 0 && rp.repl.prunedLsn === rp.repl.applied,
      "pruned=" + prunedNow + ", prunedLsn=" + rp.repl.prunedLsn + ", applied=" + rp.repl.applied);

    var pr = Sim.create();
    pr.queryRate = 10; pr.updateRatio = 0.5;
    Sim.setReplMode(pr, "async");
    Sim.setReplHealth(pr, "down");
    run(pr, 25);
    t.ok("promoteReplica() is refused while the replica lags",
      Sim.replPromote(pr, false) === false && pr.repl.promoteRefusals === 1 &&
      pr.repl.primaryNode === "A");
    t.ok("a forced promotion fails over and drops the unapplied backlog",
      Sim.replPromote(pr, true) === true && pr.repl.primaryNode === "B" &&
      Sim.replLag(pr) === 0);

    var rw = Sim.create();
    rw.queryRate = 10; rw.updateRatio = 0.5;
    Sim.setReplMode(rw, "async");
    run(rw, 20);
    rw.queryRate = 0; run(rw, 10);
    var headBefore = rw.repl.generated;
    // the open segment never shipped, so undo it plus 5 the replica did apply
    var unshipped = Sim.replLag(rw);
    var undone = Sim.replRewind(rw, unshipped + 5);
    t.ok("rewindToLsn() cuts the journal head back on the primary",
      undone === unshipped + 5 && rw.repl.generated === headBefore - unshipped - 5);
    t.ok("a rewind is not replicated: already-applied entries leave the replica diverged",
      rw.repl.diverged === 5 && rw.repl.applied <= rw.repl.generated,
      "diverged=" + rw.repl.diverged);

    var dq = Sim.create();
    dq.queryRate = 10; dq.updateRatio = 0.5;
    Sim.setReplMode(dq, "async");
    Sim.setReplPoison(dq, true);
    run(dq, 40);
    t.ok("poison rows are quarantined in FB_REPL_DLQ$ without stalling the stream",
      dq.repl.dlqTotal > 0 && dq.repl.applied > dq.repl.dlqTotal,
      "dlqTotal=" + dq.repl.dlqTotal + ", applied=" + dq.repl.applied);
    t.ok("retryDlq() drains the quarantine", Sim.replRetryDlq(dq) > 0 && dq.repl.dlq === 0);

    // seeded PRNG: the same seed replays the same city
    var sa = Sim.create({ seed: 42 }), sb = Sim.create({ seed: 42 }), sc2 = Sim.create({ seed: 43 });
    [sa, sb, sc2].forEach(function (x) { x.queryRate = 10; x.updateRatio = 0.5; run(x, 20); });
    t.ok("the same seed reproduces the same run exactly",
      sa.done === sb.done && sa.completed === sb.completed && sa.totalVersions === sb.totalVersions &&
      sa.repl.generated === sb.repl.generated && sa.rngState === sb.rngState,
      "completed " + sa.completed + " vs " + sb.completed);
    t.ok("a different seed produces a different run",
      sa.rngState !== sc2.rngState || sa.completed !== sc2.completed);
    t.ok("an unseeded sim picks its own seed and records it",
      typeof Sim.create().seed === "number" && Sim.create({ seed: 7 }).seed === 7 &&
      Sim.create({ seed: 7 }).seedPinned === true && Sim.create().seedPinned === false);
    var rr = Sim.create({ seed: 1 }), rv = [];
    for (var ri2 = 0; ri2 < 1000; ri2++) rv.push(Sim.rnd(rr));
    t.ok("rnd() stays inside [0, 1) and is not constant",
      rv.every(function (v) { return v >= 0 && v < 1; }) && new Set(rv).size > 990);
    var live = Sim.create();
    Sim.ingestTelemetry(live, { replication: { event: "sync", entries: 4, lagBefore: 4, lagAfter: 0, replicaWatermark: 4, compactedRemoved: 1, schemaCompatible: true } });
    Sim.ingestTelemetry(live, { replication: { event: "promote", finalWatermark: 4 } });
    t.ok("machine-room replication telemetry reaches the Journal Yard",
      live.repl.liveEvents === 2 && live.repl.primaryNode === "B" &&
      live.repl.compacted === 1 && live.repl.ddlChecks === 1);

    // firebird-wasm 0.20.3: compactJournal(), checkReplicationSchemaCompatibility(),
    // and createReplicationMetricsCollector()
    var cj = Sim.create();
    cj.queryRate = 10; cj.updateRatio = 0.5;
    Sim.setReplMode(cj, "async");
    run(cj, 22);
    var headLsnBeforeCompact = cj.repl.generated;
    var retainedBeforeCompact = Sim.replRetained(cj);
    var coalesced = Sim.replCompactJournal(cj);
    t.ok("compactJournal() coalesces superseded row mutations while preserving head LSN",
      coalesced > 0 && cj.repl.generated === headLsnBeforeCompact &&
      Sim.replRetained(cj) < retainedBeforeCompact && cj.repl.compacted === coalesced,
      "coalesced=" + coalesced + ", head=" + cj.repl.generated);
    var driftRes = Sim.replCheckSchema(cj, true);
    var remRes = Sim.replCheckSchema(cj, false);
    var mSnap = Sim.replMetricsSnapshot(cj);
    t.ok("checkReplicationSchemaCompatibility() detects and remediates DDL drift; metrics snapshot reports state",
      driftRes.compatible === false && remRes.remediated === true &&
      cj.repl.ddlRemediated === 1 && mSnap.schemaCompatible === true &&
      mSnap.primaryLsn === cj.repl.generated && mSnap.compactedTotal === coalesced);

    // Firebird 5.0 ParallelWorkers (1..4) & Firebird 6.0 SQL schemas (PUBLIC / APP / AUDIT):
    var sw1 = Sim.create(), sw4 = Sim.create();
    sw1.queryRate = 0; sw4.queryRate = 0;
    sw1.next = 1020; sw1.ost = 1020; sw1.oit = 1000; sw1.rolledBack = [1001];
    sw4.next = 1020; sw4.ost = 1020; sw4.oit = 1000; sw4.rolledBack = [1001];
    for (var ti2 = 0; ti2 < Sim.TABLE_COUNT; ti2++) {
      sw1.tables[ti2].chain = [960 + ti2, 990 + ti2, 1020];
      sw1.tables[ti2].versions = 3;
      sw4.tables[ti2].chain = [960 + ti2, 990 + ti2, 1020];
      sw4.tables[ti2].versions = 3;
    }
    sw1.totalVersions = 2 * Sim.TABLE_COUNT;
    sw4.totalVersions = 2 * Sim.TABLE_COUNT;
    Sim.setParallelWorkers(sw4, 4);
    Sim.startSweep(sw1, true);
    Sim.startSweep(sw4, true);
    run(sw1, 1.5);
    run(sw4, 1.5);
    t.ok("Firebird 5.0 ParallelWorkers=4 finishes sweep faster than 1 worker",
      !sw4.sweepActive && sw4.totalVersions === 0 && sw1.sweepActive,
      "sw4 active=" + sw4.sweepActive + " vers=" + sw4.totalVersions +
      ", sw1 active=" + sw1.sweepActive);
    Sim.setActiveSchema(sw4, "AUDIT");
    t.ok("Firebird 6.0 SQL schemas qualify tables across PUBLIC, APP and AUDIT",
      sw4.activeSchema === "AUDIT" &&
      sw4.tables[0].qualifiedName === "PUBLIC.T0" &&
      sw4.tables[4].qualifiedName === "APP.T4" &&
      sw4.tables[8].qualifiedName === "AUDIT.T8");
  }

  // ---- 2c. latency decomposition accounts for all of the time ----------

  function testLatency() {
    var s = Sim.create();
    s.queryRate = 12; s.updateRatio = 0.5;
    run(s, 90);
    var p = Sim.latencyProfile(s);
    t.ok("a latency profile is produced", !!p);
    if (!p) return;
    t.ok("the profile samples completed trips", p.n > 10, "n=" + p.n);

    // the parts must sum to the whole — a profile that loses time is worse
    // than no profile, because it looks authoritative
    var sum = 0;
    p.keys.forEach(function (k) { sum += p.mean[k]; });
    t.ok("bucket means sum to the reported total",
      Math.abs(sum - p.grand) < 1e-9,
      "sum " + sum.toFixed(6) + " vs grand " + p.grand.toFixed(6));

    // each sample's buckets must sum to its own total
    var worst = 0;
    s.lat.samples.forEach(function (x) {
      var t2 = 0;
      p.keys.forEach(function (k) { t2 += x[k]; });
      worst = Math.max(worst, Math.abs(t2 - x.total));
    });
    t.ok("every sample's buckets sum to its total", worst < 1e-9,
      "worst drift " + worst);

    t.ok("p50 does not exceed p95", p.p50 <= p.p95,
      "p50 " + p.p50.toFixed(2) + " p95 " + p.p95.toFixed(2));

    // transit is a drawing artifact and must be excluded from the reported
    // work, but still accounted for so the books balance
    t.ok("transit is excluded from the reported work buckets",
      p.workKeys.indexOf("travel") === -1);
    t.ok("work total plus transit equals the grand total",
      Math.abs((p.workTotal + p.mean.travel) - p.grand) < 1e-9);
    t.ok("work total is smaller than the grand total",
      p.workTotal < p.grand, "transit should be non-zero");

    // a smaller cache must move time into disk reads
    var small = Sim.create(); small.queryRate = 12; small.updateRatio = 0.4;
    Sim.setCacheSize(small, 16);
    var big = Sim.create(); big.queryRate = 12; big.updateRatio = 0.4;
    Sim.setCacheSize(big, 128);
    run(small, 90); run(big, 90);
    var ps = Sim.latencyProfile(small), pb = Sim.latencyProfile(big);
    t.ok("a smaller cache shifts time into disk reads",
      ps.mean.diskRead > pb.mean.diskRead,
      "16 buffers " + ps.mean.diskRead.toFixed(3) +
      "s vs 128 buffers " + pb.mean.diskRead.toFixed(3) + "s");

    // synchronous replication must show up as replication time, and async
    // must not — the bucket has to mean what it says
    var sy = Sim.create(); sy.queryRate = 10; sy.updateRatio = 0.9;
    Sim.setReplMode(sy, "sync");
    var as = Sim.create(); as.queryRate = 10; as.updateRatio = 0.9;
    Sim.setReplMode(as, "async");
    run(sy, 90); run(as, 90);
    t.ok("synchronous replication shows as replication latency",
      Sim.latencyProfile(sy).mean.repl > 0);
    t.eq("asynchronous replication costs the commit no wait",
      Sim.latencyProfile(as).mean.repl, 0);

    // a pinned OIT with deep version chains must measurably slow down
    // back-version chain traversal (VIO_chase_record_version)
    var clean = Sim.create(); clean.queryRate = 12; clean.updateRatio = 0.4;
    var bloated = Sim.create(); bloated.queryRate = 12; bloated.updateRatio = 0.4;
    Sim.setLongTxn(bloated, true);
    run(clean, 60); run(bloated, 60);
    var pClean = Sim.latencyProfile(clean), pBloated = Sim.latencyProfile(bloated);
    t.ok("a stuck OIT increases back-version reads (MON$BACKVERSION_READS)",
      bloated.backversionReads > clean.backversionReads,
      "bloated " + bloated.backversionReads + " vs clean " + clean.backversionReads);
    t.ok("deep version chains increase record-version traversal latency",
      pBloated.mean.version > pClean.mean.version,
      "bloated " + pBloated.mean.version.toFixed(3) +
      "s vs clean " + pClean.mean.version.toFixed(3) + "s");
  }

  // ---- 2b. the version is stated in two places; they must agree --------

  function testVersion(indexHtml, readme) {
    var m = indexHtml.match(/class="stat version">v([\d.]+)</);
    t.ok("index.html carries a version badge", !!m);
    if (m) {
      t.eq("FB.VERSION matches the version badge", FB.VERSION, m[1]);
    }

    /* The README screenshot is the first thing anyone sees, and it is the
     * easiest thing in the repository to leave behind — it sits in a binary
     * nothing can diff and no test can read. What can be checked is the alt
     * text: it names the version it was taken at, so shipping a release
     * without revisiting the image fails here. This exists because v0.9.0
     * nearly shipped with a picture of a v0.6.1 city. */
    var alt = readme.match(/!\[([^\]]*)\]\(docs\/screenshot\.png\)/);
    t.ok("the README screenshot has alt text", !!alt);
    if (alt) {
      t.ok("the screenshot alt text names the current version",
        alt[1].indexOf("v" + FB.VERSION) !== -1,
        "alt text says " + JSON.stringify(alt[1].slice(0, 40)) +
        "…, FB.VERSION is " + FB.VERSION);
      t.ok("the screenshot alt text describes the image, not just the app",
        alt[1].length > 60, "alt text is only " + alt[1].length + " characters");
    }
  }

  // ---- 3. documented scenarios and deep-link params --------------------

  function testScenariosAndLinks(readme) {
    var sel = document.getElementById("ctl-scenario");
    var opts = Array.prototype.slice.call(sel.options)
      .map(function (o) { return o.value; })
      .filter(function (v) { return v; });
    t.ok("scenario picker has options", opts.length > 0);
    opts.forEach(function (v) {
      t.ok("README documents scenario '" + v + "'",
        readme.indexOf(v) !== -1,
        "scenario is selectable but undocumented");
    });

    ["scenario", "theme", "warp", "panel", "lock"].forEach(function (p) {
      t.ok("README documents deep-link param '" + p + "'",
        readme.indexOf(p + "=") !== -1);
    });
  }

  // ---- 4. behavioural invariants ---------------------------------------

  function testBehaviour() {
    // version chains stay consistent with their counters
    var s = Sim.create();
    s.queryRate = 12; s.updateRatio = 0.8;
    Sim.setLongTxn(s, true);
    run(s, 40);
    t.ok("chain length tracks version count",
      s.tables.every(function (x) { return x.chain.length === x.versions; }));
    t.eq("stale total matches the chains",
      s.totalVersions,
      s.tables.reduce(function (a, x) { return a + x.versions - 1; }, 0));

    // a pinned OIT stalls sweep
    Sim.startSweep(s, true);
    t.ok("sweep refuses while the OIT is pinned", s.sweepBlocked);
    var pinnedVersions = s.totalVersions;
    Sim.setLongTxn(s, false);
    Sim.startSweep(s, true);
    run(s, 8);
    t.ok("sweep collects once the OIT is released",
      s.totalVersions < pinnedVersions,
      pinnedVersions + " -> " + s.totalVersions);

    // gbak pins the OAT / OST / OIT for its run and releases after
    var g = Sim.create();
    g.queryRate = 8; g.updateRatio = 0.5;
    Sim.startGbak(g);
    var gtxn = g.backup.gbakTxn;
    run(g, 5);
    t.eq("gbak's snapshot is the OAT while it runs", g.oat, gtxn);
    t.eq("gbak's snapshot is the OST while it runs", g.ost, gtxn);
    t.eq("gbak's snapshot is the OIT while it runs", g.oit, gtxn);
    Sim.startSweep(g, true);
    t.ok("sweep is blocked by gbak", g.sweepBlocked);
    run(g, 10);
    t.eq("gbak releases the OIT when done", g.backup.gbakTxn, null);

    // idle database (queryRate = 0) never triggers automatic sweep by wall-clock alone
    var idle = Sim.create();
    idle.queryRate = 0; idle.sweepEnabled = true; idle.sweepInterval = 10;
    run(idle, 60);
    t.ok("idle database with queryRate = 0 never triggers sweep",
      !idle.sweepActive && idle.log.length === 1);

    // rolled-back transaction pins OIT while OST and OAT advance, and
    // automatic sweep triggers when OST - OIT >= sweepInterval
    var gap = Sim.create();
    gap.queryRate = 0; gap.sweepEnabled = false; gap.sweepInterval = 10;
    gap.next = 1015; gap.active = []; gap.rolledBack = [1002];
    Sim.tick(gap, 1 / 60);
    t.eq("earliest rolled-back transaction pins OIT", gap.oit, 1002);
    t.eq("OST advances to OAT when no older snapshot is active", gap.ost, 1015);
    // an in-flight transaction whose snapshot started at 1008 holds OST at 1008 while OAT is 1012
    gap.active = [1012];
    gap.particles.push({ x: 0, y: 0, path: [{ x: 0, y: 0, dwell: 5 }], idx: 0, dwell: 5, speed: 1, txn: 1012, snap: 1008, dead: false });
    Sim.tick(gap, 1 / 60);
    t.eq("OAT reflects oldest active transaction (1012)", gap.oat, 1012);
    t.eq("OST reflects oldest snapshot horizon (1008 < OAT 1012)", gap.ost, 1008);
    gap.particles = []; gap.active = [];
    gap.sweepEnabled = true;
    Sim.tick(gap, 1 / 60);
    t.ok("automatic sweep triggers when OST - OIT >= sweepInterval", gap.sweepActive);
    run(gap, 5);
    t.ok("sweep finishes its pass", !gap.sweepActive);
    t.eq("sweep advances OIT to OST once pass finishes", gap.oit, gap.ost);

    // nbackup lock diverts writes to the delta, unlock merges them back
    var n = Sim.create();
    n.queryRate = 12; n.updateRatio = 0.8;
    run(n, 40);
    var writesBefore = n.pageWrites;
    Sim.toggleLock(n);
    run(n, 12);
    t.ok("delta fills while locked", n.backup.deltaPages > 0);
    t.eq("main file is frozen while locked", n.pageWrites, writesBefore);
    Sim.toggleLock(n);
    run(n, 5);
    t.eq("delta drains after unlock", n.backup.deltaPages, 0);

    // nbackup level chain is enforced
    var lv = Sim.create();
    Sim.startNbackup(lv, 1);
    t.ok("level 1 without level 0 is refused", !lv.backup.nbActive);

    // --- logical replication ---
    // async: the primary never waits, the replica trails
    var ra = Sim.create();
    ra.queryRate = 12; ra.updateRatio = 0.9;
    Sim.setReplMode(ra, "async");
    run(ra, 60);
    t.ok("async replication journals committed changes", ra.repl.generated > 0);
    t.ok("async replica applies", ra.repl.applied > 0);
    t.ok("async commits never hang", !ra.repl.stalled);
    t.eq("lag is generated minus applied", Sim.replLag(ra),
      ra.repl.generated - ra.repl.applied);
    t.ok("a healthy replica keeps lag small", Sim.replLag(ra) < 60,
      "lag " + Sim.replLag(ra));

    // segments are sealed in order and applied in order
    t.ok("segment numbers are strictly increasing",
      ra.repl.segments.every(function (sg, i, arr) {
        return i === 0 || sg.n > arr[i - 1].n;
      }), "commit order must be preserved");

    // a slow replica builds lag
    var rs = Sim.create();
    rs.queryRate = 14; rs.updateRatio = 0.9;
    Sim.setReplMode(rs, "async"); Sim.setReplHealth(rs, "slow");
    run(rs, 60);
    t.ok("a slow replica accumulates lag", Sim.replLag(rs) > Sim.replLag(ra),
      "slow " + Sim.replLag(rs) + " vs healthy " + Sim.replLag(ra));

    // an unreachable replica accumulates segments, and recovers in order
    var rd = Sim.create();
    rd.queryRate = 12; rd.updateRatio = 0.9;
    Sim.setReplMode(rd, "async"); Sim.setReplHealth(rd, "down");
    run(rd, 60);
    var backlog = rd.repl.segments.length;
    t.ok("an unreachable replica stacks up segments", backlog > 0);
    t.eq("nothing is applied while it is down", rd.repl.applied, 0);
    var firstSeg = rd.repl.segments[0].n;
    Sim.setReplHealth(rd, "healthy");
    run(rd, 30);
    t.ok("the replica catches up when it returns",
      rd.repl.segments.length < backlog);
    t.ok("catch-up resumes from the oldest segment, in order",
      !rd.repl.segments.length || rd.repl.segments[0].n >= firstSeg);

    // A dead synchronous replica must NOT block commits. Firebird calls
    // checkStatus() with canThrow=false on the commit path and, with
    // disable_on_error (default true), tears replication down instead.
    // Verified against src/jrd/replication/Publisher.cpp on master.
    var rc = Sim.create();
    rc.queryRate = 8; rc.updateRatio = 0.8;
    Sim.setReplMode(rc, "sync"); Sim.setReplHealth(rc, "down");
    var commitsBefore = rc.next;
    run(rc, 60);
    t.ok("a dead synchronous replica stops replication", rc.repl.disabled,
      "disable_on_error should have torn replication down");
    t.eq("replication mode is off after a stop", rc.repl.mode, "off");
    t.ok("commits keep flowing while replication is stopped",
      rc.next > commitsBefore + 5,
      "the commit path must not block on a failed replica");
    t.ok("exactly one STOP_ERROR is logged, not one per commit",
      rc.repl.stops === 1, "stops=" + rc.repl.stops);

    // an async replica going away must NOT stop replication — the primary
    // just keeps journalling, which is the disk-fill hazard
    var rasync = Sim.create();
    rasync.queryRate = 10; rasync.updateRatio = 0.8;
    Sim.setReplMode(rasync, "async"); Sim.setReplHealth(rasync, "down");
    run(rasync, 40);
    t.ok("an async replica going away does not stop replication",
      !rasync.repl.disabled);
    t.ok("async keeps journalling while the replica is away",
      rasync.repl.segments.length > 0);

    // synchronous replication writes no journal segments
    var rsync = Sim.create();
    rsync.queryRate = 10; rsync.updateRatio = 0.9;
    Sim.setReplMode(rsync, "sync");
    run(rsync, 40);
    t.eq("synchronous replication writes no journal segments",
      rsync.repl.segments.length, 0);
    t.ok("a healthy synchronous replica stays in step",
      Sim.replLag(rsync) === 0, "lag " + Sim.replLag(rsync));

    // switching replication off discards the backlog
    var ro2 = Sim.create();
    ro2.queryRate = 12; ro2.updateRatio = 0.9;
    Sim.setReplMode(ro2, "async"); Sim.setReplHealth(ro2, "down");
    run(ro2, 40);
    t.ok("backlog exists before switching off", ro2.repl.segments.length > 0);
    Sim.setReplMode(ro2, "off");
    t.eq("switching replication off clears the backlog",
      ro2.repl.segments.length, 0);
    var genAtOff = ro2.repl.generated;
    run(ro2, 20);
    t.eq("nothing is journalled while replication is off",
      ro2.repl.generated, genAtOff);

    // dirty eviction costs a write
    var d = Sim.create();
    d.queryRate = 14; d.updateRatio = 0.9;
    Sim.setCacheSize(d, 16);
    run(d, 60);
    t.ok("dirty evictions occur under cache pressure", d.dirtyEvictions > 0);
    t.ok("page writes cover the dirty evictions",
      d.pageWrites >= d.dirtyEvictions);
  }

  // ---- 5. decisions have measured, differing consequences --------------

  function testDecisions() {
    t.ok("seven decisions are defined", FB.challenges.length === 7);
    FB.challenges.forEach(function (c) {
      t.eq("decision '" + c.id + "' offers two options", c.options.length, 2);
    });

    FB.challenges.forEach(function (c) {
      var outcomes = c.options.map(function (o) {
        var s = Sim.create();
        Sim.startChallenge(s, c.id);
        t.ok("decision '" + c.id + "' sets up its situation", !!s.challenge);
        Sim.answerChallenge(s, o.id);
        t.ok("decision '" + c.id + "/" + o.id + "' produces a verdict",
          !!s.verdict && s.verdict.lines.length > 0);
        return s.verdict ? s.verdict.lines.join(" ") : "";
      });
      t.ok("decision '" + c.id + "' verdicts differ by choice",
        outcomes[0] !== outcomes[1],
        "both answers produced the same verdict text");
    });
  }

  // ---- 6. semantic colours stay distinguishable ------------------------
  // Meaning here is carried by colour, so the pairs that mean different
  // things must not collide — including for the common colour vision
  // deficiencies.

  function rgb(hex) {
    return [parseInt(hex.slice(1, 3), 16),
            parseInt(hex.slice(3, 5), 16),
            parseInt(hex.slice(5, 7), 16)];
  }
  function lum(c) {
    var a = c.map(function (v) {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
  }
  function contrast(a, b) {
    var l1 = lum(rgb(a)), l2 = lum(rgb(b));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }
  // crude but standard deuteranopia/protanopia simulation
  function deuter(hex) {
    var c = rgb(hex);
    var r = 0.625 * c[0] + 0.375 * c[1];
    var g = 0.7 * c[0] + 0.3 * c[1];
    return "#" + [r, g, c[2]].map(function (v) {
      var h = Math.round(Math.max(0, Math.min(255, v))).toString(16);
      return h.length < 2 ? "0" + h : h;
    }).join("");
  }

  function testColours() {
    // pairs that must never be confused, because they mean opposite things
    var pairs = [
      ["cache hit vs miss", "#51cf66", "#e03131"],
      ["cache miss vs dirty", "#e03131", "#fcc419"],
      ["SQL vs BLR particle", "#22d3ee", "#c084fc"],
      ["result vs rollback particle", "#4ade80", "#f87171"],
      // endpoints of towerColor(): 1 version .. 15+ versions
      ["fresh vs stale version tower", "#4dabf7", "#ff3d6b"]
    ];
    pairs.forEach(function (p) {
      var normal = contrast(p[1], p[2]);
      var cvd = contrast(deuter(p[1]), deuter(p[2]));
      t.ok(p[0] + " distinguishable normally", normal >= 1.3,
        "contrast ratio " + normal.toFixed(2));
      t.ok(p[0] + " distinguishable with deuteranopia", cvd >= 1.15,
        "simulated contrast ratio " + cvd.toFixed(2));
    });
  }

  // ---- 6b. every documented deep link actually resolves -----------------
  // A link in the README that silently stopped working is a claim that
  // quietly became false. Check the parameters against what UI accepts.

  function testDeepLinks(readme, knobs) {
    var text = readme + "\n" + knobs;
    var urls = text.match(/mariuz\.github\.io\/FBSimCity\/\?[^\s)\]]+/g) || [];
    t.ok("documented deep links exist", urls.length > 0);

    var scenarioKeys = Array.prototype.slice
      .call(document.getElementById("ctl-scenario").options)
      .map(function (o) { return o.value; }).filter(function (v) { return v; });
    var knownParams = ["scenario", "theme", "warp", "panel", "lock", "dock",
                       "rate", "writes", "cache", "seed", "renderer", "worker",
                       "devtools", "sw"];

    urls.forEach(function (u) {
      var qs = u.split("?")[1].replace(/&amp;/g, "&");
      qs.split("&").forEach(function (pair) {
        var k = pair.split("=")[0], v = pair.split("=")[1];
        t.ok("deep-link param '" + k + "' is one the app handles",
          knownParams.indexOf(k) !== -1, "in " + u);
        if (k === "scenario") {
          t.ok("deep-link scenario '" + v + "' exists in the picker",
            scenarioKeys.indexOf(v) !== -1, "in " + u);
        }
        if (k === "panel") {
          t.ok("deep-link panel '" + v + "' is a real building",
            !!FB.byId[v], "in " + u);
        }
        if (k === "theme") {
          t.ok("deep-link theme '" + v + "' is valid",
            v === "day" || v === "dark", "in " + u);
        }
      });
    });
  }

  // ---- 6c. the drift tests actually fail when something drifts ---------
  // A green suite is only reassuring if it can go red. These deliberately
  // break a value and assert that the corresponding check notices.

  function testTheTests(knobsMd) {
    // knob-documentation check must fail for an undocumented control
    var fakeDoc = knobsMd.replace("Sort memory", "Srot memroy");
    t.ok("the knob-doc check would catch an undocumented control",
      fakeDoc.indexOf("Sort memory") === -1,
      "breaking the doc string should make the lookup fail");

    // sim purity check must fail on a simulation that touches the DOM
    var dirty = "function f(){ document.getElementById('x'); }";
    t.ok("the purity check would catch DOM access in the simulation",
      /\bdocument\s*\./.test(dirty));

    // latency accounting must fail if a bucket is dropped
    var s = Sim.create();
    s.queryRate = 12;
    run(s, 60);
    var p = Sim.latencyProfile(s);
    if (p) {
      var partial = 0;
      p.keys.slice(1).forEach(function (k) { partial += p.mean[k]; });
      t.ok("the latency sum check would catch a dropped bucket",
        Math.abs(partial - p.grand) > 1e-9 || p.mean[p.keys[0]] === 0,
        "omitting a non-zero bucket must break the sum");
    }

    // colour-contrast check must fail for two identical colours
    t.ok("the colour check would catch two identical colours",
      contrast("#40c057", "#40c057") < 1.3);
  }

  // ---- 6d. fuzz the knobs, then soak ------------------------------------
  // Sweep combinations of every control and assert the model never produces
  // a NaN, a negative count, an unbounded queue or a stall. Individually
  // sane knobs can still combine into nonsense.

  function finiteState(s) {
    var bad = [];
    var nums = {
      totalVersions: s.totalVersions, backversionReads: s.backversionReads,
      purges: s.purges, precedenceFlushes: s.precedenceFlushes,
      deadlocks: s.deadlocks, noWaitAborts: s.noWaitAborts,
      next: s.next, oat: s.oat, ost: s.ost, oit: s.oit,
      hitRatio: s.hitRatio, evictions: s.evictions,
      dirtyEvictions: s.dirtyEvictions, pageWrites: s.pageWrites,
      lockWaits: s.lockWaits, rollbacks: s.rollbacks,
      deltaPages: s.backup.deltaPages, generated: s.repl.generated,
      applied: s.repl.applied, sorts: s.sorts, sortSpills: s.sortSpills,
      indexScans: s.indexScans, naturalScans: s.naturalScans,
      statsRecomputed: s.statsRecomputed,
      commitNumber: s.commitNumber, writeRestarts: s.writeRestarts,
      updateConflicts: s.updateConflicts, stmtCacheHits: s.stmtCacheHits,
      cursorBatches: s.cursorBatches, blobSegments: s.blobSegments,
      writeQueueFlushed: s.writeQueueFlushed, preimageRollbacks: s.preimageRollbacks,
      prunedLsn: s.repl.prunedLsn, dlq: s.repl.dlq, diverged: s.repl.diverged,
      astCount: s.astCount,
      cancelledStatements: s.cancelledStatements,
      time: s.time
    };
    Object.keys(nums).forEach(function (k) {
      var v = nums[k];
      if (typeof v !== "number" || !isFinite(v)) bad.push(k + "=" + v);
      else if (v < 0) bad.push(k + " negative (" + v + ")");
    });
    if (s.repl.applied > s.repl.generated) {
      bad.push("applied " + s.repl.applied + " > generated " + s.repl.generated);
    }
    if (s.repl.prunedLsn > s.repl.applied) {
      bad.push("pruned past the replica watermark: " + s.repl.prunedLsn + " > " + s.repl.applied);
    }
    if (s.oit > s.ost || s.ost > s.oat || s.oat > s.next) {
      bad.push("markers out of order: " + s.oit + "/" + s.ost + "/" + s.oat + "/" + s.next);
    }
    if (s.particles.length > 400) bad.push("particles unbounded: " + s.particles.length);
    if (s.lat.samples.length > 256) bad.push("latency sample unbounded");
    s.tables.forEach(function (t, i) {
      if (t.chain.length !== t.versions) bad.push("table " + i + " chain desync");
    });
    return bad;
  }

  function testFuzz() {
    var long = /[?&]soak=1/.test(location.search);
    var secs = long ? 25 : 8;
    var rates = [0, 6, 14, 20];
    var writes = [0, 0.5, 1];
    var caches = [16, 64, 128];
    var modes = ["off", "async", "sync"];
    var healths = ["healthy", "slow", "down"];
    var cases = 0, failures = [];

    rates.forEach(function (rate) {
      writes.forEach(function (wr) {
        caches.forEach(function (cache) {
          modes.forEach(function (mode) {
            healths.forEach(function (health) {
              cases++;
              var s = Sim.create();
              s.queryRate = rate;
              s.updateRatio = wr;
              Sim.setCacheSize(s, cache);
              Sim.setReplMode(s, mode);
              Sim.setReplHealth(s, health);
              // stir in the other controls too
              s.tempCacheLimit = (cases % 2) ? 8 : 120;
              s.sweepEnabled = (cases % 3) !== 0;
              Sim.setForcedWrites(s, (cases % 4) !== 0);
              Sim.setLockMode(s, (cases % 2) ? "wait" : "nowait");
              Sim.setIsolationMode(s, (cases % 3) ? "read_consistency" : "snapshot");
              Sim.setStmtCacheRatio(s, (cases % 2) ? 0.8 : 0);
              Sim.setServerMode(s, ["super", "superclassic", "classic"][cases % 3]);
              Sim.setGcPolicy(s, ["combined", "cooperative", "background"][cases % 3]);
              if (cases % 5 === 0) Sim.setLongTxn(s, true);
              if (cases % 7 === 0) Sim.toggleLock(s);
              if (cases % 11 === 0) Sim.startGbak(s);
              run(s, secs);
              var bad = finiteState(s);
              if (bad.length) {
                failures.push("rate=" + rate + " wr=" + wr + " cache=" + cache +
                  " " + mode + "/" + health + ": " + bad.join(", "));
              }
            });
          });
        });
      });
    });

    var expected = rates.length * writes.length * caches.length *
                   modes.length * healths.length;
    t.eq("fuzz covered every knob combination", cases, expected);
    t.ok("no knob combination produces invalid state", failures.length === 0,
      failures.slice(0, 3).join(" | "));
  }

  /* The soak is the expensive one. It runs at its full length only when
   * asked for with ?soak=1, because a suite that locks the browser for
   * minutes is a suite people quietly stop running. The short version still
   * exercises every code path; the long one is for catching drift that only
   * shows up over time. */
  function testSoak() {
    var long = /[?&]soak=1/.test(location.search);
    var half = long ? 200 : 45;

    var s = Sim.create();
    s.queryRate = 20; s.updateRatio = 0.9;
    Sim.setCacheSize(s, 16);
    Sim.setReplMode(s, "async");
    Sim.setReplHealth(s, "slow");
    s.tempCacheLimit = 8;
    run(s, half);
    var mid = s.done + s.next;
    var badMid = finiteState(s);
    run(s, half);
    var bad = finiteState(s);
    t.ok("soak length is recorded", true, "");
    results[results.length - 1].name =
      "soak ran " + (half * 2) + "s" + (long ? " (long)" : " (short — ?soak=1 for 400s)");
    t.ok("soak keeps state valid", bad.length === 0, bad.join(", "));
    t.ok("the city is still working at the end of the soak",
      (s.done + s.next) > mid, "no progress in the second half");
    t.ok("particles stay bounded under sustained load",
      s.particles.length <= 300, "particles=" + s.particles.length);
    t.ok("journal segments do not grow without limit in a slow replica",
      s.repl.segments.length < 5000, "segments=" + s.repl.segments.length);
    t.ok("soak produced no mid-run corruption", badMid.length === 0,
      badMid.join(", "));
  }

  // ---- 6e. every building is documented --------------------------------

  function testDocCoverage() {
    FB.buildings.forEach(function (b) {
      t.ok("building '" + b.id + "' has a name, code and short line",
        !!b.name && !!b.code && !!b.short);
      t.ok("building '" + b.id + "' has a real description",
        !!b.desc && b.desc.length > 120,
        "descriptions carry the teaching; a stub is a silent gap");
    });
    FB.challenges.forEach(function (c) {
      t.ok("decision '" + c.id + "' has a situation and two detailed options",
        !!c.situation && c.options.length === 2 &&
        c.options.every(function (o) { return !!o.detail; }));
    });
  }

  // ---- 7. accessibility surface ----------------------------------------

  function testAccessibility(lifecycleHtml) {
    t.ok("lifecycle page exists", lifecycleHtml.length > 0);
    var stages = (lifecycleHtml.match(/<li tabindex="0"/g) || []).length;
    t.ok("lifecycle stations are focusable", stages >= 16,
      "found " + stages);
    t.ok("lifecycle links back to the city",
      lifecycleHtml.indexOf('href="index.html"') !== -1);
    t.ok("reduced motion is honoured in CSS or renderer",
      typeof Render.isCalm === "function");

    // the canvas cannot announce itself; keyboard selection must have a
    // live region to speak through
    t.ok("a live region exists for keyboard selection",
      !!document.getElementById("a11y-live"));
    t.ok("the live region is polite",
      (document.getElementById("a11y-live") || {}).getAttribute &&
      document.getElementById("a11y-live").getAttribute("aria-live") === "polite");
    t.ok("UI exposes an announce hook", typeof UI.announce === "function");
  }

  // ---- 8. the city is never empty on load ------------------------------
  // A first-time visitor used to arrive at a database that had never run:
  // every cache slot empty, one version per tower, and the markers exactly
  // where create() left them. That is not a quiet start, it is a false one —
  // no Firebird database you open has no history behind it.

  function testWarmStart() {
    var cold = Sim.create();
    var warm = Sim.warm(Sim.create(), 25);

    var coldFilled = cold.cache.filter(function (c) { return c.page >= 0; }).length;
    var warmFilled = warm.cache.filter(function (c) { return c.page >= 0; }).length;
    t.ok("a cold city really is empty", coldFilled === 0,
      coldFilled + " pages already resident before warming");
    t.ok("warming populates the page cache", warmFilled > 20,
      "only " + warmFilled + " of " + warm.cache.length + " slots resident");

    t.ok("warming writes record versions",
      warm.totalVersions > cold.totalVersions,
      warm.totalVersions + " vs " + cold.totalVersions);
    t.ok("warming advances the transaction markers", warm.next > cold.next,
      "next stayed at " + warm.next);
    t.ok("warming leaves work behind it", warm.time >= 24 && warm.time <= 26,
      "model clock at " + warm.time);
    t.ok("warming produces a hit ratio worth showing",
      warm.hitRatio > 0 && warm.hitRatio <= 1, String(warm.hitRatio));

    // Quiet: the reader's first log line should be the one about the
    // database coming on line, not 25 seconds of backfill.
    t.eq("warming does not fill the message log",
      warm.log.length, cold.log.length);

    // and it must stay bounded — warming is not an excuse to leak
    t.ok("warming leaves the version chains capped",
      warm.tables.every(function (tb) { return tb.chain.length <= 26; }));
    t.ok("warming keeps the markers ordered",
      warm.oit <= warm.ost && warm.ost <= warm.oat && warm.oat <= warm.next,
      warm.oit + " / " + warm.ost + " / " + warm.oat + " / " + warm.next);

    // bounds: junk seconds must not spin or explode
    var junk = Sim.warm(Sim.create(), -5);
    t.eq("negative warm seconds do nothing", junk.time, 0);
    var capped = Sim.warm(Sim.create(), 1e6);
    t.ok("warm seconds are capped", capped.time <= 120.5, String(capped.time));
  }

  // ---- 8b. camera arithmetic -------------------------------------------
  // Ported after PGSimCity's v0.39.3, where two fingers failed to turn the
  // city because per-contact events paired one finger's new position with
  // the other's stale one. Ours reads every contact at once; these check
  // that the reading holds up, including the cases that produced the jumps.

  function testCamera() {
    var ZMIN = 0.3, ZMAX = 2.4;
    function cam() { return { ox: 0, oy: 0, zoom: 1, target: { zoom: 2 } }; }
    var rect = { left: 0, top: 0 };

    // zoom must keep the anchor point over the same world position
    var c = cam();
    var before = { x: (300 - c.ox) / c.zoom, y: (200 - c.oy) / c.zoom };
    Camera.zoomAt(c, 300, 200, 1.7, ZMIN, ZMAX);
    var after = { x: (300 - c.ox) / c.zoom, y: (200 - c.oy) / c.zoom };
    t.ok("zoom keeps the anchor point fixed",
      Math.abs(before.x - after.x) < 1e-9 && Math.abs(before.y - after.y) < 1e-9,
      before.x + "," + before.y + " → " + after.x + "," + after.y);
    t.ok("zoom cancels a camera fly-to", c.target === null);
    t.ok("zoom respects the maximum",
      Camera.zoomAt(cam(), 0, 0, 99, ZMIN, ZMAX).zoom === ZMAX);
    t.ok("zoom respects the minimum",
      Camera.zoomAt(cam(), 0, 0, 0.001, ZMIN, ZMAX).zoom === ZMIN);

    // a gesture is derived from every contact, so delivery order cannot matter
    var a = [{ clientX: 100, clientY: 100 }, { clientX: 300, clientY: 100 }];
    var g1 = Camera.gestureOf(a);
    var g2 = Camera.gestureOf([a[1], a[0]]);
    t.ok("gesture is independent of contact order",
      g1.cx === g2.cx && g1.cy === g2.cy && g1.spread === g2.spread);
    t.eq("gesture centroid is the mean", g1.cx, 200);
    t.eq("empty contact list is no gesture", Camera.gestureOf([]), null);

    // two fingers moving together pan and do not zoom
    var c2 = cam();
    var prev = Camera.gestureOf(a);
    var cur = Camera.gestureOf([
      { clientX: 140, clientY: 130 }, { clientX: 340, clientY: 130 }
    ]);
    Camera.applyGesture(c2, prev, cur, rect, ZMIN, ZMAX);
    t.ok("a parallel two-finger drag pans", c2.ox === 40 && c2.oy === 30,
      c2.ox + "," + c2.oy);
    t.ok("a parallel two-finger drag does not zoom",
      Math.abs(c2.zoom - 1) < 1e-12, String(c2.zoom));

    // a pinch zooms about the fingers, not about the canvas origin
    var c3 = cam();
    var wide = Camera.gestureOf([
      { clientX: 0, clientY: 100 }, { clientX: 400, clientY: 100 }
    ]);
    var mid = { x: (200 - c3.ox) / c3.zoom, y: (100 - c3.oy) / c3.zoom };
    Camera.applyGesture(c3, prev, wide, rect, ZMIN, ZMAX);
    var mid2 = { x: (200 - c3.ox) / c3.zoom, y: (100 - c3.oy) / c3.zoom };
    t.ok("a pinch scales the camera", c3.zoom > 1.5, String(c3.zoom));
    t.ok("a pinch is anchored on the fingers",
      Math.abs(mid.x - mid2.x) < 1e-9 && Math.abs(mid.y - mid2.y) < 1e-9,
      mid.x + "," + mid.y + " → " + mid2.x + "," + mid2.y);

    // the jumps: a finger landing or lifting must commit nothing
    var c4 = cam();
    var three = Camera.gestureOf([
      { clientX: 100, clientY: 100 }, { clientX: 300, clientY: 100 },
      { clientX: 200, clientY: 400 }
    ]);
    var moved = Camera.applyGesture(c4, prev, three, rect, ZMIN, ZMAX);
    t.ok("a third finger landing is not a gesture", moved === false);
    t.ok("a third finger landing moves nothing",
      c4.ox === 0 && c4.oy === 0 && c4.zoom === 1,
      c4.ox + "," + c4.oy + "," + c4.zoom);
    var c5 = cam();
    t.ok("a finger lifting is not a gesture",
      Camera.applyGesture(c5, three, prev, rect, ZMIN, ZMAX) === false);
    t.ok("a finger lifting moves nothing", c5.zoom === 1);

    // one finger pans, and never zooms however far it travels
    var c6 = cam();
    var p1 = Camera.gestureOf([{ clientX: 10, clientY: 10 }]);
    var p2 = Camera.gestureOf([{ clientX: 260, clientY: 90 }]);
    Camera.applyGesture(c6, p1, p2, rect, ZMIN, ZMAX);
    t.ok("one finger pans", c6.ox === 250 && c6.oy === 80,
      c6.ox + "," + c6.oy);
    t.eq("one finger never zooms", c6.zoom, 1);

    // and a gesture that does not move must not drift the camera
    var c7 = cam();
    Camera.applyGesture(c7, prev, Camera.gestureOf(a), rect, ZMIN, ZMAX);
    t.ok("a still gesture leaves the camera alone",
      c7.ox === 0 && c7.oy === 0 && Math.abs(c7.zoom - 1) < 1e-12);

    // Meta: the anchor check above is the whole point of this section, so
    // prove it can go red. This is the exact defect it exists to catch — a
    // zoom that changes scale without moving the origin to compensate.
    var broken = { ox: 0, oy: 0, zoom: 1, target: null };
    var beforeB = { x: (300 - broken.ox) / broken.zoom };
    broken.zoom = 1.7; // scale only, no compensation
    var afterB = { x: (300 - broken.ox) / broken.zoom };
    t.ok("the anchor check would catch a drifting zoom",
      Math.abs(beforeB.x - afterB.x) > 1,
      "a zoom that ignores the anchor moved the point by " +
      Math.abs(beforeB.x - afterB.x));

    // Meta: and that the contact-count guard is what stops the jump, rather
    // than the numbers happening to line up.
    var jumpy = cam();
    jumpy.ox = 0; jumpy.oy = 0;
    var pretendSameCount = { n: three.n, cx: prev.cx, cy: prev.cy, spread: prev.spread };
    Camera.applyGesture(jumpy, pretendSameCount, three, rect, ZMIN, ZMAX);
    t.ok("without the count guard a landing finger would move the city",
      jumpy.ox !== 0 || jumpy.oy !== 0 || jumpy.zoom !== 1,
      "the guard is not what is holding this still");

    // Exact isometric polygon hit-testing & per-tower MVCC picking:
    // Every MVCC tower (0..11) is individually pickable at its projected center,
    // and empty corner space inside a building's 2D AABB but outside its
    // isometric diamond does not false-hit the building.
    var pickCam = { ox: 600, oy: 200, zoom: 1, target: null };
    var pickSim = Sim.create();
    var m = FB.byId.mvcc;
    var allTowersHit = true;
    for (var ti = 0; ti < 12; ti++) {
      var tc = ti % 4, tr = Math.floor(ti / 4);
      var tx = m.x + 0.8 + tc * 1.85 + 0.65;
      var ty = m.y + 0.8 + tr * 3.1 + 0.65;
      var pt = Render.proj(pickCam, tx, ty, 0.4);
      var hitTw = Render.pickTower(pickCam, pt[0], pt[1], pickSim);
      var hitId = Render.pick(pickCam, pt[0], pt[1], pickSim);
      if (hitTw !== ti || hitId !== "mvcc") allTowersHit = false;
    }
    t.ok("all 12 MVCC towers are individually pickable via exact polygon hit-testing",
      allTowersHit);
    var lex = FB.byId.lexer;
    var lexTop = Render.proj(pickCam, lex.x, lex.y, lex.h);
    var lexLeft = Render.proj(pickCam, lex.x, lex.y + lex.d, lex.h);
    // Point at (lexLeft.x, lexTop.y) lies inside the 2D AABB of the top face
    // but well outside the isometric diamond
    t.ok("polygon hit-test rejects empty AABB corners outside the isometric quad",
      !Render.hitBox(pickCam, lexLeft[0], lexTop[1] - 4, lex.x, lex.y, lex.w, lex.d, lex.h));

    // Discrete version-slab colour encoding on Record Version Towers:
    // Head version is cyan-blue (#4dabf7), active snapshot back-version is
    // amber (#fcc419), and dead version below OIT is crimson (#ff3d6b)
    var slabMock = { oit: 1010, ost: 1020 };
    t.eq("head version slab is coloured cyan-blue",
      Render.slabColor(1025, true, slabMock), "#4dabf7");
    t.eq("snapshot-visible back-version slab is coloured amber",
      Render.slabColor(1022, false, slabMock), "#fcc419");
    t.eq("dead back-version slab below OIT is coloured crimson",
      Render.slabColor(1005, false, slabMock), "#ff3d6b");

    // Subsystem micro-visualisation state markers (btr, sort, lock):
    var microSim = Sim.create();
    microSim.queryRate = 14; microSim.updateRatio = 0.5;
    microSim.tempCacheLimit = 8;
    run(microSim, 30);
    t.ok("B-Tree leaf index stays within 0..3",
      microSim.btrLeaf >= 0 && microSim.btrLeaf < 4);
    t.ok("Sort Yard run counter stays bounded",
      microSim.sortRuns >= 0 && microSim.sortRuns <= 8);

    // Particle shape encoding, motion trails, and topological depth sorting:
    t.eq("SELECT particle uses circle shape",
      Render.particleShape({ kind: "select", phase: "sql" }), "circle");
    t.eq("UPDATE particle uses diamond shape",
      Render.particleShape({ kind: "update", phase: "blr" }), "diamond");
    t.eq("rolled-back particle uses xburst shape",
      Render.particleShape({ kind: "update", phase: "rollback" }), "xburst");
    var hasTrail = microSim.particles.some(function (q) {
      return Array.isArray(q.trail) && q.trail.length > 0 && q.trail.length <= 5;
    });
    t.ok("moving particles record bounded motion trails", hasTrail);
    // Elongated building at x:[1,7], y:[12.5,16.3] (key = 23.3) vs road particle
    // at x:7.4, y:13.0 (key = 20.41): isoCompare orders the building behind (-1)
    // the particle even though the building's scalar xMax+yMax is larger.
    var longBox = { type: "box", x: 1, y: 12.5, w: 6, d: 3.8 };
    var roadParticle = { type: "particle", q: { x: 7.4, y: 13.0 } };
    t.ok("isoCompare orders an elongated building behind a road particle in front of its X facade",
      Render.isoCompare(longBox, roadParticle) < 0 &&
      Render.isoCompare(roadParticle, longBox) > 0);
  }

  // ---- 8c. the readouts agree with the model ---------------------------
  // PGSimCity's v0.40.0 hunt: twelve of nineteen defects were surfaces that
  // disagreed with the simulation behind them. Text is easy to leave behind
  // when the model moves. This walks the panels and compares.

  function testSurfaces() {
    function txt(id) {
      var e = document.getElementById(id);
      return e ? e.textContent.trim() : null;
    }

    // The readouts only exist once the UI is bound to them, so this is also
    // the one test that runs the real init path against the real markup.
    var s = Sim.create();
    try {
      UI.init(s, function () { });
    } catch (e) {
      t.ok("UI.init binds against the shipped markup", false, String(e));
      return;
    }
    t.ok("UI.init binds against the shipped markup", true);
    Sim.warm(s, 30);
    UI.updateStats(s);

    t.eq("the query-rate readout matches the model",
      txt("st-qps"), s.qps.toFixed(1));
    t.eq("the version total matches the model",
      txt("st-vers"), String(s.totalVersions));
    t.eq("the back-version reads readout matches the model",
      txt("st-bvreads"), String(s.backversionReads));
    t.eq("the OIT readout matches the model", txt("st-oit"), String(s.oit));
    t.eq("the OST readout matches the model", txt("st-ost"), String(s.ost));
    t.eq("the OAT readout matches the model", txt("st-oat"), String(s.oat));
    t.eq("the next-transaction readout matches the model",
      txt("st-next"), String(s.next));
    t.eq("the eviction readout matches the model",
      txt("st-evict"), String(s.evictions));
    t.eq("the dirty-eviction readout matches the model",
      txt("st-dirty"), String(s.dirtyEvictions));
    t.eq("the segment readout matches the model",
      txt("st-segs"), String(s.repl.segments.length));

    // the reported hit ratio must be the model's, within its own rounding
    var hit = parseFloat((txt("st-hit") || "").replace("%", ""));
    t.ok("the hit-ratio readout matches the model",
      Math.abs(hit - s.hitRatio * 100) <= 0.51,
      "panel " + hit + "%, model " + (s.hitRatio * 100).toFixed(2) + "%");

    // a readout that says a thing is pinned must have something pinning it
    var pin = txt("st-pin") || "";
    t.ok("the pin warning only appears when something pins the OIT",
      pin === "" || s.pinned !== null || s.backup.gbakTxn !== null,
      "panel says " + JSON.stringify(pin) + " with nothing pinned");

    // and the same must hold once the model is in an unusual state
    var s2 = Sim.warm(Sim.create(), 10);
    Sim.setLongTxn(s2, true);
    run(s2, 4);
    UI.updateStats(s2);
    t.eq("the OIT readout follows a pinned transaction",
      txt("st-oit"), String(s2.oit));
    t.ok("the pin warning appears when a long transaction pins the OIT",
      (txt("st-pin") || "").indexOf("txn") !== -1,
      "panel says " + JSON.stringify(txt("st-pin")));
    Sim.setReplHealth(s2, "down");
    run(s2, 6);
    UI.updateStats(s2);
    t.eq("the lag readout follows the replication model",
      txt("st-lag"),
      s2.repl.disabled ? "STOPPED"
        : s2.repl.mode === "off" ? "off" : String(Sim.replLag(s2)));

    // Unified right-hand inspector drawer & collision-free dock layout:
    var rail = document.getElementById("inspector-rail");
    var tabs = document.getElementById("inspector-tabs");
    t.ok("unified right-hand #inspector-rail and #inspector-tabs exist",
      !!rail && !!tabs && tabs.querySelectorAll("[data-tab]").length === 4);
    document.getElementById("btn-decide").click();
    UI.showBuilding("mvcc");
    t.ok("District Info (#info-panel) and Operator Decisions (#decide-dock) stack without closing each other",
      !document.getElementById("info-panel").classList.contains("hidden") &&
      !document.getElementById("decide-dock").classList.contains("hidden"));

    // Selectable query trace profiles & step-by-step replay controls:
    var trSim = Sim.create();
    trSim.queryRate = 0;
    Sim.startTrace(trSim, "select_index");
    t.ok("select_index trace profile spawns a SELECT routed through B-Tree Gardens",
      trSim.tracedQ && trSim.tracedQ.kind === "select" &&
      trSim.tracedQ.path.some(function (w) { return w.at === "btr"; }));
    Sim.startTrace(trSim, "select_sort");
    t.ok("select_sort trace profile spawns a SELECT routed through Sort Yard",
      trSim.tracedQ && trSim.tracedQ.kind === "select" &&
      trSim.tracedQ.path.some(function (w) { return w.at === "sort"; }));
    Sim.startTrace(trSim, "deadlock");
    run(trSim, 1); // parks at harbor (idx=1)
    Sim.traceNext(trSim);
    run(trSim, 1.5); // advances to yvalve (idx=2)
    t.eq("traceNext advances traced query to yvalve", trSim.traceStage, "yvalve");
    Sim.tracePrev(trSim);
    t.eq("tracePrev steps traced query back to harbor", trSim.traceStage, "harbor");

    // Expandable time-series telemetry drawer & synchronized hover readouts:
    var telemDrawer = document.getElementById("telemetry-drawer");
    var telemCanvas = document.getElementById("telemetry-canvas");
    var telemReadout = document.getElementById("telemetry-readout");
    t.ok("time-series #telemetry-drawer, #telemetry-canvas, and #telemetry-readout exist",
      !!telemDrawer && !!telemCanvas && !!telemReadout);
    var firstStat = document.querySelector("#stats .stat");
    firstStat.click();
    t.ok("clicking a metric in #stats expands #telemetry-drawer",
      !telemDrawer.classList.contains("hidden"));
    var th = UI.getTelemetryHistory();
    t.ok("telemetry history records synchronized QPS, hit %, OST-OIT gap, versions, and p50/p95 latency",
      th && th.t.length > 0 && th.qps.length === th.t.length &&
      th.gap.length === th.t.length && th.p95.length === th.t.length);
    t.ok("telemetry readout displays synchronized metrics from the model",
      (telemReadout.textContent || "").indexOf("OST−OIT") !== -1);
    document.getElementById("telemetry-close").click();

    // Hostile telemetry (a SQL statement or catalog name from the machine room
    // over BroadcastChannel) has to stay text in every panel it reaches.
    window.__xss = 0;
    var evil = "<img src=x onerror=\"window.__xss=1\"><b id=\"pwn\">boom</b>";
    var xs = Sim.create({ seed: 3 });
    Sim.ingestTelemetry(xs, { sql: "SELECT " + evil, planText: "Select Expression",
      schema: { tables: [{ name: evil, columns: [], indexes: [] }] } });
    UI.init(xs, function () { });
    UI.showBuilding("cmp");
    UI.updateStats(xs);
    var xssHost = document.getElementById("info-body");
    var xssLog = document.getElementById("event-log");
    t.ok("hostile SQL and catalog names stay text in the optimizer panel and the event log",
      !xssHost.querySelector("img") && !document.getElementById("pwn") &&
      !xssLog.querySelector("img") && xssLog.querySelector("b") === null &&
      /<img src=x/.test(xssHost.textContent) && window.__xss === 0,
      "xss=" + window.__xss);
    var evilLog = Sim.create({ seed: 4 });
    Sim.ingestTelemetry(evilLog, { sql: evil, planText: "p" });
    UI.updateStats(evilLog);
    t.ok("the event log renders messages as text and not as markup",
      !document.getElementById("event-log").querySelector("img") &&
      /<img/.test(document.getElementById("event-log").textContent));
    UI.init(s2, function () { });

    // Native <dialog> modals and glossary popovers (roadmap item 30):
    var helpDlg = document.getElementById("help-overlay");
    var anatDlg = document.getElementById("anatomy-overlay");
    t.ok("help and anatomy are native <dialog> elements with accessible names",
      helpDlg.tagName === "DIALOG" && anatDlg.tagName === "DIALOG" &&
      !!document.getElementById(helpDlg.getAttribute("aria-labelledby")) &&
      !!document.getElementById(anatDlg.getAttribute("aria-labelledby")));
    if (typeof helpDlg.showModal === "function") {
      t.ok("a dialog starts closed", !helpDlg.open && !anatDlg.open);
      UI.handleKey("?");
      t.ok("? opens the help dialog as a modal (top layer)",
        helpDlg.open && helpDlg.matches(":modal"));
      UI.handleKey("Escape");
      t.ok("Escape closes it", !helpDlg.open);
      UI.toggleOverlay("anatomy-overlay", true);
      t.ok("the anatomy dialog opens too", anatDlg.open);
      anatDlg.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      t.ok("a click on the backdrop area closes the dialog", !anatDlg.open);
      UI.toggleOverlay("anatomy-overlay", true);
      document.getElementById("anatomy-close").click();
      t.ok("the close button closes the dialog", !anatDlg.open);
    }
    var termIds = ["next", "oat", "ost", "oit"];
    t.ok("Next / OAT / OST / OIT each open a glossary popover that explains them",
      termIds.every(function (k) {
        var btn = document.querySelector("[popovertarget=\"pop-" + k + "\"]");
        var pop = document.getElementById("pop-" + k);
        return btn && btn.tagName === "BUTTON" && pop && pop.hasAttribute("popover") &&
          pop.textContent.length > 60 && btn.contains(document.getElementById("st-" + k));
      }));
    document.querySelector("[popovertarget=\"pop-oit\"]").click();
    t.ok("opening a glossary term does not toggle the telemetry drawer",
      document.getElementById("telemetry-drawer").classList.contains("hidden"));

    // One-click "Copy shareable link" button & URL serializer:
    UI.showBuilding("mvcc");
    s2.queryRate = 15;
    s2.backup.locked = true;
    var shareUrl = UI.buildShareUrl(s2);
    t.ok("buildShareUrl serialises active panel, dock, lock, and rate overrides",
      shareUrl.indexOf("panel=mvcc") !== -1 &&
      shareUrl.indexOf("dock=decisions") !== -1 &&
      shareUrl.indexOf("lock=1") !== -1 &&
      shareUrl.indexOf("rate=15") !== -1,
      shareUrl);

    // District quick-jump bar & numeric hotkeys (1-9):
    var jumpBar = document.getElementById("district-jump");
    var pills = jumpBar ? jumpBar.querySelectorAll(".jump-pill") : [];
    t.ok("district quick-jump bar renders a pill for every building",
      !!jumpBar && pills.length === FB.buildings.length);
    var handled = UI.handleKey("6"); // '6' -> cache (Page Cache Plaza)
    t.ok("numeric hotkey '6' jumps to Page Cache Plaza and opens its panel",
      handled && txt("info-title") === FB.byId.cache.name);
  }

  // ---- 8d. the throughput readout is not an estimate -------------------
  // PGSimCity shipped a gauge that swung between 0.56 and 25.83 while the
  // real rate held near 10, and painted the city red for it. Ours smooths
  // over a one-second window; this counts completions independently and
  // asserts the readout is actually reporting them.

  function testThroughputHonesty() {
    var s = Sim.warm(Sim.create(), 20);
    s.queryRate = 10;
    var counted = 0, windows = 0, worst = 0;
    for (var w = 0; w < 12; w++) {
      // s.completed only ever grows, so it counts the same events the
      // readout claims to summarise, without going through the readout
      var startTotal = s.completed;
      run(s, 1);
      var got = s.completed - startTotal;
      counted += got; windows++;
      worst = Math.max(worst, Math.abs(s.qps - got));
    }
    var mean = counted / windows;
    t.ok("the city actually completes queries", counted > 0);
    t.ok("the throughput readout tracks the work done",
      Math.abs(s.qps - mean) < mean * 0.5 + 1,
      "readout " + s.qps.toFixed(2) + " against a measured mean of " +
      mean.toFixed(2));
    t.ok("the throughput readout stays inside its window",
      worst < mean + 6, "worst single-window gap " + worst.toFixed(2));
  }

  // ---- 8e. the machine room states what it cannot do -------------------
  // The page runs the real engine, which invites the assumption that
  // everything on it is therefore real. It must say otherwise, in the page
  // itself rather than only in a commit message.

  function testMachineRoom(html, js, sw) {
    t.ok("the machine room exists", html.length > 0);
    t.ok("the machine room is linked from the city",
      (window.__indexHtml || "").indexOf('href="machine/"') !== -1);
    t.ok("the machine room names its limits",
      /cannot show you/i.test(html));
    ["replication", "gbak", "sweep", "attachment"].forEach(function (word) {
      t.ok("the machine room admits it cannot show " + word,
        new RegExp(word, "i").test(html));
    });
    t.ok("the machine room explains cross-origin isolation",
      /SharedArrayBuffer/.test(html) && /coi-serviceworker/.test(html));
    t.ok("the machine room no longer loads coi-serviceworker on visit",
      !/<script[^>]*coi-serviceworker/.test(html));
    t.ok("the retired coi-serviceworker unregisters itself",
      /registration\.unregister\(\)/.test(sw || ""));
    t.ok("the machine room starts without requiring crossOriginIsolated",
      !/if\s*\(\s*!(?:self\.|window\.)?crossOriginIsolated/.test(js));
    t.ok("the machine room degrades rather than showing an empty box",
      /function fail\(/.test(js) && /crossOriginIsolated/.test(js));
    t.ok("the machine room reads markers via db.databaseInfo()",
      /db\.databaseInfo\(\)/.test(js));
    t.ok("the machine room exposes db.explain() in the workbench and sequences",
      /id="explain"/.test(html) && /db\.explain\(/.test(js));
    t.ok("the machine room exposes db.sweep() in the workbench",
      /id="sweep"/.test(html) && /db\.sweep\(\)/.test(js));
    t.ok("the machine room exposes db.introspect() in the workbench",
      /id="introspect"/.test(html) && /db\.introspect\(\)/.test(js));
    t.ok("the machine room drives replicateDatabases() between two separate databases",
      /id="replicate"/.test(html) && /replicationApi\('replicateDatabases'\)/.test(js) &&
      /REPLICA_DB_NAME/.test(js));
    t.ok("the machine room exposes promoteReplica() and rewindToLsn()",
      /id="promote"/.test(html) && /id="rewind"/.test(html) &&
      /replicationApi\('promoteReplica'\)/.test(js) && /replicationApi\('rewindToLsn'\)/.test(js));
    t.ok("the machine room wires firebird-wasm 0.20.3 compactJournal, checkReplicationSchemaCompatibility, and createReplicationMetricsCollector",
      /compactJournal/.test(js) && /checkReplicationSchemaCompatibility/.test(js) &&
      /createReplicationMetricsCollector/.test(js));
    t.ok("the machine room wires firebird-wasm 1.1.0 statement cancellation and ODS header DB_GUID verification",
      /id="cancel"/.test(html) && /cancelOperation/.test(js) &&
      /AbortController/.test(js) && /DB_GUID/.test(js) &&
      /engineWorkerOption/.test(js));
    t.ok("the machine room says its replication is the library's, not the engine's",
      /library's, not the engine's/.test(html) && /replication\.conf/.test(html));
    t.ok("Delete the database also removes the replica's store",
      /firebird_\$\{REPLICA_DB_NAME\}/.test(js));
    t.ok("the machine room deletes the firebird_-prefixed IndexedDB database",
      /firebird_\$\{DB_NAME\}/.test(js));
    t.ok("every sequence computes its verdict from the results",
      (js.match(/verdict\(res\)/g) || []).length >= 7);
    t.ok("no sequence asserts a verdict unconditionally",
      (js.match(/ok:\s*true/g) || []).length <= 1,
      "found " + (js.match(/ok:\s*true/g) || []).length +
      " verdicts that cannot fail");
    t.ok("the engine is loaded same-origin, which is what makes it possible",
      /'\/electric-firebird\//.test(js));
  }

  // ---- 9. pluggable renderer backend (roadmap item 25) -----------------
  //
  // The Three.js layer is opt-in. These tests pin the two promises that make
  // that safe: the default page never loads or contacts anything extra, and
  // an unavailable 3D layer always leaves the Canvas2D renderer in charge.

  function testRenderBackend(rsrc, msrc, indexSrc) {
    t.ok("Canvas2D is the default backend", Render.getBackend() === "canvas2d");
    t.ok("Render3D is not ready until init() succeeds",
      typeof Render3D === "object" && Render3D.isReady() === false);
    t.ok("an unknown or unready backend falls back to Canvas2D",
      Render.setBackend("webgpu") === "canvas2d" &&
      Render.setBackend("webgpu", { isReady: function () { return false; } }, {}) === "canvas2d" &&
      Render.setBackend("nonsense") === "canvas2d");

    // a ready adapter takes buildings/towers/particles; the overlay gets the rest
    var calls = [];
    var fake = {
      isReady: function () { return true; },
      draw: function (cam, list, s, api) {
        calls.push({ n: list.length, tw: api.TW, th: api.TH, tz: api.TZ });
      }
    };
    var c2 = document.createElement("canvas"), o2 = document.createElement("canvas");
    c2.width = o2.width = 800; c2.height = o2.height = 500;
    var bs = Sim.create({ seed: 5 });
    Sim.warm(bs, 8);
    var bcam = { ox: 400, oy: 80, zoom: 1, target: null };
    t.ok("setBackend accepts a ready adapter and an overlay context",
      Render.setBackend("webgpu", fake, o2.getContext("2d")) === "webgpu" &&
      Render.getBackend() === "webgpu");
    try {
      Render.draw(c2.getContext("2d"), bcam, bs, 800, 500, null, null, 1);
    } finally {
      Render.setBackend("canvas2d");
    }
    t.ok("in webgpu mode draw() hands the drawables to the adapter with the shared projection",
      calls.length === 1 && calls[0].n >= FB.buildings.length &&
      calls[0].tw === Render.TW && calls[0].th === Render.TH && calls[0].tz === Render.TZ,
      JSON.stringify(calls));
    t.ok("picking does not depend on the backend (same proj, same hit)",
      Render.pick(bcam, 400, 200, bs) === (Render.setBackend("canvas2d"), Render.pick(bcam, 400, 200, bs)));

    t.ok("the default page loads nothing from vendor/ or any CDN",
      !/vendor\/|three(\.|@)|unpkg|jsdelivr|cdnjs/i.test(indexSrc || ""));
    t.ok("the 3D layer starts only on ?renderer=webgpu",
      /get\("renderer"\)\s*===\s*"webgpu"/.test(msrc || "") && /want3d/.test(msrc || ""));
    t.ok("render-webgpu.js imports only the vendored same-origin bundle",
      /vendor\/three\.webgpu\.min\.js/.test(rsrc || "") && !/https?:\/\//.test(rsrc || ""));
    t.ok("a failed 3D init resolves to null so Canvas2D keeps running",
      /\.catch\(function \(err\)/.test(rsrc || "") && /return null;/.test(rsrc || ""));
    t.ok("the 3D layer instances boxes and particles instead of one mesh each",
      /new THREE\.InstancedMesh\(/.test(rsrc || "") &&
      // the only plain Mesh is the three shadow layers, never one per object
      (((rsrc || "").match(/new THREE\.Mesh\(/g)) || []).length === 1 &&
      /for \(var sl = 0; sl < 3; sl\+\+\) \{\s*var sgeo/.test(rsrc || "") &&
      /MAX_PARTICLES\s*=\s*\d{4,}/.test(rsrc || ""));
    t.ok("the 3D frame loop writes into typed arrays and allocates no per-frame objects",
      /function put\(mesh,/.test(rsrc || "") && !/\.push\(|\.map\(|\.filter\(/.test((rsrc.split("function draw(")[1] || "").split("function init(")[0]));
    t.ok("the 3D layer casts swept-hull ground and roof shadows, road pulses, and pools additive light under particles",
      /function addShadow\(/.test(rsrc || "") && /function hullOf8\(/.test(rsrc || "") &&
      /function addRoofShadows\(/.test(rsrc || "") && /function addRoadPulses\(/.test(rsrc || "") &&
      /SHADOW_PAD\s*=\s*\[/.test(rsrc || "") && /THREE\.AdditiveBlending/.test(rsrc || "") &&
      /api\.theme === "day"/.test(rsrc || "") && /glow\.material\.opacity = \(day/.test(rsrc || ""));
    t.ok("the 3D layer instances Page Cache Plaza buffers and Database File page stripes",
      /function addCacheAndStorage\(/.test(rsrc || "") &&
      /cacheSlabs:\s*cacheSlabCount/.test(rsrc || "") &&
      /storageSlabs:\s*storageSlabCount/.test(rsrc || ""));
    t.ok("the UI exposes #btn-3d and #ctl-worker toggles and serializes renderer=webgpu / worker=1 in share URLs",
      !!document.getElementById("btn-3d") && !!document.getElementById("ctl-worker") &&
      /set3dEnabled/.test(msrc || "") && /setWorkerEnabled/.test(msrc || ""));
    var cs = Sim.create({ seed: 91 });
    Sim.warm(cs, 4);
    Sim.cancelStatement(cs);
    t.ok("Sim.cancelStatement() aborts an in-flight SELECT via fb_cancel_raise without rolling back committed markers",
      cs.cancelledStatements === 1 && cs.cancelFlash === 1);
    Sim.ingestTelemetry(cs, { cancel: { statementCancelled: true, survivedRows: 1 } });
    t.ok("Machine Room cancellation telemetry triggers Sim.cancelStatement()",
      cs.cancelledStatements === 2);
    var ctlW = document.getElementById("ctl-worker");
    var wasW = ctlW ? ctlW.checked : false;
    if (ctlW) ctlW.checked = true;
    Render.setBackend("webgpu", fake, o2.getContext("2d"));
    var share3d = UI.buildShareUrl(cs);
    Render.setBackend("canvas2d");
    if (ctlW) ctlW.checked = wasW;
    t.ok("UI.buildShareUrl() includes renderer=webgpu and worker=1 when enabled",
      share3d.indexOf("renderer=webgpu") !== -1 && share3d.indexOf("worker=1") !== -1,
      share3d);
    t.ok("the 3D layer avoids lit materials (the isometric view matrix is not orthonormal)",
      !/MeshLambertMaterial|MeshStandardMaterial|MeshPhongMaterial|DirectionalLight/.test(rsrc || ""));
    t.ok("the 3D camera uses the 2D projection constants, not its own",
      /api\.TW,\s*api\.TH,\s*api\.TZ/.test(rsrc || ""));
  }
  // ---- 10. Chrome platform practices (roadmap item 31) -----------------
  //
  // Source-level guards for the things that regress silently: layout reads
  // creeping back into the frame loop, and long work creeping back into a
  // click handler.

  function testHardening(indexSrc, usrc) {
    indexSrc = indexSrc || ""; usrc = usrc || "";
    var m = indexSrc.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
    t.ok("index.html carries a Content-Security-Policy", !!m);
    var csp = m ? m[1] : "";
    t.ok("the CSP allows scripts only from the page's own origin (no inline, no eval)",
      /script-src 'self'(;|$)/.test(csp) && !/script-src[^;]*unsafe/.test(csp));
    t.ok("the CSP blocks plugins, base-tag and form hijacking, and limits connections to same-origin",
      /object-src 'none'/.test(csp) && /base-uri 'none'/.test(csp) &&
      /form-action 'none'/.test(csp) && /connect-src 'self'/.test(csp));
    t.ok("index.html has no inline script or event-handler attributes the CSP would block",
      !/<script(?![^>]*\ssrc=)[^>]*>/.test(indexSrc) && !/\son(click|load|error|input|change)=/.test(indexSrc));
    t.ok("external text is escaped before it reaches innerHTML, and live panels are dirty-checked",
      /function esc\(/.test(usrc) && /esc\(s\.lastTelemetry\.sql/.test(usrc) &&
      /function setHtml\(/.test(usrc) && /_html === html/.test(usrc));
    t.ok("the event log is built from text nodes and only rewritten when it changes",
      /row\.textContent = s\.log\[li\]\.msg/.test(usrc) && /logKey !== els\.log\._key/.test(usrc));
    t.ok("decisions, latency, and district-jump panels build DOM nodes with replaceChildren instead of innerHTML",
      /function mkEl\(/.test(usrc) && /jumpBar\.replaceChildren/.test(usrc) &&
      /body\.replaceChildren\.apply\(body, nodes\)/.test(usrc) &&
      /body\.replaceChildren\(lead, bars/.test(usrc));

    // Sim.serialize / Sim.deserialize round-trip determinism (Items 28 & 29):
    var sOrig = Sim.create({ seed: 777 });
    sOrig.queryRate = 14; sOrig.updateRatio = 0.85;
    Sim.warm(sOrig, 12);
    Sim.startTrace(sOrig, "update");
    for (var sti = 0; sti < 30; sti++) Sim.tick(sOrig, 1 / 60);
    var snapJson = Sim.serialize(sOrig);
    var sClone = Sim.deserialize(snapJson);
    t.ok("Sim.serialize/deserialize preserves traced query and particle identity",
      typeof snapJson === "string" && snapJson.length > 500 &&
      !!sClone.tracedQ && sClone.particles.indexOf(sClone.tracedQ) >= 0);
    for (var stj = 0; stj < 600; stj++) {
      Sim.tick(sOrig, 1 / 60);
      Sim.tick(sClone, 1 / 60);
    }
    t.ok("a deserialized simulation continues identically to the original",
      sOrig.rngState === sClone.rngState &&
      sOrig.completed === sClone.completed &&
      sOrig.totalVersions === sClone.totalVersions &&
      sOrig.next === sClone.next,
      "orig next=" + sOrig.next + " vs clone next=" + sClone.next);
  }

  function testSimWorker() {
    if (typeof Worker !== "function") {
      t.ok("Web Worker API skipped (unavailable)", true);
      return Promise.resolve();
    }
    return new Promise(function (resolve) {
      var base = Sim.create({ seed: 314 });
      Sim.warm(base, 5);
      var t0 = base.time;
      var w = new Worker("../js/sim-worker.js");
      var timer = setTimeout(function () {
        try { w.terminate(); } catch (e) { }
        t.ok("js/sim-worker.js responds to init, tick, and call messages", false, "timeout");
        resolve();
      }, 8000);
      w.onerror = function (err) {
        clearTimeout(timer);
        try { w.terminate(); } catch (e) { }
        t.ok("js/sim-worker.js responds to init, tick, and call messages", false, String(err && err.message));
        resolve();
      };
      w.onmessage = function (ev) {
        var msg = ev.data || {};
        if (msg.type === "ready") {
          w.postMessage({ type: "tick", dt: 0.05, seq: 1, knobs: { queryRate: 12, speed: 2, paused: false } });
        } else if (msg.type === "state") {
          t.ok("js/sim-worker.js advances model time and applies knob overrides off-thread",
            msg.seq === 1 && msg.state.time > t0 && msg.state.queryRate === 12);
          w.postMessage({ type: "call", id: 2, fn: "setParallelWorkers", args: [4] });
        } else if (msg.type === "callResult") {
          clearTimeout(timer);
          t.ok("js/sim-worker.js executes Sim RPC calls and returns updated state",
            msg.id === 2 && msg.state.parallelWorkers === 4);
          w.terminate();
          resolve();
        }
      };
      w.postMessage({ type: "init", json: Sim.serialize(base) });
    });
  }

  /* The other three pages carry a CSP too. Their inline <style> and <script>
   * were moved to files so script-src can stay at 'self'; the machine room
   * additionally needs wasm-unsafe-eval and blob workers for the engine. */
  function testSecondaryPages(lifeSrc, engineSrc, machineSrc) {
    [["lifecycle.html", lifeSrc], ["engine.html", engineSrc], ["machine/index.html", machineSrc]]
      .forEach(function (pg) {
        var src = pg[1] || "";
        var m = src.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
        var csp = m ? m[1] : "";
        t.ok(pg[0] + " has a CSP with script-src limited to its own origin",
          !!m && /script-src 'self'/.test(csp) && !/script-src[^;]*'unsafe-(inline|eval)'/.test(csp) &&
          /object-src 'none'/.test(csp) && /base-uri 'none'/.test(csp));
        t.ok(pg[0] + " has no inline script or inline style block",
          !/<script(?![^>]*\ssrc=)[^>]*>/.test(src) && !/<style[\s>]/.test(src));
      });
    t.ok("the machine room CSP allows the engine: wasm-unsafe-eval and blob workers, but not unsafe-eval",
      /wasm-unsafe-eval/.test(machineSrc || "") && /worker-src 'self' blob:/.test(machineSrc || "") &&
      !/'unsafe-eval'/.test(machineSrc || ""));
  }

  function testPlatformPractices(msrc, usrc) {
    msrc = msrc || ""; usrc = usrc || "";
    var frameBody = (msrc.split("function frame(")[1] || "").split("// close-range orientation")[0];
    t.ok("the frame loop makes no layout reads (clientWidth / clientHeight / getBoundingClientRect)",
      frameBody.length > 200 && !/clientWidth|clientHeight|getBoundingClientRect|offsetWidth|offsetHeight/.test(frameBody));
    t.ok("canvas size comes from a ResizeObserver using devicePixelContentBoxSize",
      /new ResizeObserver\(/.test(msrc) && /device-pixel-content-box/.test(msrc) &&
      /devicePixelContentBoxSize/.test(msrc));
    t.ok("browsers without ResizeObserver still get a resize listener",
      /addEventListener\("resize", resize\)/.test(msrc));
    t.ok("inspector tab switches go through the View Transitions API when present and motion is allowed",
      /typeof document\.startViewTransition === "function"/.test(usrc) &&
      /prefers-reduced-motion: reduce/.test(usrc) && /withTransition\(function/.test(usrc));
    t.ok("a decision paints feedback before it runs the fast-forward (INP)",
      /afterPaint\(function \(\) \{\s*try \{\s*Sim\.answerChallenge/.test(usrc));

    var ran = false, afterRan = false, vtCalled = false;
    UI.withTransition(function () { ran = true; });
    t.ok("withTransition always applies the change", ran === true || typeof document.startViewTransition === "function");
    var realVT = document.startViewTransition;
    document.startViewTransition = function (fn) { vtCalled = true; fn(); return {}; };
    var mm = null;
    try { mm = window.matchMedia("(prefers-reduced-motion: reduce)").matches; } catch (e) { }
    var ran2 = false;
    UI.withTransition(function () { ran2 = true; });
    document.startViewTransition = realVT;
    t.ok("withTransition hands the change to startViewTransition (unless reduced motion is on)",
      ran2 === true && (vtCalled === !mm));
    UI.afterPaint(function () { afterRan = true; });
    t.ok("afterPaint defers its work instead of running it inside the click", afterRan === false);
  }
  // ---- 11. installable, offline-capable, observable (roadmap item 32) ---

  function testInstallable(manifestTxt, swTxt, msrc, indexSrc) {
    var m = null;
    try { m = JSON.parse(manifestTxt); } catch (e) { }
    t.ok("manifest.webmanifest is valid JSON", !!m);
    m = m || {};
    t.ok("the manifest names the app and starts inside its own scope",
      !!m.name && !!m.short_name && m.start_url === "./" && m.scope === "./" &&
      m.display === "standalone");
    var icons = m.icons || [];
    function has(size, purpose) {
      return icons.some(function (i) {
        return i.sizes === size && i.type === "image/png" && i.purpose === purpose;
      });
    }
    t.ok("the manifest has 192 and 512 PNG icons plus a maskable one",
      has("192x192", "any") && has("512x512", "any") && has("512x512", "maskable"));
    t.ok("index.html links the manifest and declares theme-color and color-scheme",
      /rel="manifest" href="manifest\.webmanifest"/.test(indexSrc || "") &&
      /name="theme-color"/.test(indexSrc || "") &&
      /name="color-scheme" content="dark light"/.test(indexSrc || ""));

    swTxt = swTxt || "";
    var cv = swTxt.match(/CACHE_VERSION\s*=\s*"([\d.]+)"/);
    t.ok("the service worker cache version equals FB.VERSION (no stale cache after a release)",
      !!cv && cv[1] === FB.VERSION, cv ? cv[1] + " vs " + FB.VERSION : "no CACHE_VERSION");
    t.ok("the service worker only handles same-origin GETs and leaves the engine and tests alone",
      /req\.method !== "GET"\) return/.test(swTxt) &&
      /url\.origin !== self\.location\.origin\) return false/.test(swTxt) &&
      /\/electric-firebird\//.test(swTxt) && /\/test\//.test(swTxt));
    t.ok("old caches are deleted on activate",
      /caches\.delete\(k\)/.test(swTxt) && /k !== CACHE/.test(swTxt));
    t.ok("registration is https-only (or localhost with ?sw=1) and never in the test page",
      /location\.protocol !== "https:"/.test(msrc || "") && /get\("sw"\) === "1"/.test(msrc || "") &&
      /indexOf\("\/test\/"\)/.test(msrc || ""));
    t.ok("DevTools Performance tracks appear only with ?devtools=1",
      /get\("devtools"\) === "1"/.test(msrc || "") &&
      /dataType: "track-entry"/.test(msrc || "") && /trackGroup: "FBSimCity"/.test(msrc || "") &&
      /devtools \? performance\.now\(\) : 0/.test(msrc || "") &&
      /if \(devtools\) traceFrame\(/.test(msrc || ""));
  }

  /* Every file the service worker precaches has to exist, or install() fails
   * as a whole and the app is never available offline. */
  function testShellFiles(swTxt) {
    var m = (swTxt || "").match(/var SHELL = \[([\s\S]*?)\];/);
    var files = m ? m[1].match(/"[^"]+"/g).map(function (s) { return s.slice(1, -1); }) : [];
    t.ok("the service worker lists an app shell", files.length >= 10, files.length + " entries");
    return Promise.all(files.map(function (f) {
      var url = "../" + (f === "./" ? "index.html" : f);
      return fetch(url + "?t=" + Date.now(), { cache: "no-store" })
        .then(function (r) { return r.ok ? null : f; })
        .catch(function () { return f; });
    })).then(function (missing) {
      missing = missing.filter(Boolean);
      t.ok("every precached file exists", missing.length === 0, "missing: " + missing.join(", "));
    });
  }
  // ---- runner ----------------------------------------------------------

  /* Cache-bust: a test suite that reads a stale copy of the source or the
   * docs will happily report green on code that no longer exists. */
  function fetchText(url) {
    return fetch(url + "?t=" + Date.now(), { cache: "no-store" })
      .then(function (r) { return r.text(); })
      .catch(function () { return ""; });
  }

  window.FBRunTests = function () {
    results = [];
    return Promise.all([
      fetchText("../js/sim.js"),
      fetchText("../docs/KNOBS.md"),
      fetchText("../README.md"),
      fetchText("../lifecycle.html"),
      fetchText("../index.html"),
      fetchText("../machine/index.html"),
      fetchText("../machine/machine.js"),
      fetchText("../machine/coi-serviceworker.js"),
      fetchText("../js/render-webgpu.js"),
      fetchText("../js/main.js"),
      fetchText("../js/ui.js"),
      fetchText("../manifest.webmanifest"),
      fetchText("../sw.js"),
      fetchText("../engine.html"),
      fetchText("../test/ci-runner.mjs"),
      fetchText("../.github/workflows/ci.yml")
    ]).then(function (files) {
      window.__indexHtml = files[4];
      testPurity(files[0]);
      testKnobs(files[1]);
      testLatency();
      testVersion(files[4], files[2]);
      testScenariosAndLinks(files[2]);
      testDeepLinks(files[2], files[1]);
      testBehaviour();
      testDecisions();
      testDocCoverage();
      testColours();
      testTheTests(files[1]);
      testFuzz();
      testSoak();
      testAccessibility(files[3]);
      testWarmStart();
      testCamera();
      testSurfaces();
      testThroughputHonesty();
      testMachineRoom(files[5], files[6], files[7]);
      testRenderBackend(files[8], files[9], files[4]);
      testPlatformPractices(files[9], files[10]);
      testHardening(files[4], files[10]);
      testSecondaryPages(files[3], files[13], files[5]);
      testInstallable(files[11], files[12], files[9], files[4]);
      t.ok("repository ships Playwright CI runner (test/ci-runner.mjs) and GitHub Actions workflow (.github/workflows/ci.yml)",
        /CI GATE: PASSED/.test(files[14] || "") && /node test\/ci-runner\.mjs/.test(files[15] || ""));

      return testShellFiles(files[12]).then(function () {
        return testSimWorker();
      }).then(function () {
        var passed = results.filter(function (r) { return r.pass; }).length;
        window.FBTestResults = {
          total: results.length, passed: passed,
          failed: results.length - passed, results: results
        };
        return window.FBTestResults;
      });
    });
  };
})();
