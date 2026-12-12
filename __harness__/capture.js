"use strict";
/* Replays a real device capture through the Play mirror and checks which
 * columns it lit.
 *
 * neonpad-capture.json is the chord-port MIDI of a player pressing all three
 * buttons of one column at once, by hand, several times per column, going
 * F C G D A E B and back to F, on the factory Neon Pad preset (voice leading
 * on). A hand never lands three buttons together: the firmware passes through
 * the types in between, moving a few voices at a time, and with voice leading
 * some halfway sets are real chords in another column. The first press of C
 * went through a rootless Cm7 (D# major), A through F A C D# (F7) and then sat
 * on F+'s own voicing, B through G7 and then sat on G+'s. Before the column
 * hold and the voice-led reading in devicemap.js, those presses lit D#, F and
 * G.
 *
 * The check: in time order, the columns lit (ignoring repeats) are exactly the
 * columns played, and the sharp is never lit. Each event carries the gap the
 * browser logged before it, so the replay keeps the capture's timing.
 *
 * neonpad-capture2.json and neonpad-capture3.json are two shorter runs on the
 * same preset, one press per column, out and back (each has a `note`). Their
 * last presses ended on augmented chords, which are the same pitch classes in
 * three columns (C+ = E+ = G#+) and came out in another column's voicing.
 * neonpad-capture4.json is a longer run back and forth; letting go of D+ passed
 * through a voicing that reads A# (on the sharp), and its last D press is
 * dump2's again by another route.
 * neonpad-capture5.json ends on an A press that was the augmented chord from
 * its first note, in F+'s voicing: nothing in the MIDI says A but the D before it.
 * neonpad-capture6.json ends on an A press whose first three voices were C major.
 * neonpad-capture7.json ends on C+Cm with F added, Cdim/F, whose voice-led notes
 * are also a sharp C chord over F.
 *
 * Run by `npm test`. Exits non-zero on any mismatch.
 */
const fs = require("fs"), vm = require("vm"), path = require("path");

/* ---- virtual clock ------------------------------------------------------ */
let clock = 0, seq = 0, timers = [];
const setT = (fn, ms) => { const t = { fn, due: clock + (ms || 0), seq: seq++, dead: false }; timers.push(t); return t; };
const clrT = t => { if (t) t.dead = true; };
function advance(ms) {
  const target = clock + ms;
  for (;;) {
    let next = null;
    for (const t of timers) if (!t.dead && t.due <= target && (!next || t.due < next.due || (t.due === next.due && t.seq < next.seq))) next = t;
    if (!next) break;
    clock = next.due; next.dead = true; next.fn();
  }
  clock = target;
  timers = timers.filter(t => !t.dead);
}

/* ---- the minimum DOM devicemap builds into ----------------------------- */
function makeEl(tag) {
  const classes = new Set();
  return {
    tagName: tag, nodeKids: [], className: "", textContent: "", title: "", type: "", innerHTML: "", value: "",
    offsetWidth: 0, style: { setProperty() {}, removeProperty() {}, display: "", animation: "" },
    classList: {
      add: (...c) => c.forEach(x => x && classes.add(x)),
      remove: (...c) => c.forEach(x => classes.delete(x)),
      contains: x => classes.has(x),
      toggle: x => (classes.has(x) ? (classes.delete(x), false) : (classes.add(x), true)),
      _classes: classes,
    },
    addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {},
    appendChild(c) { this.nodeKids.push(c); return c; },
    append(...cs) { cs.forEach(c => this.nodeKids.push(c)); },
    remove() {}, querySelector() { return null; }, querySelectorAll() { return []; },
  };
}
const document = { createElement: makeEl, createTextNode: t => ({ textContent: t, nodeKids: [] }) };
const engineSrc = fs.readFileSync(path.join(__dirname, "..", "devicemap.js"), "utf8");
function loadEngine() {   // a fresh engine per capture: no state carries from one to the next
  const window = { PLAY_DEBUG: false };
  const sandbox = { window, document, console: { log() {}, info() {}, warn() {}, error() {} },
    setTimeout: setT, clearTimeout: clrT, Date: { now: () => clock }, Math, JSON, Set, Map, Array, Object };
  vm.createContext(sandbox);
  vm.runInContext(engineSrc, sandbox, { filename: "devicemap.js" });
  return window;
}

