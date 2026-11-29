import test from "node:test";
import assert from "node:assert/strict";
import { Runtime } from "../../src/runtime.ts";
import type { Backend, Diagnostic } from "../../src/runtime.ts";
import { initialSnapshot } from "../../src/model.ts";

function fakeBackend(): Backend {
  return {
    getSnapshot: async () => initialSnapshot(),
    setSettings: async change => ({ ...initialSnapshot(), settings: { ...initialSnapshot().settings, ...change } }),
    resetHistory: async () => initialSnapshot(),
    logDiagnostics: async () => undefined,
    exportDiagnostics: async () => "{}",
  };
}

async function settlePromises(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

test("cached native details are read without modifying cache or making requests", () => {
  const runtime = new Runtime(fakeBackend());
  const detail = Object.freeze({ id: 1, mac: "aa:bb:cc:dd:ee:ff", name: "Device", is_connected: false, strength_raw: 15 });
  let readKey: readonly unknown[] = [];
  let disposed = 0;
  runtime.setQueryClient({
    getQueryData: key => { readKey = key; return detail; },
    getQueryCache: () => ({ subscribe: () => () => { disposed++; } }),
  });
  assert.equal(runtime.resolveDevice(1)?.mac, "AA:BB:CC:DD:EE:FF");
  assert.deepEqual(readKey, ["BluetoothManagerService", "State", "Device", 1]);
  assert.equal(detail.strength_raw, 15);
  runtime.dispose(); runtime.dispose(); assert.equal(disposed, 1);
});

test("disposal publishes disabled immutable state and ignores late snapshots", () => {
  const runtime = new Runtime(fakeBackend());
  const value = initialSnapshot(); value.settings.qam = true; runtime.accept(value);
  let updates = 0; runtime.subscribe(() => updates++);
  const before = runtime.getSnapshot(); runtime.dispose();
  assert.equal(updates, 1); assert.notEqual(runtime.getSnapshot(), before);
  assert.equal(runtime.shouldSort("qam"), false);
  runtime.accept(value); assert.equal(updates, 1);
});

test("stale revisions cannot replace newer snapshot", () => {
  const runtime = new Runtime(fakeBackend());
  const newer = { ...initialSnapshot(), revision: 4 }; runtime.accept(newer);
  runtime.accept({ ...initialSnapshot(), revision: 3 });
  assert.equal(runtime.getSnapshot().revision, 4); runtime.dispose();
});

test("native mode always bypasses enabled adapter", () => {
  const runtime = new Runtime(fakeBackend());
  const value = initialSnapshot(); value.settings.qam = true; value.settings.mode = "native";
  runtime.accept(value); assert.equal(runtime.shouldSort("qam"), false); runtime.dispose();
});

test("diagnostics filter identifiers and send one bounded batch", async () => {
  const backend = fakeBackend(); const entries: Diagnostic[] = [];
  backend.logDiagnostics = async batch => { entries.push(...batch); };
  const runtime = new Runtime(backend);
  runtime.log("info", "shape-checked", { mac: "AA:BB:CC:DD:EE:FF", name: "Private", count: 2, unsafe: "AA:BB:CC:DD:EE:FF" });
  runtime.log("info", "shape-checked", { count: 3 });
  await runtime.exportDiagnostics();
  assert.equal(entries.length, 1); assert.deepEqual(entries[0].fields, { count: 2 });
  runtime.dispose();
});

test("queued settings cannot write after dispose", async () => {
  const backend = fakeBackend(); let writes = 0;
  backend.setSettings = async () => { writes++; return initialSnapshot(); };
  const runtime = new Runtime(backend);
  const pending = runtime.updateSettings({ qam: true }); runtime.dispose();
  await pending; assert.equal(writes, 0);
});

test("an unresponsive settings call times out without enabling QAM or blocking later commands", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const backend = fakeBackend(); let calls = 0; let release!: (snapshot: unknown) => void;
  backend.setSettings = async () => {
    if (++calls === 1) return new Promise(resolve => { release = resolve; });
    return initialSnapshot();
  };
  const runtime = new Runtime(backend);
  const pending = assert.rejects(runtime.updateSettings({ qam: true }), /Backend response timed out/);
  for (let i = 0; i < 8 && calls === 0; i++) await Promise.resolve();
  assert.equal(calls, 1); t.mock.timers.tick(5000); await pending;
  assert.equal(runtime.getSnapshot().settings.qam, false);
  const late = initialSnapshot(); late.settings.qam = true; release(late);
  await Promise.resolve(); assert.equal(runtime.getSnapshot().settings.qam, false);
  await runtime.updateSettings({ qam: false }); assert.equal(calls, 2);
  runtime.dispose();
});

