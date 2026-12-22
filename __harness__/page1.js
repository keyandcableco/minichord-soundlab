"use strict";
/* Page 1 and the preset's name: does the controller read the whole bank, and
 * does the Lab read and write names the way the minichord keeps them?
 *
 * From firmware 31 a bank holds 512 settings, and page 1 (256-511) comes only
 * when asked (control command 7), headed F0 7D 6D 01. From firmware 50 the
 * preset's name is kept in 290-301. Checks:
 *   1. names: PresetMatch.storedName / setStoredName match minicontrol's
 *      encoding (vectors from a backup minicontrol's presets/build.py wrote),
 *      and plainName keeps a name to what the minichord can hold
 *   2. a bank walk on firmware with page 1 returns all 512 values, each bank's
 *      page 1 with its own page 0, against a simulated minichord that answers
 *      one message at a time, in order, as the firmware's loop does
 *   3. firmware without page 1 is never asked for it, and reads 256 values
 *   4. firmware that should answer but doesn't: page 0 goes on alone
 *   5. a page 1 the minichord sends unasked goes to onPageReceived
 *   6. which addresses a bank write carries (controller.writable)
 *   7. the locks (firmware 76+): asked for once a connection, read from the
 *      7D 6C reply, asked again by refreshLocks, and never written
 *   8. a bank load's dump re-centres 2-6, but not while banks are written,
 *      when it would land in the bank about to be saved
 *   9. a dump of the live settings, on its way when a walk starts, isn't read
 *      as what the bank holds
 *
 * Run by `npm test`. Exits non-zero on any failure.
 */
const fs = require("fs"), vm = require("vm"), path = require("path");
const root = path.join(__dirname, "..");

let failures = 0;
function check(ok, what) {
  if (!ok) { failures++; console.error("  FAIL: " + what); }
}

/* ---- a clock we control (as bankwalk.js) ---------------------------------- */
let clock = 0, seq = 0, timers = [];
const setT = (fn, ms) => { const t = { fn, due: clock + (ms || 0), seq: seq++, dead: false }; timers.push(t); return t; };
const clrT = t => { if (t) t.dead = true; };
function run(untilMs) {
  const stop = clock + untilMs;
  let guard = 0;
  for (;;) {
    if (++guard > 50000) throw new Error("timer loop did not settle");
    let next = null;
    for (const t of timers) if (!t.dead && t.due <= stop && (!next || t.due < next.due || (t.due === next.due && t.seq < next.seq))) next = t;
    if (!next) break;
    clock = next.due; next.dead = true;
    next.fn();
  }
  clock = stop;
  timers = timers.filter(t => !t.dead);
}