/* the lit chord pads (and the sharp), by their labels; a label starts with its column's letter */
function litPads(root, cls = "lit") {
  const out = [];
  (function walk(el) {
    if (!el) return;
    const cl = el.classList && el.classList._classes;
    if (el.tagName === "button" && cl && cl.has(cls)) out.push((el.textContent || "").trim());
    (el.nodeKids || []).forEach(walk);
  })(root);
  return out;
}

function replay(file) {
  const cap = JSON.parse(fs.readFileSync(path.join(__dirname, file), "utf8"));
  const src = cap.patchFrom ? JSON.parse(fs.readFileSync(path.join(__dirname, cap.patchFrom), "utf8")).patch : cap.patch;
  const patch = {};
  Object.keys(src).forEach(k => { patch[k] = src[k]; });
  const dm = loadEngine().DeviceMap.create({ getPatch: () => patch, getHue: () => 210 });
  dm.rebuild(); dm.setConnected(true); dm.rebuild();

  const failures = [];
  let cols = "", sharpLit = 0;
  const t0 = clock;
  function look() {
    const pads = litPads(dm.el);
    if (pads.some(p => /^[♯♭]$/.test(p))) { if (!sharpLit) failures.push(`sharp lit at ${clock - t0} ms: ${pads.join(" ")}`); sharpLit++; }
    const letters = [...new Set(pads.filter(p => !/^[♯♭]$/.test(p)).map(p => p[0]))];
    if (letters.length > 1) failures.push(`two columns lit at ${clock - t0} ms: ${pads.join(" ")}`);
    if (letters.length === 1 && letters[0] !== cols[cols.length - 1]) cols += letters[0];
  }
  for (const [dt, role, on, note] of cap.events) {
    for (let k = 0; k < dt; k++) { advance(1); look(); }
    dm.onNote(role, on ? "on" : "off", note);
    look();
  }
  advance(2500); look();
  if (cols !== cap.expectColumns) failures.push(`columns lit ${cols}, played ${cap.expectColumns}`);
  return { file, n: cap.events.length, cols, failures };
}

/* An F7 from silence arrives F4 A4 C5 and then D#5: three voices first, the fourth a moment later.
 * F, the first three alone, must never light (the engine waits for the fourth voice), and F7 must
 * light as soon as D#5 lands. Let go after a 30 ms tap, F7 must still fade (no dm-snap): a release
 * is a release however short. When the fourth voice is later than the wait (G7 as G4 B4 D5, then
 * F5 25 ms on), G does light first, and must go dark without the release fade (dm-snap) when G7
 * replaces it, and no dm-snap may be left behind afterwards. */
function snapCheck() {
  const src = JSON.parse(fs.readFileSync(path.join(__dirname, "neonpad-capture.json"), "utf8")).patch;
  const patch = Object.assign({}, src);
  const dm = loadEngine().DeviceMap.create({ getPatch: () => patch, getHue: () => 210 });
  dm.rebuild(); dm.setConnected(true); dm.rebuild();
  advance(3000);
  const pad = label => { let hit = null; (function walk(el) { if (!el || hit) return; if (el.tagName === "button" && (el.textContent || "").trim() === label) hit = el; (el.nodeKids || []).forEach(walk); })(dm.el); return hit.classList._classes; };
  const failures = [];
  [65, 69, 72].forEach(n => dm.onNote("chord", "on", n));
  let fLit = false;
  for (let k = 0; k < 10; k++) { advance(1); if (pad("F").has("lit")) fLit = true; }
  dm.onNote("chord", "on", 75);
  if (fLit || pad("F").has("lit")) failures.push("F4 A4 C5 lit F on the way to F7");
  if (!pad("F7").has("lit")) failures.push("F4 A4 C5 D#5 did not light F7 at once");
  advance(30); [65, 69, 72, 75].forEach(n => dm.onNote("chord", "off", n));
  if (pad("F7").has("lit")) failures.push("F7 still lit after release");
  if (pad("F7").has("dm-snap")) failures.push("F7, let go after a 30 ms tap, would not fade");
  advance(300); [67, 71, 74].forEach(n => dm.onNote("chord", "on", n));
  advance(25);
  if (!pad("G").has("lit")) failures.push("G4 B4 D5, with no fourth voice after 25 ms, did not light G");
  dm.onNote("chord", "on", 77);
  if (!pad("G7").has("lit")) failures.push("G4 B4 D5 F5 did not light G7");
  if (!pad("G").has("dm-snap")) failures.push("G, lit for 5 ms on the way to G7, would fade");
  advance(300); [67, 71, 74, 77].forEach(n => dm.onNote("chord", "off", n));
  advance(5000);
  ["F", "G"].forEach(p => { if (pad(p).has("dm-snap")) failures.push(`${p} still carries dm-snap 5 s after the last release`); });
  return { file: "F7 tap", failures };
}