test("an unresponsive startup backend settles with disabled defaults", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const backend = fakeBackend(); backend.getSnapshot = () => new Promise(() => {});
  const runtime = new Runtime(backend); const starting = runtime.start();
  t.mock.timers.tick(5000); await starting;
  assert.equal(runtime.shouldSort("qam"), false); assert.equal(runtime.shouldSort("settings"), false);
  runtime.dispose();
});

test("command responses reject malformed snapshots without false confirmation", async () => {
  const backend = fakeBackend(); backend.resetHistory = async () => ({});
  backend.setSettings = async () => ({});
  const runtime = new Runtime(backend);
  await assert.rejects(runtime.resetHistory());
  await assert.rejects(runtime.updateSettings({ qam: false }));
  assert.equal(runtime.getSnapshot().settings.qam, false); runtime.dispose();
});

test("status-only changes notify diagnostics without publishing native data snapshots", async () => {
  const runtime = new Runtime(fakeBackend()); const before = runtime.getSnapshot();
  let updates = 0; let statusUpdates = 0;
  runtime.subscribe(() => updates++);
  const unsubscribe = runtime.subscribeStatus(() => statusUpdates++);
  runtime.status("qam", "ready"); runtime.status("qam", "ready");
  assert.equal(updates, 0); assert.equal(statusUpdates, 0);
  await Promise.resolve(); assert.equal(updates, 0); assert.equal(statusUpdates, 1);
  assert.equal(runtime.getSnapshot(), before);
  assert.equal(runtime.getStatuses().qam, "ready");
  const statuses = runtime.getStatuses(); runtime.status("qam", "ready");
  assert.equal(runtime.getStatuses(), statuses);
  runtime.status("qam", "active"); runtime.status("qam", "ready");
  await Promise.resolve(); assert.equal(updates, 0); assert.equal(statusUpdates, 2);
  unsubscribe(); runtime.status("qam", "off"); runtime.dispose();
  await Promise.resolve(); assert.equal(statusUpdates, 2);
});

test("diagnostic export waits for an in-flight batch", async () => {
  const backend = fakeBackend(); let release!: () => void; let exported = false;
  backend.logDiagnostics = () => new Promise<void>(resolve => { release = resolve; });
  backend.exportDiagnostics = async () => { exported = true; return "{}"; };
  const runtime = new Runtime(backend); runtime.log("info", "test-export");
  const first = runtime.exportDiagnostics();
  await Promise.resolve();
  const second = runtime.exportDiagnostics();
  await Promise.resolve(); assert.equal(exported, false);
  release(); await Promise.all([first, second]); assert.equal(exported, true);
  backend.logDiagnostics = async () => undefined; runtime.dispose();
});

test("sustained diagnostics keep one raw request and 32 waiting logs after a timeout", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  t.mock.method(console, "info", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const backend = fakeBackend(); const batches: Diagnostic[][] = []; let exports = 0;
  backend.logDiagnostics = entries => { batches.push(entries); return new Promise(() => {}); };
  backend.exportDiagnostics = async () => { exports++; return "{}"; };
  const runtime = new Runtime(backend);
  const state = runtime as unknown as { pendingLogs: Diagnostic[]; flushingLogs?: Promise<void>; logRequest?: Promise<void>; logTimer?: unknown };
  let request: Promise<void> | undefined;
  for (let second = 0; second < 120; second++) {
    if (second % 2 === 0) runtime.log("info", "sustained-timeout", { sequence: second / 2 });
    t.mock.timers.tick(1000); await settlePromises();
    request ??= state.logRequest;
    assert.equal(state.logRequest, request); assert.equal(batches.length, 1);
    if (second >= 5) assert.equal(state.flushingLogs, undefined);
    assert.equal(state.logTimer, undefined);
    assert.ok(state.pendingLogs.length <= 32);
    if (second === 59 || second === 119) {
      const produced = (second + 1) / 2;
      const waiting = Math.min(32, produced - 1);
      assert.deepEqual(state.pendingLogs.map(entry => entry.fields.sequence),
        Array.from({ length: waiting }, (_, i) => produced - waiting + i));
      await assert.rejects(runtime.exportDiagnostics(), /Diagnostic persistence is still pending/);
      assert.equal(exports, 0);
    }
  }
  assert.equal(batches[0][0].fields.sequence, 0); assert.equal(warnings.mock.callCount(), 1);
  runtime.dispose(); runtime.dispose();
  t.mock.timers.tick(60000); await settlePromises();
  assert.equal(state.logRequest, request); assert.equal(state.flushingLogs, undefined);
  assert.equal(state.logTimer, undefined); assert.equal(state.pendingLogs.length, 32);
  assert.equal(state.pendingLogs.at(-1)?.event, "frontend-stop");
  assert.equal(batches.length, 1); assert.equal(warnings.mock.callCount(), 1);
});

