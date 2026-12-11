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
const window = { PLAY_DEBUG: false };
const sandbox = { window, document, console: { log() {}, info() {}, warn() {}, error() {} },
  setTimeout: setT, clearTimeout: clrT, Date: { now: () => clock }, Math, JSON, Set, Map, Array, Object };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "devicemap.js"), "utf8"), sandbox, { filename: "devicemap.js" });

/* the lit chord pads (and the sharp), by their labels; a label starts with its column's letter */
function litPads(root) {
  const out = [];
  (function walk(el) {
    if (!el) return;
    const cl = el.classList && el.classList._classes;
    if (el.tagName === "button" && cl && cl.has("lit")) out.push((el.textContent || "").trim());
    (el.nodeKids || []).forEach(walk);
  })(root);
  return out;
}

const cap = JSON.parse(fs.readFileSync(path.join(__dirname, "neonpad-capture.json"), "utf8"));
const patch = {};
Object.keys(cap.patch).forEach(k => { patch[k] = cap.patch[k]; });
const dm = window.DeviceMap.create({ getPatch: () => patch, getHue: () => 210 });
dm.rebuild(); dm.setConnected(true); dm.rebuild();

const failures = [];
let cols = "", sharpLit = 0, t0 = clock;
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
advance(500); look();

if (cols !== cap.expectColumns) failures.push(`columns lit ${cols}, played ${cap.expectColumns}`);
if (failures.length) {
  console.error("capture: " + failures.slice(0, 10).join("\n  "));
  process.exit(1);
}
console.log(`capture: ${cap.events.length} notes of the Neon Pad capture light ${cols}, the columns played, one at a time and never the sharp`);