/* A chord from silence is a burst of note-ons; while it lasts, the fullest reading is where the
 * press is. B4 D5 F5 read B° (B column) three notes in, and G5 made it G7; the retune after it
 * (D5→D#5, F5→B5) is G+, which is in three columns, and goes to the press's column: G, not B. */
function onsetCheck() {
  const src = JSON.parse(fs.readFileSync(path.join(__dirname, "neonpad-capture.json"), "utf8")).patch;
  const patch = Object.assign({}, src);
  const dm = loadEngine().DeviceMap.create({ getPatch: () => patch, getHue: () => 210 });
  dm.rebuild(); dm.setConnected(true); dm.rebuild();
  advance(3000);
  const evs = [[0, 1, 71], [2, 1, 74], [2, 1, 77], [6, 1, 79], [30, 0, 74], [0, 1, 75], [0, 0, 77], [0, 1, 83]];
  for (const [dt, on, n] of evs) { advance(dt); dm.onNote("chord", on ? "on" : "off", n); }
  advance(200);
  const lit = litPads(dm.el);
  const failures = lit.length && lit.every(p => p[0] === "G") ? [] : [`the G7 onset then G+ lit ${lit.join(" ") || "nothing"}, not the G column`];
  return { file: "onset burst", failures };
}

const results = ["neonpad-capture.json", "neonpad-capture2.json", "neonpad-capture3.json", "neonpad-capture4.json", "neonpad-capture5.json", "neonpad-capture6.json", "neonpad-capture7.json"].map(replay);
/* Two passing lights: Dmaj7 from silence arrives F#4 A4 C#5 D5, and three notes in is F#m, on the
 * sharp only; it must not light the sharp. After an F tap, a G press 60 ms later starts with G4,
 * which with the released F4 C5 is Fsus2; it must not relight F. Every light must be D, then G. */
function passingCheck() {
  const src = JSON.parse(fs.readFileSync(path.join(__dirname, "neonpad-capture.json"), "utf8")).patch;
  const patch = Object.assign({}, src);
  const dm = loadEngine().DeviceMap.create({ getPatch: () => patch, getHue: () => 210 });
  dm.rebuild(); dm.setConnected(true); dm.rebuild();
  advance(3000);
  const failures = [];
  const play = (evs, want, what) => {
    const seen = new Set();
    for (const [dt, on, n] of evs) {
      for (let k = 0; k < dt; k++) { advance(1); litPads(dm.el).forEach(p => seen.add(p)); }
      dm.onNote("chord", on ? "on" : "off", n); litPads(dm.el).forEach(p => seen.add(p));
    }
    const wrong = [...seen].filter(p => !want.test(p));
    if (wrong.length) failures.push(`${what} lit ${wrong.join(" ")}`);
  };
  play([[0, 1, 66], [1, 1, 69], [0, 1, 73], [1, 1, 74], [400, 0, 66], [0, 0, 69], [0, 0, 73], [0, 0, 74]], /^D/, "Dmaj7 from silence");
  advance(3000);
  play([[0, 1, 65], [0, 1, 69], [1, 1, 72], [60, 0, 65], [0, 0, 69], [0, 0, 72]], /^F/, "an F tap");
  play([[60, 1, 67], [2, 1, 71], [2, 1, 74], [400, 0, 67], [0, 0, 71], [0, 0, 74]], /^G/, "a G press 60 ms after it");
  return { file: "passing lights", failures };
}

/* The waits above are short, and must not swallow what they wait on. F#7 from silence, arriving
 * F#4 A#4 C#5 E5 1 ms apart, reads F# and then F#7, both sharp guesses: it lights within 20 ms.
 * A note stream (voice leading off, each note on 40 ms, 10 ms apart) going C4 E4 G4 C5 twice and
 * then C4 D#4 G4 C5 borrows C and G from C major for Cm: it still reaches Cm. */