const sandbox = {
  window: {}, console: { log() {}, warn() {}, error() {} },
  document: { createElement: () => ({}) },
  setTimeout: setT, clearTimeout: clrT, navigator: {},
  atob: s => Buffer.from(s, "base64").toString("binary"),
};
vm.createContext(sandbox);
for (const f of ["params.js", "presets.js", "minichordcontroller.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), sandbox, { filename: f });
}
const PM = sandbox.window.PresetMatch;
const Controller = sandbox.window.MiniChordController;

/* ---- 1. names -------------------------------------------------------------- */
// 290-301 of banks 1 and 12 in minicontrol's presets/synth/synth.backup.json
const VECTORS = [
  ["Neon Pad", [13006, 14191, 10272, 12897, 0, 0, 0, 0, 0, 0, 0, 0]],
  ["Power Ballad", [14288, 13047, 4210, 12482, 13932, 12897, 0, 0, 0, 0, 0, 0]],
];
for (const [name, slots] of VECTORS) {
  const values = []; slots.forEach((v, k) => { values[290 + k] = v; });
  check(PM.storedName(values) === name, `"${name}" reads back from minicontrol's encoding (got "${PM.storedName(values)}")`);
  const written = PM.setStoredName([], name);
  check(slots.every((v, k) => written[290 + k] === v), `"${name}" encodes as minicontrol writes it`);
}
check(PM.storedName(new Array(256).fill(0)) === "", "a page-0 dump has no name");
check(PM.storedName(PM.setStoredName([], "")) === "", "an empty name clears all twelve slots");
check(PM.storedName(PM.setStoredName([], "Odd")) === "Odd", "an odd-length name ends on its own");
check(PM.plainName("Café  Noir™") === "Cafe Noir", `accents come off, the rest of non-ASCII goes (got "${PM.plainName("Café  Noir™")}")`);
check(PM.plainName("x".repeat(30)).length === 24, "a name keeps to 24 letters");
check(PM.storedName(PM.setStoredName([], "y".repeat(30))) === "y".repeat(24), "a long name stores its first 24");

/* ---- the simulated minichord ---------------------------------------------- */
const SIZE = 512, PAGE = 256;
// Messages are handled one at a time, in the order they arrive, each after
// `latency` ms (loads after `loadLatency`), as the firmware's loop takes them.
function makeDevice(ctrl, { firmware, answersPage1 = true, latency = 20, loadLatency = 20, locks = [109], stored = false }) {
  let current = 0, busyUntil = 0;
  // each bank carries its number on both pages, so a page 1 paired with the
  // wrong page 0 is unmistakable; each has a name
  const banks = Array.from({ length: 12 }, (_, b) => {
    const v = Array.from({ length: SIZE }, (_, a) => (a === 1 ? b : a === 0 ? 0 : 1000 + b));
    v[7] = firmware;
    PM.setStoredName(v, "Bank " + (b + 1) + " name");
    return v;
  });
  const saved = stored && banks.map(v => v.slice());   // what a load brings back, where writes are to stay unsaved
  const sent = [];
  const page0 = bank => {
    const d = [0xF0];
    for (let a = 0; a < PAGE; a++) { const x = banks[bank][a]; d.push(x % 128, Math.floor(x / 128)); }
    d.push(0xF7);
    ctrl.routeMessage("chord", { data: d });
  };
  const page1 = bank => {
    const d = [0xF0, 0x7D, 0x6D, 0x01];
    for (let a = PAGE; a < SIZE; a++) { const x = banks[bank][a]; d.push(x % 128, Math.floor(x / 128)); }
    d.push(0xF7);
    ctrl.routeMessage("chord", { data: d });
  };
  const handle = bytes => {
    if (bytes[1] !== 0 || bytes[2] !== 0) { banks[current][bytes[1] + bytes[2] * 128] = bytes[3] + bytes[4] * 128; return; }
    const cmd = bytes[3];
    if (cmd === 4) { current = bytes[4]; if (saved) banks[current] = saved[current].slice(); page0(current); }
    else if (cmd === 0) page0(current);
    else if (cmd === 7 && bytes[4] === 1 && firmware >= 31 && answersPage1) page1(current);
    else if (cmd === 9 && firmware >= 76) {
      const all = [244, 384, ...locks], d = [0xF0, 0x7D, 0x6C, all.length];
      all.forEach(a => d.push(a % 128, Math.floor(a / 128)));
      d.push(0xF7);
      ctrl.routeMessage("chord", { data: d });
    }
  };
  return {
    banks, sent,
    send(bytes) {
      sent.push(bytes.slice());
      const cost = bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 4 ? loadLatency : latency;
      busyUntil = Math.max(busyUntil, clock) + cost;
      setT(() => handle(bytes), busyUntil - clock);
    },
  };
}

async function walk(opts) {
  clock = 0; timers = [];
  const ctrl = new Controller();
  const dev = makeDevice(ctrl, opts);
  ctrl.device = dev;
  const got = [];
  for (let b = 0; b < 12; b++) {
    let done = null;
    ctrl.readBank(b, 3000, true).then(v => { done = { b, v }; }, e => { done = { b, err: e.message }; });
    for (let t = 0; t < 1200 && !done; t++) { run(5); await null; }
    got.push(done || { b, err: "never settled" });
  }
  return { ctrl, dev, got };
}

(async () => {
  /* ---- 2. a walk on firmware with page 1 ---------------------------------- */
  for (const sc of [
    { name: "prompt", latency: 20, loadLatency: 20 },
    { name: "slow flash", latency: 20, loadLatency: 300 },
    { name: "very slow flash", latency: 40, loadLatency: 950 },
  ]) {
    const { ctrl, got } = await walk({ firmware: 135, ...sc });
    check(ctrl.has_page1, `${sc.name}: the controller knows the minichord has page 1`);
    got.forEach(({ b, v, err }) => {
      if (err) { check(false, `${sc.name}: bank ${b} read failed: ${err}`); return; }
      check(v.length === SIZE, `${sc.name}: bank ${b} reads all 512 (got ${v.length})`);
      check(v[10] === 1000 + b, `${sc.name}: bank ${b}'s page 0 is its own`);
      check(v[310] === 1000 + b, `${sc.name}: bank ${b}'s page 1 is its own (got ${v[310]})`);
      check(PM.storedName(v) === "Bank " + (b + 1) + " name", `${sc.name}: bank ${b}'s name reads back (got "${PM.storedName(v)}")`);
      check(v[7] === 135, `${sc.name}: bank ${b} records the firmware at address 7 (got ${v[7]})`);
      check(v[1] === b, `${sc.name}: bank ${b} records its bank number at address 1 (got ${v[1]})`);
    });
    check(ctrl.keepsNames(135) && !ctrl.keepsNames(49), `${sc.name}: names kept from firmware 50`);
    check(ctrl.has_locks && ctrl.locks.has(109) && ctrl.locks.has(244) && ctrl.locks.has(384), `${sc.name}: the locks were asked for and read (got ${[...ctrl.locks]})`);
  }

  /* ---- 3. firmware without page 1 ------------------------------------------ */
  {
    const { ctrl, dev, got } = await walk({ firmware: 9 });
    check(!dev.sent.some(m => m[1] === 0 && m[2] === 0 && m[3] === 7), "firmware 9 is never asked for page 1");
    check(!ctrl.has_page1, "firmware 9: no page 1");
    check(got.every(g => g.v && g.v.length === PAGE && g.v[10] === 1000 + g.b), "firmware 9: each bank reads its own 256");
    check(!ctrl.keepsNames(9), "firmware 9 keeps no names");
    check(!dev.sent.some(m => m[1] === 0 && m[2] === 0 && m[3] === 9), "firmware 9 is never asked for its locks");
  }

  /* ---- 4. page 1 asked for, never answered --------------------------------- */
  {
    const { ctrl, got } = await walk({ firmware: 135, answersPage1: false });
    check(!ctrl.has_page1, "an unanswered page 1: the controller doesn't count on it");
    check(got.every(g => g.v && g.v.length === PAGE && g.v[10] === 1000 + g.b), "an unanswered page 1: each bank still reads its own page 0");
  }

  /* ---- 5. page 1 sent unasked ------------------------------------------------ */
  {
    clock = 0; timers = [];
    const ctrl = new Controller();
    const dev = makeDevice(ctrl, { firmware: 135 });
    ctrl.device = dev;
    let pageVals = null, pageBank, dumps = 0;
    ctrl.onPageReceived = (v, b) => { pageVals = v; pageBank = b; };
    ctrl.lastDumpBank = 3;
    ctrl.onDataReceived = () => { dumps++; };
    dev.banks[0][300] = 4242;
    const d = [0xF0, 0x7D, 0x6D, 0x01];
    for (let a = PAGE; a < SIZE; a++) { const x = dev.banks[0][a]; d.push(x % 128, Math.floor(x / 128)); }
    d.push(0xF7);
    ctrl.routeMessage("chord", { data: d });
    check(pageVals && pageVals[300] === 4242 && pageVals[255] === undefined, "a page 1 sent unasked reaches onPageReceived, by address");
    check(dumps === 0, "a page 1 sent unasked isn't taken for a dump");
    check(pageBank === 3, "a page 1 sent unasked comes with the bank of the last dump");
  }

  /* ---- 6. what a bank write carries ------------------------------------------- */
  {
    const ctrl = new Controller();
    check(!ctrl.writable(0) && !ctrl.writable(1), "0 and 1 (marker, bank number) aren't written");
    check(ctrl.writable(2) && ctrl.writable(243) && ctrl.writable(255), "page 0 is written as before");
    check(!ctrl.writable(244), "USB audio belongs to the instrument, not the bank");
    check(!ctrl.writable(290), "page 1 isn't written to a minichord without it");
    ctrl.has_page1 = true;
    check(ctrl.writable(256) && ctrl.writable(290) && ctrl.writable(301), "page 1 is written where the minichord has it");
    check([382, 383, 510, 511].every(a => !ctrl.writable(a)), "the reserved addresses are never written");
    check(!ctrl.writable(384), "upside down belongs to the instrument, not the bank");
    check(!ctrl.writable(512), "nothing past 511");
  }

  /* ---- 7. the locks ---------------------------------------------------------- */
  {
    clock = 0; timers = [];
    const ctrl = new Controller();
    const dev = makeDevice(ctrl, { firmware: 135, locks: [109, 32] });
    ctrl.device = dev;
    let done = null;
    ctrl.readBank(0, 3000, true).then(v => { done = v; });
    for (let t = 0; t < 400 && !done; t++) { run(5); await null; }
    for (let t = 0; t < 40; t++) { run(5); await null; }   // the locks' answer, after the dump
    const asked = dev.sent.filter(m => m[1] === 0 && m[2] === 0 && m[3] === 9).length;
    check(asked === 1, `the locks are asked for once (asked ${asked} times)`);
    check(!ctrl.writable(109) && !ctrl.writable(32) && ctrl.writable(31), "a locked address isn't written, its neighbours are");
    // a lock set since (from minicontrol, say): refreshLocks asks again and waits for it
    dev.sent.length = 0;
    const later = makeDevice(ctrl, { firmware: 135, locks: [109, 32, 30] });
    ctrl.device = later;
    let got = null;
    ctrl.refreshLocks(135).then(l => { got = l; });
    for (let t = 0; t < 200 && !got; t++) { run(5); await null; }
    check(got && got.has(30) && !ctrl.writable(30), "refreshLocks reads a lock set since");
    // one that never answers: refreshLocks gives up and keeps what it knew
    ctrl.device = { send() {} };
    let gaveUp = null;
    ctrl.refreshLocks(135, 300).then(l => { gaveUp = l; });
    for (let t = 0; t < 100 && !gaveUp; t++) { run(5); await null; }
    check(gaveUp && gaveUp.has(30), "an unanswered refresh resolves with the locks known");
    let old = null;
    ctrl.refreshLocks(75).then(l => { old = l; });
    await null; await null;
    check(old !== null, "firmware without locks resolves at once");
  }

  /* ---- 8. no re-centring while banks are written ------------------------------- */
  for (const writing of [false, true]) {
    clock = 0; timers = [];
    const ctrl = new Controller();
    // the load takes longer than the 60 ms a bank write waits, as on hardware
    const dev = makeDevice(ctrl, { firmware: 135, latency: 1, loadLatency: 120 });
    ctrl.device = dev;
    const own = [31, 72, 111, 333, 999];
    ctrl.writingBanks = writing;
    ctrl.loadBank(4);
    run(60);
    own.forEach((v, k) => ctrl.sendParameter(2 + k, v));
    run(400);
    const kept = own.every((v, k) => dev.banks[4][2 + k] === v);
    if (writing) check(kept, `a bank written keeps its own 2-6 (got ${dev.banks[4].slice(2, 7)})`);
    else check(dev.banks[4].slice(2, 7).join() === "50,50,512,512,512", `a bank loaded otherwise is re-centred as before (got ${dev.banks[4].slice(2, 7)})`);
  }

  /* ---- 9. a dump on its way before a walk ---------------------------------------- */
  // the live settings differ from the saved ones; `lead` is how far the dump
  // asked for before has got: not sent yet, or here and held for its page 1
  for (const lead of [0, 25]) {
    clock = 0; timers = [];
    const ctrl = new Controller();
    const dev = makeDevice(ctrl, { firmware: 135, stored: true });
    ctrl.device = dev;
    ctrl.has_locks = true;
    ctrl.sendParameter(30, 4321);   // an edit, not saved
    ctrl.requestCurrentData();
    run(20 + lead);
    let v = null;
    ctrl.readBank(0, 3000, true).then(r => { v = r; });
    for (let t = 0; t < 400 && !v; t++) { run(5); await null; }
    check(v && v[30] === 1000 && v[4] === 1000, `a dump on its way before a walk (${lead} ms in) isn't taken for the saved bank (got ${v && v[30]}, ${v && v[4]})`);
  }

  if (failures) {
    console.error(`\nFAIL: page 1 and names, ${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log("page 1: names match minicontrol's encoding; bank walks read 512 with each bank's own page 1, and 256 where there is no page 1 or it never comes; locked settings are read and never written; a bank written keeps its own volumes and knob positions");
})();
