/* ============================================================================
 * devicemap.js: the Play tab's live mirror of the physical minichord
 *
 * The minichord transmits only musical NOTES over USB MIDI (note-on/off),
 * never a button id. This module forward-simulates the exact note set each of
 * the 21 chord buttons and 12 harp strings WOULD emit under the current
 * settings, then matches incoming notes back to buttons/strings to light
 * them. The note generation is a faithful port of the firmware
 * (github.com/BenjaminPoilve/minichord, firmware/src/main.cpp):
 * calculate_note_chord, calculate_note_harp, get_root_button and the
 * chord/shuffling/key tables. The inference layer on top, recovering the
 * held chord, transpose and harp row from notes alone, is specified in
 * MINICHORD-REFERENCE.md §10.
 *
 * Self-contained: builds and owns its DOM subtree; reads the live patch and
 * bank hue through callbacks. No build step, no dependencies.
 * ========================================================================== */
(function () {
  "use strict";

  /* ---- firmware note tables (verbatim from main.cpp) ---------------------- */
  // each chord: the 4 chord notes first, then decorations (2nd, 4th, 6th)
  const CHORD = {
    major:       [0, 4, 7, 12, 2, 5, 9],
    minor:       [0, 3, 7, 12, 1, 5, 8],
    maj_sixth:   [0, 4, 7, 9, 2, 5, 12],
    min_sixth:   [0, 3, 7, 9, 1, 5, 12],
    seventh:     [0, 4, 10, 7, 2, 5, 9],
    maj_seventh: [0, 4, 11, 7, 2, 5, 9],
    // the alternate layout's chords, mirroring the firmware's catalogue
    half_dim:    [0, 3, 6, 10, 2, 5, 8],
    sus_fourth:  [0, 5, 7, 12, 2, 9, 10],
    sus_second:  [0, 2, 7, 12, 5, 9, 4],
    seventh_sus: [0, 5, 10, 7, 2, 9, 4],
    neutral:      [0, 3, 7, 12, 2, 5, 9],
    harmonic_7th: [0, 4, 10, 7, 2, 5, 9],
    subminor:     [0, 3, 7, 12, 2, 5, 9],
    supermajor:   [0, 4, 7, 12, 2, 5, 9],
    // the just sonorities the divided octaves are for, as the firmware's twelve
    // note tables; in 12 most of them sound as a chord already on this list
    subminor_seventh: [0, 3, 7, 10, 2, 5, 9],   // 12:14:18:21
    utonal_tetrad:    [0, 3, 6, 10, 2, 5, 8],   // 1/7:1/6:1/5:1/4
    harmonic_ninth:   [0, 2, 4, 10, 7, 6, 8],   // 4:5:6:7:9, fifth in the extras
    neutral_seventh:  [0, 3, 7, 10, 2, 6, 9],   // 1 11/9 3/2 11/6
    otonal_hexad:     [0, 4, 7, 10, 2, 6, 12],  // 4:5:6:7:9:11
    just_augmented:   [0, 4, 8, 12, 2, 6, 12],  // 16:20:25, 125/64 rounding onto the octave
    supermajor_seventh: [0, 4, 7, 11, 2, 5, 9], // 14:18:21:27
    major_ninth: [0, 4, 11, 2, 7, 5, 9],
    minor_ninth: [0, 3, 10, 2, 7, 5, 8],
    added_ninth: [0, 4, 7, 2, 5, 9, 11],
    six_nine:    [0, 4, 9, 2, 7, 5, 11],
    min_seventh: [0, 3, 10, 7, 1, 5, 8],
    aug:         [0, 4, 8, 12, 2, 5, 9],
    dim:         [0, 3, 6, 12, 2, 5, 9],
    full_dim:    [0, 3, 6, 9, 2, 5, 12],
  };

  // the interval (mod 12) that makes each COLORED quality audible, and so is REQUIRED before any scorer
  // dares name it: you can't hear "diminished" until the ♭5 sounds, "dominant" until the ♭7 sounds, etc.
  // Without this a color can win on a NON-diagnostic decoration that happens to differ between types in
  // this firmware (minor's 2nd is D♭ but dim's is D, so a stray D would flip Cm→Cdim with no ♭5 ever
  // heard). Plain triads (major/minor, the 3rd separates them) and the note-identical barry pairs
  // (maj_sixth≡major, full_dim shares dim's ♭5) carry no extra diagnostic, so they're absent here.
  const TYPE_SIG = { seventh: 10, maj_seventh: 11, min_seventh: 10, dim: 6, full_dim: 6, aug: 8, min_sixth: 9 };
  // hardware button order is B, E, A, D, G, C, F (firmware enum Button = 0..6)
  const BASE_NOTES   = [11, 4, 9, 2, 7, 0, 5];   // semitone (rel. C) per button
  const MUSICAL_INDEX = [6, 2, 5, 1, 4, 0, 3];   // scale-degree per button (C=0..B=6)
  // 0-11 are the plain keys; 12-20 are the enharmonic ones the physical key
  // change reaches, which need seven accidentals plus doubles
  const KEY_SIGNATURES = [0, 1, 2, 3, 4, 5, 1, 2, 3, 4, 5, 6, 6, 7, 7, 7, 7, 7, 7, 8, 7];
  // buttons made sharp / flat by N accidentals (values are firmware button indices)
  const SHARP_BTNS = [[6], [6, 5], [6, 5, 4], [6, 5, 4, 3], [6, 5, 4, 3, 2], [6, 5, 4, 3, 2, 1], [6, 5, 4, 3, 2, 1, 0]];
  const FLAT_BTNS  = [[0], [0, 1], [0, 1, 2], [0, 1, 2, 3], [0, 1, 2, 3, 4], [0, 1, 2, 3, 4, 5], [0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4, 5, 6]];
  // second sharp for G#, D#, A#, E#, B# (key 14-18)
  const DBL_SHARP_BTNS = [[6], [6, 5], [6, 5, 4], [6, 5, 4, 3], [6, 5, 4, 3, 2]];
  const KEY_SHARP_SET = new Set([0, 1, 2, 3, 4, 5, 12, 13]);   // keys spelled with sharps
  const KEY_DBL_SHARP_LO = 14, KEY_DBL_SHARP_HI = 18, KEY_FB = 19;
  // voicing/shuffling: each entry encodes octave*10 + chord-note index
  const CHORD_SHUF = [
    [0, 1, 2, 3, 4, 5, 6],
    [10, 11, 12, 13, 14, 15, 16],
    [10, 11, 12, 13, 0, 2, 3],
    [10, 11, 12, 13, 2, 5, 6],
    [10, 11, 12, 13, 2, 15, 16],
    [20, 21, 22, 23, 24, 25, 26],
  ];
  const HARP_SHUF = [
    [0, 1, 2, 10, 11, 12, 20, 21, 22, 30, 31, 32],
    [4, 1, 0, 2, 14, 11, 10, 12, 24, 21, 20, 22],
    [5, 2, 0, 1, 15, 12, 10, 11, 25, 22, 20, 21],
    [6, 2, 0, 1, 16, 12, 10, 11, 26, 22, 20, 21],
    [0, 1, 2, 3, 10, 11, 12, 13, 20, 21, 22, 23],
    [0, 4, 1, 5, 2, 6, 10, 14, 11, 15, 12, 16],
    [0, 10, 20, 1, 11, 21, 2, 12, 22, 3, 13, 23],
  ];
  const MIDI_BASE = 48; // C3

  /* ---- faceplate geometry ------------------------------------------------- */
  // columns left→right on the device read F C G D A E B, the reverse of the firmware button order
  // (B,E,A,D,G,C,F = buttons 0..6), so faceplate column i shows firmware button (6 - i). The map is
  // its own inverse, so one involution `6 - n` projects both ways (button↔column).
  const colOf = button => 6 - button;   // firmware button → faceplate column
  const buttonOfCol = col => 6 - col;   // faceplate column → firmware button
  // rows top→bottom: major, minor, 7th (a single press makes the named chord)
  const ROWS = [
    { type: "major",   suffix: "",  barrySuffix: "6"  },
    { type: "minor",   suffix: "m", barrySuffix: "m6" },
    { type: "seventh", suffix: "7", barrySuffix: "7"  },
  ];

  // the 7 chord types and which physical rows are held to make each
  // (mirrors handle_chord_type), used to map an emitted chord back to buttons.
  const COMBOS = [
    { rows: [0],       type: "major" },
    { rows: [1],       type: "minor" },
    { rows: [2],       type: "seventh" },
    { rows: [0, 2],    type: "maj_seventh" },
    { rows: [1, 2],    type: "min_seventh" },
    { rows: [0, 1],    type: "dim" },
    { rows: [0, 1, 2], type: "aug" },
  ];

  // reverse of COMBOS: a set of held rows → chord type. Every non-empty subset of the 3 rows
  // {maj,min,7th} is one of the 7 types, so the grid click-preview can combine button presses
  // exactly like the device's handle_chord_type (e.g. major + 7th → maj_seventh).
  const COMBO_BY_ROWS = {};
  COMBOS.forEach(c => { COMBO_BY_ROWS[c.rows.join(",")] = c.type; });
  const comboType = (rows, s) => {
    const key = Array.from(rows).sort((a, b) => a - b).join(",");
    if (s && s.altLayout && ALT_SLOT_BY_ROWS[key] != null) return altSlotType(ALT_SLOT_BY_ROWS[key], s);
    return COMBO_BY_ROWS[key] || "major";
  };

  // a chord TYPE → the grid rows that produce it. Barry's 6th tables come from the SAME rows as their
  // plain triads (major→maj_sixth, minor→min_sixth, dim→full_dim), so map them back before lookup.
  // Otherwise the grid tint for a Barry 6th chord falls back to the major row (wrong column lit).
  const BARRY_BASE = { maj_sixth: "major", min_sixth: "minor", full_dim: "dim" };
  const typeRows = (type, s) => {
    if (s && s.altLayout) {
      for (const key of Object.keys(ALT_SLOT_BY_ROWS)) {
        if (altSlotType(ALT_SLOT_BY_ROWS[key], s) === type) return key.split(",").map(Number);
      }
    }
    const c = COMBOS.find(x => x.type === (BARRY_BASE[type] || type));
    return c ? c.rows : [0];
  };

  // how many chord-row buttons each type needs (its rows length); types not reachable by a simple
  // combo are left undefined so identifyChord treats them as costlier. Used to break ID ties toward
  // the chord that's fewest button presses to play.
  const TYPE_PRESSES = {};
  COMBOS.forEach(c => { TYPE_PRESSES[c.type] = c.rows.length; });

  // rhythm tie-break cost of a chord type. In Barry-Harris mode the device SUBSTITUTES the 6th chords
  // for the plain triads (major→maj_sixth, minor→min_sixth, dim→full_dim), so those 6ths ARE the cheap
  // primary chords and the triads they replace are never played. Flip the preference so a barry
  // arpeggio reads "F6" instead of flickering to "F" on the stabs that omit the added 6th. (maj_sixth
  // and major share most notes, so notes alone can't separate them. Barry mode is the reliable signal.)
  const pressOf = (type, barry) => {
    if (barry && BARRY_BASE[type]) return TYPE_PRESSES[BARRY_BASE[type]];                 // maj_sixth→major's cost, etc.
    if (barry && (type === "major" || type === "minor" || type === "dim")) return 9;      // not played in barry
    return TYPE_PRESSES[type] != null ? TYPE_PRESSES[type] : 9;
  };

  // shared key/transpose resolver tuning: how long a harp onset stays usable as evidence, the
  // min distinct harp pitch-classes needed to trust a non-zero transpose, and the ± semitone search.
  const EVID_TTL = 2000;   // ms: recent-harp window feeding the resolver
  const HARP_MIN = 3;      // distinct harp pitch-classes required before a Δ≠0 is allowed / to name a lone note
  const DMAX = 12;         // ± semitone range searched for the live transpose offset Δ
  const STICK_MARGIN = 1;  // a rival chord must beat the current one by >this coverage to switch (anti-flicker)
  const HARP_SUFFIX_MIN = 3;  // harp settle: a rival context must PERFECTLY explain at least this many trailing
                              // strum notes to take the read; 2-note suffixes are routinely ambiguous on real
                              // strums ({B6,C6} fits both Cmaj7 and G/C); 3 disambiguates in practice
  const SEG_MS = 2000;        // harp settle: the suffix never crosses an inter-onset gap above this; a slow
                              // deliberate strum gaps ~1.6s between notes, separate gestures ~2.4s+
  // VISUAL ONLY: which end of the strip string 0 is drawn at. Does NOT affect the
  // note→string matching logic (that's harpStringNote, by string index).
  const HARP_STRING0_AT_TOP = false;

  /* ---- spelled pitch -------------------------------------------------------
   * A note is a LETTER plus an ALTERATION, not a pitch class. A twelve-entry
   * table cannot tell E# from F or B♭♭ from A, so anything built on one spells
   * the enharmonic keys and the altered chord tones wrong however the table is
   * chosen. Pitch is derived from the spelling rather than the other way round.
   *
   * Roots come out of the hardware for free: the seven buttons are B E A D G C F,
   * which is exactly the order of flats, and reversed the order of sharps — which
   * is why SHARP_BTNS is the button list backwards. A button's letter is fixed;
   * the key signature supplies its alteration.
   */
  const LETTER_PC = [0, 2, 4, 5, 7, 9, 11];              // natural pc of C D E F G A B
  const LETTER_NAME = ["C", "D", "E", "F", "G", "A", "B"];
  // Literal spelling in the far keys really can reach a third accidental: B# major's
  // relative minor is G-double-sharp minor, whose harmonic leading tone is F triple
  // sharp. Absurd to read, but it is what the key asks for, and rendering a bare "F"
  // there would name the wrong pitch — which is worse than an ugly name.
  // An alteration counts SHARPS, not steps. In 12 and 19 a sharp is one step;
  // in 31 it is two, and a single step is half a sharp: E half-flat is the
  // neutral third, E half-sharp the supermajor. The half accidentals are the
  // Stein-Zimmermann signs, SMuFL code points drawn by "Sound Lab Accidentals"
  // (a Bravura Text subset, fonts/accidentals.css), which sits in the app's
  // font stack after Nunito so any label can carry them as plain text.
  const SMUFL = { flat: "\ue260", natural: "\ue261", sharp: "\ue262", dsharp: "\ue263", dflat: "\ue264",
                  qflat: "\ue280", tqflat: "\ue281", qsharp: "\ue282", tqsharp: "\ue283" };
  const ALT_TEXT = { "-3": "\u266d\u266d\u266d", "-2": "\u266d\u266d", "-1": "\u266d",
                     "0": "", "1": "#", "2": "x", "3": "#x",
                     "0.5": SMUFL.qsharp, "-0.5": SMUFL.qflat, "1.5": SMUFL.tqsharp, "-1.5": SMUFL.tqflat,
                     "2.5": SMUFL.dsharp + SMUFL.qsharp, "-2.5": SMUFL.dflat + SMUFL.qflat };
  // Helmholtz-Ellis marks (spelling C). The 5-limit arrows are fused with the
  // accidental they sit on: E2C0 onward, five accidentals (double flat, flat,
  // natural, sharp, double sharp) per arrow count, down then up, one to three
  // arrows. The higher primes are separate signs placed to the left.
  function hejiText(sp) {
    const h = sp.heji || {};
    let out = "";
    const pair = (n, down, up) => (n < 0 ? down : up).repeat(Math.abs(n));
    if (h[13]) out += pair(h[13], "\ue2e4", "\ue2e5");
    if (h[11]) out += pair(h[11], "\ue2e2", "\ue2e3");
    if (h[7]) {
      const n = Math.abs(h[7]);
      out += n === 2 ? (h[7] < 0 ? "\ue2e0" : "\ue2e1") : pair(h[7], "\ue2de", "\ue2df");
    }
    const arrows = h[5] || 0, alt = sp.alt;
    if (arrows && Math.abs(arrows) <= 3 && Math.abs(alt) <= 2 && Number.isInteger(alt)) {   // (a quarter-tone takes its own glyph, below)
      const block = 0xE2C0 + (Math.abs(arrows) - 1) * 10 + (arrows > 0 ? 5 : 0);
      out += String.fromCharCode(block + alt + 2);
    } else {
      out += alt ? ({ "-2": SMUFL.dflat, "-1": SMUFL.flat, "1": SMUFL.sharp, "2": SMUFL.dsharp,
                      "0.5": SMUFL.qsharp, "-0.5": SMUFL.qflat, "1.5": SMUFL.tqsharp, "-1.5": SMUFL.tqflat }[String(alt)] || "") : "";
    }
    return out;
  }
  const SHARP_ORDER = [3, 0, 4, 1, 5, 2, 6];             // F C G D A E B, as letters
  const FLAT_ORDER = [6, 2, 5, 1, 4, 0, 3];              // B E A D G C F
  const BTN_LETTER = [6, 2, 5, 1, 4, 0, 3];              // the buttons, as letters
  // signed position on the circle of fifths, and tonic letter, for each of the 21 keys
  const KEY_FIFTHS = [0, 1, 2, 3, 4, 5, -1, -2, -3, -4, -5, -6, 6, 7, 8, 9, 10, 11, 12, -8, -7];
  const KEY_TONIC = [0, 4, 1, 5, 2, 6, 3, 6, 2, 5, 1, 4, 3, 0, 4, 1, 5, 2, 6, 3, 0];

  const spelledPc = sp => (((LETTER_PC[sp.letter] + sp.alt) % 12) + 12) % 12;
  // never silently drop an alteration: an unrenderable one falls back to the
  // pitch-class name, which is at least the right note
  const spellText = sp => sp.heji ? LETTER_NAME[sp.letter] + hejiText(sp) : (String(sp.alt) in ALT_TEXT)
    ? LETTER_NAME[sp.letter] + ALT_TEXT[String(sp.alt)]
    : (Number.isInteger(sp.alt) ? NOTE_SHARP[spelledPc(sp)]
      : LETTER_NAME[sp.letter] + (sp.alt > 0 ? "+" : "") + sp.alt);

  function keyAlt(acc, count, letter) {
    const order = acc > 0 ? SHARP_ORDER : FLAT_ORDER;
    let alt = 0;
    for (let i = 0; i < count; i++) if (order[i % 7] === letter) alt += acc;
    return alt;
  }

  // Transposing moves the sounding key without changing the fingering, so the
  // letters move with it: in C transposed up one, the B button plays C. The key
  // itself is taken exactly as selected when there is no transpose, so C# major
  // stays C# major rather than being quietly respelled as Db.
  //
  // In 19 and 31 the device transposes the audio by transpose_steps, which is
  // not always the same letter move twelve would make: one semitone up is three
  // steps in 31, a diatonic semitone, so C goes to D♭ and never to C#; six is
  // sixteen steps, G♭ and not F#. So the key is chosen by where the tonic
  // actually lands in steps, which in twelve is exactly the old rule.
  function spellingKey(key, semis, s) {
    const k = Math.max(0, Math.min(20, key | 0));
    if (!semis) return { acc: KEY_FIFTHS[k] >= 0 ? 1 : -1, count: Math.abs(KEY_FIFTHS[k]),
                         tonic: KEY_TONIC[k], base: k };
    const e = (s && s.edoIdx) || 0, n = EDO_STEPS[e], fifth = EDO_FIFTH[e];
    const from = KEY_FIFTHS[k];
    const lands = e ? Math.trunc((semis * n + 6) / 12) : semis;
    let best = null;
    for (let f = e ? -20 : -8; f <= (e ? 20 : 12); f++) {
      if ((((((f - from) * fifth - lands) % n) + n) % n) !== 0) continue;
      if (best === null || Math.abs(f) < Math.abs(best)
          || (Math.abs(f) === Math.abs(best) && (from >= 0 ? f > best : f < best))) best = f;
    }
    return { acc: best >= 0 ? 1 : -1, count: Math.abs(best),
             tonic: (((KEY_TONIC[k] + 4 * (best - from)) % 7) + 7) % 7, base: k };
  }

  // the root a button names: letter from the button (moved by any transpose),
  // alteration from the key signature, plus the modifier when it is held
  function spellRoot(s, button, sharpHeld, semis) {
    const tr = semis == null ? (s.transpose | 0) : semis;
    const sk = spellingKey(s.key, tr, s);
    const shift = (((sk.tonic - KEY_TONIC[Math.max(0, Math.min(20, s.key | 0))]) % 7) + 7) % 7;
    const letter = (BTN_LETTER[button] + shift) % 7;
    let alt = keyAlt(sk.acc, sk.count, letter);
    if (sharpHeld) alt += (s.flat ? -1 : 1) * ((s.modStep || 1) / (s.sharpStep || 1));   // half a sharp in 24
    return { letter, alt };
  }

  /* A note's LETTER comes from its degree above a root, and its alteration from
   * whatever makes the semitone distance come out right. Chords carry explicit
   * degrees because their tones have known functions: dim's 6 is a diminished
   * FIFTH, aug's 8 an augmented FIFTH, full_dim's 9 a diminished SEVENTH. A
   * chromatic rule would call those a tritone, a minor sixth and a sixth, and
   * spell all three wrongly. Scales have no such functions beyond the naming the
   * custom-scale editor already uses (1 b2 2 b3 3 4 b5 5 b6 6 b7 7), so one
   * chromatic rule covers every scale mode and the player's own scale alike. */
  const CHROMATIC_DEGREE = [0, 1, 1, 2, 2, 3, 4, 4, 5, 5, 6, 6];

  /* CHROMATIC_DEGREE above is one fixed reading per interval, which is right for
   * the player's own twelve-bit mask — they picked those degrees from exactly
   * those labels, so the app should name them back the same way. It is wrong for
   * a NAMED scale attached to a KNOWN chord, where more is available: it always
   * calls six semitones a diminished fifth, so a lydian pentatonic over a maj9
   * spelled its #4 as a ♭5 and A B C# D# F# came out A B C# E♭ F#.
   *
   * Degrees are chosen for the scale as a whole instead, by smallest alteration
   * first and then three tiebreaks, in this order:
   *
   *  1. the chord's own reading, for a scale note that IS a chord tone. A
   *     tiebreak and not an override: overriding made a scale over C dim7 inherit
   *     the chord's B-double-flat, doubling B and leaving A unused when A sits
   *     there at no alteration at all.
   *  2. an unused letter over a repeated one — eight-note scales must repeat, but
   *     nothing else should.
   *  3. an unbroken run of degrees, kept unbroken. A stepwise scale is spelled
   *     stepwise: this is what walks whole tone up C D E F# G# A# rather than
   *     skipping to B♭. It cannot fire on a pentatonic, whose degrees already
   *     have a hole in them.
   *  4. the interval's own diatonic position, interval * 7/12. Without this the
   *     minor pentatonic's ♭7 becomes a #6.
   */
  const scaleDegreeCache = new Map();
  function scaleDegrees(scale, type, s) {
    const e = (s && s.edoIdx) || 0, n = EDO_STEPS[e], sh = EDO_SHARP[e], L = LETTER_STEPS[e];
    const key = scale.join(",") + "|" + (type || "") + "|" + n;
    const hit = scaleDegreeCache.get(key);
    if (hit) return hit;

    const candidates = iv => {
      const out = [];
      for (let d = 0; d < 7; d++) {
        const nat = (((L[d] - L[0]) % n) + n) % n;
        const alt = (((((iv - nat) % n) + n + Math.floor(n / 2)) % n) - Math.floor(n / 2)) / sh;
        if (Math.abs(alt) <= 2) out.push({ d, alt });
      }
      return out;
    };
    // does adding `d` keep an already-unbroken run unbroken?
    const breaksRun = (used, d) => {
      const a = [...used].sort((x, y) => x - y);
      if (a.length && a[a.length - 1] - a[0] + 1 !== a.length) return 0;   // already broken
      const b = [...a, d].sort((x, y) => x - y);
      return b[b.length - 1] - b[0] + 1 === b.length ? 0 : 1;
    };

    const table = CHORD[type] ? (e ? EDO_CHORD[type][e] : CHORD[type]) : null, degrees = CHORD_DEGREE[type];
    const chordDeg = new Map();
    if (table && degrees) {
      scale.forEach(iv => {
        for (let k = 0; k < table.length; k++) {
          if ((((table[k] % n) + n) % n) === iv) { chordDeg.set(iv, degrees[k] % 7); break; }
        }
      });
    }

    const used = new Set();
    const out = new Array(scale.length);
    // the notes with only one sensible letter claim it first
    scale.map((iv, i) => ({ iv, i }))
      .sort((a, b) => Math.min(...candidates(a.iv).map(c => Math.abs(c.alt)))
                    - Math.min(...candidates(b.iv).map(c => Math.abs(c.alt))))
      .forEach(({ iv, i }) => {
        const pick = candidates(iv).sort((a, b) =>
          Math.abs(a.alt) - Math.abs(b.alt)
          || (chordDeg.get(iv) === a.d ? 0 : 1) - (chordDeg.get(iv) === b.d ? 0 : 1)
          || (used.has(a.d) ? 1 : 0) - (used.has(b.d) ? 1 : 0)
          || breaksRun(used, a.d) - breaksRun(used, b.d)
          || Math.abs(a.d - iv * 7 / n) - Math.abs(b.d - iv * 7 / n)
          || a.d - b.d)[0];
        used.add(pick.d);
        out[i] = pick.d;
      });
    scaleDegreeCache.set(key, out);
    return out;
  }
  const CHORD_DEGREE = {
    major:       [0, 2, 4, 7, 1, 3, 5],
    minor:       [0, 2, 4, 7, 1, 3, 5],
    maj_sixth:   [0, 2, 4, 5, 1, 3, 7],
    min_sixth:   [0, 2, 4, 5, 1, 3, 7],
    seventh:     [0, 2, 6, 4, 1, 3, 5],
    maj_seventh: [0, 2, 6, 4, 1, 3, 5],
    half_dim:    [0, 2, 4, 6, 1, 3, 5],
    sus_fourth:  [0, 3, 4, 7, 1, 5, 6],
    sus_second:  [0, 1, 4, 7, 3, 5, 2],
    seventh_sus: [0, 3, 6, 4, 1, 5, 2],
    neutral:      [0, 2, 4, 7, 1, 3, 5],
    harmonic_7th: [0, 2, 6, 4, 1, 3, 5],
    subminor:     [0, 2, 4, 7, 1, 3, 5],
    supermajor:   [0, 2, 4, 7, 1, 3, 5],
    // 11/8 is an augmented eleventh (a raised 4th), 13/8 a flat thirteenth and
    // 12/11 a second, whatever division they round into
    subminor_seventh: [0, 2, 4, 6, 1, 3, 5],
    utonal_tetrad:    [0, 2, 4, 6, 1, 3, 5],
    harmonic_ninth:   [0, 1, 2, 6, 4, 3, 5],
    neutral_seventh:  [0, 2, 4, 6, 1, 3, 5],
    otonal_hexad:     [0, 2, 4, 6, 1, 3, 7],
    just_augmented:   [0, 2, 4, 7, 1, 3, 7],   // 45/32 a raised 4th, 125/64 the octave's seat
    supermajor_seventh: [0, 2, 4, 6, 1, 3, 5],
    major_ninth: [0, 2, 6, 1, 4, 3, 5],
    minor_ninth: [0, 2, 6, 1, 4, 3, 5],
    added_ninth: [0, 2, 4, 1, 3, 5, 6],
    six_nine:    [0, 2, 5, 1, 4, 3, 6],
    min_seventh: [0, 2, 6, 4, 1, 3, 5],
    aug:         [0, 2, 4, 7, 1, 3, 5],
    dim:         [0, 2, 4, 7, 1, 3, 5],
    full_dim:    [0, 2, 4, 6, 1, 3, 7],
  };

  // `semis` is the interval in steps of the live division (semitones in 12);
  // the alteration comes back in sharps, so half a sharp in 31 is one step
  function spellInterval(root, deg, semis, s) {
    const e = (s && s.edoIdx) || 0, n = EDO_STEPS[e], half = Math.floor(n / 2), L = LETTER_STEPS[e];
    const letter = (root.letter + deg) % 7;
    const natSpan = (((L[letter] - L[root.letter]) % n) + n) % n;
    const want = (((semis % n) + n) % n);
    const diff = ((((want - natSpan) % n) + n + half) % n) - half;
    return { letter, alt: root.alt + diff / EDO_SHARP[e] };
  }
  // the chromatic reading of an interval with no chord to name it: the letter
  // needing the least alteration, the upper one (the flat) on a tie. In twelve
  // this is exactly CHROMATIC_DEGREE; it is computed so 19 and 31 get the same.
  function chromaticDegree(iv, s) {
    const e = (s && s.edoIdx) || 0;
    if (!e) return CHROMATIC_DEGREE[((iv % 12) + 12) % 12];
    const n = EDO_STEPS[e], half = Math.floor(n / 2), L = LETTER_STEPS[e];
    let best = 0, bestAlt = Infinity;
    for (let d = 0; d < 7; d++) {
      const alt = Math.abs((((((iv - L[d]) % n) + n + half) % n) - half));
      if (alt <= bestAlt) { bestAlt = alt; best = d; }
    }
    return best;
  }
  /* ---- the spelling conventions ------------------------------------------
   * The just chords are built from ratios, and three notations for them are
   * offered (the "Microtonal spelling" preference):
   *
   *  degree   Each tone keeps its degree's letter and takes whatever alteration
   *           lands it on the sounding step: the harmonic seventh over C is a B,
   *           two steps flat in 19, a flat and a half in 31. Exact, and the
   *           same rule as every other chord.
   *  meantone The Huygens-Fokker convention. 19 and 31 are meantones, and a
   *           meantone reaches 7 by ten fifths, so a ratio of 3, 5 and 7 is
   *           spelled at its place on the chain of fifths: 7/4 an augmented
   *           sixth (A#), 7/6 an augmented second (D#), 9/7 a diminished fourth
   *           (F-flat). Also exact, since the chain lands on the same step. 11
   *           and 13 have no place on the chain and keep the degree spelling.
   *  ratio    Helmholtz-Ellis (HEJI). The ratio itself, not the tempered step:
   *           a Pythagorean note (3 by fifths; 5 as E, 7 as B-flat, 11 as F and
   *           13 as A over C, their anchors) plus a comma sign for each prime,
   *           so 5/4 is E with a syntonic arrow down and 7/4 B-flat with a
   *           septimal comma down. The same in every division.
   *
   * RATIO holds each just chord's tones as [numerator, denominator], in table
   * order; edo.js checks every one rounds to the firmware's step in 12, 19 and
   * 31. The classical chords are tempered, not ratios, and always spell by
   * degree.
   */
  const R = (n, d) => [n, d];
  const RATIO = {
    neutral:            [R(1, 1), R(11, 9), R(3, 2), R(2, 1), R(9, 8), R(4, 3), R(5, 3)],
    harmonic_7th:       [R(1, 1), R(5, 4), R(7, 4), R(3, 2), R(9, 8), R(4, 3), R(5, 3)],
    subminor:           [R(1, 1), R(7, 6), R(3, 2), R(2, 1), R(9, 8), R(4, 3), R(5, 3)],
    supermajor:         [R(1, 1), R(9, 7), R(3, 2), R(2, 1), R(9, 8), R(4, 3), R(5, 3)],
    subminor_seventh:   [R(1, 1), R(7, 6), R(3, 2), R(7, 4), R(9, 8), R(21, 16), R(5, 3)],
    utonal_tetrad:      [R(1, 1), R(7, 6), R(7, 5), R(7, 4), R(9, 8), R(4, 3), R(8, 5)],
    harmonic_ninth:     [R(1, 1), R(9, 8), R(5, 4), R(7, 4), R(3, 2), R(11, 8), R(13, 8)],
    neutral_seventh:    [R(1, 1), R(11, 9), R(3, 2), R(11, 6), R(12, 11), R(11, 8), R(18, 11)],
    otonal_hexad:       [R(1, 1), R(5, 4), R(3, 2), R(7, 4), R(9, 8), R(11, 8), R(2, 1)],
    just_augmented:     [R(1, 1), R(5, 4), R(25, 16), R(2, 1), R(9, 8), R(45, 32), R(125, 64)],
    supermajor_seventh: [R(1, 1), R(9, 7), R(3, 2), R(27, 14), R(8, 7), R(4, 3), R(12, 7)],
  };
  // a ratio's exponents of 3, 5, 7, 11 and 13 (the 2s are octaves, and dropped)
  function monzo(r) {
    const out = { 3: 0, 5: 0, 7: 0, 11: 0, 13: 0 };
    let [n, d] = r;
    for (const p of [2, 3, 5, 7, 11, 13]) {
      while (n % p === 0) { n /= p; if (p > 2) out[p]++; }
      while (d % p === 0) { d /= p; if (p > 2) out[p]--; }
    }
    return out;
  }
  const letterOfFifths = f => (((4 * f) % 7) + 7) % 7;   // C G D A E B F#... as letter offsets
  const SPELLINGS = ["degree", "meantone", "ratio"];

  // A chord tone, spelled by the convention in force. `idx` is its index in
  // the chord table, `steps` its interval above the root in the live division.
  function chordToneSpell(root, type, idx, steps, s) {
    const deg = CHORD_DEGREE[type][idx];
    const conv = s.spelling || "degree";
    if (conv === "degree" || !RATIO[type]) return spellInterval(root, deg, steps, s);
    const m = monzo(RATIO[type][idx]);
    if (conv === "meantone") {
      if (m[11] || m[13]) return spellInterval(root, deg, steps, s);
      return spellInterval(root, letterOfFifths(m[3] + 4 * m[5] + 10 * m[7]), steps, s);
    }
    // HEJI: the Pythagorean note, in twelve's arithmetic since it has only whole
    // sharps and flats, and a comma sign per prime. A ratio with no primes past
    // 3 is plain Pythagorean and takes no marks.
    const fp = m[3] + 4 * m[5] - 2 * m[7] - m[11] + 3 * m[13];
    const base = spellInterval(root, letterOfFifths(fp), (((fp * 7) % 12) + 12) % 12, null);
    const heji = { 5: -m[5], 7: -m[7], 11: m[11], 13: -m[13] };
    if (heji[5] || heji[7] || heji[11] || heji[13]) base.heji = heji;
    return base;
  }

  // a spelled note's step in the live division, within the octave
  const spelledStep = (sp, s) => {
    const e = (s && s.edoIdx) || 0, n = EDO_STEPS[e];
    return (((LETTER_STEPS[e][sp.letter] + sp.alt * EDO_SHARP[e]) % n) + n) % n;
  };

  // the key's own tonic, spelled; `third` drops a minor third for the relative
  // minor modes, which is two letters down and so keeps the letter honest
  function spellTonic(s, minor) {
    const sk = spellingKey(s.key, s.transpose | 0, s);
    const letter = minor ? (sk.tonic + 5) % 7 : sk.tonic;
    return { letter, alt: keyAlt(sk.acc, sk.count, letter) };
  }

  const NOTE_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const NOTE_FLAT  = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];

  // [Play] diagnostics: ON by default; silence with `window.PLAY_DEBUG = false`. DeviceMap.startCapture()
  // also buffers the lines for DeviceMap.dumpLog() (→ clipboard) even while the console is silenced.
  // The console.log wrapper below routes [Play] lines into that buffer and prints them live when on.
  let capturing = false;
  const playLog = [];
  const PLAY_LOG_CAP = 6000;   // ring buffer of recent [Play] lines (plenty for a ~30s repro)
  const logOn = () => (typeof window === "undefined" || window.PLAY_DEBUG !== false);   // console ON unless PLAY_DEBUG === false
  const dbg = () => capturing || logOn();
  if (typeof console !== "undefined" && console.log && !console.__playCapture) {
    console.__playCapture = true;
    const orig = console.log.bind(console);
    console.log = function () {
      const args = Array.prototype.slice.call(arguments);
      if (typeof args[0] === "string" && args[0].indexOf("[Play]") === 0) {
        if (capturing) { playLog.push(args.join(" ")); if (playLog.length > PLAY_LOG_CAP) playLog.shift(); }
        if (!logOn()) return;   // capturing with the console silenced → buffer only, don't print
      }
      orig.apply(console, args);
    };
  }
  const noteLabel = n => NOTE_SHARP[((n % 12) + 12) % 12] + (Math.floor(n / 12) - 1);
  const TYPE_NAME = { major: "", minor: "m", seventh: "7", maj_seventh: "maj7", min_seventh: "m7", dim: "dim", aug: "aug", maj_sixth: "6", min_sixth: "m6", full_dim: "°7",
    half_dim: "m7\u266d5", sus_fourth: "sus4", sus_second: "sus2", seventh_sus: "7sus4",
    major_ninth: "maj9", minor_ninth: "m9", added_ninth: "add9", six_nine: "6/9",
    neutral: "neut", harmonic_7th: "h7", subminor: "sub", supermajor: "sup",
    subminor_seventh: "sub7", utonal_tetrad: "ut", harmonic_ninth: "h9", neutral_seventh: "neut7",
    otonal_hexad: "hex", just_augmented: "jaug", supermajor_seventh: "sup7" };

  // The alternate layout points each of the seven button combinations at one of
  // these, mirroring the firmware's chord_catalogue. Index 0 means "the slot's
  // default", which is what the seven defaults below supply.
  const ALT_CATALOGUE = ["major", "minor", "seventh", "maj_seventh", "min_seventh", "dim", "aug",
    "maj_sixth", "min_sixth", "full_dim", "half_dim",
    "sus_fourth", "sus_second", "seventh_sus",
    "major_ninth", "minor_ninth", "added_ninth", "six_nine",
    // past eighteen, the just chords in the order of their twelve-tone
    // counterparts: triads, then the sevenths as dominant, major, minor, then
    // m7b5's seat, the ninths, and the hexad last
    "supermajor", "subminor", "neutral", "harmonic_7th",
    "neutral_seventh", "subminor_seventh", "utonal_tetrad", "harmonic_ninth", "otonal_hexad",
    // appended, so the entries before keep their meaning
    "just_augmented", "supermajor_seventh"];
  const ALT_SLOT_DEFAULT = [11, 12, 13, 14, 15, 16, 17];
  // which slot each set of held rows selects, in the same order as COMBOS
  const ALT_SLOT_BY_ROWS = { "0": 0, "1": 1, "2": 2, "0,2": 3, "1,2": 4, "0,1": 5, "0,1,2": 6 };

  function altSlotType(slot, s) {
    const v = (s.altSlots && s.altSlots[slot]) | 0;
    const i = (v <= 0 || v > ALT_CATALOGUE.length) ? ALT_SLOT_DEFAULT[slot] : v - 1;
    return ALT_CATALOGUE[i];
  }
  // harp shuffling row names (addr 40 / harp_shuffling_selection), index = row
  const HARP_PATTERN_NAME = ["normal", "2nd", "4th", "6th", "octaves", "chromatic", "keymaster"];
  // firmware button index → letter (0..6 = B,E,A,D,G,C,F); debug labels only
  const BTN_NAMES = ["B", "E", "A", "D", "G", "C", "F"];

  // note-shaping addresses a pot can drive → friendly name + which section it skews. When a pot
  // targets one of these the dump can't be trusted (applied-not-saved), so that section is inferred
  // from the notes, surfaced to the user. (Octave 99/198 is AUDIO-only → deliberately NOT here.)
  // inferred:true → the mirror reconstructs it from the emitted notes (the two "shuffling" dims,
  // they rearrange notes into sets that don't alias with a different chord). The rest shift the
  // tuning uniformly/ambiguously: a transposed (or re-keyed) chord is byte-identical over MIDI to a
  // DIFFERENT chord that's already on the grid, so the offset is unobservable. We can only warn.
  const POT_AFFECTED = {
    40:  { name: "strum pattern",     affects: "harp",   inferred: true  },
    120: { name: "chord voicing",     affects: "chords", inferred: true  },
    37:  { name: "chord inversion",   affects: "chords", inferred: true  },
    38:  { name: "chord spacing",     affects: "chords", inferred: true  },
    111: { name: "voice leading",     affects: "chords", inferred: true  },
    112: { name: "voice leading range", affects: "chords", inferred: true },
    30:  { name: "transpose",         affects: "both",   inferred: false },
    35:  { name: "key",               affects: "both",   inferred: false },
    34:  { name: "register shift",    affects: "both",   inferred: false },
    33:  { name: "Barry-Harris mode", affects: "both",   inferred: false },
    31:  { name: "sharp/flat",        affects: "both",   inferred: false },
    23:  { name: "slash level",       affects: "both",   inferred: false },
    113: { name: "slash voice",       affects: "both",   inferred: true  },
    114: { name: "slash re-voice",    affects: "both",   inferred: true  },
    115: { name: "cantus",            affects: "chords", inferred: true  },
    116: { name: "harp rank",         affects: "harp",   inferred: false },
    98:  { name: "chromatic mode",    affects: "harp",   inferred: false },
  };

  // a pot can silently drive a "shuffling" address (harp row 40 / chord voicing 120); the dump
  // reports the stored value while the knob drives the real one, so search ALL rows when a pot can
  // drive it, else just the stored row. Shared by buildChordLookup (120) and reinferHarp (40).
  function shuffleRows(potTargets, addr, stored, count) {
    if (!potTargets.has(addr)) return [stored];
    const rows = []; for (let r = 0; r < count; r++) rows.push(r); return rows;
  }

  // voice leading (addr 111) keeps each chord's tones but picks their octaves by
  // the chord before, inside a range around root position. That is a function of
  // history, so the mirror does not re-run the search: when it is on, or a knob
  // could have turned it on, a chord that matches no exact note set is matched by
  // its pitch classes instead. Slash chords are led too now, keeping their bass,
  // and slash voice (addr 113) moves the slash note between voices; the mirror
  // does not model either yet, so a slash chord may read as its plain chord.
  // Cantus (addr 115) re-voices the held chord from the harp, which moves its
  // octaves the same way, so it reads by pitch class too. A passing tone the
  // harp puts in a voice matches no chord and the shown chord is kept, unless
  // the notes happen to spell another chord on the grid (A over C, read Am7).
  const voiceLeadingPossible = s => s.voiceLeading || s.cantus
    || s.potTargets.has(111) || s.potTargets.has(115);
  const pcOf = n => ((n % 12) + 12) % 12;
  function pcListFromLookup(map) {
    const byKey = new Map();
    map.forEach((cands, key) => {
      const plain = cands.filter(c => !c.slash);
      if (!plain.length) return;
      const pcs = new Set(key.split(",").map(Number).map(pcOf));
      if (pcs.size < 3) return;
      const k = [...pcs].sort((a, b) => a - b).join(",");
      if (!byKey.has(k)) byKey.set(k, { pcs, cands: [] });
      const e = byKey.get(k);
      plain.forEach(c => { if (!e.cands.some(x => sameChord(x, c))) e.cands.push(c); });
    });
    return [...byKey.values()];
  }

  /* ---- note engine -------------------------------------------------------- */
  // read the layout-affecting device settings out of the live patch
  function readSettings(patch) {
    const g = (a, d) => { const v = patch ? patch[a] : null; return v == null ? d : v | 0; };
    const s = {
      key:       Math.min(20, Math.max(0, g(35, 0))),   // chord key signature
      altLayout: g(39, 0) ? 1 : 0,                      // 0 standard chords, 1 the alternate set
      altSlots:  [g(202, 0), g(203, 0), g(204, 0), g(205, 0), g(206, 0), g(207, 0), g(208, 0)],
      inversion: Math.min(3, Math.max(0, g(37, 0))),    // chord inversion
      spacing:   Math.min(4, Math.max(0, g(38, 0))),    // chord spacing
      // voice leading places each chord nearest the one before it, so its octaves
      // depend on history the dump does not carry; matched by pitch class instead
      fw:        g(7, 0),                               // the firmware version the dump reports
      voiceLeading: !!g(111, 0),
      cantus:       !!g(115, 0),                        // the harp re-voices the chord: read it by pitch class too
      harpMode:  g(36, 0),                              // scalar harp mode, 0 = follow the chord
      customScale: g(236, 0b101010110101),              // the player's own scale, one bit per degree
      // the division of the octave the temperament (addr 237) selects
      edoIdx:    edoIndexOf(g(237, 0), g(7, 0)),
      transpose: g(30, 0),                              // semitones
      shift:     Math.min(6, Math.max(0, g(34, 0))),    // chord frame shift
      barry:     !!g(33, 0),                            // barry harris mode
      flat:      !!g(31, 0),                            // sharp button → flat
      chromatic: !!g(98, 0),                            // chromatic harp
      harpRank:  g(116, 1),                             // which twelve steps it plays
      harpShuf:  Math.min(6, Math.max(0, g(40, 0))),    // harp shuffling
      chordShuf: Math.min(5, Math.max(0, g(120, 2))),   // chord shuffling
      slashLevel: Math.min(2, Math.max(0, g(23, 0))),   // which voice a slash replaces
      // NOTE: octave change (harp addr 99 / chord addr 198) shifts the internal AUDIO
      // pitch but NOT the MIDI note numbers sent over USB, verified against hardware
      // (a chord-octave=1 preset still emits notes at the base octave). So it is
      // deliberately NOT folded into note generation; doing so breaks matching.
      // It IS read for DISPLAY: labels show the sounding pitch (semitone shift below),
      // while every matching/logging path keeps the raw MIDI numbers.
      harpOctSemis:  (Math.min(4, Math.max(0, g(99, 2))) - 2) * 12,    // sounding-pitch shift, harp labels
      chordOctSemis: (Math.min(4, Math.max(0, g(198, 2))) - 2) * 12,   // sounding-pitch shift, chord label
      // addresses the 3 potentiometers can drive (their configurable targets): chord-pot
      // alternate (10), harp-pot alternate (12), mod-pot main (14), mod-pot alternate (16).
      // The hardwired pot mains (chord=3, harp=2) are gain. A pot's MAIN value is applied
      // but never written back to the dump, so any of these addresses can be live-driven to
      // a value the dump doesn't report. Used to gate harp-row inference.
      // Addresses something can change without telling us: the four knob
      // assignments, and whatever the double tap gesture is pointed at. For
      // those the dump is stale by design, so the matcher enumerates instead of
      // trusting it.
      potTargets: new Set([g(10, 0), g(12, 0), g(14, 0), g(16, 0), g(200, 0)]),
    };
    s.edo = EDO_STEPS[s.edoIdx];
    s.sharpStep = EDO_SHARP[s.edoIdx];
    s.modStep = EDO_MODIFIER[s.edoIdx];
    return s;
  }

  /* ---- the divided octaves -------------------------------------------------
   * The firmware's tables for 19-, 31- and 24-EDO (in that order, the firmware's
   * edo_index; gen_edo.py, from interval names), beside the twelve-note ones
   * above, which are their first rows. 24 is twelve doubled, the just and neutral
   * chords rounded from their ratios. The device
   * builds every note in steps of the live division and rounds to the nearest
   * semitone only on the way out to MIDI, so the mirror does the same: every
   * pitch below is computed in steps and converted by toMidi() at the end. The
   * twelve-note temperaments (1-9) retune the same twelve steps and change
   * nothing here. */
  const EDO_STEPS = [12, 19, 31, 24];
  const EDO_SHARP = [1, 1, 2, 2];       // steps a key signature's sharp or flat moves a letter
  // steps the MODIFIER moves a letter: the same, except in 24, where it is one step, a quarter-tone
  // (24 holds twelve, so a semitone modifier would only double twelve; firmware 18)
  const EDO_MODIFIER = [1, 1, 2, 1];
  const EDO_FIFTH = [7, 11, 18, 14];
  // natural steps of C D E F G A B: the same letters in any meantone division
  const LETTER_STEPS = [[0, 2, 4, 5, 7, 9, 11], [0, 3, 6, 8, 11, 14, 17], [0, 5, 10, 13, 18, 23, 28], [0, 4, 8, 10, 14, 18, 22]];
  const EDO_CHORD = {
    major: [[0,  4,  7,  12,  2,  5,  9],  [0,  6,  11,  19,  3,  8,  14],  [0,  10,  18,  31,  5,  13,  23],  [0,  8,  14,  24,  4,  10,  18]],
    minor: [[0,  3,  7,  12,  1,  5,  8],  [0,  5,  11,  19,  2,  8,  13],  [0,  8,  18,  31,  3,  13,  21],  [0,  6,  14,  24,  2,  10,  16]],
    maj_sixth: [[0,  4,  7,  9,  2,  5,  12],  [0,  6,  11,  14,  3,  8,  19],  [0,  10,  18,  23,  5,  13,  31],  [0,  8,  14,  18,  4,  10,  24]],
    min_sixth: [[0,  3,  7,  9,  1,  5,  12],  [0,  5,  11,  14,  2,  8,  19],  [0,  8,  18,  23,  3,  13,  31],  [0,  6,  14,  18,  2,  10,  24]],
    seventh: [[0,  4,  10,  7,  2,  5,  9],  [0,  6,  16,  11,  3,  8,  14],  [0,  10,  26,  18,  5,  13,  23],  [0,  8,  20,  14,  4,  10,  18]],
    maj_seventh: [[0,  4,  11,  7,  2,  5,  9],  [0,  6,  17,  11,  3,  8,  14],  [0,  10,  28,  18,  5,  13,  23],  [0,  8,  22,  14,  4,  10,  18]],
    half_dim: [[0,  3,  6,  10,  2,  5,  8],  [0,  5,  10,  16,  3,  8,  13],  [0,  8,  16,  26,  5,  13,  21],  [0,  6,  12,  20,  4,  10,  16]],
    sus_fourth: [[0,  5,  7,  12,  2,  9,  10],  [0,  8,  11,  19,  3,  14,  16],  [0,  13,  18,  31,  5,  23,  26],  [0,  10,  14,  24,  4,  18,  20]],
    sus_second: [[0,  2,  7,  12,  5,  9,  4],  [0,  3,  11,  19,  8,  14,  6],  [0,  5,  18,  31,  13,  23,  10],  [0,  4,  14,  24,  10,  18,  8]],
    seventh_sus: [[0,  5,  10,  7,  2,  9,  4],  [0,  8,  16,  11,  3,  14,  6],  [0,  13,  26,  18,  5,  23,  10],  [0,  10,  20,  14,  4,  18,  8]],
    major_ninth: [[0,  4,  11,  2,  7,  5,  9],  [0,  6,  17,  3,  11,  8,  14],  [0,  10,  28,  5,  18,  13,  23],  [0,  8,  22,  4,  14,  10,  18]],
    subminor_seventh: [[0,  3,  7,  10,  2,  5,  9],  [0,  4,  11,  15,  3,  7,  14],  [0,  7,  18,  25,  5,  12,  23],  [0,  5,  14,  19,  4,  9,  18]],
    utonal_tetrad: [[0,  3,  6,  10,  2,  5,  8],  [0,  4,  9,  15,  3,  8,  13],  [0,  7,  15,  25,  5,  13,  21],  [0,  5,  12,  19,  4,  10,  16]],
    harmonic_ninth: [[0,  2,  4,  10,  7,  6,  8],  [0,  3,  6,  15,  11,  9,  13],  [0,  5,  10,  25,  18,  14,  22],  [0,  4,  8,  19,  14,  11,  17]],
    neutral_seventh: [[0,  3,  7,  10,  2,  6,  9],  [0,  6,  11,  17,  2,  9,  13],  [0,  9,  18,  27,  4,  14,  22],  [0,  7,  14,  21,  3,  11,  17]],
    otonal_hexad: [[0,  4,  7,  10,  2,  6,  12],  [0,  6,  11,  15,  3,  9,  19],  [0,  10,  18,  25,  5,  14,  31],  [0,  8,  14,  19,  4,  11,  24]],
    just_augmented: [[0,  4,  8,  12,  2,  6,  12],  [0,  6,  12,  19,  3,  9,  18],  [0,  10,  20,  31,  5,  15,  30],  [0,  8,  15,  24,  4,  12,  23]],
    supermajor_seventh: [[0,  4,  7,  11,  2,  5,  9],  [0,  7,  11,  18,  4,  8,  15],  [0,  11,  18,  29,  6,  13,  24],  [0,  9,  14,  23,  5,  10,  19]],
    minor_ninth: [[0,  3,  10,  2,  7,  5,  8],  [0,  5,  16,  3,  11,  8,  13],  [0,  8,  26,  5,  18,  13,  21],  [0,  6,  20,  4,  14,  10,  16]],
    added_ninth: [[0,  4,  7,  2,  5,  9,  11],  [0,  6,  11,  3,  8,  14,  17],  [0,  10,  18,  5,  13,  23,  28],  [0,  8,  14,  4,  10,  18,  22]],
    six_nine: [[0,  4,  9,  2,  7,  5,  11],  [0,  6,  14,  3,  11,  8,  17],  [0,  10,  23,  5,  18,  13,  28],  [0,  8,  18,  4,  14,  10,  22]],
    min_seventh: [[0,  3,  10,  7,  1,  5,  8],  [0,  5,  16,  11,  2,  8,  13],  [0,  8,  26,  18,  3,  13,  21],  [0,  6,  20,  14,  2,  10,  16]],
    aug: [[0,  4,  8,  12,  2,  5,  9],  [0,  6,  12,  19,  3,  8,  14],  [0,  10,  20,  31,  5,  13,  23],  [0,  8,  16,  24,  4,  10,  18]],
    dim: [[0,  3,  6,  12,  2,  5,  9],  [0,  5,  10,  19,  3,  8,  14],  [0,  8,  16,  31,  5,  13,  23],  [0,  6,  12,  24,  4,  10,  18]],
    full_dim: [[0,  3,  6,  9,  2,  5,  12],  [0,  5,  10,  15,  3,  8,  19],  [0,  8,  16,  24,  5,  13,  31],  [0,  6,  12,  18,  4,  10,  24]],
    neutral: [[0,  3,  7,  12,  2,  5,  9],  [0,  6,  11,  19,  3,  8,  14],  [0,  9,  18,  31,  5,  13,  23],  [0,  7,  14,  24,  4,  10,  18]],
    harmonic_7th: [[0,  4,  10,  7,  2,  5,  9],  [0,  6,  15,  11,  3,  8,  14],  [0,  10,  25,  18,  5,  13,  23],  [0,  8,  19,  14,  4,  10,  18]],
    subminor: [[0,  3,  7,  12,  2,  5,  9],  [0,  4,  11,  19,  3,  8,  14],  [0,  7,  18,  31,  5,  13,  23],  [0,  5,  14,  24,  4,  10,  18]],
    supermajor: [[0,  4,  7,  12,  2,  5,  9],  [0,  7,  11,  19,  3,  8,  14],  [0,  11,  18,  31,  5,  13,  23],  [0,  9,  14,  24,  4,  10,  18]],
  };
  const EDO_BASE_NOTES = [[11,  4,  9,  2,  7,  0,  5],  [17,  6,  14,  3,  11,  0,  8],  [28,  10,  23,  5,  18,  0,  13],  [22,  8,  18,  4,  14,  0,  10]];
  const EDO_SCALE_ROOT_OFFSETS = [[0,  7,  2,  9,  4,  11,  5,  10,  3,  8,  1,  6,  6,  1,  8,  3,  10,  5,  0,  4,  11],  [0,  11,  3,  14,  6,  17,  8,  16,  5,  13,  2,  10,  9,  1,  12,  4,  15,  7,  18,  7,  18],  [0,  18,  5,  23,  10,  28,  13,  26,  8,  21,  3,  16,  15,  2,  20,  7,  25,  12,  30,  11,  29],  [0,  14,  4,  18,  8,  22,  10,  20,  6,  16,  2,  12,  12,  2,  16,  6,  20,  10,  0,  8,  22]];
  const EDO_SCALE_INTERVALS = [[[0,  2,  4,  5,  7,  9,  11],  [0,  2,  4,  7,  9],  [0,  2,  3,  7,  10],  [0,  2,  4,  5,  7,  8,  9,  11],  [0,  2,  3,  5,  7,  8,  10],  [0,  2,  3,  5,  7,  8,  11],  [0,  2,  3,  7,  10]],  [[0,  3,  6,  8,  11,  14,  17],  [0,  3,  6,  11,  14],  [0,  3,  5,  11,  16],  [0,  3,  6,  8,  11,  13,  14,  17],  [0,  3,  5,  8,  11,  13,  16],  [0,  3,  5,  8,  11,  13,  17],  [0,  3,  5,  11,  16]],  [[0,  5,  10,  13,  18,  23,  28],  [0,  5,  10,  18,  23],  [0,  5,  8,  18,  26],  [0,  5,  10,  13,  18,  21,  23,  28],  [0,  5,  8,  13,  18,  21,  26],  [0,  5,  8,  13,  18,  21,  28],  [0,  5,  8,  18,  26]],  [[0,  4,  8,  10,  14,  18,  22],  [0,  4,  8,  14,  18],  [0,  4,  6,  14,  20],  [0,  4,  8,  10,  14,  16,  18,  22],  [0,  4,  6,  10,  14,  16,  20],  [0,  4,  6,  10,  14,  16,  22],  [0,  4,  6,  14,  20]]];
  const EDO_CHORD_SCALE_INTERVALS = [[[0,  2,  4,  7,  9],  [0,  2,  4,  6,  9],  [0,  3,  5,  7,  10],  [0,  2,  4,  7,  10],  [0,  3,  5,  7,  9],  [0,  1,  3,  4,  6,  7,  9,  10],  [0,  2,  4,  6,  8,  10],  [0,  2,  4,  5,  7,  8,  9,  11],  [0,  2,  3,  5,  7,  8,  9,  11],  [0,  2,  3,  4,  6,  7,  9,  11],  [0,  2,  4,  5,  7,  9,  11],  [0,  2,  3,  5,  7,  9,  10],  [0,  2,  4,  6,  7,  9,  11],  [0,  2,  4,  5,  7,  9,  10],  [0,  2,  3,  5,  7,  8,  10],  [0,  2,  5,  7,  9],  [0,  2,  5,  7,  10],  [0,  3,  5,  6,  10],  [0,  1,  3,  5,  6,  8,  10]],  [[0,  3,  6,  11,  14],  [0,  3,  6,  9,  14],  [0,  5,  8,  11,  16],  [0,  3,  6,  11,  16],  [0,  5,  8,  11,  14],  [0,  2,  5,  6,  10,  11,  14,  16],  [0,  3,  6,  9,  12,  15],  [0,  3,  6,  8,  11,  13,  14,  17],  [0,  3,  5,  8,  11,  13,  14,  17],  [0,  3,  5,  6,  10,  11,  15,  17],  [0,  3,  6,  8,  11,  14,  17],  [0,  3,  5,  8,  11,  14,  16],  [0,  3,  6,  9,  11,  14,  17],  [0,  3,  6,  8,  11,  14,  16],  [0,  3,  5,  8,  11,  13,  16],  [0,  3,  8,  11,  14],  [0,  3,  8,  11,  16],  [0,  5,  8,  10,  16],  [0,  2,  5,  8,  10,  13,  16]],  [[0,  5,  10,  18,  23],  [0,  5,  10,  15,  23],  [0,  8,  13,  18,  26],  [0,  5,  10,  18,  26],  [0,  8,  13,  18,  23],  [0,  3,  8,  10,  16,  18,  23,  26],  [0,  5,  10,  15,  20,  25],  [0,  5,  10,  13,  18,  21,  23,  28],  [0,  5,  8,  13,  18,  21,  23,  28],  [0,  5,  8,  10,  16,  18,  24,  28],  [0,  5,  10,  13,  18,  23,  28],  [0,  5,  8,  13,  18,  23,  26],  [0,  5,  10,  15,  18,  23,  28],  [0,  5,  10,  13,  18,  23,  26],  [0,  5,  8,  13,  18,  21,  26],  [0,  5,  13,  18,  23],  [0,  5,  13,  18,  26],  [0,  8,  13,  16,  26],  [0,  3,  8,  13,  16,  21,  26]],  [[0,  4,  8,  14,  18],  [0,  4,  8,  12,  18],  [0,  6,  10,  14,  20],  [0,  4,  8,  14,  20],  [0,  6,  10,  14,  18],  [0,  2,  6,  8,  12,  14,  18,  20],  [0,  4,  8,  12,  16,  20],  [0,  4,  8,  10,  14,  16,  18,  22],  [0,  4,  6,  10,  14,  16,  18,  22],  [0,  4,  6,  8,  12,  14,  18,  22],  [0,  4,  8,  10,  14,  18,  22],  [0,  4,  6,  10,  14,  18,  20],  [0,  4,  8,  12,  14,  18,  22],  [0,  4,  8,  10,  14,  18,  20],  [0,  4,  6,  10,  14,  16,  20],  [0,  4,  10,  14,  18],  [0,  4,  10,  14,  20],  [0,  6,  10,  12,  20],  [0,  2,  6,  10,  12,  16,  20]]];
  // temperament (addr 237) → which division. Firmware 18 put 24-EDO between the two:
  // 10 is 19-EDO, 11 is 24-EDO and 12 is 31-EDO; before it, 11 was 31-EDO.
  const edoIndexOf = (t, fw) => (t === 10 ? 1 : fw >= 18 ? (t === 11 ? 3 : t === 12 ? 2 : 0) : (t === 11 ? 2 : 0));
  const TABLE_TYPE = new Map(Object.keys(CHORD).map(k => [CHORD[k], k]));
  // a chord table, in steps of the live division
  function edoTable(table, s) {
    if (!s.edoIdx) return table;
    const type = TABLE_TYPE.get(table);
    return type ? EDO_CHORD[type][s.edoIdx] : table;
  }
  const edoType = (type, s) => (s.edoIdx ? EDO_CHORD[type][s.edoIdx] : CHORD[type]);
  // midi_out_note(): steps to the nearest semitone, as lroundf does it. In 19 and 31
  // it never lands on a half; in 24 every quarter-tone does, and rounds away from zero.
  const toMidi = (steps, s) => { if (!s.edoIdx) return steps; const v = steps * 12 / s.edo; return Math.sign(v) * Math.round(Math.abs(v)); };
  const N = s => s.edo || 12;             // steps per octave
  // The chromatic harp (address 98): one step a string from C two octaves up, from
  // the start of the harp rank (address 116, firmware 15), which picks the division's
  // first, second or third twelve steps. A division has as many ranks as it takes
  // twelve strings to cover it, so in 12 there is only the one and it is string + 24.
  function chromaticStep(string, s) {
    const n = N(s), ranks = Math.ceil(n / 12);
    const rank = Math.min(ranks, Math.max(1, s.harpRank || 1));
    return 2 * n + 12 * (rank - 1) + string;
  }
  // The pitch class a colored type's signature tone (TYPE_SIG) arrives at over
  // MIDI, above a root voice at rootMidi. In twelve that is rootMidi + sig; in
  // 19 and 31 the root and the tone are rounded separately, so the interval
  // between them is whatever the rounding makes it, which is not always sig.
  function sigPc(button, type, s, sharp, rootMidi) {
    const sig = TYPE_SIG[type];
    if (sig == null) return null;
    if (!s.edoIdx) return (((rootMidi + sig) % 12) + 12) % 12;
    const k = CHORD[type].findIndex(x => ((x % 12) + 12) % 12 === sig);
    const r = rootButton(s, button) + (sharp ? (s.flat ? -1 : 1) * SH(s) : 0);
    const d = toMidi(r + EDO_CHORD[type][s.edoIdx][k], s) - toMidi(r, s);
    return (((rootMidi + d) % 12) + 12) % 12;
  }
  const SH = s => s.sharpStep || 1;       // steps per sharp (a key signature's)
  const MOD = s => s.modStep || SH(s);     // steps the modifier moves a note: a quarter-tone in 24
  // transpose_steps = (transpose_semitones * EDO + 6) / 12, integer division
  const transposeSteps = s => (s.edoIdx ? Math.trunc(((s.transpose | 0) * s.edo + 6) / 12) : (s.transpose | 0));

  // barry-harris substitutes the three triad types for their 6th equivalents
  function resolveTable(type, barry) {
    if (!barry) return type;
    if (type === "major") return "maj_sixth";
    if (type === "minor") return "min_sixth";
    if (type === "dim") return "full_dim";
    return type;
  }

  // get_root_button(key, shift, button)
  // In steps of the live division: a sharp is sharp_step, the octave EDO.
  function rootButton(s, button) {
    const n12 = N(s), sh = SH(s);
    let note = s.edoIdx ? EDO_BASE_NOTES[s.edoIdx][button] : BASE_NOTES[button];
    const n = KEY_SIGNATURES[s.key];
    if (KEY_SHARP_SET.has(s.key)) {
      for (let i = 0; i < n; i++) if (button === SHARP_BTNS[n - 1][i]) note += sh;
    } else if (s.key >= KEY_DBL_SHARP_LO && s.key <= KEY_DBL_SHARP_HI) {
      for (let i = 0; i < 7; i++) if (button === SHARP_BTNS[6][i]) note += sh;
      const d = DBL_SHARP_BTNS[s.key - KEY_DBL_SHARP_LO];
      for (let i = 0; i < d.length; i++) if (button === d[i]) note += sh;
    } else {
      for (let i = 0; i < n && i < 7; i++) {
        if (s.key === KEY_FB && button === 0) continue;   // B double-flat, applied below
        if (button === FLAT_BTNS[Math.min(n, 7) - 1][i]) note -= sh;
      }
      if (s.key === KEY_FB && button === 0) note -= 2 * sh;
    }
    // Double accidentals, and a flat on C, push a note below zero; the device
    // folds it back into the octave (C's integer division truncates toward
    // zero, hence Math.trunc) before the frame shift. C♭ in G♭, C♭ and F♭
    // major is the B above, not the B below: the mirror had it an octave low.
    note = (((note % n12) + n12) % n12) + Math.trunc(note / n12) * n12;
    if (MUSICAL_INDEX[button] < s.shift) note += n12;
    // with no frame shift, C stays the lowest button
    if (s.shift === 0 && button !== 5 && note <= 0) note += n12;   // 5 is the C button
    return note;
  }

  // calculate_note_chord (sharp button assumed released; sharp is handled in
  // matching by also indexing the ±1 shifted set). `slash` = {button} swaps the
  // bass voice for another column's root ("split" / slash chord).
  /* ---- inversion and spacing ----------------------------------------------
   * Ports of the firmware's revoicing. Both work from the chord's distinct
   * pitch classes in ascending order, not from the table's index order: the
   * seventh table lists the seventh before the fifth, so rotating indices would
   * not give an inversion. Without these the lookup only ever holds root
   * position, and any inversion or spacing is matched as some other chord.   */
  function chordTones(table, n) {
    n = n || 12;
    const out = [];
    for (let i = 0; i < 4; i++) {
      const pc = table[i] % n;
      if (out.indexOf(pc) === -1) out.push(pc);
    }
    return out.sort((a, b) => a - b);
  }

  function invertedOffset(table, voice, inversion, n) {
    n = n || 12;
    const t = chordTones(table, n);
    const k = voice + inversion;
    return t[k % t.length] + n * Math.floor(k / t.length);
  }
  // chordTones dedupes and sorts, which is where a voice stops knowing which
  // chord tone it is. Sorting the (offset, degree) pairs together keeps that,
  // so an inverted voice can still be spelled by its function rather than by
  // its pitch class. Indexes identically to invertedOffset above.
  function chordTonePairs(table, degrees, n) {
    n = n || 12;
    const out = [];
    for (let i = 0; i < 4; i++) {
      const pc = table[i] % n;
      if (!out.some(o => o.pc === pc)) out.push({ pc, deg: degrees[i], idx: i });
    }
    return out.sort((a, b) => a.pc - b.pc);
  }
  function invertedDegree(table, degrees, voice, inversion) {
    const t = chordTonePairs(table, degrees, 12);
    return t[(voice + inversion) % t.length].deg;
  }

  // how far each voice moves for a spacing; the numbering counts from the top,
  // and after the inversion step the voices are in pitch order
  function spacingShift(voice, spacing, n) {
    n = n || 12;
    switch (spacing) {
      case 1: return voice === 2 ? -n : 0;                          // drop 2
      case 2: return voice === 1 ? -n : 0;                          // drop 3
      case 3: return (voice === 2 || voice === 0) ? -n : 0;         // drop 2 and 4
      case 4: return voice === 0 ? -n : (voice === 3 ? n : 0);      // spread
      default: return 0;
    }
  }

  // chord_note_floor and _ceiling: one octave and eight, in steps
  const CHORD_NOTE_FLOOR = 1, CHORD_NOTE_CEILING = 8;

  /* The spelled twin of chordVoiceNote below, mirroring its branches. Spacing is
   * not handled here and does not need to be: spacingShift only ever returns
   * ±12 or 0, and an octave changes neither the pitch class nor the degree.
   * Kept honest by __harness__/spelling.js, which checks every voice's label
   * against the pitch chordVoiceNote returns for the same inputs. */
  function chordVoiceSpell(voice, button, type, s, slash, rowOverride, sharpHeld) {
    const level = CHORD_SHUF[rowOverride == null ? s.chordShuf : rowOverride][voice];
    if (slash && (level % 10) === s.slashLevel) {
      return spellRoot(s, slash.button, false);
    }
    const root = spellRoot(s, button, !!sharpHeld);
    const degrees = CHORD_DEGREE[type];
    if (!CHORD[type] || !degrees) return root;
    const table = edoType(type, s);

    const inv = s.inversion | 0, sp = s.spacing | 0;
    const useSorted = (inv > 0 || sp > 0) && voice < 4 && (level % 10) < 4;
    if (useSorted) {
      const k = voice + inv;
      const pairs = chordTonePairs(table, degrees, N(s));
      const pick = pairs[k % pairs.length];
      return chordToneSpell(root, type, pick.idx, pick.pc, s);
    }
    const idx = level % 10;
    return chordToneSpell(root, type, idx, table[idx], s);
  }

  // calculate_note_chord, in steps, then out to MIDI as the device sends it.
  // sharpSteps is the modifier's ±sharp_step: the device adds it before the
  // spacing rails and before rounding, so it cannot be added to the MIDI after.
  function chordVoiceNote(voice, button, table, s, slash, rowOverride, sharpSteps) {
    const level = CHORD_SHUF[rowOverride == null ? s.chordShuf : rowOverride][voice];
    const n = N(s), sh = sharpSteps || 0;

    // transpose enters the chord MIDI only at a chord press (firmware adds it at NoteOn send-time
    // via midi_base_note_transposed; a held chord's notes are already sent and are NOT resent when
    // addr 30 changes). So the grid matches against the PRESS-TIME transpose, s.chordTranspose,
    // frozen in rebuild while a chord is held. Falls back to the live s.transpose when unset.
    // It is added in semitones, after the rounding, exactly as the device does.
    const transpose = s.chordTranspose == null ? s.transpose : s.chordTranspose;
    const out = steps => MIDI_BASE + transpose + toMidi(steps, s);
    if (slash && (level % 10) === s.slashLevel) {
      return out(n * Math.floor(level / 10) + rootButton(s, slash.button) + sh);
    }

    const t = edoTable(table, s);
    const inv = s.inversion | 0, sp = s.spacing | 0;
    const useSorted = (inv > 0 || sp > 0) && voice < 4 && (level % 10) < 4;
    const offset = useSorted ? invertedOffset(t, voice, inv, n) : t[level % 10];
    let note = n * Math.floor(level / 10) + rootButton(s, button) + sh + offset;

    if (sp > 0 && voice < 4 && (level % 10) < 4) {
      const shift = spacingShift(voice, sp, n);
      if (shift) {
        const moved = note + shift;
        // a move outside the usable range is not made, and a drop may not land
        // under a slash bass unless it is another octave of the same note
        let allowed = moved >= CHORD_NOTE_FLOOR * n && moved <= CHORD_NOTE_CEILING * n;
        if (allowed && slash && shift < 0) {
          const bass = n * Math.floor(level / 10) + rootButton(s, slash.button) + sh;
          if (moved < bass && (((moved - bass) % n) + n) % n !== 0) allowed = false;
        }
        if (allowed) note = moved;
      }
    }
    return out(note);
  }

  // The ONE chord-note generator every chord matcher stands on (grid lookup, rhythm identify, harp
  // voice list). Returns the `count` voice notes a (button, table) chord emits, chordVoiceNote per
  // voice, plus the whole-set shifts: `off` (the ±1 the grid's lookup bakes in for the sharp button,
  // or an inferred transpose Δ) and `sharp` (the live sharp/flat button). `row` overrides the chord
  // voicing (addr 120, for the pot-driven voicing search), `slash` swaps the bass to another column.
  function voiceSet(button, table, s, opts) {
    opts = opts || {};
    const count = opts.count == null ? 7 : opts.count;
    const sharpSteps = opts.sharp ? (s.flat ? -1 : 1) * MOD(s) : 0;
    const off = opts.off || 0;   // a MIDI-side shift (the lookup's ±1, an inferred transpose)
    const out = [];
    for (let v = 0; v < count; v++) out.push(chordVoiceNote(v, button, table, s, opts.slash || null, opts.row, sharpSteps) + off);
    return out;
  }

  /* ---- scalar harp modes --------------------------------------------------
   * A port of the firmware's scale tables. Modes 1-7 run a fixed scale from the
   * key, 8 and 9 pick a scale to suit the held chord, 10 and 11 run the player's
   * own scale rooted on the key or on the chord. Mode 0 is the original
   * chord-following behaviour, handled below.                                 */
  const SCALE_ROOT_OFFSETS = [
    0, 7, 2, 9, 4, 11,       // C, G, D, A, E, B
    5, 10, 3, 8, 1, 6,       // F, Bb, Eb, Ab, Db, Gb
    6, 1, 8, 3, 10, 5, 0,    // F#, C#, G#, D#, A#, E#, B#
    4, 11,                   // Fb, Cb
  ];
  const SCALE_INTERVALS = [
    [0, 2, 4, 5, 7, 9, 11],   // 1 major
    [0, 2, 4, 7, 9],          // 2 major pentatonic
    [0, 2, 3, 7, 10],         // 3 minor pentatonic
    [0, 2, 4, 5, 7, 8, 9, 11],// 4 diminished 6th
    [0, 2, 3, 5, 7, 8, 10],   // 5 relative natural minor
    [0, 2, 3, 5, 7, 8, 11],   // 6 relative harmonic minor
    [0, 2, 3, 7, 10],         // 7 relative minor pentatonic
  ];
  const CHORD_SCALE_INTERVALS = [
    [0, 2, 4, 7, 9],           //  0 major pentatonic
    [0, 2, 4, 6, 9],           //  1 lydian pentatonic
    [0, 3, 5, 7, 10],          //  2 minor pentatonic
    [0, 2, 4, 7, 10],          //  3 mixolydian pentatonic
    [0, 3, 5, 7, 9],           //  4 dorian pentatonic
    [0, 1, 3, 4, 6, 7, 9, 10], //  5 octatonic
    [0, 2, 4, 6, 8, 10],       //  6 whole tone
    [0, 2, 4, 5, 7, 8, 9, 11], //  7 diminished 6th
    [0, 2, 3, 5, 7, 8, 9, 11], //  8 diminished 6th minor
    [0, 2, 3, 4, 6, 7, 9, 11], //  9 offset diminished 6th
    [0, 2, 4, 5, 7, 9, 11],    // 10 ionian
    [0, 2, 3, 5, 7, 9, 10],    // 11 dorian
    [0, 2, 4, 6, 7, 9, 11],    // 12 lydian
    [0, 2, 4, 5, 7, 9, 10],    // 13 mixolydian
    [0, 2, 3, 5, 7, 8, 10],    // 14 aeolian
    // for the alternate layout's chords; the suspended ones leave the third out
    [0, 2, 5, 7, 9],           // 15 suspended pentatonic (1 2 4 5 6)
    [0, 2, 5, 7, 10],          // 16 suspended b7 pentatonic (1 2 4 5 b7)
    [0, 3, 5, 6, 10],          // 17 half-diminished pentatonic
    [0, 1, 3, 5, 6, 8, 10],    // 18 locrian
  ];
  // chord type → index into CHORD_SCALE_INTERVALS, pentatonic first then full
  const CHORD_SCALE_INDEX = {
    major: [0, 10], maj_seventh: [1, 12], minor: [2, 14], seventh: [3, 13],
    min_seventh: [4, 11], dim: [5, 5], aug: [6, 6], maj_sixth: [7, 7],
    min_sixth: [8, 8], full_dim: [9, 9],
    // a ninth chord takes the scale of the seventh it is built on; suspended
    // chords withhold their third, so the harp does too
    major_ninth: [1, 12], minor_ninth: [2, 11], added_ninth: [0, 10],
    six_nine: [0, 12], half_dim: [17, 18],
    sus_fourth: [15, 13], sus_second: [15, 10], seventh_sus: [16, 13],
    // the ratio-built chords, each on its twelve-tone counterpart's scale, then
    // retuned to its own tones (chordScale below). The neutral chords take the
    // major rows and their neutral tones take the third's and seventh's seats;
    // the subminor seventh takes the minor pentatonic, which has a seventh to
    // retune where m7's dorian one voices a sixth
    neutral: [0, 10], harmonic_7th: [3, 13], subminor: [2, 14], supermajor: [0, 10],
    subminor_seventh: [2, 11], utonal_tetrad: [17, 18], harmonic_ninth: [3, 13],
    neutral_seventh: [0, 10], otonal_hexad: [3, 13],
    // the just augmented keeps aug's whole tone rows, whose steps its thirds
    // already sit on; the supermajor seventh takes maj7's lydian rows
    just_augmented: [6, 6], supermajor_seventh: [1, 12],
  };
  // the letter degree each CHORD_SCALE_INTERVALS entry names (the firmware's
  // chord_scale_degrees); null where a row names a degree twice or not at all
  const CHORD_SCALE_DEGREES = [
    [0, 1, 2, 4, 5], [0, 1, 2, 3, 5], [0, 2, 3, 4, 6], [0, 1, 2, 4, 6], [0, 2, 3, 4, 5],
    null, null, null, null, null,
    [0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4, 5, 6], [0, 1, 2, 3, 4, 5, 6],
    [0, 1, 3, 4, 5], [0, 1, 3, 4, 6], [0, 2, 3, 4, 6], [0, 1, 2, 3, 4, 5, 6],
  ];
  // substitute_chord_tones: each of the chord's four voices takes the seat of
  // the scale entry naming its degree (its third the third, its seventh the
  // seventh); a tone with no such seat takes the nearest entry, the upper on a
  // tie. A voice repeating a pitch class already placed is skipped. Only the
  // ratio-built chords go through it on the device, so only they do here.
  const RETUNED_TYPES = new Set(["neutral", "harmonic_7th", "subminor", "supermajor",
    "subminor_seventh", "utonal_tetrad", "harmonic_ninth", "neutral_seventh", "otonal_hexad",
    "just_augmented", "supermajor_seventh"]);
  function chordScale(type, pentatonic, s) {
    const e = (s && s.edoIdx) || 0, n = EDO_STEPS[e];
    const pair = CHORD_SCALE_INDEX[type] || CHORD_SCALE_INDEX.major;
    const index = pair[pentatonic ? 0 : 1];
    const base = e ? EDO_CHORD_SCALE_INTERVALS[e][index] : CHORD_SCALE_INTERVALS[index];
    if (!RETUNED_TYPES.has(type) || !CHORD[type]) return base;
    const scale = base.slice(), seats = CHORD_SCALE_DEGREES[index];
    const table = e ? EDO_CHORD[type][e] : CHORD[type], degrees = CHORD_DEGREE[type];
    const placed = new Set();
    for (let v = 0; v < 4; v++) {
      const t = ((table[v] % n) + n) % n;
      if (placed.has(t)) continue;
      placed.add(t);
      let seat = seats ? seats.indexOf(degrees[v] % 7) : -1;
      if (seat < 0) {
        let bestDist = Infinity;
        scale.forEach((iv, j) => {
          const d = Math.abs(iv - t);
          if (d < bestDist || (d === bestDist && iv > t)) { bestDist = d; seat = j; }
        });
      }
      scale[seat] = t;
    }
    return scale;
  }
  const CUSTOM_SCALE_MAX_OCTAVE = 3;

  // the twelve-bit mask expanded to an ascending interval list, as
  // rebuild_custom_scale does on the device
  function customScaleIntervals(mask) {
    const out = [];
    for (let i = 0; i < 12; i++) if (mask & (1 << i)) out.push(i);
    return out.length ? out : [0];
  }

  // the tables for the live division
  const scaleIntervalsFor = s => (s.edoIdx ? EDO_SCALE_INTERVALS[s.edoIdx] : SCALE_INTERVALS);
  const scaleRootOffset = (s, key) => (s.edoIdx ? EDO_SCALE_ROOT_OFFSETS[s.edoIdx] : SCALE_ROOT_OFFSETS)[key] || 0;
  // minor_third_steps(): the relative minor sits a minor third down
  const minorThirdSteps = s => [3, 5, 8][s.edoIdx || 0];

  // All three in steps. The player's scale is a twelve-bit mask and stays
  // twelve intervals in every division, added as steps: the firmware leaves it
  // that way on purpose rather than reinterpreting it.
  function staticScaleNote(string, mode, key, s) {
    const n = N(s);
    const scale = scaleIntervalsFor(s)[mode - 1];
    const octave = Math.floor(string / scale.length);
    let root = scaleRootOffset(s, key);
    if (mode >= 5 && mode <= 7) root = (root + n - minorThirdSteps(s)) % n;   // the relative minor
    return root + scale[string % scale.length] + octave * n + n;
  }

  function customScaleNote(string, rootNote, sharpOffset, mask, s) {
    const scale = customScaleIntervals(mask);
    let octave = Math.floor(string / scale.length);
    if (octave > CUSTOM_SCALE_MAX_OCTAVE) octave = CUSTOM_SCALE_MAX_OCTAVE;
    return rootNote + sharpOffset + scale[string % scale.length] + octave * N(s);
  }

  function chordSpecificNote(string, rootNote, sharpOffset, type, pentatonic, s) {
    const scale = chordScale(type, pentatonic, s);
    const octave = Math.floor(string / scale.length);
    return rootNote + sharpOffset + scale[string % scale.length] + octave * N(s);
  }

  // calculate_note_harp for a string, given the currently held chord (incl. slash + sharp)
  /* The spelled twin of harpStringNote below. It mirrors that function's branches
   * exactly, returning the LETTER each string names rather than its pitch. The
   * two are kept honest by __harness__/spelling.js, which asserts every string of
   * every mode spells the pitch harpStringNote returns — the one thing that would
   * catch these two drifting apart. */
  function harpStringSpell(string, held, s, rowOverride) {
    const n = N(s);
    const above = (fromStep, step) => (((step - fromStep) % n) + n) % n;

    if (s.chromatic) {
      // the chromatic step, moved by the transpose the audio hears
      const tonic = spellTonic(s, false);
      const iv = above(spelledStep(tonic, s), chromaticStep(string, s) + transposeSteps(s));
      return spellInterval(tonic, chromaticDegree(iv, s), iv, s);
    }

    const mode = s.harpMode | 0;
    if (mode >= 1 && mode <= 7) {
      // a named scale, but rooted on the key rather than a chord, so no chord to
      // seed the degrees from. None of these seven contains a tritone, so this
      // comes out the same as the old fixed rule did — it just goes through one
      // implementation now rather than two.
      const scale = scaleIntervalsFor(s)[mode - 1];
      const tonic = spellTonic(s, mode >= 5 && mode <= 7);
      const idx = string % scale.length;
      return spellInterval(tonic, scaleDegrees(scale, null, s)[idx], scale[idx], s);
    }
    if (mode === 10) {
      const scale = customScaleIntervals(s.customScale);
      const tonic = spellTonic(s, false);
      const iv = scale[string % scale.length];
      return spellInterval(tonic, chromaticDegree(iv, s), iv, s);
    }
    if (mode === 11 || mode === 8 || mode === 9) {
      // rooted on the chord, and on the slash bass when one is held
      const root = spellRoot(s, held.slash ? held.slash.button : held.button, !!held.sharp);
      const custom = mode === 11;
      const scale = custom ? customScaleIntervals(s.customScale)
        : chordScale(held.type, mode === 9, s);
      const idx = string % scale.length;
      const iv = scale[idx];
      // the player's own mask keeps its own labels; a named scale takes its
      // degrees from the chord it belongs to
      const deg = custom ? chromaticDegree(iv, s) : scaleDegrees(scale, held.type, s)[idx];
      // over a just chord, a scale note that IS one of its tones (the retuning
      // put them there) spells as that tone, in whichever convention
      if (!custom && RATIO[held.type] && (s.spelling || "degree") !== "degree") {
        const t = edoType(held.type, s), n = N(s);
        for (let v = 0; v < 4; v++) if (((t[v] % n) + n) % n === iv) return chordToneSpell(root, held.type, v, iv, s);
      }
      return spellInterval(root, deg, iv, s);
    }

    // mode 0: the harp plays the chord's own tones, so they take the chord's degrees
    const level = HARP_SHUF[rowOverride == null ? s.harpShuf : rowOverride][string];
    if (held.slash && (level % 10) === s.slashLevel) {
      return spellRoot(s, held.slash.button, !!held.sharp);
    }
    const root = spellRoot(s, held.button, !!held.sharp);
    const idx = level % 10;
    const degrees = CHORD_DEGREE[held.type];
    if (!CHORD[held.type] || !degrees) return root;
    return chordToneSpell(root, held.type, idx, edoType(held.type, s)[idx], s);
  }

  function harpStringNote(string, held, s, rowOverride) {
    // every branch works in steps; the device adds the transpose in semitones
    // after rounding, and so does this
    const out = steps => MIDI_BASE + s.transpose + toMidi(steps, s);
    if (s.chromatic) return out(chromaticStep(string, s));

    // the scalar modes, in the same order the firmware tests them
    const mode = s.harpMode | 0;
    const n = N(s);
    const sharpOff = held.sharp ? (s.flat ? -1 : 1) * MOD(s) : 0;
    if (mode >= 1 && mode <= 7) return out(staticScaleNote(string, mode, s.key, s));
    if (mode === 10) {
      return out(customScaleNote(string, scaleRootOffset(s, s.key) + n, 0, s.customScale, s));
    }
    if (mode === 11 || mode === 8 || mode === 9) {
      // these root on the chord, and on the slash bass when one is held
      const rootNote = rootButton(s, held.slash ? held.slash.button : held.button);
      if (mode === 11) return out(customScaleNote(string, rootNote, sharpOff, s.customScale, s));
      return out(chordSpecificNote(string, rootNote, sharpOff, held.type, mode === 9, s));
    }

    const level = HARP_SHUF[rowOverride == null ? s.harpShuf : rowOverride][string];
    if (held.slash && (level % 10) === s.slashLevel) {
      return out(n * Math.floor(level / 10) + rootButton(s, held.slash.button) + sharpOff);
    }

    // held.type is already a RESOLVED chord table (barry baked in when held was set, like the
    // firmware's current_chord at press time). Index CHORD directly, don't re-apply barry.
    const table = edoType(held.type, s);
    return out(n * Math.floor(level / 10) + rootButton(s, held.button) + table[level % 10] + sharpOff);
  }

  // Note spelling follows the KEY SIGNATURE and nothing else.
  //
  // The sharp/flat modifier (addr 31) says which way the button moves a chord
  // while it is HELD. It is not a spelling preference, so it must not respell
  // the roots the key signature produced: in A major the G button is G#
  // whether the modifier is set to sharp or to flat.
  //
  // The modifier's own alteration is shown separately, as the accidental
  // appended to the root name in chordLabel (G becomes G# or G♭), which is
  // where it belongs.
  const flatKey = key => (key >= 6 && key <= 11) || key >= KEY_FB;
  const noteNames = s => (flatKey(s.key) ? NOTE_FLAT : NOTE_SHARP);

  function pitchName(midi, s) {
    const pc = ((midi % 12) + 12) % 12;
    return noteNames(s)[pc];
  }

  // multiset key (keeps duplicates) so a doubled bass voice is distinguishable:
  // e.g. C/E sends {64,64,67,72} vs C/G's {64,67,67,72}; deduping would merge them.
  const noteKey = arr => arr.slice().sort((a, b) => a - b).join(",");

  // multiset → Map(note→count): the shared currency of every overlap / coverage / containment score.
  const countsOf = arr => { const m = new Map(); for (const n of arr) m.set(n, (m.get(n) || 0) + 1); return m; };

  // two chords are the same highlight when button + type + sharp + slash bass all match
  const slashBtn = c => (c.slash ? c.slash.button : null);
  const sameChord = (a, b) => a.button === b.button && a.type === b.type && a.sharp === b.sharp && slashBtn(a) === slashBtn(b);

  // build a lookup from emitted note-set → candidate button highlight(s). Covers
  // all 7 columns × 7 chord types × {plain, every slash column} × {sharp off/on}.
  // A key can map to MORE THAN ONE candidate when two presses are enharmonically
  // identical over MIDI (E#+sharp ≡ F, B#+sharp ≡ C, or a slash that lands on a
  // plain chord). matchChord then disambiguates by musical context.
  function buildChordLookup(s) {
    const map = new Map();

    // a pot can silently drive the chord voicing (addr 120), octave-shifting the emitted chord
    // notes; the dump lies, so register each chord at every reachable voicing (else just the stored
    // one, identical to before for the common no-pot case). Mirrors the harp's row search.
    const chordRows = shuffleRows(s.potTargets, 120, s.chordShuf, CHORD_SHUF.length);
    // Same reasoning for inversion (addr 37) and spacing (addr 38): a knob moves
    // them without telling the host, so the dump reads 0 while the device is
    // playing a revoiced chord. Register every reachable voicing when a knob is
    // assigned, and just the stored one otherwise.
    const invOpts = shuffleRows(s.potTargets, 37, s.inversion, 4);
    const spOpts = shuffleRows(s.potTargets, 38, s.spacing, 5);
    const layoutOpts = shuffleRows(s.potTargets, 39, s.altLayout, 2);
    // plain (no slash) FIRST so a plain chord is the default reading of a collision
    const slashOpts = [null];
    for (let b = 0; b < 7; b++) slashOpts.push({ button: buttonOfCol(b) });
    slashOpts.forEach(slash => {
      for (let col = 0; col < 7; col++) {
        const button = buttonOfCol(col);
        if (slash && slash.button === button) continue;    // slash is a different column
        COMBOS.forEach(combo => {
          // the alternate layout names its own tables, and the firmware applies no
          // Barry substitution there; building from the standard types would leave
          // every emitted chord unmatched and nothing lit
          const types = layoutOpts.map(L => L
            ? altSlotType(ALT_SLOT_BY_ROWS[combo.rows.join(",")] || 0, s)
            : resolveTable(combo.type, s.barry));
          const table = CHORD[types[0]];
          // the modifier moves the root a sharp_step before anything is rounded,
          // so it goes in as sharp and not as a ±1 on the MIDI
          [false, true].forEach(sharp => {
            // one note-set per voicing → the SAME (voicing-agnostic) candidate; sameChord dedups
            chordRows.forEach(vrow => {
             invOpts.forEach(iv => {
              spOpts.forEach(sp => {
              const vs = (iv === s.inversion && sp === s.spacing) ? s : Object.assign({}, s, { inversion: iv, spacing: sp });
              types.forEach(ty => {
                const tbl = CHORD[ty] || table;
                // the candidate has to carry the type whose table produced these notes.
                // Building it once from types[0] labelled every alternate-layout note
                // set with its standard-layout counterpart, so a 7sus4 read as a 7.
                const cand = { button, type: ty, sharp, slash: slash || null };
                const notes = voiceSet(button, tbl, vs, { count: 4, slash, row: vrow, sharp });
                const k = noteKey(notes);
                if (!map.has(k)) map.set(k, [cand]);
                else { const arr = map.get(k); if (!arr.some(x => sameChord(x, cand))) arr.push(cand); }
              });
              });
             });
            });
          });
        });
      }
    });
    return map;
  }

  // flatten the lookup into a list of {counts:Map(note→mult), cands} for overlap matching
  function listFromLookup(map) {
    const list = [];
    map.forEach((cands, key) => {
      const counts = countsOf(key.split(",").map(Number));
      list.push({ counts, cands });
    });
    return list;
  }

  // precomputed base note-sets for the rhythm identifier, one per (button × CHORD type × reachable
  // voicing), built with the chord lookup (same inputs: key/shift/transpose/voicing/potTargets). The
  // rhythm scans these every burst instead of regenerating 70+ sets each time, mirroring how the grid
  // precomputes buildChordLookup. identifyChord only shifts by Δ + the slash bass on top.
  // The chord types the rhythm identifier may name. It used to scan every table
  // in CHORD, which was harmless while the alternate-only types were small: a
  // suspended triad or a ninth with its fifth dropped covers no more than the
  // standard chords do. The just chords are not small. The harmonic ninth sounds
  // seven distinct tones in twelve, so it explained arpeggios of chords the
  // player never pressed and outscored them. Only what the buttons can reach is a
  // candidate now: the standard family always (as before, Barry's sixths and full
  // diminished included), and the alternate slots' types when the alternate
  // layout is on or something can switch it on. A knob or the double tap aimed at
  // a slot address means any slot could hold anything, so then the whole
  // catalogue is in.
  const STANDARD_FAMILY = ["major", "minor", "seventh", "maj_seventh", "min_seventh", "dim", "aug",
    "maj_sixth", "min_sixth", "full_dim"];
  function rhythmTypes(s) {
    const types = STANDARD_FAMILY.slice();
    const add = t => { if (CHORD[t] && types.indexOf(t) === -1) types.push(t); };
    if (shuffleRows(s.potTargets, 39, s.altLayout, 2).indexOf(1) !== -1) {
      let anySlotDriven = false;
      for (let a = 202; a <= 208; a++) if (s.potTargets.has(a)) anySlotDriven = true;
      if (anySlotDriven) ALT_CATALOGUE.forEach(add);
      else for (let slot = 0; slot < 7; slot++) add(altSlotType(slot, s));
    }
    return types;
  }
  function buildRhythmBases(s) {
    const rows = shuffleRows(s.potTargets, 120, s.chordShuf, CHORD_SHUF.length);
    const out = [];
    // both natural AND sharp voicings, mirroring buildChordLookup: the sharp button raises every
    // chord voice a semitone, so an F#-chord arpeggio (F+sharp) is only reachable as a sharp base.
    // Natural FIRST so it stays the default reading of an enharmonic collision (C ≡ B#+sharp).
    const types = rhythmTypes(s);
    for (let b = 0; b < 7; b++) for (const type of types) {
      const press = pressOf(type, s.barry);
      for (const row of rows) for (const sharp of [false, true]) {
        out.push({ b, type, press, row, sharp, notes: voiceSet(b, CHORD[type], s, { row, sharp }) });
      }
    }
    return out;
  }
  const LOOKBACK = 130; // ms a released note can still be borrowed to complete a strummed/retriggered chord
  const HELD_TTL = 8000; // ms a note may stay "held" with no re-trigger before we assume its note-off was missed
  const fadeMs = v => Math.max(120, Math.min(4000, v == null ? 1000 : v));   // light-out tail (envelope release)

  /* ---- view + highlight controller --------------------------------------- */
  function create(opts) {
    opts = opts || {};
    const getPatch = opts.getPatch || (() => ({}));
    const getHue = opts.getHue || (() => 210);
    // called after a relabel, so a consumer holding spellings (the staff) can
    // re-place its notes once the engine has worked out what is being played
    const onLabels = opts.onLabels || (() => {});

    /* How each sounding note was spelled, keyed "role:midi". The staff receives
     * raw MIDI from the note stream and has no idea what chord produced it, so
     * it cannot spell correctly on its own — a pitch class cannot tell E# from F.
     * This is filled in as the labels are built and read back through
     * spellSounding, which keeps one speller for the whole app rather than two
     * implementations drifting apart. */
    const spellMap = new Map();

    let spelling = "degree";         // the microtonal spelling convention (see chordToneSpell)
    let s = readSettings(getPatch());
    s.spelling = spelling;

    // the grid lookup, its flat matching list, and the rhythm base table are all derived from `s` and
    // ALWAYS rebuilt together (one helper, three call sites: init, rebuild, chordNoteOn transpose-adopt)
    // so the rhythm bases can never drift from the chord lookup they share inputs with.
    let chordLookup, lookupList, pcList, rhythmBases;
    let chordVoiceCount = 4;   // notes in a chord voicing (the commonest size in the lookup): see VOICE_WAIT
    const rebuildLookups = () => {
      chordLookup = buildChordLookup(s); lookupList = listFromLookup(chordLookup); rhythmBases = buildRhythmBases(s);
      pcList = voiceLeadingPossible(s) ? pcListFromLookup(chordLookup) : null;
      const sizes = new Map();
      lookupList.forEach(e => { let n = 0; e.counts.forEach(c => { n += c; }); sizes.set(n, (sizes.get(n) || 0) + 1); });
      chordVoiceCount = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] || 4;
    };
    rebuildLookups();
    let held = { button: 0, type: "major", sharp: false, slash: null }; // resting harp context = B major (matches firmware fundamental=0)
    // the harp's OWN context when it diverges from `held` (the chord-port truth). Firmware race:
    // two near-simultaneous chord buttons can queue the chord voices from the previous loop's
    // current_chord while update_harp_notes() reads the live pointer; the port plays F, the harp
    // plays Fmaj7, until the next chord trigger (§10.8). null = in sync (the harp follows `held`).
    let harpHeld = null;
    let harpHeldT = 0;        // when the current desync episode started (gates the badge's min play time)
    const harpCtx = () => harpHeld || held;
    const harpHeldEq = c => c.button === held.button && c.type === held.type
      && (c.slash ? c.slash.button : null) === (held.slash ? held.slash.button : null)
      && !held.sharp;   // settle candidates are always natural; a sharp held never equals them
    let lastCol = null;       // column of the last matched chord (disambiguates E#/F, B#/C)
    let lastSharp = false;    // was the last matched chord a sharp chord? (gates E#/B#)
    let lastOnNote = null;    // most recent chord note-on (identifies the chord being played)
    // this chord began from SILENCE (nothing held, nothing in the lookback pool) → it's a fresh
    // press, not a sharp added to a live chord. A fresh enharmonic collision (E#≡F, B#≡C) must
    // read as the NATURAL, never inherit the previous chord's sharp/column context. Cleared once a
    // chord commits; a sharp ADDED to a still-live chord (F→F#, E→E#) never goes cold, so it keeps it.
    let freshChord = true;
    // when the last chord went silent. The sharp button held across chords carries the sharp
    // reading over a short gap between them, but a sharp read once must not license every
    // enharmonic for the rest of the session: F pressed from silence a minute later is F.
    let silentSince = 0;
    const SHARP_CARRY = 1000;   // ms of silence the sharp reading survives
    // decided once, when a chord starts from silence, so a reading cannot change between a note
    // and the COMPLEX_HOLD re-check of it just because the clock moved on
    let sharpCarryThisPress = false;

    // optional observers (the trigger system), fired at every `held` adoption
    // and on harp lights. Callback-only and silent: the golden harness creates
    // the mirror WITHOUT them, so registering nothing must change nothing.
    const onChordCb = opts.onChord || null;   // ({col,button,type,rawType,sharp,strength,slashCol} | null on release)
    const onPluckCb = opts.onPluck || null;   // (stringIndices: number[])
    const emitChord = strength => {
      if (!onChordCb) return;
      onChordCb({
        col: colOf(held.button), button: held.button,
        type: BARRY_BASE[held.type] || held.type,   // normalized: a barry 6th matches its row-combo type
        rawType: held.type, sharp: !!held.sharp, strength,
        slashCol: held.slash ? colOf(held.slash.button) : null,   // split-chord bass column (triggers match it)
      });
    };
    const emitChordOff = () => { if (onChordCb) onChordCb(null); };
    const emitPluck = strings => { if (onPluckCb && strings.length) onPluckCb(strings.slice()); };

    // a chord is identified from the notes currently HELD, completed if needed by the most
    // recently DROPPED notes (the device strums/retriggers, so voices toggle). Every held
    // note must belong to the chord; dropped notes only fill missing voices, fewest first
    // ("least greedy") so an old straggler is never used unless nothing else completes it.
    const heldNotes = new Map();     // note → currently-held count
    const dropped = new Map();       // note → {timer} recently released, available to complete a chord
    const heldWatch = new Map();     // note → watchdog timer; force-releases a note whose note-off was missed
    let curChord = null;             // currently shown chord candidate
    let curCounts = null;            // its note multiset (Map note→count)
    let onsSinceCounts = 0;          // chord note-ons since curCounts was taken (see the thinning guard)
    let ledNotes = null;             // the held notes of a voice-led match, low to high, else null
    // MPE (addr 110): every voice on its own member channel, with a bend sent
    // before its note-on that carries what the rounding to a semitone threw
    // away. chordVoices maps a chord channel to the note it last started and
    // its exact pitch in semitones; chordBend is each channel's latest bend.
    const chordVoices = new Map();   // channel -> { note, exact }
    const chordBend = new Map();     // channel -> semitones
    const MPE_BEND_RANGE = 48;       // MPE_BEND_RANGE_SEMITONES, declared by RPN 0
    const EXACT_TOL = 0.12;          // semitones: well inside 31's 0.39-semitone step
    // a slash/combo (multi-button) chord must persist briefly before it shows, so a transient
    // two-column overlap during a fast change can't flash a phantom (e.g. C→F → Dm7/G).
    let pendingCand = null;
    let pendingTimer = null;
    const COMPLEX_HOLD = 45;
    const ONSET_HOLD = 15;
    // From silence the firmware sends a chord's first three voices together and the fourth 8-17 ms
    // later. With voice leading the fourth can change the chord: a rootless Am7 came C5 E5 G5, then
    // A5, and C lit for the moment between. A reading made before all the voices are in waits for
    // the last one, VOICE_WAIT at most.
    const VOICE_WAIT = 20;
    let pendingShort = false;   // the pending hold is an ONSET_HOLD one   // longer than the gaps inside a chord's onset burst (≤ 6 ms seen)
    // the first chord read since silence, shown or not. The firmware keeps a press on its line
    // (current_line): changing type moves the voices, never the column. So until a chord is
    // shown, this is where the press is, for the column hold in paintChord and for the voice-led
    // reading in matchChord. Cleared when everything has gone silent.
    let anchor = null;
    // when the current press began: a chord note arriving with none held. The buttons of one press
    // land within a few tens of ms, and that is when the halfway chords come; after PRESS_SETTLE a
    // change of column is a change of column and shows at once (a fast rhythm before lock, legato).
    let pressStart = 0;
    const PRESS_SETTLE = 120;
    // a hold that begins while the press settles ends inside it too, so its own re-read is judged
    // by the same press: a staggered C press whose C+ waited past 120 ms was re-read as E+, the
    // column nearest the chord before
    let settleEnd = 0;
    const isSettling = () => Date.now() < settleEnd;
    // true from a press's first note until its first note-off. From silence the firmware sends the
    // first chord as a burst of note-ons; the retunes that follow are off/on pairs. A reading taken
    // partway through the burst is only its first few notes (D7 arriving as F#4 A4 C5 D5 reads
    // F#° after three), so while the burst lasts a fuller reading replaces the anchor.
    let onsetOpen = false;
    const harpLit = new Map();       // harp note → [string indices currently lit]
    const activeHarp = new Map();    // harp note → active note-on count (= physical strings sounding it)
    // the displayed harp shuffling row. Normally s.harpShuf (from the dump), but a preset
    // can map a potentiometer to addr 40; the firmware applies the pot value to the live
    // shuffling yet deliberately does NOT report it over sysex ("applied but not saved", §6.2),
    // so the dump can lie. We infer the true row from the notes the device emits.
    let effHarpShuf = s.harpShuf;

    // the chromatic state the HARP renders with. Firmware 16 recomputes current_harp_notes
    // when chromatic mode (98) changes, as it does for the row (40) and octave (99); before
    // it, a lone 98 toggle waited for the next chord press (§10.7). effChromatic follows
    // s.chromatic at once on 16 and lags it until a chord before that, matching the device.
    // (s.chromatic is overwritten with this in rebuild.)
    let effChromatic = s.chromatic;

    // the transpose the CHORD GRID matches against. The firmware adds transpose at NoteOn
    // send-time (midi_base_note_transposed); a held chord's notes are already sent and are NOT
    // resent when addr 30 changes, so a held chord stays at its PRESS-TIME transpose until the
    // next chord press recomputes it (§10.3). effChordTranspose freezes that value while held.
    // (The harp is different. Each string IS resent live, so the harp keeps the live s.transpose.)
    let effChordTranspose = s.transpose;
    const recentHarp = [];           // recent harp notes, for chord/row inference context
    let lastHarpPos = null;          // last lit string (finger position) for duplicate-note choice
    let lastHarpT = 0, harpDir = 0;  // when it moved + travel direction (±1): strum momentum
    let lastLoggedChord = null;      // debug: last logged detection (to log only on change)
    let previewSel = null;           // offline click-preview: {rootCol, rows:Set, slashCol} or null
    let connectedState = false;      // mirrors setConnected, gates offline-only behaviours (click readout)

    /* DOM ---------------------------------------------------------------- */
    const root = document.createElement("div");
    root.className = "devicemap-root";

    const caption = document.createElement("p");
    caption.className = "dm-caption";
    root.appendChild(caption);

    const board = document.createElement("div");
    board.className = "dm-board";
    root.appendChild(board);

    // left column: KEY readout (top) → sharp button → chord grid (bottom). The readout is always
    // shown (current chord large in bank-hue, previous chord faded to its left), so pressing keys
    // never reflows the grid; the grid is pinned to the bottom of the panel and the sharp sits on it.
    const left = document.createElement("div");
    left.className = "dm-left";

    // readout block: history + big current chord, the chord's sounding voices
    // beneath it, and a key/transpose context line (shown when non-default)
    const roWrap = document.createElement("div");
    roWrap.className = "dm-ro-wrap";

    // 1fr | auto | 1fr grid: the current chord stays EXACTLY centred no matter
    // how wide its text is; history trails leftward into the free space
    const readout = document.createElement("div");
    readout.className = "dm-key-readout";
    const roHist = document.createElement("div"); roHist.className = "dm-ro-hist";
    const roPrev3 = document.createElement("span"); roPrev3.className = "dm-ro dm-ro-prev3"; roPrev3.style.display = "none";
    const roPrev2 = document.createElement("span"); roPrev2.className = "dm-ro dm-ro-prev2"; roPrev2.style.display = "none";
    const roPrev = document.createElement("span"); roPrev.className = "dm-ro dm-ro-prev"; roPrev.style.display = "none";
    roHist.appendChild(roPrev3); roHist.appendChild(roPrev2); roHist.appendChild(roPrev);
    const roCurEl = document.createElement("span"); roCurEl.className = "dm-ro dm-ro-cur";
    const roSpacer = document.createElement("span"); roSpacer.className = "dm-ro-spacer";
    readout.appendChild(roHist); readout.appendChild(roCurEl); readout.appendChild(roSpacer);
    roWrap.appendChild(readout);
    const roNotesEl = document.createElement("div");
    roNotesEl.className = "dm-ro-notes";
    roWrap.appendChild(roNotesEl);
    const roCtxEl = document.createElement("div");
    roCtxEl.className = "dm-ro-ctx";
    roCtxEl.style.display = "none";
    roWrap.appendChild(roCtxEl);
    left.appendChild(roWrap);

    const sharpRow = document.createElement("div");
    sharpRow.className = "dm-sharp-row";
    const sharpBtn = document.createElement("button");
    sharpBtn.type = "button";
    sharpBtn.className = "dm-sharp";
    sharpRow.appendChild(sharpBtn);
    left.appendChild(sharpRow);

    const grid = document.createElement("div");
    grid.className = "dm-grid";
    const cells = [];   // cells[col][row]
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 7; col++) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "dm-chord";
        b.addEventListener("click", () => previewChord(col, row));
        (cells[col] = cells[col] || [])[row] = b;
        grid.appendChild(b);
      }
    }
    left.appendChild(grid);
    board.appendChild(left);

    // right: 12-section harp strip
    const harp = document.createElement("div");
    harp.className = "dm-harp";
    // "strip" draws the twelve strings in a line; "plate" arranges them four by
    // three on a lean, matching the faceplate where the strings sit in angled
    // rows. Purely how they are drawn: string indices and note matching are
    // untouched.
    // Which convention spells the just chords. Only names change, so the
    // lookups stand; everything that shows a name is redrawn.
    function setSpelling(conv) {
      if (SPELLINGS.indexOf(conv) < 0 || conv === spelling) return;
      spelling = conv;
      s.spelling = conv;
      roCur = null;   // the readout keeps its name when the chord has not changed; redraw it anyway
      rebuild();
      onLabels();
    }
    function setHarpShape(shape) {
      harp.classList.toggle("dm-harp-plate", shape === "plate");
    }
    const harpLabel = document.createElement("div");
    harpLabel.className = "dm-harp-label";
    harpLabel.textContent = "harp";
    harp.appendChild(harpLabel);

    // small badge: the chord the harp is ACTUALLY playing while it differs from the chord
    // section (the firmware desync race), shown/hidden by relabelHarp, cleared on resync
    const harpDesync = document.createElement("div");
    harpDesync.className = "dm-harp-desync";
    harpDesync.style.display = "none";
    harp.appendChild(harpDesync);
    // The strings live in their own container so the plate arrangement can lay
    // them out independently. In strip mode it is display:contents, so they are
    // direct children of the panel exactly as before.
    const harpStrings = document.createElement("div");
    harpStrings.className = "dm-harp-strings";
    const segByString = [];
    for (let pos = 0; pos < 12; pos++) {
      const str = HARP_STRING0_AT_TOP ? pos : 11 - pos;
      const seg = document.createElement("button");
      seg.type = "button";
      seg.className = "dm-string";
      seg.addEventListener("click", () => flashString(str));
      segByString[str] = seg;
      harpStrings.appendChild(seg);
    }
    harp.appendChild(harpStrings);
    board.appendChild(harp);

    // warning chip shown when a knob is mapped to a note-shaping parameter: the device can't
    // report a pot's live position, so what's shown is inferred / may not match. Clicking it
    // opens the shared popover (soundlab's .pot-warn handler) with the full explanation.
    const potNote = document.createElement("button");
    potNote.type = "button";
    potNote.className = "pot-warn dm-pot-warn";
    potNote.textContent = "";   // the ! is DRAWN by .pot-warn::before/::after (a font glyph smears into a line at this size)
    potNote.title = "A knob affects what's shown here. Click for details";
    potNote.setAttribute("aria-label", "Knob warning: a knob affects what's shown here, click for details");
    potNote.setAttribute("aria-haspopup", "dialog");
    potNote.style.display = "none";
    root.appendChild(potNote);

    /* labels ------------------------------------------------------------- */
    function relabel() {
      const p = getPatch();
      root.style.setProperty("--dm-hue", getHue());
      root.style.setProperty("--dm-chord-fade", fadeMs(p[141]) + "ms");   // chord amp-env release
      root.style.setProperty("--dm-harp-fade", fadeMs(p[47]) + "ms");     // harp amp-env release
      sharpBtn.textContent = s.flat ? "♭" : "♯";
      sharpBtn.title = s.flat ? "flat modifier" : "sharp modifier";
      sharpBtn.setAttribute("aria-label", sharpBtn.title);
      for (let col = 0; col < 7; col++) {
        const button = buttonOfCol(col);

        // LIVE transpose, like the harp labels: a cell names what the button plays on its NEXT
        // press (a new press always adopts the live addr 30). Only the readout of a currently
        // HELD chord keeps the frozen press-time transpose (chordLabel/chordVoiceNote).
        const rootName = spellText(spellRoot(s, button, false));
        for (let row = 0; row < 3; row++) {
          const suffix = s.altLayout ? (TYPE_NAME[altSlotType(row, s)] || "")
            : (s.barry ? ROWS[row].barrySuffix : ROWS[row].suffix);
          const label = rootName + suffix;
          cells[col][row].textContent = label;
          // the pads are sized for "C" through "C#7"; the alternate layout brings
          // names like "C#7sus4", so step the type down as the label grows
          cells[col][row].classList.toggle("dm-chord-long", label.length >= 5);
          cells[col][row].classList.toggle("dm-chord-xlong", label.length >= 7);
        }
      }
      relabelHarp();
      updatePotNote();
      if (roCur == null) resetReadout();   // seed the device-default chord before anything is detected
    }

    // contextual help: when a pot is mapped to a note-shaping address the dump can't be trusted, so
    // that section (harp / chord grid / both) is inferred. Tell the user right here why it may not
    // match what they play. (Octave knobs 99/198 are audio-only → not in POT_AFFECTED, no note.)
    function updatePotNote() {
      const driven = Object.keys(POT_AFFECTED).map(Number).filter(a => s.potTargets.has(a));
      if (!driven.length) { potNote.style.display = "none"; return; }
      const names = list => list.map(a => POT_AFFECTED[a].name).join(" & ");
      const sectionOf = list => {
        const harp = list.some(a => POT_AFFECTED[a].affects !== "chords");
        const chords = list.some(a => POT_AFFECTED[a].affects !== "harp");
        return harp && chords ? "harp and chord grid" : chords ? "chord grid" : "harp";
      };
      const inferred = driven.filter(a => POT_AFFECTED[a].inferred);   // 40 / 120: self-correct
      const blind = driven.filter(a => !POT_AFFECTED[a].inferred);     // transpose/key/…: can't
      let msg = "";
      if (inferred.length) msg += "A knob controls the " + names(inferred) + ". The "
        + sectionOf(inferred) + " here is inferred from the notes you play, so it's a best guess"
        + " that may not always match. ";
      if (blind.length) msg += "A knob controls the " + names(blind) + ". The device can't report"
        + " its live position and this can't be inferred from notes, so the " + sectionOf(blind)
        + " shown might not match what you're playing.";
      potNote.style.display = "";
      // shown by the popover, not inline (dataset guard: the node-harness DOM shim has none)
      if (potNote.dataset) potNote.dataset.note = msg.trim();
      else potNote.textContent = "⚠ " + msg.trim();
    }
    function relabelHarp() {
      const hc = harpCtx();   // the harp follows its OWN context while desynced from the chord port
      for (let i = 0; i < 12; i++) {
        const note = harpStringNote(i, hc, s, effHarpShuf);
        const hsp = harpStringSpell(i, hc, s, effHarpShuf);
        spellMap.set("harp:" + note, hsp);
        segByString[i].textContent = spellText(hsp);
        // raw MIDI stays the truth; an explicit octave setting shifts AUDIO only,
        // so show the sounding pitch beside it when they differ
        segByString[i].title = "string#" + i + " · MIDI " + note + " " + noteLabel(note)
          + (s.harpOctSemis ? " · sounds " + noteLabel(note + s.harpOctSemis) : "");
      }

      // desync badge above the strip: the chord the harp is actually playing, only while it
      // differs from the main chord AND the divergence has persisted (min play time, a transient
      // adoption relabels strings but never flashes the badge); relabelHarp is the single choke
      // point (every context change routes through here), so render it here and nowhere else
      const showDesync = harpHeld && (Date.now() - harpHeldT) >= HARP_DESYNC_MS;
      harpDesync.textContent = showDesync ? ctxLabel(harpHeld) : "";
      harpDesync.style.display = showDesync ? "" : "none";

      // visible only while harp notes sound (or fade). A badge rendered after
      // the strings went quiet starts faded; the next harp note reveals it
      // (classList.add/remove, not toggle: the node-harness DOM shim has no toggle)
      if (showDesync) {
        if (activeHarp.size === 0) harpDesync.classList.add("faded");
        else harpDesync.classList.remove("faded");
      }
      if (dbg()) {
        const t2b = [];
        for (let pos = 0; pos < 12; pos++) { const str = HARP_STRING0_AT_TOP ? pos : 11 - pos; t2b.push(`#${str}:${noteLabel(harpStringNote(str, hc, s, effHarpShuf))}`); }
        console.log(`[Play] HARP shown top→bot: ${t2b.join("  ")}`);

        // effective settings the labels were computed from. Compare against the device.
        // shuffling shows the displayed row; if it differs from the dump value, a pot is
        // driving addr 40 (the dump can't report pot positions).
        const shufStr = effHarpShuf === s.harpShuf
          ? `${effHarpShuf}(${HARP_PATTERN_NAME[effHarpShuf] || "?"})${s.potTargets.has(40) ? " [pot can drive]" : ""}`
          : `${effHarpShuf}(${HARP_PATTERN_NAME[effHarpShuf] || "?"}) [inferred; dump=${s.harpShuf}, pot-driven]`;
        console.log(`[Play] effective: harpShuf=${shufStr} `
          + `key=${s.key} frameShift=${s.shift} transpose=${s.transpose}`
          + `${s.chordTranspose != null && s.chordTranspose !== s.transpose ? `(chord frozen@${s.chordTranspose})` : ""} `
          + `slashLevel=${s.slashLevel} chordShuf=${s.chordShuf}${s.potTargets.has(120) ? "[pot]" : ""} `
          + `chromatic=${s.chromatic ? 1 : 0} barry=${s.barry ? 1 : 0} ${s.flat ? "flat" : "sharp"}-btn `
          + `altLayout=${s.altLayout ? 1 : 0}${s.potTargets.has(39) ? "[gesture]" : ""}${s.altLayout ? "[" + s.altSlots.join(",") + "]" : ""} `
          + `inv=${s.inversion}${s.potTargets.has(37) ? "[pot]" : ""} `
          + `spacing=${s.spacing}${s.potTargets.has(38) ? "[pot]" : ""} `
          + `harpMode=${s.harpMode || 0} `
          + `| held: button=${held.button}(${BTN_NAMES[held.button] || "?"}) type=${held.type}`
          + `${held.sharp ? " +sharp" : ""}${held.slash ? ` slash→${BTN_NAMES[held.slash.button] || "?"}` : ""}`
          + `${harpHeld ? ` | harp: ${ctxLabel(harpHeld)} (desynced)` : ""}`);
      }
      onLabels();   // harp spellings have changed
    }

    // which strings carry `note` under a given chord context + shuffling row
    function noteStrings(note, ctx, row) {
      const out = [];
      for (let i = 0; i < 12; i++) if (harpStringNote(i, ctx, s, row) === note) out.push(i);
      return out;
    }

    // every chord table the resting harp can hold: the device's current_chord is set (with
    // barry baked in) at chord-press time and PERSISTS, so a major octaves strum can survive
    // into a barry preset. Inference picks among these RESOLVED tables from the emitted NOTES
    // first (not from s.barry, the octaves row exposes the idx3 slot, so major vs 6th differ
    // and the persisted chord reads correctly); only a FULL evidence tie (rows 0–2 never expose
    // idx3/idx6) falls to the button-simplicity score term, which IS barry-aware: fewest
    // presses to play on this preset, matching the rhythm scorer's pressOf.
    const HARP_INFER_TYPES = ["major", "minor", "seventh", "maj_seventh", "min_seventh", "dim", "aug", "maj_sixth", "min_sixth", "full_dim"];

    const FAST_MS = 150;       // notes ≤ this apart count as one quick strum-run (expect adjacency)
    const HARP_DIR_MS = 600;   // strum momentum: travel direction stays trusted for this long after the
                               // front last moved; after a pause the duplicate choice falls back to nearest
    const HARP_DESYNC_MS = 1000;   // the desync badge shows only after the divergent harp context has
                                   // PERSISTED this long (≈ one strum confirming it). A transient
                                   // adoption relabels the strings immediately but never flashes the badge
    const ctxLabel = c => `${BTN_NAMES[c.button] || "?"}${TYPE_NAME[c.type] || ""}${c.slash ? "/" + (BTN_NAMES[c.slash.button] || "?") : ""}`;

    // fit of one candidate (ctx,row) over the recent strum, shared by the fuzzy path and the
    // settled closed-search so the two can't drift. (We do NOT require a candidate to place the
    // TRIGGERING note. That constraint forced a flip to whatever could place the latest miss even
    // when it covered the whole strum WORSE, so a non-chord strum like F#,G,A oscillated
    // D→A7→Gmaj7; a note the winner can't place falls to the nearest-string light in setHarpLit.)
    function candFit(ctx, row, seq, emitted, playedCount) {
      // note → strings under this candidate (the list length = how many strings carry it)
      const map = new Map();
      for (let i = 0; i < 12; i++) { const nn = harpStringNote(i, ctx, s, row); let a = map.get(nn); if (!a) { a = []; map.set(nn, a); } a.push(i); }

      // multiset fit: coverage credits each played occurrence the candidate can place (capped at its
      // string count); overplay penalises notes played MORE times than it has strings for
      let coverage = 0, overplay = 0;
      playedCount.forEach((cnt, n) => { const exp = (map.get(n) || []).length; coverage += Math.min(cnt, exp); overplay += Math.max(0, cnt - exp); });
      // strum smoothness: walk the played order; quick successive notes should be adjacent
      let pathLen = 0, prevS = null, prevT = 0;
      for (const e of seq) {
        const pos = map.get(e.note);
        if (!pos) { prevS = null; continue; }         // this candidate can't place that note
        let chosen = pos[0];
        if (prevS != null) { let bd = Math.abs(pos[0] - prevS); for (const p of pos) { const d = Math.abs(p - prevS); if (d < bd) { bd = d; chosen = p; } } }
        if (prevS != null && e.t - prevT <= FAST_MS) pathLen += Math.abs(chosen - prevS);
        prevS = chosen; prevT = e.t;
      }
      let extra = 0; map.forEach((_, n) => { if (!emitted.has(n)) extra++; });
      return { map, coverage, overplay, pathLen, extra };
    }

    // CLOSED-SEARCH SETTLE (spec: MINICHORD-REFERENCE.md §10.6). With no chord held and no pot on
    // addr 40, every candidate's 12-string layout is EXACT. A context either CAN or CANNOT emit a
    // note, so one inexplicable note disproves it. Slash variants are first-class candidates and a
    // rival takes the read only by PERFECTLY explaining the trailing notes (a fuzzy coverage margin
    // would both flip through ambiguous runs and never search slash layouts):
    //   • suffix: walk the strum newest→oldest, never across a gap > SEG_MS (a new gesture is a new
    //     segment), counting notes the candidate carries (multiset, up to its string count). A note
    //     placeable by NOBODY (glitch/out-of-range) is transparent: skipped (≤2), it glows but can
    //     neither cause nor block a switch. The trigger note itself must be placed.
    //   • switch when the best rival's suffix ≥ HARP_SUFFIX_MIN, or instantly when the incumbent
    //     places NOTHING of the current segment and the rival explains ALL of it (cold start: the
    //     first strum lights with no chord press, no threshold wait).
    //   • otherwise hold: the misfit lights nearest/glows and an ambiguous run (B-C-D fits
    //     fragments of both Bm and Cmaj7) stops flicking the context.
    function settleHarp(note, seq, emitted, emittedPc, playedCount, chordActive) {
      const row = s.harpShuf;                        // no pot on 40 → the dump's row is the truth
      const hc = harpCtx();                          // the harp's own context (≠ held while desynced)
      const curSlash = hc.slash ? hc.slash.button : null;
      let segStart = seq.length - 1;                 // suffix never crosses a silence > SEG_MS
      while (segStart > 0 && seq[segStart].t - seq[segStart - 1].t <= SEG_MS) segStart--;

      // candidates: plains first (a tie prefers the simpler reading), then slash variants whose bass
      // pitch-class actually sounded (slash strings CARRY the bass, so a real slash strum emits it);
      // the current slash is exempt from that prune, like the gate's current-context exemption
      const cands = [];
      for (const pass of [0, 1]) for (let b = 0; b < 7; b++) for (const type of HARP_INFER_TYPES) {
        // diagnostic-tone gate: don't ADOPT a colored context (7/maj7/m7/dim/aug/m6) unless its
        // signature tone was strummed; the CURRENT context is exempt so a settled read survives its
        // diagnostic string scrolling out of the last-12 window
        const sig = TYPE_SIG[type];
        if (sig != null && !(b === hc.button && type === hc.type)) {
          if (!emittedPc.has(sigPc(b, type, s, false, voiceSet(b, CHORD[type], s)[0]))) continue;
        }
        if (pass === 0) { cands.push({ button: b, type, sharp: false, slash: null }); continue; }
        for (let sb = 0; sb < 7; sb++) {
          if (sb === b) continue;
          const isCurSlash = b === hc.button && type === hc.type && curSlash === sb;
          const bassPc = ((voiceSet(sb, CHORD.major, s)[0] % 12) + 12) % 12;
          if (!emittedPc.has(bassPc) && !isCurSlash) continue;
          cands.push({ button: b, type, sharp: false, slash: { button: sb } });
        }
      }
      // fit everyone first so TRANSPARENT notes (placeable by nobody) are known before suffix walks
      const fits = cands.map(ctx => ({ ctx, f: candFit(ctx, row, seq, emitted, playedCount) }));
      const placeable = new Set();
      for (const c of fits) c.f.map.forEach((_, n) => placeable.add(n));
      let best = null, cur = null;
      for (const c of fits) {
        let len = 0, skips = 0, full = false;
        const used = new Map();
        for (let i = seq.length - 1; i >= segStart; i--) {
          const n = seq[i].note, cap = (c.f.map.get(n) || []).length;
          if (!cap) {
            if (i < seq.length - 1 && !placeable.has(n) && skips < 2) { skips++; continue; }   // transparent glitch
            break;                                   // an explicable note this candidate can't place
          }
          const u = (used.get(n) || 0) + 1;
          if (u > cap) break;                        // played more times than it has strings
          used.set(n, u); len++;
          if (i === segStart) full = true;
        }
        const slashB = c.ctx.slash ? c.ctx.slash.button : null;
        const isCur = c.ctx.button === hc.button && c.ctx.type === hc.type && slashB === curSlash && row === effHarpShuf;

        // BUTTON SIMPLICITY is a SCORE term (not just enumeration order): when the evidence ties,
        // prefer the chord that takes the fewest presses to play: Am (1) over Eaug (3) on a lone C,
        // plain Dm (1) over Dm/F (2, a slash adds a bass column; its doubled bass also collapses the
        // note set, so `extra` alone would have handed the cold adopt to the slash).
        const btns = pressOf(c.ctx.type, s.barry) + (slashB == null ? 0 : 1);
        const score = [-len, -c.f.coverage, c.f.overplay, c.f.pathLen, btns, c.f.extra, isCur ? 0 : 1];
        const cand = { ctx: c.ctx, len, full, score, coverage: c.f.coverage, overplay: c.f.overplay, pathLen: c.f.pathLen, map: c.f.map };
        if (isCur) cur = cand;
        if (!best || lexLess(score, best.score)) best = cand;
      }
      if (!best || best.len === 0) return;           // nobody places the trigger note, leave as is (glow)
      let curPlaced = 0;
      if (cur) for (let i = segStart; i < seq.length; i++) if (cur.map.has(seq[i].note)) curPlaced++;

      // cold-start shortcut only with NO chord held: with a chord down the port prior is strong.
      // A strum STARTING on the one desynced note must glow until the full suffix lands, not
      // one-note adopt whatever places it cheapest (a lone E4 would read Am over Fmaj7)
      const cold = !chordActive && curPlaced === 0 && best.full;
      if (!cold && best.len < HARP_SUFFIX_MIN) {
        if (dbg()) console.log(`[Play] harp settle: keep ${ctxLabel(hc)} — best rival ${ctxLabel(best.ctx)} explains only the last ${best.len}/${seq.length - segStart} (<${HARP_SUFFIX_MIN}); ${noteLabel(note)} stays unplaced`);
        return;
      }
      const newSlashB = best.ctx.slash ? best.ctx.slash.button : null;
      const ctxChanged = best.ctx.button !== hc.button || best.ctx.type !== hc.type || newSlashB !== curSlash;
      if (!ctxChanged && row === effHarpShuf) return;
      if (ctxChanged) {
        const adopt = { button: best.ctx.button, type: best.ctx.type, sharp: false, slash: best.ctx.slash };

        // with a chord held the GRID keeps the port truth; the divergent context belongs to the
        // harp alone (shown as the desync badge); with no chord held the harp context IS the main one
        if (chordActive) {
          // …but never fork the harp while the RHYTHM drives the context: the "held" notes are the
          // arpeggio's own voices, and a strum over a running pattern must not split the display
          if (rhythmActive) {
            if (dbg()) console.log(`[Play] harp settle: rival ${ctxLabel(best.ctx)} suppressed — rhythm owns the context`);
            return;
          }
          const was = harpHeld;
          harpHeld = harpHeldEq(adopt) ? null : adopt;
          if (harpHeld && !was) {
            harpHeldT = Date.now();   // a NEW desync episode: badge appears after HARP_DESYNC_MS
            setTimeout(() => { if (harpHeld) relabelHarp(); }, HARP_DESYNC_MS + 20);
          }
        }
        else { held = adopt; harpHeld = null; emitChord("inferred"); }
      }
      effHarpShuf = row;
      relabelHarp();
      if (dbg()) console.log(`[Play] harp ctx → ${ctxLabel(harpCtx())}${harpHeld ? ` (desynced — chord port holds ${ctxLabel(held)})` : ""} row ${row}(${HARP_PATTERN_NAME[row]}) — note ${noteLabel(note)} didn't fit; last ${best.len}/${seq.length} fully explained (cover ${best.coverage}, overplay ${best.overplay}, path ${best.pathLen})`);
    }

    // Re-infer the harp context from the notes the device is emitting, called when a harp
    // note doesn't fit the current labels. The harp follows the held chord, so the notes
    // themselves carry the chord. Two regimes:
    //   • SETTLED (no chord held, no pot on addr 40, settleHarp above): the row is exactly the
    //     dump's, so every candidate's 12-string layout is EXACT and inference is a closed search
    //     over suffixes of the strum.
    //   • FUZZY (chord held and/or pot on 40): the held chord is reliable but the ROW can be off
    //     (a pot drives addr 40, unreported over sysex), scored over the LAST ≤12 notes by how
    //     plausibly a human strummed them. Lexicographic:
    //       1. coverage: played note-OCCURRENCES the candidate can place (multiset: a note on N
    //          strings is played N times, so multiplicity separates octaves/keymaster, which
    //          repeat a note, from rows that don't)
    //       2. overplay: notes played MORE times than the candidate has strings for (impossible
    //          in one strum) → penalise
    //       3. path: strum smoothness. A strum hits ADJACENT strings in quick succession, so the
    //          right (chord,row) traces a smooth near-monotonic path while a wrong guess scatters
    //       4. extra: fewest spurious notes; then keep the current context on ties.
    function reinferHarp(note) {
      if (s.chromatic) return;                       // chromatic mode: fixed notes, no context
      const seq = recentHarp;                        // ordered {note,t}, last ≤12
      const emitted = new Set(seq.map(e => e.note));
      const emittedPc = new Set([...emitted].map(n => ((n % 12) + 12) % 12));   // strummed pitch-classes (diagnostic gate)
      // occurrence counts: a note on N strings is played N times per strum, so its multiplicity
      // is a strong discriminator (e.g. octaves/keymaster repeat a note that other rows don't)
      const playedCount = new Map();
      for (const e of seq) playedCount.set(e.note, (playedCount.get(e.note) || 0) + 1);
      const chordActive = heldNotes.size > 0;        // a chord is down on the chord port → trust it
      // settled regime: the layout is exact, closed suffix search (see settleHarp). Runs with a
      // chord held too: the firmware can DESYNC the harp from the chord section (a near-simultaneous
      // combo queues the chord voices from the previous loop's chord while the harp follows the live
      // pointer), so a chord-held miss may mean the harp is genuinely playing a different chord.
      if (!s.potTargets.has(40)) return settleHarp(note, seq, emitted, emittedPc, playedCount, chordActive);
      const hc = harpCtx();                          // the harp's own context (≠ held while desynced)
      const ctxs = chordActive ? [hc] : [];
      if (!chordActive) for (let b = 0; b < 7; b++) for (const type of HARP_INFER_TYPES) ctxs.push({ button: b, type, sharp: false, slash: null });

      // the shuffling row is only uncertain when a pot can drive addr 40; otherwise it's
      // exactly the dump value, so don't let inference second-guess it (it would wrongly swap
      // rows on e.g. a repeated-note preset that has no harp pot). The chord is still inferred.
      const rowList = shuffleRows(s.potTargets, 40, s.harpShuf, HARP_SHUF.length);

      // MOMENTUM SPOT (row identification): mid-swipe, the finger's NEXT position is known:
      // lastHarpPos + travel direction. A row that carries the missed note exactly THERE is almost
      // certainly the live knob row, so the distance from that spot is a score term. Neutral (0
      // for every candidate) when momentum is stale, so non-swipe inference is unchanged.
      const nowT = Date.now();
      const spotFresh = harpDir !== 0 && lastHarpPos != null && (nowT - lastHarpT) <= HARP_DIR_MS;
      const spotAt = spotFresh ? lastHarpPos + harpDir : 0;
      let best = null;
      for (const ctx of ctxs) {
        // diagnostic-tone gate (free inference only): don't ADOPT a colored context (7/maj7/m7/dim/aug/m6)
        // unless its signature tone was actually strummed. A decoration string the quality doesn't
        // require (dim's D vs minor's D♭) must not flip the harp to that color. The CURRENT context type
        // is exempt so a settled read survives its diagnostic string scrolling out of the last-12 window.
        const sig = TYPE_SIG[ctx.type];
        if (sig != null && !chordActive && !(ctx.button === hc.button && ctx.type === hc.type)) {
          if (!emittedPc.has(sigPc(ctx.button, ctx.type, s, false, voiceSet(ctx.button, CHORD[ctx.type], s)[0]))) continue;
        }
        for (const row of rowList) {
          const f = candFit(ctx, row, seq, emitted, playedCount);
          const isCur = ctx.button === hc.button && ctx.type === hc.type && row === effHarpShuf;
          let spotDist = 0;
          if (spotFresh) { const pos = f.map.get(note) || []; spotDist = pos.length ? Math.min(...pos.map(i => Math.abs(i - spotAt))) : 13; }

          // lexicographic best: coverage↑, then overplay↓, momentum-spot↓, pathLen↓, then BUTTON
          // SIMPLICITY (fewest presses to play, same rule as the settled path and the rhythm
          // scorer), extra↓, then keep the current context. Negate maximised terms for lexLess.
          const btns = pressOf(ctx.type, s.barry) + (ctx.slash ? 1 : 0);
          const score = [-f.coverage, f.overplay, spotDist, f.pathLen, btns, f.extra, isCur ? 0 : 1];
          if (!best || lexLess(score, best.score)) best = { ctx, row, coverage: f.coverage, overplay: f.overplay, pathLen: f.pathLen, score };
        }
      }
      if (!best) return;                             // nothing explains the note, leave as is
      // slash refinement (only when INFERRING, a held chord already carries its slash): if the strum
      // has notes the base chord can't place but a slash (the bass/root voice swapped for another
      // column's root) CAN: e.g. E6/A, the A replacing E on the root strings, adopt it. The harp then
      // relabels those root strings to the slash bass, so the played notes light on a string with the
      // CORRECT label instead of being forced onto an unrelated neighbour (and repeats stay separate).
      let slashBtn = null;
      if (!chordActive) {
        let cov = best.coverage;
        for (let sb = 0; sb < 7; sb++) {
          if (sb === best.ctx.button) continue;
          const sctx = { button: best.ctx.button, type: best.ctx.type, sharp: false, slash: { button: sb } };
          const smap = new Map();
          for (let i = 0; i < 12; i++) { const nn = harpStringNote(i, sctx, s, best.row); let a = smap.get(nn); if (!a) { a = []; smap.set(nn, a); } a.push(i); }
          let c = 0; playedCount.forEach((cnt, n) => { c += Math.min(cnt, (smap.get(n) || []).length); });
          if (c > cov) { cov = c; slashBtn = sb; }   // a slash that places MORE of the strum
        }
      }
      const curSlash = hc.slash ? hc.slash.button : null;
      const ctxChanged = best.ctx.button !== hc.button || best.ctx.type !== hc.type || (!chordActive && slashBtn !== curSlash);
      if (ctxChanged || best.row !== effHarpShuf) {
        if (!chordActive && ctxChanged) { held = { button: best.ctx.button, type: best.ctx.type, sharp: false, slash: slashBtn != null ? { button: slashBtn } : null }; harpHeld = null; emitChord("inferred"); }
        effHarpShuf = best.row;
        relabelHarp();
        if (dbg()) {
          console.log(`[Play] harp ctx → ${ctxLabel(harpCtx())} row ${best.row}(${HARP_PATTERN_NAME[best.row]}) — note ${noteLabel(note)} didn't fit (cover ${best.coverage}/${seq.length}, overplay ${best.overplay}, path ${best.pathLen})`);
        }
      }
    }

    /* highlight ---------------------------------------------------------- */
    // A pad let go fades over the chord's release (--dm-chord-fade). A pad lit only in passing goes
    // dark at once instead: a chord from silence arrives a note at a time, so F7 (F4 A4 C5 D#5)
    // reads F for the moment before its fourth note, and F then faded out on every F7 press, a
    // release nobody played. When renderChord replaces the shown chord with another (notes still
    // sounding; a release still fades), a pad it lit under FLASH ms ago gets dm-snap (transition:
    // none) for the repaint that turns it off. lightPad stamps when a pad came on.
    const FLASH = 60;
    const litAt = new Map();   // pad → when renderChord lit it (pads lit continuously keep their time)
    let wasLit = new Set();    // pads lit just before the last clearChordLit
    const snapped = new Set();   // pads carrying dm-snap until snapTimer strips them all
    let snapTimer = null;
    function clearChordLit() {
      wasLit = new Set();
      const pads = [sharpBtn];
      for (let col = 0; col < 7; col++) for (let row = 0; row < 3; row++) pads.push(cells[col][row]);
      for (const el of pads) {
        if (el.classList.contains("lit") || el.classList.contains("slash")) wasLit.add(el);
        el.classList.remove("lit", "slash");
      }
    }
    function snapPassingPads() {   // after renderChord has lit the chord that replaced them
      const now = Date.now();
      let any = false;
      wasLit.forEach(el => {
        if (el.classList.contains("lit") || el.classList.contains("slash")) return;
        if (now - (litAt.get(el) ?? -Infinity) < FLASH) { el.classList.add("dm-snap"); snapped.add(el); any = true; }
      });
      if (!any) return;
      if (snapTimer) clearTimeout(snapTimer);
      snapTimer = setTimeout(clearSnaps, 250);
    }
    function clearSnaps() {
      if (snapTimer) { clearTimeout(snapTimer); snapTimer = null; }
      snapped.forEach(el => el.classList.remove("dm-snap"));
      snapped.clear();
    }
    function lightPad(el, cls) {   // light a pad in renderChord (see FLASH)
      if (!wasLit.has(el)) litAt.set(el, Date.now());
      el.classList.remove("dm-snap");
      el.classList.add(cls);
    }
    const lexLess = (a, b) => { for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) return a[i] < b[i]; } return false; };

    const anyLive = () => heldNotes.size > 0 || dropped.size > 0;
    const heldHas = counts => { for (const n of counts.keys()) if (heldNotes.has(n)) return true; return false; };

    // identify the chord, deliberately MINIMAL / least-greedy. Pick the candidate that
    // most CLOSELY fits the live notes: cover every sounding note (foreign=0) without
    // over-claiming notes that aren't there (missing=0), then prefer the fewest buttons
    // (a plain triad beats a 7th beats a slash), then the chord being newly played, then
    // column proximity (breaks E#≡F / B#≡C). Needs ≥3 voices and a tight fit, so a loose
    // soup of decaying notes never lights a phantom chord.
    /* In 19 and 31 rounding can send two chords as the same MIDI: 19-EDO B aug
     * and B major, B maj7 and B7. With MPE the bends give each held note back
     * its exact pitch, and a candidate is kept only if every held note lands,
     * as a pitch class, on one of its tones. Pitch classes because the lookup
     * key already fixed the octaves, and inversion, spacing and voice leading
     * move only octaves. When nothing survives (a glide still sliding in, a
     * bend not yet arrived) the candidates are left as the MIDI gave them.
     * In twelve nothing collides, so none of this runs. */
    function heldExactPcs() {
      if (!s.edoIdx || !chordVoices.size) return null;
      const out = [];
      let covered = 0;
      chordVoices.forEach(v => {
        if (heldNotes.has(v.note)) covered++;
        if (heldNotes.has(v.note) || dropped.has(v.note)) out.push(((v.exact % 12) + 12) % 12);
      });
      let held = 0;
      heldNotes.forEach(c => { held += c; });
      return covered >= held ? out : null;   // only when every held voice has its bend
    }
    function candExactPcs(c) {
      const n = N(s);
      const t = s.chordTranspose == null ? s.transpose : s.chordTranspose;
      const lift = Math.trunc(((t | 0) * n + 6) / 12);
      const sh = c.sharp ? (s.flat ? -1 : 1) * MOD(s) : 0;
      const root = rootButton(s, c.button) + sh;
      const pc = steps => (((MIDI_BASE + (steps + lift) * 12 / n) % 12) + 12) % 12;
      const out = edoType(c.type, s).slice(0, 4).map(v => pc(root + v));
      if (c.slash) out.push(pc(rootButton(s, c.slash.button) + sh));
      return out;
    }
    const pcNear = (a, b) => { const d = Math.abs(a - b) % 12; return Math.min(d, 12 - d) < EXACT_TOL; };
    function exactFilter(cands, exact) {
      if (!exact || cands.length < 2) return cands;
      const kept = cands.filter(c => {
        const want = candExactPcs(c);
        return exact.every(x => want.some(w => pcNear(x, w)));
      });
      return kept.length ? kept : cands;
    }

    /* A released note may complete the chord it was released FROM (a strum or a retrigger
     * passing through, a type change on the same line), but it never names a chord in another
     * column. Without this the chord just let go topped up the next one's half-arrived notes
     * into a third chord: Fmaj7 released, Fm arriving a voice at a time, and F G# C plus the
     * released E read E+/F, the whole E column lit. Notes that were not part of the shown chord
     * (an arpeggio from silence, or walking into the next chord) can still complete anything. */
    // does this reading's set of pitch classes belong to chords in more than one column? An
    // augmented triad does (F+ = A+ = C#+), so it cannot say where a press is; a major, minor or
    // diminished triad can. Only an unambiguous reading becomes a press's anchor.
    // the column a tie goes to: the press's own while it settles (its first unambiguous reading),
    // else the last one shown. After G, a B press whose B+ read {G, B, D#} on the way tied G+
    // and B+ and went to G.
    const refCol = () => (anchor && isSettling() ? colOf(anchor.button) : lastCol);
    function pointsToOneColumn(r) {
      if (!pcList) return true;
      const pcs = new Set([...r.counts.keys()].map(pcOf));
      const e = pcList.find(x => x.pcs.size === pcs.size && [...pcs].every(p => x.pcs.has(p)));
      if (!e) return true;
      const naturals = e.cands.filter(c => !c.sharp);
      return new Set((naturals.length ? naturals : e.cands).map(c => c.button)).size <= 1;
    }
    const mayBorrow = (d, c) => !d.from || (d.from.button === c.button && !!d.from.sharp === !!c.sharp);
    // does this reading borrow a note the last press let go to make a different chord? After an F
    // tap, a G press's first note G4 with the released F4 C5 read Fsus2 and relit F; a note
    // stream changing type (C to Cm one note at a time) does the same thing on purpose, so such a
    // reading only waits ONSET_HOLD (see paintChord) for the rest of the press to arrive.
    const crossBorrows = r => r.borrowed > 0
      && [...dropped.values()].some(d => d.from && d.t <= pressStart && !sameChord(d.from, r.c));

    // is this candidate the chord shown, give or take a slash?
    const keepsChord = c => !freshChord && !!curChord
      && c.button === curChord.button && c.type === curChord.type && !!c.sharp === !!curChord.sharp;
    function matchChord() {
      if (!heldNotes.size) return null;       // a chord needs at least one note physically held
      const exact = heldExactPcs();
      // sharp spellings are allowed right after a sharp chord, OR on the column
      // already held. Pressing # while holding F must read as the sharp button
      // (F♭/F#), never relabel to the neighboring natural column (E)
      // lastSharp = the sharp button is still held across chords → the next enharmonic press is sharp
      // too (A#→E#→B# all read sharp, consistently). The same-column hold, by contrast, is only for a
      // sharp ADDED to a live chord (E held → E#); a FRESH natural press must NOT inherit it (E then a
      // fresh F reads F, not E#). So gate only the column clause on freshChord. The sharp carry
      // itself lapses after SHARP_CARRY of silence: before, one sharp reading (a phantom included)
      // turned every later F into E# until the page was reloaded.
      const sharpCarried = lastSharp && (!freshChord || sharpCarryThisPress);
      const sharpAllowed = c => sharpCarried || (!freshChord && lastCol != null && colOf(c.button) === lastCol);
      // available notes = held (required) + recently dropped (optional, to complete a chord)
      const avail = new Map();
      heldNotes.forEach((c, n) => avail.set(n, c));
      dropped.forEach((_, n) => avail.set(n, (avail.get(n) || 0) + 1));
      const nearCol = refCol();
      let best = null, bestCounts = null, bestScore = null;
      for (const e of lookupList) {
        if (e.counts.size < 3) continue;

        // held ⊆ C ⊆ avail: every HELD note belongs to this chord (it's really sounding),
        // and every chord note is available (held, or recently dropped to fill a voice).
        let ok = true, droppedUsed = 0;
        heldNotes.forEach((c, n) => { if ((e.counts.get(n) || 0) < c) ok = false; });
        if (!ok) continue;
        const borrowedFrom = [];
        e.counts.forEach((c, n) => {
          if ((avail.get(n) || 0) < c) ok = false;
          const used = Math.max(0, c - (heldNotes.get(n) || 0));
          droppedUsed += used;
          if (used) borrowedFrom.push(dropped.get(n));
        });
        if (!ok) continue;
        const newest = (lastOnNote != null && e.counts.has(lastOnNote)) ? 0 : 1;
        const cands = exactFilter(e.cands, exact);
        const hasNatural = cands.some(c => !c.sharp);
        for (const c of cands) {
          if (c.sharp && !sharpAllowed(c) && hasNatural) continue;   // enharmonic sharps need context (see above)
          if (!borrowedFrom.every(d => mayBorrow(d, c))) continue;
          const d = nearCol == null ? 0 : Math.abs(colOf(c.button) - nearCol);
          const colDist = Math.min(d, 7 - d);   // circle-of-fifths distance
          const buttons = typeRows(c.type, s).length + (c.slash ? 3 : 0);
          // a held chord that gains or loses a slash keeps its own buttons: C+Cm held, then F
          // added, came out D#4 F4 F#4 C5, which is Cdim/F and also a sharp C chord over F with
          // one button fewer, and the sharp was allowed because C was the column held
          const keeps = keepsChord(c) ? 0 : 1;
          // least greedy: fewest borrowed (dropped) notes, then fewest buttons, then newest, …
          const score = [droppedUsed, keeps, buttons, newest, colDist, c.sharp ? 1 : 0];
          if (!best || lexLess(score, bestScore)) { best = c; bestCounts = e.counts; bestScore = score; }
        }
      }
      // With voice leading ON the device picks the octaves, so an exact voicing is no evidence of
      // the column: a led A+ came out as F4 A4 C#5 F5, F+'s own voicing, and a led B° as
      // F4 B4 D5 F5, G7/F's. So the pitch-class reading also gets a say: it wins when it keeps the
      // press on its own column (anchor) and the exact one doesn't, and over a slash, whose bass
      // is only voice leading's choice of lowest note. Only when the stored setting is on: with a
      // knob merely able to reach it, the exact voicing is still the better evidence.
      // A reading whose pitch classes are chords in several columns (an augmented triad) says
      // nothing about the column either, whatever its voicing, so the voice-led reading, which
      // settles ties by the press's column or else the last one shown, decides it. A C press whose
      // third button landed late went C7, Cm7, then E4 G#4 C5 E5, E+'s own voicing, and lit E.
      // A press that is only an augmented chord from silence (all three buttons inside the
      // firmware's grace) has no column of its own, so it goes to the one nearest the last chord:
      // the columns are a circle of fifths, the commonest move. After D, A4 C#5 F5 + F4 (F+'s
      // voicing) is A+, not F+.
      // sharpGuess: the reading is sharp only because nothing natural fits, not because anything
      // said the sharp is pressed (see the hold in paintChord)
      const out = r => { if (r) { r.sharpGuess = !!r.c.sharp && !sharpAllowed(r.c); r.crossBorrow = crossBorrows(r); } return r; };
      if (best && pcList && (s.voiceLeading || s.cantus)) {
        const led = matchLedChord(avail, sharpAllowed, exact);
        if (led) {
          const home = isSettling() ? anchor : null;   // a press only while it settles
          const onHome = c => home && c.button === home.button && !!c.sharp === !!home.sharp;
          // A slash on the chord's own fifth (F/C, C/G, ...) keeps its pitch classes, so it reads as
          // the plain chord too, and from silence it is one: after F/C, a plain F press is led to
          // the same C4 A4 C5 F5. But the held chord re-voiced in place, with no new press (F held,
          // then C added: F4 off, C4 on), is a slash being added; trust the exact reading then.
          // Not under cantus, which re-voices a held chord from the harp.
          // A type button pressed under a held slash re-voices in place too: Am/C to Am7/C (A5 off,
          // G5 on) changes the type and keeps the slash.
          const underSlash = c => !freshChord && !!curChord && !!curChord.slash && slashBtn(c) === slashBtn(curChord)
            && c.button === curChord.button && !!c.sharp === !!curChord.sharp;
          const inPlace = !s.cantus && !onsetOpen && (keepsChord(best) || underSlash(best));
          if ((onHome(led.c) && !onHome(best)) || (best.slash && !led.c.slash && !inPlace)) return out(led);
          // (an exact reading that is a guessed sharp counts too: D+ = F#+ = A#+ has one natural
          // column, but its F#4 A#4 D5 F#5 voicing read as F#+, sharp only because the voicing
          // left nothing natural in the exact lookup)
          const ambiguous = !pointsToOneColumn({ counts: bestCounts }) || (best.sharp && !sharpAllowed(best));
          if (nearCol != null && ambiguous) {
            const dist = c => { const d = Math.abs(colOf(c.button) - nearCol); return Math.min(d, 7 - d); };
            if (dist(led.c) < dist(best)) return out(led);
          }
        }
      }
      if (best) return out({ c: best, counts: bestCounts, borrowed: bestScore[0] });
      return out(pcList ? matchLedChord(avail, sharpAllowed, exact) : null);
    }

    // the voice-led reading: every held note is a tone of the chord, and every
    // tone of the chord is available. The counts are the notes actually held,
    // since the octaves are the device's own choice.
    function matchLedChord(avail, sharpAllowed, exact) {
      if (heldNotes.size < 3) return null;
      const heldPc = new Set(), availPc = new Set();
      heldNotes.forEach((c, n) => heldPc.add(pcOf(n)));
      avail.forEach((c, n) => availPc.add(pcOf(n)));
      const droppedByPc = new Map();   // pitch class → the released notes that could fill it (see mayBorrow)
      dropped.forEach((d, n) => { const p = pcOf(n); if (!droppedByPc.has(p)) droppedByPc.set(p, []); droppedByPc.get(p).push(d); });
      const nearCol = refCol();
      let best = null, bestScore = null;
      for (const e of pcList) {
        let ok = true;
        heldPc.forEach(p => { if (!e.pcs.has(p)) ok = false; });
        if (!ok) continue;
        let borrowed = 0;
        const borrowedPcs = [];
        e.pcs.forEach(p => { if (!availPc.has(p)) ok = false; else if (!heldPc.has(p)) { borrowed++; borrowedPcs.push(p); } });
        if (!ok) continue;
        const newest = (lastOnNote != null && e.pcs.has(pcOf(lastOnNote))) ? 0 : 1;
        const cands = exactFilter(e.cands, exact);
        const hasNatural = cands.some(c => !c.sharp);
        for (const c of cands) {
          if (c.sharp && !sharpAllowed(c) && hasNatural) continue;
          if (!borrowedPcs.every(p => droppedByPc.get(p).some(d => mayBorrow(d, c)))) continue;
          const d = nearCol == null ? 0 : Math.abs(colOf(c.button) - nearCol);
          const score = [borrowed, typeRows(c.type, s).length, newest, Math.min(d, 7 - d), c.sharp ? 1 : 0];
          if (!best || lexLess(score, bestScore)) { best = c; bestScore = score; }
        }
      }
      if (!best) return null;
      const counts = new Map();
      heldNotes.forEach((c, n) => counts.set(n, c));
      return { c: best, counts, led: [...counts.keys()].sort((a, b) => a - b), borrowed: bestScore[0] };
    }

    function applyChord(r) {
      // A chord losing notes as fingers lift is still the chord that was played.
      // The exact matcher never re-reads a thinning chord, since a partial set
      // matches nothing; the pitch-class reading would, and would redraw the note
      // list smaller each time a finger came up. Treat that like no match: keep
      // what is shown and let it fade, as an exactly matched chord does.
      // The same holds for an exact reading of what is left: B+ let go G4 first, and B4 D#5 G5 is
      // one of G+'s own voicings, so the press ended lit as G+. Notes only leaving (every held
      // note is one the shown chord already had) never name a different chord.
      // Only while nothing has started since the shown chord was read (a note-on is a change,
      // not a thinning), and only from a reading of one chord's worth of voices: a transition
      // whose new notes land before the old ones stop can be read, for a moment, as one led
      // chord of all eight, and every later chord would then look like it was thinning.
      const thinning = curChord && curCounts && !onsSinceCounts
        && [...curCounts.values()].reduce((a, b) => a + b, 0) <= 4
        && [...heldNotes].every(([n, c]) => (curCounts.get(n) || 0) >= c);
      if (r && thinning && (r.led || !sameChord(curChord, r.c))) r = null;
      // commit r ({c,counts}) as the shown chord (r=null keeps the current one for the fade)
      if (r) {
        ledNotes = r.led || null;   // before anything below redraws the readout from it
        freshChord = false;   // a chord is committed/shown; further reads are edits, not fresh presses
        if (!curChord || !sameChord(curChord, r.c)) {
          curChord = r.c; lastCol = colOf(r.c.button); lastSharp = r.c.sharp;

          // the harp's notes follow the held chord (incl. slash + sharp). Update labels. r.c.type is
          // already barry-resolved (the lookup baked it in), so copy the descriptor straight into held.
          // A real chord trigger also RESYNCS the device harp. Clear any desync badge. (Inside the
          // change branch on purpose: retriggers of the SAME chord re-apply without wiping a live
          // desync; a true resync arrives as the new chord's port notes and lands here.)
          held = { button: r.c.button, type: r.c.type, sharp: r.c.sharp, slash: r.c.slash ? { button: r.c.slash.button } : null };
          harpHeld = null;
          recentHarp.length = 0;   // last strum was for the old chord; re-infer fresh
          relabelHarp();
          emitChord("strong");     // live note-set match, the strongest read there is
        }
        curCounts = r.counts; onsSinceCounts = 0;
      }
      renderChord();
    }
    let rhythmActive = false;   // true while the rhythm playhead is locked
    let rhythmChord = null;     // canonical chord {button,type,slash} the rhythm fingerprinted, shown "slash"-style
    let lastRhythmShow = null;  // debug: last logged rhythm-chord decision (log only on change)
    let tintTimer = null;       // debounce so rapid tint changes collapse (a transient never animates)
    const TINT_DEBOUNCE = 90;   // ms: a tint that comes and goes within this window never paints
    // the FULL chord label as HTML: root + octave (as a SUBSCRIPT so it doesn't collide with a 7th,
    // i.e. F₃7 not "F37") + type + slash bass. `type` should already be barry-resolved (e.g. maj_sixth);
    // `off` is the inferred live transpose Δ so the root stays correct when a pot has shifted transpose.
    function chordLabel(button, type, off, slashButton, sharp) {
      const names = noteNames(s);

      // use the PRESS-TIME (frozen) transpose, like chordVoiceNote; transpose only affects NEW notes,
      // so a chord already shown (current or in history) keeps the transpose it was detected at.
      const tr = s.chordTranspose == null ? s.transpose : s.chordTranspose;
      // chordOctSemis: the explicit octave setting moves the SOUNDING pitch only.
      // Fold it into the shown octave digit (a ±12 shift never moves the pitch class)
      const rm = MIDI_BASE + tr + toMidi(rootButton(s, button) + (sharp ? (s.flat ? -1 : 1) * SH(s) : 0), s)
        + (off || 0) + (s.chordOctSemis || 0);
      const oct = Math.floor(rm / 12) - 1;
      // the root carries its own letter, so E# stays E# rather than collapsing to F
      const rootName = spellText(spellRoot(s, button, sharp, tr + (off || 0)));
      let str = rootName + '<sub class="dm-ro-oct">' + oct + "</sub>" + (TYPE_NAME[type] != null ? TYPE_NAME[type] : type);

      // the slash bass must shift with the same transpose as the root. Otherwise, with
      // transpose on, D/G reads as D with the wrong bass name while the root stays correct
      if (slashButton != null) str += "/" + spellText(spellRoot(s, slashButton, false, tr + (off || 0)));
      return str;
    }
    let roCur = null, roCurBtn = null, harpReadT = 0, harpBtn = null;
    const HARP_PRIORITY_MS = 1500;  // after a harp note, the harp fully owns the readout (immediate window)
    const roPop = el => { el.style.animation = "none"; void el.offsetWidth; el.style.animation = ""; };   // retrigger
    const roSlot = (el, html) => { el.innerHTML = html; el.style.display = html ? "" : "none"; if (html) roPop(el); };

    // update the always-on readout. Each reading is TAGGED with its chord (the root button). A new
    // reading pushes the current one into history ONLY when the button actually changes, i.e. a
    // different chord. Re-readings of the SAME chord (a transpose/type refinement getting better)
    // share the tag and just replace in place. No timers, no delay.
    let roLedKey = "";   // the voice-led notes the note list was last drawn from
    function setReadoutChord(button, type, off, slashButton, sharp) {
      const name = chordLabel(button, type, off, slashButton, sharp);
      // the same chord can gain a voice after it is first read (a strum fills in,
      // a led chord's fourth note lands): the name stays, the note list must not
      const ledKey = ledNotes ? ledNotes.join(",") : "";
      if (name === roCur) {
        if (ledKey !== roLedKey) { roLedKey = ledKey; renderReadoutDetail(button, type, off, slashButton, sharp); onLabels(); }
        return;
      }
      roLedKey = ledKey;
      if (roCur != null && button !== roCurBtn) {   // a genuinely different chord → keep the old in history
        roSlot(roPrev3, roPrev2.innerHTML);
        roSlot(roPrev2, roPrev.innerHTML);
        roSlot(roPrev, roCur);
      }
      roCur = name; roCurBtn = button;
      roCurEl.innerHTML = name;
      roPop(roCurEl);
      renderReadoutDetail(button, type, off, slashButton, sharp);
      onLabels();   // the staff can now re-place what it is already showing
    }

    // the chord's four sounding voices under the big label, plus a key/transpose
    // context line, display only, derived from the same voiceSet the lookups use
    const KEY_NAMES = ["C", "G", "D", "A", "E", "B", "F", "B♭", "E♭", "A♭", "D♭", "G♭",
      "F♯", "C♯", "G♯", "D♯", "A♯", "E♯", "B♯", "F♭", "C♭"];
    function renderReadoutDetail(button, type, off, slashButton, sharp) {
      const table = CHORD[type];   // `type` is the resolved table NAME; voiceSet wants the interval array
      if (!table) { roNotesEl.innerHTML = ""; return; }
      const slash = slashButton != null ? { button: slashButton } : null;
      const voices = voiceSet(button, table, s, {
        count: 4, off: off || 0, sharp: !!sharp, slash,
      });
      // a voice-led chord sounds the same tones in octaves of the device's
      // choosing: show the notes it really played, each spelled as the voice
      // that carries its pitch class
      const led = (!slash && !rhythmActive && ledNotes && ledNotes.length >= 3
        && curChord && curChord.button === button && curChord.type === type) ? ledNotes : null;
      const shown = led || voices;
      const voiceOf = (n, v) => {
        if (!led) return v;
        const i = voices.findIndex(x => pcOf(x) === pcOf(n));
        return i < 0 ? 0 : i;
      };
      // the octave still comes from the MIDI, which is the sounding truth; only
      // the NAME comes from the chord's own degrees
      const lbl = (n, v) => {
        const csp = chordVoiceSpell(voiceOf(n, v), button, type, s, slash, undefined, sharp);
        spellMap.set("chord:" + n, csp);
        // the octave the LETTER belongs to, as the staff reckons it: B#3 is not B#4
        return spellText(csp) + '<sub class="dm-ro-oct">' + (Math.round((n - LETTER_PC[csp.letter]) / 12) - 1) + "</sub>";
      };
      roNotesEl.innerHTML = shown.map(lbl).join('<span class="dm-ro-sep">·</span>');
      const ctx = [];
      if (s.key) ctx.push("key " + (KEY_NAMES[s.key] || "?"));
      if (s.transpose) ctx.push((s.transpose > 0 ? "+" : "") + s.transpose + " st");
      roCtxEl.textContent = ctx.join(" · ");
      roCtxEl.style.display = ctx.length ? "" : "none";
    }
    // before anything is detected, show the device's default chord (button 0, the fundamental).
    function resetReadout() { roCur = null; roCurBtn = null; roSlot(roPrev, ""); roSlot(roPrev2, ""); roSlot(roPrev3, ""); setReadoutChord(0, resolveTable("major", s.barry), 0, null, false); }

    // while rhythm plays the arpeggio (one note at a time) makes the live detector guess wildly, so
    // instead of letting it flicker we show the controller's fingerprinted chord as a soft "slash" tint.
    function paintRhythmChord() {
      if (!rhythmChord) return;
      clearSnaps();   // the rhythm tint keeps its own fade
      const col = colOf(rhythmChord.button);
      typeRows(rhythmChord.type, s).forEach(row => { const c = cells[col] && cells[col][row]; if (c) c.classList.add("slash"); });
      // slash chord: also tint the bass column (the split note), like the live mirror does
      const sc = rhythmChord.slash ? colOf(rhythmChord.slash.button) : null;
      if (sc != null && cells[sc]) {
        for (let row = 0; row < 3; row++) cells[sc][row].classList.add("slash");
      }
    }

    // debounced tint repaint: rapid back-to-back changes reset the timer, so only the SETTLED tint
    // ever paints. A chord that lights and clears within TINT_DEBOUNCE never starts an animation.
    function scheduleTint() {
      if (tintTimer) clearTimeout(tintTimer);
      tintTimer = setTimeout(() => { tintTimer = null; clearChordLit(); if (rhythmActive) paintRhythmChord(); }, TINT_DEBOUNCE);
    }
    function renderChord() {
      clearChordLit();   // a previous chord's old buttons fade out over the release tail
      if (rhythmActive) { paintRhythmChord(); return; }   // readout driven by showRhythmChord while locked
      const showing = curChord && curCounts && heldHas(curCounts);
      if (showing) {
        const col = colOf(curChord.button);
        typeRows(curChord.type, s).forEach(row => lightPad(cells[col][row], "lit"));
        if (curChord.sharp) lightPad(sharpBtn, "lit");
        // split / slash: light the whole bass column (skip any button already a chord note)
        if (curChord.slash) {
          const sc = colOf(curChord.slash.button);
          for (let row = 0; row < 3; row++) {
            const bass = cells[sc][row];
            if (!bass.classList.contains("lit")) lightPad(bass, "slash");
          }
        }
        snapPassingPads();
      }

      // mirror path: the live (grid/harp) detected chord drives the readout when rhythm isn't locked.
      // Use `held` (built by applyChord) so the type is barry-resolved (a Barry major reads "6", etc.).
      // Idle keeps the last chord shown (never blanks); the key is always displayed.
      if (showing) setReadoutChord(held.button, held.type, 0, held.slash ? held.slash.button : null, held.sharp);
      if (!anyLive()) { if (curChord) { emitChordOff(); silentSince = Date.now(); } curChord = null; curCounts = null; ledNotes = null; }   // chord LEAVE re-arms triggers
      if (dbg()) {
        const shown = (curChord && curCounts && heldHas(curCounts)) ? describeChord(curChord) : "—";
        if (shown !== lastLoggedChord) {
          console.log(`[Play] ▶ DETECTED: ${shown}   (live: ${Array.from(heldNotes.keys()).sort((a, b) => a - b).map(noteLabel).join(" ") || "none"})`);
          lastLoggedChord = shown;
        }
      }
    }
    function paintChord() {
      // While the rhythm playhead is locked, everything shown comes from
      // showRhythmChord: the readout, the grid tint, the harp labels. Matching
      // here would compute a chord and throw it away, and the repaint underneath
      // would clear and re-add the lit classes on all 21 pads — per note, on a
      // stream that repeats at the tempo.
      if (rhythmActive) return;
      if (!anyLive()) anchor = null;
      const r = matchChord();
      // only a reading the held notes make on their own can say where the press is
      // (while the onset burst lasts, the fullest one: see onsetOpen)
      if (r && (!anchor || onsetOpen) && !r.borrowed && pointsToOneColumn(r)) anchor = r.c;
      const settling = isSettling();
      const isComplex = r && (r.c.slash || typeRows(r.c.type, s).length > 1);
      const alreadyShown = r && curChord && sameChord(curChord, r.c);
      // A press is never instant: its buttons land a few ms apart and the firmware moves the
      // voices to each new type as they do, a few at a time. A halfway set can be a real chord in
      // another column (a rootless led Cm7 is D# major; one voice of B° → B+ moved early is G7).
      // So while the press settles, a reading that leaves its column (anchor), or adds or drops
      // the sharp, waits like a combo does, and so does anything arriving while another reading
      // waits: a quick simple chord must not jump the queue ahead of the combo the press is
      // becoming.
      const leavesHome = r && anchor && (r.c.button !== anchor.button || !!r.c.sharp !== !!anchor.sharp);
      // A sharp reading with nothing to say the sharp is pressed, while the press's first notes
      // are still arriving, waits too: Dmaj7 arrives F#4 A4 C#5 D5, and three notes in is F#m.
      // Only for ONSET_HOLD, the length of a burst: a real sharp chord from silence must still
      // show, and a quick tap of one must not vanish unshown.
      // So does a reading that borrows from the last press (crossBorrows), for as long. A guessed
      // sharp later in a press waits the full COMPLEX_HOLD: letting go of D+ a button at a time,
      // the firmware retunes a voice every 14-17 ms, and D4 F4 A#4 D5 on the way reads A#.
      // A hold that began short stays short when the next reading also only needs a short one:
      // F#7 arriving F#4 A#4 C#5 E5 reads F# first, then F#7, both guesses.
      let heldCount = 0; heldNotes.forEach(c => { heldCount += c; });
      const partial = r && onsetOpen && !r.borrowed && heldCount < chordVoiceCount;
      const shortWait = r && ((r.sharpGuess && onsetOpen) || r.crossBorrow || partial);
      const lateGuess = r && r.sharpGuess && !onsetOpen;
      const onlyShort = shortWait && !isComplex && !leavesHome && (!pendingCand || pendingShort);
      // (a hold that was only waiting out the burst does not make the next reading wait as well)
      if ((isComplex || lateGuess || (settling && (leavesHome || shortWait || (r && pendingCand && !pendingShort)))) && !alreadyShown) {
        // a NEW slash/combo, only show it once it has stayed matched for COMPLEX_HOLD ms,
        // so a transient two-column overlap during a fast change can't flash it
        if (!pendingCand || !sameChord(pendingCand, r.c)) {
          pendingCand = r.c;
          pendingShort = !!onlyShort;
          if (pendingTimer) clearTimeout(pendingTimer);
          const holdMs = onlyShort ? (partial ? VOICE_WAIT : ONSET_HOLD) : COMPLEX_HOLD;
          if (settling) settleEnd = Math.max(settleEnd, Date.now() + holdMs + 1);
          pendingTimer = setTimeout(() => {
            pendingTimer = null;
            const want = pendingCand;
            pendingCand = null;
            if (rhythmActive) return;   // the rhythm owns the grid now (see setRhythmActive)
            const r2 = matchChord();
            if (r2 && want && sameChord(r2.c, want)) applyChord(r2);
            // the reading can change with the clock alone (refCol, the press's home, both end at
            // PRESS_SETTLE): read it again rather than drop it, which left the press dark until
            // the next note
            else if (r2) paintChord();
          }, holdMs);
        }
        renderChord();   // keep showing the current chord (it fades if released); don't adopt yet
        return;
      }
      // a simple chord, the same complex already shown, or no match → cancel any pending, show now
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      pendingCand = null;
      applyChord(r);
    }
    function describeChord(c) {
      // spell by the button's own letter, matching the lit column
      const rootName = spellText(spellRoot(s, c.button, c.sharp));
      let str = rootName + (TYPE_NAME[c.type] != null ? TYPE_NAME[c.type] : c.type);
      if (c.slash) str += "/" + spellText(spellRoot(s, c.slash.button, false));
      return str + ` [col${colOf(c.button)} rows${typeRows(c.type, s).join("")}${c.sharp ? " SHARP" : ""}${c.slash ? " slash@col" + colOf(c.slash.button) : ""}]`;
    }

    /* chord note plumbing (held + recently-dropped lookback) ------------- */
    // move a released note into the brief lookback pool, where it can still complete a strummed /
    // retriggered chord before fading over the release tail
    function dropNote(note) {
      onsetOpen = false;
      const prev = dropped.get(note); if (prev) clearTimeout(prev.timer);
      // `from` is the shown chord this note was part of when let go, else null: see mayBorrow. A
      // note that was never part of it (an arpeggio walking into the next chord) is free to fill.
      const from = curChord && curCounts && curCounts.has(note) ? curChord : null;
      dropped.set(note, { from, t: Date.now(), timer: setTimeout(() => { dropped.delete(note); paintChord(); }, LOOKBACK) });
    }

    // (re)arm the watchdog for a held note. The device re-triggers held / rhythm chords, so an active
    // note keeps refreshing this; only a note whose note-off was MISSED (a phantom) ages out, which
    // both stops a button glowing forever and unblocks the next chord (matchChord needs held ⊆ chord).
    function armWatchdog(note) {
      const w = heldWatch.get(note); if (w) clearTimeout(w);
      heldWatch.set(note, setTimeout(() => {
        heldWatch.delete(note); heldNotes.delete(note); dropNote(note);
        if (dbg()) console.log(`[Play] watchdog released stale note ${note} ${noteLabel(note)}`);
        paintChord();
      }, HELD_TTL));
    }
    function chordNoteOn(note) {
      // cold start (nothing held, nothing in lookback) → this is a fresh chord, not a live edit
      if (!heldNotes.size && !dropped.size) { freshChord = true; sharpCarryThisPress = Date.now() - silentSince < SHARP_CARRY; }
      if (!heldNotes.size) { pressStart = Date.now(); settleEnd = pressStart + PRESS_SETTLE; anchor = null; onsetOpen = true; }   // a new press (see PRESS_SETTLE)
      const d = dropped.get(note); if (d) { clearTimeout(d.timer); dropped.delete(note); }
      heldNotes.set(note, (heldNotes.get(note) || 0) + 1);
      onsSinceCounts++;
      armWatchdog(note);             // refresh the stale-note guard on every (re)trigger of this note
      lastOnNote = note;

      // a chord press makes the device recompute the harp (button_pushed) → adopt a deferred
      // chromatic (addr 98) toggle now, in lockstep with the device
      const realChrom = !!((getPatch() || {})[98]);
      if (realChrom !== effChromatic) { effChromatic = realChrom; s.chromatic = realChrom; relabelHarp(); }

      // a press also recomputes the chord at the LIVE transpose (it was frozen while the prior
      // chord was held). Adopt it and rebuild the lookup so this chord matches at the new value.
      if (s.transpose !== effChordTranspose) {
        effChordTranspose = s.transpose; s.chordTranspose = s.transpose;
        rebuildLookups();
      }
      paintChord();
    }
    function chordNoteOff(note) {
      const c = (heldNotes.get(note) || 0) - 1;
      if (c > 0) heldNotes.set(note, c);
      else { heldNotes.delete(note); const w = heldWatch.get(note); if (w) { clearTimeout(w); heldWatch.delete(note); } }
      dropNote(note);                // remember it briefly so it can still complete a retriggering / strummed chord
      paintChord();
    }

    /* harp ---------------------------------------------------------------- */
    function setHarpLit(note, on) {
      if (on) {
        const now = Date.now();
        const live = (activeHarp.get(note) || 0) + 1;   // physical strings sounding this pitch now
        activeHarp.set(note, live);

        // confirm detection: glow the harp panel while ANY harp note is sounding (even a note we can't
        // pin to a string). Stays on while held; removed below only when the LAST note releases, so it
        // mirrors the strings (instant on, fades out together) and never strobes per note.
        harp.classList.add("dm-hit");
        // a still-unresolved desync (no chord trigger yet) comes straight back with the notes
        harpDesync.classList.remove("faded");

        // keep the last 12 harp notes (≈ one strum) as inference context, with timing so
        // inference can tell quick strum-runs (adjacent strings) from deliberate jumps
        recentHarp.push({ note, t: now });
        while (recentHarp.length > 12) recentHarp.shift();

        // stay on the current context while it explains the note; a miss re-infers the chord+row (+slash)
        // from the last 12 notes (so the first strum lights with no chord press, and a pot-driven row is
        // caught). But re-infer only on a GENUINELY NEW pitch: once a full-ish swipe is in hand (≥8
        // notes), a note already played this strum must NOT flip the context to something else; settle.
        let matches = noteStrings(note, harpCtx(), effHarpShuf);
        const fresh = !recentHarp.slice(0, -1).some(e => e.note === note);

        // a miss = the layout can't place the note at all, or, when a pot drives the ROW, can't
        // place it on as many strings as are SOUNDING it now (multiset: an octaves-row double vs a
        // single-carry row shares the pitch set and only the repeat reveals the row). Pot-driven
        // only: with the row fixed by the dump the layout must not be second-guessed (a device
        // note-retrigger doubles a pitch spuriously, and an octaves-shaped capture would contort
        // the CONTEXT (Dm/F doubles F at row 0) to explain a row-level fact). The violation
        // bypasses the fresh guard: the pitch repeats by definition; the repeat IS the news.
        const mviol = matches.length > 0 && live > matches.length && s.potTargets.has(40);
        if ((!matches.length && (fresh || recentHarp.length < 8)) || mviol) { reinferHarp(note); matches = noteStrings(note, harpCtx(), effHarpShuf); }

        // if STILL unplaceable, light NOTHING (the panel glow already confirms the hit). Don't force an
        // unrelated, wrong-labelled neighbour. The slash/row inference above is what makes a played note
        // light on a correctly-labelled string; a true out-of-range note just isn't on this harp.
        if (!matches.length) return;
        let chosen;
        const dirFresh = harpDir !== 0 && (now - lastHarpT) <= HARP_DIR_MS;   // recent travel → momentum valid
        if (matches.length === 1) {
          chosen = matches;
        } else {
          // several strings carry this note (octaves repeat one; a slash bass can land ON a chord
          // tone: C/G carries G on string #0 AND #2). Light as many as are physically SOUNDING it
          // now (the note-on count), choosing strings that follow the FINGER like a heat map:
          // candidates AHEAD of the last position in the direction of travel win (nearest first),
          // the ones behind only after, so a re-plucked twin advances WITH the sweep instead of
          // snapping back to an earlier string on a raw nearest-distance tie (#0 vs #2 from #1).
          // With no fresh direction (first note, or a pause), plain nearest distance.
          const want = Math.min(live, matches.length);
          if (lastHarpPos == null) chosen = matches.slice(0, want);
          else {
            const rank = i => { const d = i - lastHarpPos; return dirFresh && d * harpDir < 0 ? 100 + Math.abs(d) : Math.abs(d); };
            chosen = matches.slice().sort((a, b) => rank(a) - rank(b)).slice(0, want);
          }
        }
        chosen.forEach(i => segByString[i].classList.add("lit"));
        harpLit.set(note, chosen);
        emitPluck(chosen);

        // the strum FRONT moves to the chosen string farthest along the travel (farthest from the
        // previous position when direction is unknown), and the travel direction updates from the
        // front's movement, so the NEXT duplicate keeps following the finger, even right after an
        // octave-double lit two plates at once.
        let front = chosen[0];
        for (const i of chosen) {
          if (lastHarpPos == null ? i > front
            : dirFresh ? (i - front) * harpDir > 0
            : Math.abs(i - lastHarpPos) > Math.abs(front - lastHarpPos)) front = i;
        }
        if (lastHarpPos != null && front !== lastHarpPos) harpDir = front > lastHarpPos ? 1 : -1;
        lastHarpPos = front; lastHarpT = now;

        // the HARP is the source of truth (its 12 strings ≈ the whole scale). It drives the readout
        // AND the rhythm grid tint, taking priority over the rhythm's inference for HARP_PRIORITY_MS.
        setReadoutChord(held.button, held.type, 0, held.slash ? held.slash.button : null, held.sharp);
        if (rhythmActive) tintGrid(held.button, held.type, held.slash ? held.slash.button : null);
        harpReadT = Date.now(); harpBtn = held.button;   // the harp owns this root until the chord moves on
        if (dbg()) console.log(`[Play]   harp ${note} ${noteLabel(note)} -> string#${chosen.join(",")} (labels: ${chosen.map(i => segByString[i].textContent).join(",")})`);
      } else {
        const live = (activeHarp.get(note) || 1) - 1;
        if (live > 0) { activeHarp.set(note, live); return; }   // still sounding on another string, keep lit
        activeHarp.delete(note);
        const hit = harpLit.get(note) || [];
        hit.forEach(i => segByString[i].classList.remove("lit"));   // fades over --dm-harp-fade
        harpLit.delete(note);
        if (activeHarp.size === 0) {
          harp.classList.remove("dm-hit");   // last harp note gone → panel glow fades out
          harpDesync.classList.add("faded"); // …and the desync badge fades with it (state stays; notes bring it back)
        }
      }
    }
    // handle a MIDI note from the device. role = "chord" | "harp".
    let lastMidiT = 0;
    function onNote(role, type, note, vel, channel) {
      if (role === "chord" && channel != null) {
        // a released voice keeps its exact pitch for as long as the note still
        // counts as recently dropped: a chord thinning as fingers lift is read
        // from what was held, and must not lose the bends that told it apart
        if (type === "on") chordVoices.set(channel, { note, exact: note + (chordBend.get(channel) || 0) });
      }
      if (dbg()) {
        const now = Date.now(), dt = lastMidiT ? now - lastMidiT : 0;
        lastMidiT = now;
        console.log(`[Play] MIDI  ${role}  ${type === "on" ? "ON " : "OFF"}  ${note} ${noteLabel(note)}  (+${dt}ms)`);
      }
      if (role === "harp") {
        setHarpLit(note, type === "on");   // note-off releases outright
        return;
      }
      if (type === "on") chordNoteOn(note); else chordNoteOff(note);
    }

    // An MPE pitch bend (14-bit, centre 8192). The device sends one before each
    // note-on and again while a voice glides, so a later bend can settle a chord
    // the first one could not: the read is redone when a held voice moves.
    function onBend(role, channel, value) {
      if (role !== "chord") return;
      const semis = (value - 8192) * MPE_BEND_RANGE / 8192;
      chordBend.set(channel, semis);
      const v = chordVoices.get(channel);
      if (v) {
        v.exact = v.note + semis;
        if (s.edoIdx && heldNotes.has(v.note)) paintChord();
      }
    }

    /* offline interactive preview --------------------------------------- */
    // mouse clicks build a chord the way the device does (handle_chord_type + detect_slash):
    // the FIRST column clicked is the root; more clicks in that column toggle maj/min/7th into a
    // combo; a click in a SECOND column is the split/slash bass. Clicks accumulate. We only
    // clear when a click can't combine (a THIRD column: the chord holds one root + one slash).
    function previewChord(col, row) {
      let sel = previewSel;
      if (!sel) {                              // nothing held yet → this press is the root
        sel = { rootCol: col, rows: new Set([row]), slashCol: null };
      } else if (col === sel.rootCol) {        // same column → toggle a chord-type button (combo)
        if (sel.rows.has(row)) { sel.rows.delete(row); if (!sel.rows.size) sel = null; }  // last one off → release
        else sel.rows.add(row);
      } else if (sel.slashCol == null) {       // a different column → split chord (root stays first)
        sel.slashCol = col;
      } else if (col === sel.slashCol) {        // clicking the split column again removes the split
        sel.slashCol = null;
      } else {                                  // a 3rd column can't combine → start over from here
        sel = { rootCol: col, rows: new Set([row]), slashCol: null };
      }
      previewSel = sel;
      renderPreview();
    }
    function renderPreview() {
      clearChordLit();
      const sel = previewSel;
      if (!sel) {   // empty selection → neutral resting harp context (firmware boots B major)
        held = { button: 0, type: "major", sharp: false, slash: null };
        harpHeld = null;
        recentHarp.length = 0; relabelHarp();
        emitChordOff();   // a preview clear is a release, not a played B major
        return;
      }
      lastCol = sel.rootCol;
      sel.rows.forEach(r => cells[sel.rootCol][r].classList.add("lit"));
      if (sel.slashCol != null) {              // light the whole bass line (slash = a line, not a type)
        for (let r = 0; r < 3; r++) if (!cells[sel.slashCol][r].classList.contains("lit")) cells[sel.slashCol][r].classList.add("slash");
      }
      held = {
        button: buttonOfCol(sel.rootCol),
        type: s.altLayout ? comboType(sel.rows, s) : resolveTable(comboType(sel.rows, s), s.barry),
        sharp: false,
        slash: sel.slashCol != null ? { button: buttonOfCol(sel.slashCol) } : null,
      };
      harpHeld = null;
      recentHarp.length = 0;
      relabelHarp();
      emitChord("strong");   // a deliberate pad click is a strong shape
      // offline only: a mouse-built chord updates the readout history (live notes own it when connected)
      if (!connectedState) setReadoutChord(held.button, held.type, 0, held.slash ? held.slash.button : null, held.sharp);
    }
    function flashString(str) {
      const seg = segByString[str];
      seg.classList.add("lit");
      emitPluck([str]);   // a string click counts as a pluck (capture + offline triggers)
      setTimeout(() => { if (!harpLitActive(str)) seg.classList.remove("lit"); }, 320);
    }
    function harpLitActive(str) {
      for (const arr of harpLit.values()) if (arr.indexOf(str) >= 0) return true;
      return false;
    }

    /* lifecycle ---------------------------------------------------------- */
    function rebuild() {
      const prevShuf = s.harpShuf;
      s = readSettings(getPatch());
      s.spelling = spelling;

      // effHarpShuf tracks the dump's stored row. PRESERVE an inferred row only when a pot can
      // actually drive addr 40 (then the stored value is a lie) AND it didn't change. Otherwise
      // always trust the patch. Without the pot test, switching to a no-pot preset that happens
      // to store the same harpShuf as the last one (e.g. Underwater→Neon, both 4) would keep the
      // previous preset's inferred row. That's invisible to inference: a wrong row like "normal"
      // silently absorbs an octaves strum (every emitted note still maps to SOME string), so no
      // note ever "misses" and reinferHarp never fires to correct it. Resetting here is safe:
      // with no pot on 40 the row can only ever equal s.harpShuf anyway.
      if (!s.potTargets.has(40) || s.harpShuf !== prevShuf) effHarpShuf = s.harpShuf;

      // chromatic (addr 98): firmware 16 retunes the harp as soon as it changes. Before 16 it
      // only changed the EMITTED harp once the device recomputed current_harp_notes, on a
      // chord press or a row (addr 40) change, so keep rendering the prior chromatic state
      // until a chord is hit there (a chord press adopts it in chordNoteOn).
      if (s.fw >= 16 || s.harpShuf !== prevShuf) effChromatic = s.chromatic;
      s.chromatic = effChromatic;

      // Freeze the chord-grid transpose while a chord is physically held. The device won't move a
      // held chord when addr 30 changes (its NoteOns are already out). With nothing held it's safe
      // to adopt the live value (the next press would adopt it anyway). The harp keeps the live
      // s.transpose: its strings ARE resent per touch, so harp transpose is never frozen.
      if (!heldNotes.size) effChordTranspose = s.transpose;
      s.chordTranspose = effChordTranspose;
      recentHarp.length = 0;
      rebuildLookups();
      relabel();
      paintChord();
      renderChord();   // a rebuild must repaint even while rhythm suppresses paintChord
    }
    function clear() {
      if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
      pendingCand = null; anchor = null; silentSince = 0; pressStart = 0; settleEnd = 0; sharpCarryThisPress = false; onsetOpen = false;
      dropped.forEach(d => clearTimeout(d.timer)); dropped.clear();
      heldWatch.forEach(w => clearTimeout(w)); heldWatch.clear();
      harp.classList.remove("dm-hit");
      heldNotes.clear(); harpLit.clear(); activeHarp.clear(); chordVoices.clear(); chordBend.clear();
      recentHarp.length = 0; effHarpShuf = s.harpShuf; effChromatic = s.chromatic; effChordTranspose = s.transpose;
      curChord = null; curCounts = null; ledNotes = null; previewSel = null; lastCol = null; lastSharp = false; lastOnNote = null; lastHarpPos = null; lastHarpT = 0; harpDir = 0; freshChord = true;
      harpHeld = null; harpDesync.style.display = "none";   // clear() never relabels, hide the badge explicitly
      clearChordLit();
      resetReadout();
      for (let i = 0; i < 12; i++) segByString[i].classList.remove("lit");
      emitChordOff();   // disconnect/reset releases any chord-shape trigger edge
    }
    function setConnected(connected) {
      connectedState = !!connected;
      caption.textContent = connected
        ? "Play your minichord. The buttons and strings you press light up here."
        : "Not connected. Click a chord button to preview the chord it plays and the notes the harp would sound.";
      if (!connected) clear();
    }

    // RHYTHM-MODE chord identification, the OTHER SIDE OF THE COIN from matchChord. The grid sees a
    // chord all at once; rhythm plays an ARPEGGIO (one note at a time) so the chord is ASSEMBLED bit by
    // bit from the caller's recent-onset buffer. We deliberately do NOT fold devicemap's live
    // heldNotes/dropped in: in rhythm those are the arpeggio's own still-ringing voices and poison the
    // read across a chord change. Recent HARP onsets (folded to pitch-class) still corroborate.
    //   `onsets` = [{p, vs}]: p is the onset pitch, vs is the VOICE indices the step pattern fires at
    //   that onset's step (supplied by the rhythm controller; empty when the phase isn't known yet or a
    //   pot drives the rhythm settings). vs powers the sequence match that disambiguates relative/dim
    //   chords; with vs empty it degrades to pure bare-note coverage (the prior behaviour).
    // Finds (button, type, voicing, Δ): Δ is the live transpose offset vs the dump, a UNIFORM shift, so
    // one Δ models transpose (addr 30); KEY (addr 35) is a non-uniform per-button remap, NOT modelled.
    function identifyChord(onsets, prev) {
      // accept either rich onsets {p, vs} or a bare pitch array (no pattern info → vs null → bare matching)
      onsets = (onsets || []).map(o => (typeof o === "number" ? { p: o, vs: null } : o)).filter(o => o && o.p != null);
      const want = Array.from(new Set(onsets.map(o => o.p)));   // distinct onset pitches (bare coverage)
      const now = Date.now();
      const harpPc = new Set();                                                   // harp pitch-classes
      for (const h of recentHarp) if (now - h.t <= EVID_TTL) harpPc.add(((h.note % 12) + 12) % 12);
      if (!want.length && !harpPc.size) return null;
      // pitch-classes actually heard (onsets + recent harp), feeds the diagnostic-tone gate below
      const pcHeard = new Set(want.map(p => ((p % 12) + 12) % 12));
      for (const pc of harpPc) pcHeard.add(pc);

      // CLOSED-SEARCH (positional) mode. The arpeggio is an "automated harp": the controller tags each
      // onset with the chord VOICE indices (vs) the step pattern fired, but ONLY when the rhythm phase is
      // locked and no pot drives the pattern (else vs is empty). That's exactly when each onset's POSITION
      // in the chord (root/3rd/5th/♭7/…) is trustworthy, like a harp string's known note. When positional
      // we rank by that position (seq) FIRST and skip the anti-flicker stickiness, so the read tracks the
      // actually-fired voices momentarily (a ♭7 onset IS a 7th); with no vs we fall back to fuzzy coverage.
      const positional = onsets.some(o => o.vs && o.vs.length);

      const prevKey = (prev && prev.notes) ? prev.notes.join(",") : null;        // hysteresis on ties
      // burst multiplicity: a step can sound the same pitch on TWO voices at once (a slash voicing
      // whose bass collides with a chord tone: C6/G at voicing 4 doubles G4); the controller tags
      // each onset with how many times its pitch sounded in its burst. A pitch played more times
      // than a chord has voices carrying it is evidence AGAINST that chord, octave-exact or not.
      const countIn = (arr, p) => { let c = 0; for (const n of arr) if (n === p) c++; return c; };
      const burstM = new Map();
      for (const o of onsets) { const m = o.m || 1; if (m > (burstM.get(o.p) || 0)) burstM.set(o.p, m); }

      // dominance anchor: the NEWEST onset the previous chord cannot place (octave-exact, multiset).
      // Not simply the last onset. A step fires its voices as one burst in arbitrary arrival order,
      // so the distinguishing outsider (D7's C against a D6 prev) is rarely the literal last element.
      let trig = null;
      if (prevKey) {
        const ps = new Set(prev.notes);
        for (let i = onsets.length - 1; i >= 0; i--) {
          const o = onsets[i];
          if (!ps.has(o.p) || (o.m || 1) > countIn(prev.notes, o.p)) { trig = o.p; break; }
        }
      }

      // a live transpose Δ is only trusted with real corroboration (a full harp strum); a sparse rhythm
      // alone stays at Δ=0 so it can't hallucinate a shift. (We do NOT consult the chord-port held notes
      // here. In rhythm they're the arpeggio's own still-ringing voices, not a separate grid press, so
      // trusting them as "authority" mis-fixes the chord across changes.)
      const allowShift = harpPc.size >= HARP_MIN;
      const dMin = allowShift ? -DMAX : 0, dMax = allowShift ? DMAX : 0;

      // scan the precomputed bases (button × type × reachable voicing, incl. a pot-driven addr-120
      // voicing, so a pot-shifted arpeggio identifies like the grid), shifting each by Δ on the fly.
      let best = null, bestB = -1, bestType = null, bestOff = 0, bestRow = s.chordShuf, bestScore = null;
      let bestCov = -1, bestExact = -1, bestHc = 0, bestSeq = 0, bestSharp = false;
      let prevRes = null;   // the previous chord's own fit this round, for sticky hysteresis
      let domBest = null;   // lex-best among candidates that PLACE the triggering onset (dominance rival)
      // a slash result's notes are never generated by this loop (it scans PLAIN chords; the slash
      // spelling is added by the refinement below), so a slash prev matches its PLAIN PARENT here.
      // Otherwise stickiness AND dominance both disengage after an X/Y read and the next burst is
      // decided by raw enumeration order (a C6/G prev lost {A,G,C} to D7).
      const prevSlash = !!(prev && prev.slashButton != null);
      for (const cand of rhythmBases) {
        const base = cand.notes, press = cand.press;
        for (let off = dMin; off <= dMax; off++) {
          const notes = off ? base.map(n => n + off) : base;
          // twins are note-identical — Δ-twins (F7 Δ−3 ≡ D7 Δ0) and now SHARP-twins (E#≡F, B#≡C).
          // A bare notes match would let the wrong spelling claim the sticky hold (E then F reading
          // as E#). Anchor the prev identity to its actual button + sharp: keep the natural F unless
          // the sharp was genuinely the previous read. (Slash prev still matches its PLAIN PARENT.)
          const isPrev = (prevKey && notes.join(",") === prevKey
                            && cand.b === prev.button && cand.sharp === !!prev.sharp)
            || (prevSlash && cand.b === prev.button && cand.type === prev.type && off === (prev.transposeOffset || 0) && cand.row === prev.row);

          // diagnostic-tone gate: a COLORED quality (7/maj7/m7/dim/aug/m6) may only be NAMED while its
          // signature tone is actually being heard. Never inferred from a non-diagnostic decoration that
          // merely differs between types (the Cm→Cdim trap). notes[0] is the root voice. No prev-exemption:
          // momentary semantics mean a color whose tone has left the window should DEMOTE (D7→D6), not persist.
          const sig = TYPE_SIG[cand.type];
          if (sig != null && !pcHeard.has(sigPc(cand.b, cand.type, s, cand.sharp, notes[0]))) continue;
          const set = new Set(notes);
          let exact = 0; for (const p of want) if (set.has(p)) exact++;          // octave-exact onset coverage
          let hc = 0; if (harpPc.size) { const sPc = new Set(notes.map(n => (((n % 12) + 12) % 12))); for (const pc of harpPc) if (sPc.has(pc)) hc++; }
          const cov = exact + hc;

          // sequence match: # onsets that land on a voice the step pattern actually FIRED, i.e. this
          // candidate's note for one of that step's voices equals the onset. Rewards the chord whose
          // voice STRUCTURE fits the pattern (F's root played at the root step beats Dm; Cm's 5th beats
          // Cdim's), resolving relative/dim ambiguities bare coverage ties on. 0 when vs is empty.
          let seq = 0; for (const o of onsets) { const vs = o.vs; if (vs) for (let j = 0; j < vs.length; j++) if (notes[vs[j]] === o.p) { seq++; break; } }

          // rank by the shared lexLess (smaller wins). POSITIONAL (pattern known): position (seq) is
          // authoritative → seq → coverage → octave-exact → presses → |Δ| → prev. FUZZY (no pattern):
          // coverage leads, seq only breaks ties. Negate maximised terms; ties keep first.
          // final term prefers the NATURAL reading on an exact tie, so a real sharp chord (better
          // coverage) still wins but a natural chord that ties its sharp enharmonic (C ≡ B#) keeps
          // the natural name. Mirrors matchChord's `c.sharp ? 1 : 0` tiebreak.
          const score = positional
            ? [-seq, -cov, -exact, press, Math.abs(off), isPrev ? 0 : 1, cand.sharp ? 1 : 0]
            : [-cov, -exact, -seq, press, Math.abs(off), isPrev ? 0 : 1, cand.sharp ? 1 : 0];
          if (!best || lexLess(score, bestScore)) { best = notes; bestScore = score; bestB = cand.b; bestType = cand.type; bestOff = off; bestRow = cand.row; bestCov = cov; bestExact = exact; bestHc = hc; bestSeq = seq; bestSharp = cand.sharp; }

          // dominance rival: lex-best among candidates that PLACE the anchor onset (at its burst
          // multiplicity). Extra last term: on a full tie keep the previous chord's ROOT. Dominance
          // is about COLOR flips (D6↔D7, F6↔Fmaj7); a root change must win on real evidence, not
          // enumeration order (G7 vs F6).
          if (trig != null && set.has(trig) && countIn(notes, trig) >= (burstM.get(trig) || 1)) {
            const dScore = score.concat(prev && cand.b === prev.button ? 0 : 1);
            if (!domBest || lexLess(dScore, domBest.dScore)) domBest = { notes, button: cand.b, type: cand.type, off, row: cand.row, cov, exact, hc, seq, sharp: cand.sharp, dScore };
          }

          // Δ-twins are note-identical (F7 Δ−3 ≡ D7 Δ0), so "last match wins" would hand the sticky
          // hold a far-shifted twin's button/grid cell; keep the prev fit nearest Δ=0 instead
          if (isPrev && (!prevRes || Math.abs(off) < Math.abs(prevRes.off))) prevRes = { notes, button: cand.b, type: cand.type, off, row: cand.row, cov, exact, hc, seq, sharp: cand.sharp };
        }
      }

      // EXPLANATION DOMINANCE (FUZZY, spec: MINICHORD-REFERENCE.md §10.4): the sticky margin may
      // only arbitrate between candidates that both PLACE the evidence. If the previous chord cannot
      // place an onset at all (octave-exact) while some candidate places it plus all-but-≤1 of the
      // distinct onsets, that candidate takes the read NOW, no margin: two chords can differ in
      // exactly ONE exact pitch (D6/D7: B vs C) and a margin would swallow precisely that
      // distinguishing onset. All-but-one (not all) because the rolling
      // onset window straddles a chord change, so the outgoing chord's tone lingers. Judged on
      // octave-exact onsets only; harp pitch-classes aren't octave-exact, so they stay advisory
      // (cov) and never grant or veto a dominance flip. Momentary flips are CORRECT here: they
      // mirror what the pattern is actually playing (same semantics the positional path has).
      const dominated = !positional && trig != null && prevRes && best
        && domBest && domBest.exact >= want.length - 1;
      if (dominated) {
        best = domBest.notes; bestB = domBest.button; bestType = domBest.type; bestOff = domBest.off; bestRow = domBest.row; bestCov = domBest.cov; bestExact = domBest.exact; bestHc = domBest.hc; bestSharp = domBest.sharp;
      }

      // STICKINESS (FUZZY mode only): keep the previous chord unless a rival clearly beats it (by > STICK
      // on coverage, octave-exact, OR pattern-consistency). Stops flicker between near-equivalent chords
      // (D vs Bm). Skipped when POSITIONAL (the fired-voice verdict is authoritative and momentary)
      // and when DOMINATED (above): a chord that can't place the newest onset has no sticky claim on it.
      else if (!positional && prevRes && best && (bestCov - prevRes.cov) <= STICK_MARGIN && (bestExact - prevRes.exact) <= STICK_MARGIN && (bestSeq - prevRes.seq) <= STICK_MARGIN) {
        best = prevRes.notes; bestB = prevRes.button; bestType = prevRes.type; bestOff = prevRes.off; bestRow = prevRes.row; bestExact = prevRes.exact; bestHc = prevRes.hc; bestSharp = prevRes.sharp;
      }

      // accept only a clean fit. The bucket notes must fit (≤1 stray) and we need ≥2 pieces of evidence
      // total. The HARP is a strong source of truth (12 strings ≈ the whole scale), so a sparse rhythm,
      // even a lone root, can be NAMED when a harp strum (or the held chord, now in the bucket)
      // corroborates it; alone, a single note isn't enough to name a chord (the playhead still locks on timing).
      if (want.length) {
        if (bestExact < want.length - 1) return null;
        if (bestExact + bestHc < 2) return null;
        if (bestExact < 2 && bestHc < HARP_MIN) return null;
      } else if (bestCov < HARP_MIN) return null;

      // slash refinement: a slash chord swaps one voice for another column's bass. Adopt the "X/Y"
      // spelling when that bass note is genuinely among the played onsets and improves coverage, OR
      // when it resolves a MULTISET violation at equal coverage: a burst sounding a pitch on more
      // voices than the plain chord carries it (C6/G at voicing 4 doubles G4: the slash bass lands
      // on the 5th; the plain C6 can produce one G4, never two). The plain chord stays plain unless
      // the bass voice is really in the arpeggio (simplest reading).
      let bestSlash = null;
      if (want.length && best) {
        const mviol = arr => { let v = 0; burstM.forEach((m, p) => { v += Math.max(0, m - countIn(arr, p)); }); return v; };
        const baseSet = new Set(best);
        let slashExact = 0; for (const p of want) if (baseSet.has(p)) slashExact++;   // plain chord's onset coverage
        let slashViol = mviol(best);                                                  // occurrences it can't voice
        for (let sb = 0; sb < 7; sb++) {
          if (sb === bestB) continue;
          const sn = voiceSet(bestB, CHORD[bestType], s, { row: bestRow, sharp: bestSharp, slash: { button: sb } }).map(n => n + bestOff);
          const set = new Set(sn);
          let ex = 0; for (const p of want) if (set.has(p)) ex++;
          const v = mviol(sn);
          if (ex > slashExact || (ex === slashExact && v < slashViol)) { slashExact = ex; slashViol = v; bestSlash = sb; best = sn; }
        }
      }
      return { notes: best, button: bestB, type: bestType, transposeOffset: bestOff, slashButton: bestSlash, row: bestRow, sharp: bestSharp };
    }

    // the rhythm controller calls this when its playhead locks/unlocks: while locked the grid shows
    // the fingerprinted chord (slash tint) instead of the live detector's guesses.
    function setRhythmActive(on) {
      on = !!on;
      if (on === rhythmActive) return;
      rhythmActive = on;
      if (on) {
        // a reading still waiting out its hold would land on the rhythm's tint and announce a chord
        if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
        pendingCand = null;
        scheduleTint();
      }
      else { if (tintTimer) { clearTimeout(tintTimer); tintTimer = null; } rhythmChord = null; paintChord(); }
    }

    // tint the chord grid for a (button, type, slash) chord, the bank-hue "slash" highlight shown
    // while rhythm is locked. Repaints only on a real change. Used by BOTH the rhythm controller and
    // the harp (so a strum lights the grid instantly, not on the next rhythm onset).
    function tintGrid(button, type, slashButton) {
      let target = null;
      if (button != null && type != null) {
        if (button < 0 || button > 6) return;
        target = { button, type, slash: slashButton != null ? { button: slashButton } : null };   // canonical chord
      }
      const same = (!target && !rhythmChord) ||
        (target && rhythmChord && rhythmChord.button === target.button && rhythmChord.type === target.type && slashBtn(rhythmChord) === slashBtn(target));
      if (same) return;
      rhythmChord = target;
      if (rhythmActive) scheduleTint();   // debounced: a tint gone within TINT_DEBOUNCE never paints
    }

    // the rhythm controller passes the chord it fingerprinted (button + type + Δ + slash). harp > rhythm:
    // while a harp note is recent the harp owns the readout, tint AND held. The rhythm stands down so
    // it can't change the key out from under a strum. (The harp drives the tint from setHarpLit.)
    function showRhythmChord(button, type, off, slashButton, sharp) {
      sharp = !!sharp;
      if (button == null || type == null) { tintGrid(null); return; }   // keep the last readout shown
      // trace what the rhythm playhead decided and whether we apply it, logged on change so we can see
      // a missed slash / a chord the harp-priority swallows. (harp owns the readout for HARP_PRIORITY_MS
      // after a strum, and owns its root so a strum's reading isn't yanked away.)
      if (dbg()) {
        const blk = (Date.now() - harpReadT) < HARP_PRIORITY_MS ? "harp-owns-all"
          : (harpBtn != null && button === harpBtn && slashButton == null) ? "harp-owns-root" : null;
        const k = button + "/" + type + "/" + slashButton + "/" + blk;
        if (k !== lastRhythmShow) {
          lastRhythmShow = k;
          console.log(`[Play] rhythm → ${BTN_NAMES[button] || "?"}${TYPE_NAME[type] != null ? TYPE_NAME[type] : type}`
            + `${slashButton != null ? "/" + (BTN_NAMES[slashButton] || "?") : ""} Δ${off}`
            + (blk ? ` [NOT applied: ${blk}]` : " [applied → grid+harp]"));
        }
      }
      if ((Date.now() - harpReadT) < HARP_PRIORITY_MS) return;          // harp owns everything right now
      // harp > rhythm: the harp owns its ROOT. The rhythm can't override the harp's reading of the same
      // root (so a harp E6 never auto-switches to a rhythm E7). It only takes over on a DIFFERENT root
      // (a real chord change), OR to ADD a slash the harp can't detect (the bass fits the plain voicing).
      if (harpBtn != null && button === harpBtn && slashButton == null) return;
      if (slashButton == null) harpBtn = null;
      if (rhythmActive) setReadoutChord(button, type, off, slashButton, sharp);
      tintGrid(button, type, slashButton);
      if (rhythmActive) {   // keep the harp strings in tandem with the arpeggio's chord
        held = { button, type, sharp, slash: slashButton != null ? { button: slashButton } : null };
        harpHeld = null;    // a rhythm-applied chord is a fresh full context; any desync is over
        relabelHarp();
        emitChord("inferred");
      }
    }

    setConnected(false);
    relabel();

    // clear() is intentionally not exported; setConnected(false) is the only caller.
    // spellSounding gives {letter, alt} for a sounding note, or null when the
    // engine has not worked out what is being played — callers fall back then
    const spellSounding = (role, midi) => spellMap.get(role + ":" + midi) || null;
    return { el: root, rebuild, onNote, onBend, setSpelling, setConnected, identifyChord, setRhythmActive, showRhythmChord, setHarpShape, spellSounding };
  }

  const VERSION = "play-engine-2026-12-11-r70-review-fixes";
  // boot banner unless diagnostics are silenced; the version is always on window.DeviceMap.version
  try { if (logOn()) console.info("[Play] device-map engine", VERSION); } catch (e) {}

  // ---- one-command log capture (for sharing a debug session) ---------------
  // DeviceMap.startCapture() arms a SILENT [Play] log buffer; reproduce the issue (play harp / rhythm),
  // then DeviceMap.dumpLog() copies the whole session to the clipboard (and returns it) to paste/share.
  function startCapture() {
    capturing = true; playLog.length = 0;
    try { console.info("[Play] capture ON — reproduce the issue, then run DeviceMap.dumpLog()"); } catch (e) {}
    return "capturing";
  }
  function dumpLog() {
    const text = playLog.join("\n");
    try { if (typeof navigator !== "undefined" && navigator.clipboard) navigator.clipboard.writeText(text); } catch (e) {}
    try { console.info(`[Play] dumped ${playLog.length} captured lines${text ? " — copied to clipboard" : " (none — call DeviceMap.startCapture() first)"}`); } catch (e) {}
    return text;
  }
  window.DeviceMap = { create, version: VERSION, startCapture, dumpLog };
})();