function shortHoldCheck() {
  const src = JSON.parse(fs.readFileSync(path.join(__dirname, "neonpad-capture.json"), "utf8")).patch;
  const failures = [];
  const fresh = over => {
    const patch = Object.assign({}, src, over);
    const dm = loadEngine().DeviceMap.create({ getPatch: () => patch, getHue: () => 210 });
    dm.rebuild(); dm.setConnected(true); dm.rebuild();
    advance(3000);
    return dm;
  };
  let dm = fresh({});
  const t0 = clock;
  [66, 70, 73, 76].forEach((n, i) => { if (i) advance(1); dm.onNote("chord", "on", n); });
  let litAt = null;
  for (let k = 0; k < 60 && litAt == null; k++) { if (litPads(dm.el).includes("F7")) litAt = clock - t0; else advance(1); }
  if (litAt == null || litAt > 20) failures.push(`F#7 from silence lit ${litAt == null ? "never" : "at " + litAt + " ms"}, not within 20 ms`);
  [66, 70, 73, 76].forEach(n => dm.onNote("chord", "off", n));
  advance(3000);
  dm = fresh({ 111: 0, 115: 0 });
  const seen = [];
  for (const notes of [[60, 64, 67, 72], [60, 64, 67, 72], [60, 63, 67, 72], [60, 63, 67, 72]]) {
    for (const n of notes) {
      dm.onNote("chord", "on", n);
      for (let k = 0; k < 40; k++) { advance(1); const l = litPads(dm.el).join(" "); if (l && seen[seen.length - 1] !== l) seen.push(l); }
      dm.onNote("chord", "off", n); advance(10);
    }
  }
  if (seen[seen.length - 1] !== "Cm") failures.push(`a C to Cm note stream lit ${seen.join(", ")}, never ending on Cm`);
  return { file: "short holds", failures };
}

/* A slash on the chord's own fifth keeps its pitch classes: F held as F4 A4 C5 F5, then a C key
 * added, swaps F4 for C4 and nothing else (dump9). That must outline the C column (F/C). A fresh F
 * press during F/C's release tail is voice-led to the same C4 A4 C5 F5, and is a plain F: no outline. */
function slashFifthCheck() {
  const src = JSON.parse(fs.readFileSync(path.join(__dirname, "neonpad-capture.json"), "utf8")).patch;
  const patch = Object.assign({}, src);
  const dm = loadEngine().DeviceMap.create({ getPatch: () => patch, getHue: () => 210 });
  dm.rebuild(); dm.setConnected(true); dm.rebuild();
  advance(3000);
  const failures = [];
  const state = () => `lit [${litPads(dm.el).join(" ")}] outlined [${litPads(dm.el, "slash").join(" ")}]`;
  [65, 69, 72, 77].forEach(n => dm.onNote("chord", "on", n));
  advance(500);
  dm.onNote("chord", "off", 65); dm.onNote("chord", "on", 60);
  advance(300);
  const outlined = litPads(dm.el, "slash");
  if (!litPads(dm.el).includes("F") || !["C", "Cm", "C7"].every(p => outlined.includes(p))) failures.push(`F with C added shows ${state()}, not F/C`);
  [60, 69, 72, 77].forEach(n => dm.onNote("chord", "off", n));
  advance(60);   // well inside the release tail, where voice leading still leads from F/C
  [60, 69, 72, 77].forEach(n => dm.onNote("chord", "on", n));
  advance(300);
  if (litPads(dm.el, "slash").length || !litPads(dm.el).includes("F")) failures.push(`a fresh F led to C4 A4 C5 F5 shows ${state()}, not a plain F`);
  [60, 69, 72, 77].forEach(n => dm.onNote("chord", "off", n));
  advance(3000);
  return { file: "slash on the fifth", failures };
}

/* Review fixes. A type button pressed under a held slash keeps the slash and the column: Am/C
 * (A4 swapped for C4) then Am7/C (A5 for G5, so C4 C5 E5 G5) lit plain C; Dm/F to Dm7/F lit F.
 * A press whose readings keep changing past the 120 ms settle (C4 D#4 G4 + A#4, retuned a voice
 * every 15 ms into C+ in E+'s voicing, after Am) stays on C and lights by 150 ms; its hold used to
 * outlast the settle and re-read it as E+. And a reading waiting out its hold when the rhythm
 * locks never announces a chord. */