test("an active diagnostic batch retains only the newest 32 waiting entries", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  t.mock.method(console, "info", () => {});
  const backend = fakeBackend(); const batches: Diagnostic[][] = []; const releases: (() => void)[] = [];
  backend.logDiagnostics = entries => {
    batches.push(entries);
    return new Promise(resolve => { releases.push(resolve); });
  };
  const runtime = new Runtime(backend);
  const state = runtime as unknown as { pendingLogs: Diagnostic[]; flushingLogs?: Promise<void>; logTimer?: unknown };
  runtime.log("info", "active-batch"); t.mock.timers.tick(1000); await settlePromises();
  const drain = state.flushingLogs;
  for (let i = 0; i < 40; i++) runtime.log("info", `waiting-${i}`, { sequence: i });
  assert.deepEqual(state.pendingLogs.map(entry => entry.fields.sequence), Array.from({ length: 32 }, (_, i) => i + 8));
  assert.equal(state.logTimer, undefined); assert.equal(state.flushingLogs, drain);
  const exporting = runtime.exportDiagnostics();
  t.mock.timers.tick(1000); await settlePromises(); assert.equal(batches.length, 1);
  releases[0](); await settlePromises(); assert.equal(batches.length, 2);
  assert.deepEqual(batches[1].map(entry => entry.fields.sequence), Array.from({ length: 32 }, (_, i) => i + 8));
  releases[1](); await exporting;
  assert.deepEqual(state.pendingLogs, []); assert.equal(state.flushingLogs, undefined);
  backend.logDiagnostics = async () => undefined; runtime.dispose(); await settlePromises();
});

test("concurrent diagnostic exports wait for the buffer and logs added while awaiting the drain", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  t.mock.method(console, "info", () => {});
  const backend = fakeBackend(); const batches: Diagnostic[][] = []; const releases: (() => void)[] = [];
  let exports = 0;
  backend.logDiagnostics = entries => {
    batches.push(entries);
    return new Promise(resolve => { releases.push(resolve); });
  };
  backend.exportDiagnostics = async () => { exports++; return "{}"; };
  const runtime = new Runtime(backend);
  const state = runtime as unknown as { flushingLogs?: Promise<void>; logTimer?: unknown };
  runtime.log("info", "before-export"); t.mock.timers.tick(1000); await settlePromises();
  // A new log can arrive after the shared drain settles, before an export resumes.
  void state.flushingLogs!.then(() => runtime.log("info", "drain-completed"));
  const first = runtime.exportDiagnostics(); const second = runtime.exportDiagnostics();
  runtime.log("info", "during-first-batch");
  t.mock.timers.tick(1000); await settlePromises();
  assert.equal(batches.length, 1); assert.equal(exports, 0); assert.equal(state.logTimer, undefined);
  releases[0](); await settlePromises();
  assert.equal(batches.length, 2); assert.equal(exports, 0);
  runtime.log("info", "during-second-batch");
  releases[1](); await settlePromises();
  assert.equal(batches.length, 3); assert.equal(exports, 0);
  releases[2](); await settlePromises();
  assert.equal(batches.length, 4); assert.equal(exports, 0); assert.equal(state.logTimer, undefined);
  assert.deepEqual(batches.map(batch => batch.map(entry => entry.event)), [
    ["before-export"], ["during-first-batch"], ["during-second-batch"], ["drain-completed"],
  ]);
  releases[3](); assert.deepEqual(await Promise.all([first, second]), ["{}", "{}"]);
  assert.equal(exports, 2); assert.equal(state.flushingLogs, undefined);
  t.mock.timers.tick(1000); await settlePromises(); assert.equal(batches.length, 4);
  backend.logDiagnostics = async () => undefined; runtime.dispose(); await settlePromises();
});

test("diagnostic export has a total deadline even if new logs keep a healthy drain busy", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  t.mock.method(console, "info", () => {});
  const backend = fakeBackend(); const releases: (() => void)[] = [];
  backend.logDiagnostics = () => new Promise(resolve => { releases.push(resolve); });
  const exportReport = t.mock.method(backend, "exportDiagnostics");
  const runtime = new Runtime(backend);
  runtime.log("info", "start-drain");
  const bounded = assert.rejects(runtime.exportDiagnostics(), /Diagnostic export timed out/);
  await settlePromises();
  for (let batch = 0; batch < 2; batch++) {
    t.mock.timers.tick(4000);
    runtime.log("info", `during-drain-${batch}`);
    releases[batch](); await settlePromises();
  }
  t.mock.timers.tick(2000);
  await bounded;
  assert.equal(exportReport.mock.callCount(), 0);
  assert.equal(releases.length, 3);
  releases[2](); await settlePromises();
  assert.equal(await runtime.exportDiagnostics(), "{}");
  backend.logDiagnostics = async () => {}; runtime.dispose(); await settlePromises();
});