function reviewCheck() {
  const src = JSON.parse(fs.readFileSync(path.join(__dirname, "neonpad-capture.json"), "utf8")).patch;
  const failures = [];
  const calls = [];
  const fresh = () => {
    const patch = Object.assign({}, src);
    const dm = loadEngine().DeviceMap.create({ getPatch: () => patch, getHue: () => 210, onChord: c => calls.push(c) });
    dm.rebuild(); dm.setConnected(true); dm.rebuild();
    advance(3000);
    return dm;
  };
  const on = (dm, ...ns) => ns.forEach(n => dm.onNote("chord", "on", n));
  const off = (dm, ...ns) => ns.forEach(n => dm.onNote("chord", "off", n));
  const state = dm => `lit [${litPads(dm.el).join(" ")}] outlined [${litPads(dm.el, "slash").join(" ")}]`;
  for (const [name, chord, slashSwap, typeSwap, lit, outline] of [
    ["Am/C to Am7/C", [69, 72, 76, 81], [69, 60], [81, 79], ["Am", "A7"], "C"],
    ["Dm/F to Dm7/F", [62, 65, 69, 74], [62, 65], [74, 72], ["Dm", "D7"], "F"],
  ]) {
    const dm = fresh();
    on(dm, ...chord); advance(400);
    off(dm, slashSwap[0]); on(dm, slashSwap[1]); advance(400);
    off(dm, typeSwap[0]); on(dm, typeSwap[1]); advance(400);
    const pads = litPads(dm.el), outl = litPads(dm.el, "slash");
    if (!lit.every(p => pads.includes(p)) || pads.length !== lit.length || !outl.length || !outl.every(p => p[0] === outline))
      failures.push(`${name} shows ${state(dm)}`);
  }
  let dm = fresh();
  on(dm, 69, 72, 76); advance(200); off(dm, 69, 72, 76); advance(3000);
  const t0 = clock, seen = new Set();
  let litAt = null;
  const step = (dt, f) => { for (let k = 0; k < dt; k++) { advance(1); const p = litPads(dm.el); p.forEach(x => seen.add(x)); if (p.length && litAt == null) litAt = clock - t0; } if (f) f(); };
  on(dm, 60, 63, 67); step(10, () => on(dm, 70));
  step(25, () => { off(dm, 60); on(dm, 72); }); step(15, () => { off(dm, 63); on(dm, 64); });
  step(15, () => { off(dm, 67); on(dm, 68); }); step(15, () => { off(dm, 70); on(dm, 76); });
  step(300);
  const wrong = [...seen].filter(p => p[0] !== "C");
  if (wrong.length || litAt == null || litAt > 150) failures.push(`a C press settling into C+ lit ${[...seen].join(" ") || "nothing"}, first at ${litAt} ms`);
  off(dm, 72, 64, 68, 76); advance(3000);
  dm = fresh(); calls.length = 0;
  on(dm, 60, 64, 67); advance(5); dm.setRhythmActive(true); const n0 = calls.length;
  on(dm, 72); advance(100);
  if (calls.length > n0) failures.push(`a C press announced ${calls.length - n0} chord(s) after the rhythm locked`);
  return { file: "review fixes", failures };
}

const bad = results.concat(snapCheck(), onsetCheck(), passingCheck(), shortHoldCheck(), slashFifthCheck(), reviewCheck()).filter(r => r.failures.length);
if (bad.length) {
  bad.forEach(r => console.error(`capture ${r.file}: ` + r.failures.slice(0, 10).join("\n  ")));
  process.exit(1);
}
results.forEach(r => console.log(`capture ${r.file}: ${r.n} notes light ${r.cols}, the columns played, one at a time and never the sharp`));
console.log("capture F7 tap: F7's first three voices never light F, a pad lit in passing goes dark at once, and F7 still fades on release");
console.log("capture onset burst: a press stays on the column of its fullest reading from silence");
console.log("capture passing lights: Dmaj7 never lights the sharp's F#m, and a G press after an F tap never relights F");
console.log("capture short holds: F#7 from silence lights within 20 ms, and a C to Cm note stream reaches Cm");
console.log("capture slash on the fifth: F held, then C added, outlines C (F/C); a fresh F led to the same notes is plain F");
console.log("capture review fixes: a type change under a held slash keeps both, a press settling past 120 ms stays on its column, and a rhythm lock silences a pending chord");