test("late diagnostic completion recovers buffered logs and exports after a timeout", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  t.mock.method(console, "info", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const backend = fakeBackend(); const batches: Diagnostic[][] = []; const releases: (() => void)[] = [];
  let exports = 0;
  backend.logDiagnostics = entries => {
    batches.push(entries);
    return new Promise(resolve => { releases.push(resolve); });
  };
  backend.exportDiagnostics = async () => { exports++; return "{}"; };
  const runtime = new Runtime(backend);
  const state = runtime as unknown as { pendingLogs: Diagnostic[]; flushingLogs?: Promise<void>; logRequest?: Promise<void>; logTimer?: unknown };
  runtime.log("info", "slow-request");
  const timedExport = assert.rejects(runtime.exportDiagnostics(), /Diagnostic persistence is still pending/);
  await settlePromises(); runtime.log("info", "waiting-for-recovery");
  t.mock.timers.tick(5000); await timedExport;
  assert.equal(warnings.mock.callCount(), 1); assert.equal(exports, 0);
  assert.equal(state.flushingLogs, undefined); assert.notEqual(state.logRequest, undefined);
  await assert.rejects(runtime.exportDiagnostics(), /Diagnostic persistence is still pending/);
  assert.equal(batches.length, 1); assert.equal(state.logTimer, undefined);
  releases[0](); await settlePromises();
  assert.equal(state.logRequest, undefined); assert.notEqual(state.logTimer, undefined);
  t.mock.timers.tick(999); await settlePromises(); assert.equal(batches.length, 1);
  t.mock.timers.tick(1); await settlePromises(); assert.equal(batches.length, 2);
  assert.deepEqual(batches[1].map(entry => entry.event), ["waiting-for-recovery"]);
  const recoveredExport = runtime.exportDiagnostics();
  runtime.log("info", "during-recovery"); releases[1](); await settlePromises();
  assert.equal(exports, 0); assert.equal(batches.length, 3);
  releases[2](); assert.equal(await recoveredExport, "{}"); assert.equal(exports, 1);
  assert.equal(state.logRequest, undefined); assert.equal(state.flushingLogs, undefined);
  assert.equal(state.logTimer, undefined); assert.deepEqual(state.pendingLogs, []);
  backend.logDiagnostics = async () => undefined; runtime.dispose(); await settlePromises();
});

test("diagnostic export rechecks the buffer when a timed-out request settles at the flush boundary", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  t.mock.method(console, "info", () => {}); t.mock.method(console, "warn", () => {});
  const backend = fakeBackend(); const batches: Diagnostic[][] = []; const releases: (() => void)[] = [];
  let exports = 0;
  backend.logDiagnostics = entries => {
    batches.push(entries);
    return new Promise(resolve => { releases.push(resolve); });
  };
  backend.exportDiagnostics = async () => { exports++; return "{}"; };
  const runtime = new Runtime(backend);
  const state = runtime as unknown as { flushLogs(): Promise<void>; pendingLogs: Diagnostic[]; flushingLogs?: Promise<void>; logRequest?: Promise<void>; logTimer?: unknown };
  runtime.log("info", "timeout-boundary"); t.mock.timers.tick(1000); await settlePromises();
  runtime.log("info", "buffered-at-boundary"); t.mock.timers.tick(5000); await settlePromises();
  assert.equal(state.flushingLogs, undefined); assert.notEqual(state.logRequest, undefined);
  const flushLogs = state.flushLogs.bind(runtime); let settledAtBoundary = false;
  t.mock.method(state, "flushLogs", async () => {
    await flushLogs();
    if (!settledAtBoundary) {
      settledAtBoundary = true;
      // Settle the raw RPC after flush completes but before export resumes.
      const request = state.logRequest!; releases[0](); await request;
      assert.equal(state.logRequest, undefined); assert.equal(state.pendingLogs.length, 1);
    }
  });
  const exporting = runtime.exportDiagnostics(); await settlePromises(); await settlePromises();
  assert.equal(exports, 0); assert.equal(batches.length, 2);
  assert.deepEqual(batches[1].map(entry => entry.event), ["buffered-at-boundary"]);
  assert.equal(state.logTimer, undefined);
  releases[1](); assert.equal(await exporting, "{}"); assert.equal(exports, 1);
  assert.deepEqual(state.pendingLogs, []); assert.equal(state.flushingLogs, undefined);
  assert.equal(state.logRequest, undefined);
  backend.logDiagnostics = async () => undefined; runtime.dispose(); await settlePromises();
});

test("disposal does not retry a pending raw diagnostic request and flushes shutdown on late rejection", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  t.mock.method(console, "info", () => {});
  const warnings = t.mock.method(console, "warn", () => {});
  const backend = fakeBackend(); const batches: Diagnostic[][] = []; let reject!: (error: Error) => void;
  backend.logDiagnostics = entries => {
    batches.push(entries);
    return batches.length === 1 ? new Promise((_resolve, fail) => { reject = fail; }) : Promise.resolve();
  };
  const runtime = new Runtime(backend);
  const state = runtime as unknown as { pendingLogs: Diagnostic[]; flushingLogs?: Promise<void>; logRequest?: Promise<void>; logTimer?: unknown };
  runtime.log("info", "before-stop"); t.mock.timers.tick(1000); await settlePromises();
  const drain = state.flushingLogs; const request = state.logRequest;
  runtime.log("info", "pending-at-stop"); runtime.dispose(); runtime.dispose();
  runtime.log("info", "ignored-after-stop");
  assert.equal(runtime.isStopped(), true); assert.equal(state.flushingLogs, drain);
  assert.equal(state.logTimer, undefined); assert.equal(batches.length, 1);
  t.mock.timers.tick(5000); await drain;
  assert.equal(warnings.mock.callCount(), 1); assert.equal(state.flushingLogs, undefined);
  assert.equal(state.logRequest, request); assert.equal(state.logTimer, undefined);
  t.mock.timers.tick(60000); await settlePromises(); assert.equal(batches.length, 1);
  reject(new Error("late failure")); await settlePromises();
  assert.equal(state.logRequest, undefined); assert.notEqual(state.logTimer, undefined);
  assert.equal(batches.length, 1);
  t.mock.timers.tick(1000); await settlePromises();
  assert.deepEqual(batches.map(batch => batch.map(entry => entry.event)), [["before-stop"], ["pending-at-stop", "frontend-stop"]]);
  assert.equal(state.logRequest, undefined); assert.equal(state.flushingLogs, undefined);
  assert.deepEqual(state.pendingLogs, []); assert.equal(state.logTimer, undefined);
  t.mock.timers.tick(60000); await settlePromises(); assert.equal(batches.length, 2);
  assert.equal(warnings.mock.callCount(), 1);
});

test("cache refresh coalesces and disposal cancels pending delivery", async () => {
  const runtime = new Runtime(fakeBackend());
  let callback!: (event: { type?: string; query?: { queryKey?: readonly unknown[] } }) => void;
  let updates = 0; runtime.subscribe(() => updates++);
  runtime.setQueryClient({ getQueryData: () => undefined, getQueryCache: () => ({ subscribe: fn => { callback = fn; return () => {}; } }) });
  callback({ type: "updated", query: { queryKey: ["BluetoothManagerService", "State"] } });
  callback({ type: "updated", query: { queryKey: ["BluetoothManagerService", "State"] } });
  await Promise.resolve(); assert.equal(updates, 1);
  callback({ type: "removed", query: { queryKey: ["BluetoothManagerService", "State"] } });
  runtime.dispose(); await Promise.resolve(); assert.equal(updates, 2);
});

test("observer bookkeeping cannot sustain a native render loop", async () => {
  const runtime = new Runtime(fakeBackend());
  let callback!: (event: { type?: string; query?: { queryKey?: readonly unknown[] } }) => void;
  let updates = 0;
  runtime.setQueryClient({ getQueryData: () => undefined, getQueryCache: () => ({ subscribe: fn => { callback = fn; return () => {}; } }) });
  runtime.subscribe(() => {
    updates++;
    callback({ type: "observerOptionsUpdated", query: { queryKey: ["BluetoothManagerService", "State"] } });
  });
  for (const type of ["observerAdded", "observerRemoved", "observerResultsUpdated", "observerOptionsUpdated"]) {
    callback({ type, query: { queryKey: ["BluetoothManagerService", "State"] } });
  }
  await Promise.resolve(); assert.equal(updates, 0);
  callback({ type: "updated", query: { queryKey: ["BluetoothManagerService", "State"] } });
  await Promise.resolve(); await Promise.resolve(); assert.equal(updates, 1);
  runtime.dispose();
});