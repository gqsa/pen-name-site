// B17 substep 2 (revised) — pure, DOM-free geometry for the preview bubble
// overlay.
//
// Everything here is a deterministic function of the bubble object + the
// page's unit space, so the whole layout is unit-testable with no browser
// (see scratch/test-b17-bubbleview.mjs). The overlay SVG renders in this
// exact space: viewBox "0 0 100 pageH", preserveAspectRatio "none", where
// pageH = 100 · (imgNaturalH / imgNaturalW). One unit = width/100 px on
// BOTH axes, so an ellipse with rx/ry in units keeps its true aspect.
//
// Conventions (locked in b17.md + the owner's 2026-09-28 revision):
//  - Angles are MATH convention: 0° = right, 9° = up, positive
//    counter-clockwise. Screen (y-down) direction for angle θ is
//    (cos θ, −sin θ). The SVG rotation for a bubble rotated θ is
//    rotate(−θ, cx, cy) (SVG's rotate is clockwise-positive).
//  - The TAIL angle is ABSOLUTE page space (it does NOT rotate with the
//    bubble). The tail's SHAPE follows the bubble TYPE (speech = the merged
//    pointy outline, thought = the tapering circles); the stored T/C letter
//    only carries the angle — the renderer coerces the kind by type.
//  - The bubble's (x, y) anchor is its BOTTOM-LEFT CORNER, in page
//    percentages (x % of width, y % from the bottom edge) — the dialect.
//  - SIZE = the bubble's WIDTH as a % of the MAX width (MAX_W = 50 units =
//    half the page width): rx = size/100 · MAX_W / 2, and ry = rx · h/w
//    (the W:H aspect). Size is 1–200 (the owner's revision: "twice that
//    size too"). The text fits inside it — never the other way round.
//  - NO CLIPPING (the owner's 9.1/9.2): the text box is the axis-aligned
//    rectangle INSCRIBED in the stroke-offset ellipse (10px inset) — with a
//    CLOSED-FORM ROTATION CORRECTION for rotated W≠H bubbles (the corners
//    are tested against the rotated offset ellipse and the box is scaled by
//    1/√f) — the font shrinks from the default (fontsize) to the floor
//    (fmin), and if the floor still can't hold the text, fitBubble reports
//    the remainder (overflowText) so the caller splits it into the next
//    carousel bubble. Nothing is ever cut off.
//  - The overhang is ≤ half a radius (owner's revision pt 12): the center is
//    clamped to [half-radius, page − half-radius] on each axis.
//  - Inline formatting (the owner's markers): *bold* / /italic/ /_underline_
//    /~strike~ — see parseInline (stackable in any order; an unpaired marker
//    renders as a literal character).

const DEG = Math.PI / 180

// The MAX bubble width, in units (50 = half the 100-unit page width). A
// bubble of size 100 spans the middle half of the page width; size 200 spans
// the WHOLE page width (the owner's revision: text at least twice the old
// max).
export const MAX_W = 50

// Dialogue type sizes, in units (1 unit = 1% of the page width).
// The fontsize parameter (1–200, default 50) maps linearly to the DEFAULT
// font: font = clamp(fontsize · 0.06, FONT_MIN, FONT_MAX) (50 → 3.0). The
// fmin parameter (1–200, default 30) maps to the shrink-to-fit FLOOR the
// same way, capped at the default. Below the floor, only the post-render
// DOM verification pass (the owner's "simple check") may shrink further.
export const FONT_STD = 3.0
export const FONT_MIN = 1.5
export const FONT_MAX = 12.0
// The 10px STROKE INSET (the owner's 9.2 rule): the text never comes closer
// than 10px to the bubble's stroke. The text box is the axis-aligned rect
// inscribed in the stroke-offset ellipse (rx−mu, ry−mu) — its CORNERS land
// exactly on that offset ellipse, so the corner clearance is exactly 10px
// (the tightest point; edge midpoints are further out).
export const STROKE_INSET_PX = 10
// Average character width ≈ 0.52 · font (a comic face is wide); line height
// = 1.25 · font.
const CHAR_W = 0.52
const LINE_H = 1.25

// clamp one numeric field to [lo, hi], falling back to the default when not finite
function num(v, d, lo, hi) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d
}

// The default a NEW bubble gets (placement appends exactly this, then arms
// the editor on it). The key order is the lock-step wire contract shared
// with the server's normBubble and the dialect parse — do not reorder.
// (error/raw are absent here — only BROKEN bubbles carry them.)
export const DEFAULT_BUBBLE = {
  type: 1, size: 40, fontsize: 50, fmin: 30, x: 50, y: 50, w: 2, h: 1,
  rotation: 0, stroke: 1, tail: null, text: '', orient: 'H', car: 1,
}

// Normalize ANY input to the stable wire shape (the key order is the
// lock-step contract shared with the server — do not reorder). A BROKEN
// bubble (error === true + a raw string — a `>>` line that failed the full
// parse) passes its raw line through verbatim (round-trip).
export function clampBubble(b = {}) {
  const o = (b && typeof b === 'object') ? b : {}
  const type = Number(o.type) === 2 ? 2 : (Number(o.type) === 3 ? 3 : 1)
  const tailKind = (o.tail && typeof o.tail === 'object' && !Array.isArray(o.tail)
    && (o.tail.kind === 'T' || o.tail.kind === 'C' || o.tail.kind === 't' || o.tail.kind === 'c'))
    ? String(o.tail.kind).toUpperCase() : null
  const tail = tailKind ? { kind: tailKind, deg: num(o.tail.deg, 0, 0, 360) } : null
  const broken = o.error === true && typeof o.raw === 'string'
  const out = {
    type,
    size: num(o.size, 40, 1, 200),
    fontsize: num(o.fontsize, 50, 1, 200),
    fmin: num(o.fmin, 30, 1, 200),
    // x/y are the bottom-left ANCHOR as page %s. They are allowed to run
    // OUTSIDE [0,100] (a generous [-100,200]) so a bubble may overhang any
    // edge by up to half a radius — SYMMETRICALLY, in all four directions
    // (owner's revision pt 10). The renderer re-clamps the CENTER to
    // [half-radius, page − half-radius], so the actual overhang is always ≤
    // half a radius regardless of how far the stored anchor sits.
    x: num(o.x, 50, -100, 200),
    y: num(o.y, 50, -100, 200),
    w: num(o.w, 2, 0.1, 1000),
    h: num(o.h, 1, 0.1, 1000),
    rotation: num(o.rotation, 0, 0, 360),
    stroke: num(o.stroke, 1, 0.1, 100),
    tail,
    text: typeof o.text === 'string' ? o.text : (o.text == null ? '' : String(o.text)),
    orient: (typeof o.orient === 'string' && o.orient.toUpperCase() === 'V') ? 'V' : 'H',
    car: num(o.car, 1, 1, 1000),
  }
  if (broken) { out.error = true; out.raw = o.raw }
  return out
}

// ---------------------------------------------------------------------------
// Inline formatting markers (the owner's convention): *bold*, /italic/,
// _underline_, ~strike~ — stackable in any order.
// ---------------------------------------------------------------------------

// The marker char → the run flag it toggles.
const MARKER_FLAGS = { '*': 'b', '/': 'i', '_': 'u', '~': 's' }

// parseInline(text) → the formatting runs [{ text, b, i, u, s }] (b = bold,
// i = italic, u = underline, s = strike-through).
//
// The rule (locked 2026-09-28, owner issue 12): each marker kind PAIRS ITS
// OCCURRENCES IN ORDER — 1st with 2nd, 3rd with 4th, … — so the markers stack
// in ANY order (owner: `*/a/*` ≡ `/*a*/` ≡ `/*a/*` — all put "a" in
// bold+italic); a position's formatting is the UNION of the spans containing
// it. An UNPAIRED marker (an odd count) renders as a literal character —
// nothing is ever eaten.
// Markers do not cross forced newlines (each line is parsed on its own).
// Pure + deterministic (no DOM, no randomness) — unit-testable.
export function parseInline(text) {
  const s = String(text)
  const spans = { b: [], i: [], u: [], s: [] }
  for (const ch of Object.keys(MARKER_FLAGS)) {
    const flag = MARKER_FLAGS[ch]
    const idx = []
    for (let i = 0; i < s.length; i++) if (s[i] === ch) idx.push(i)
    for (let k = 0; k + 1 < idx.length; k += 2) spans[flag].push([idx[k], idx[k + 1]])
  }
  const delim = new Set()
  for (const flag of Object.keys(spans)) {
    for (const [a, b] of spans[flag]) { delim.add(a); delim.add(b) }
  }
  const runs = []
  for (let i = 0; i < s.length; i++) {
    if (delim.has(i)) continue   // a paired marker is a delimiter, never content
    const flags = { b: false, i: false, u: false, s: false }
    for (const flag of Object.keys(spans)) {
      for (const [a, b] of spans[flag]) if (a < i && i < b) flags[flag] = true
    }
    const last = runs[runs.length - 1]
    if (last && last.b === flags.b && last.i === flags.i && last.u === flags.u && last.s === flags.s) {
      last.text += s[i]
    } else {
      runs.push({ text: s[i], ...flags })
    }
  }
  if (runs.length === 0) runs.push({ text: '', b: false, i: false, u: false, s: false })
  return runs
}

// Word-wrap `text` into lines of at most `cpl` characters (spaces wrap; a word
// longer than cpl is hard-chopped). Forced newlines (\n) are preserved.
// (The PLAIN-text wrap — kept for the legacy callers/tests; fitBubble uses
// the run-aware wrapRuns below.)
function chunk(word, cpl) {
  const out = []
  while (word.length > cpl) { out.push(word.slice(0, cpl)); word = word.slice(cpl) }
  out.push(word)
  return out
}

export function wrapText(text, cpl) {
  const c = Math.max(1, Math.floor(cpl))
  const out = []
  for (const forced of String(text).split('\n')) {
    const words = forced.split(' ').filter(w => w !== '')
    if (words.length === 0) { out.push(''); continue }
    let cur = ''
    for (const w of words) {
      for (const p of (w.length > c ? chunk(w, c) : [w])) {
        if (cur === '') cur = p
        else if (cur.length + 1 + p.length <= c) cur += ' ' + p
        else { out.push(cur); cur = p }
      }
    }
    out.push(cur)
  }
  return out
}

// wrapRuns(runs, cpl) → the wrapped lines, each = an array of formatting
// runs. Same word-wrap as wrapText (spaces wrap, long words hard-chop), but
// every character keeps its format flags, so a marker pair that straddles a
// wrap line stays consistent (the line's runs merge adjacent same-format
// characters).
function wrapRuns(runs, cpl) {
  const c = Math.max(1, Math.floor(cpl))
  const chars = []
  for (const r of runs) {
    for (const ch of r.text) chars.push({ ch, b: r.b, i: r.i, u: r.u, s: r.s })
  }
  const lines = []
  let cur = []
  const emit = () => { lines.push(cur); cur = [] }
  const addWord = (w) => {
    if (w.length === 0) return
    if (cur.length === 0) cur = w.slice()
    else if (cur.length + 1 + w.length <= c) {
      const sp = { ch: ' ', b: w[0].b, i: w[0].i, u: w[0].u, s: w[0].s }
      cur = cur.concat(sp, w)
    } else { emit(); cur = w.slice() }
  }
  let word = []
  for (const p of chars) {
    if (p.ch === ' ') { addWord(word); word = [] }
    else word.push(p)
  }
  addWord(word)
  emit()
  return lines.map(line => {
    const out = []
    for (const p of line) {
      const last = out[out.length - 1]
      if (last && last.b === p.b && last.i === p.i && last.u === p.u && last.s === p.s) last.text += p.ch
      else out.push({ text: p.ch, b: p.b, i: p.i, u: p.u, s: p.s })
    }
    if (out.length === 0) out.push({ text: '', b: false, i: false, u: false, s: false })
    return out
  })
}

// The full text (forced newlines included) → the wrapped lines, each an
// array of formatting runs.
function wrapAll(text, cpl) {
  const out = []
  for (const seg of String(text).split('\n')) {
    for (const line of wrapRuns(parseInline(seg), cpl)) out.push(line)
  }
  return out
}

// ---------------------------------------------------------------------------
// The BUBBLE layout — fixed size, default font → shrink to the floor → SPLIT
// (the remainder is reported, never clipped).
// ---------------------------------------------------------------------------

// size (1–200) → the ellipse's rx in units (size = width as % of MAX_W).
export function radiusFromSize(size) {
  return (Math.min(200, Math.max(1, Number(size) || 40)) / 100) * MAX_W / 2
}

// the reverse (a stroke-DRAG resize maps pointer distance → size):
export function sizeFromDist(distUnits) {
  const s = (2 * Math.max(0, distUnits) / MAX_W) * 100
  return Math.min(200, Math.max(1, Math.round(s * 10) / 10))
}

// Fit the bubble: the ellipse from (size, W:H), the center from the
// bottom-left anchor (clamped so the overhang ≤ half a radius), and the text
// (default font → shrink to the floor → the remainder reported for the
// carousel split). pxPerUnit = the preview's rendered width in px per unit
// (the 10px stroke inset needs it; 5 = the 500px fallback). Returns
// everything in unit space:
//   { cx, cy, rx, ry, font, vertical,
//     lines: [{ x, y, runs: [{ text, b, i, u, s }] }],
//     overflow,     // true only when even the floor can't hold the text
//     overflowText, // the remainder the bubble could NOT hold (split it)
//     keptText }    // the text the bubble KEEPS (=== overflowText ? prefix : text)
export function fitBubble(bubble, pageW = 100, pageH = 150, pxPerUnit = 5) {
  const b = clampBubble(bubble)
  const rx = radiusFromSize(b.size)
  const ry = Math.max(0.2, rx * (b.h / b.w))
  // Anchor (bottom-left corner, % of the page) → center.
  const Ax = (b.x / 100) * pageW
  const by = pageH * (1 - b.y / 100)
  let cx = Ax + rx
  let cy = by - ry
  // Overhang ≤ half a radius on each axis (the owner's rule): the center may
  // sit as close as half a radius to an edge — never closer.
  cx = Math.min(Math.max(cx, 0.5 * rx), pageW - 0.5 * rx)
  cy = Math.min(Math.max(cy, 0.5 * ry), pageH - 0.5 * ry)

  // The text box: the axis-aligned rect inscribed in the stroke-offset
  // ellipse — the owner's 10px rule. mu = 10px in units; the rect's
  // half-extents a=(rx−mu)/√2, b_=(ry−mu)/√2 put its CORNERS exactly on the
  // offset ellipse (the tightest clearance = exactly 10px to the stroke).
  //
  // ROTATION CORRECTION (the owner's 9.2 "simple check" made closed-form):
  // for a ROTATED ellipse with W ≠ H the unrotated inscribed rect's
  // off-diagonal corners poke OUTSIDE the offset ellipse. A corner (u, v)
  // lies in the rotated ellipse (semi-axes A = rx−mu, B = ry−mu, turned θ)
  // iff, in the ellipse's local frame, ((u·c + v·s)/A)² + ((v·c − u·s)/B)²
  // ≤ 1 (c = cos θ, s = sin θ). The two corner diagonals give f1 and f2;
  // the largest similar rect that fits is scaled by k = 1/√max(1, f1, f2).
  // (max(f1, f2) is invariant under θ → −θ, so the y-down page frame and
  // the math frame agree.)
  const ppu = Math.max(0.5, Number(pxPerUnit) || 5)
  const mu = STROKE_INSET_PX / ppu
  const Aoff = rx - mu
  const Boff = ry - mu
  let aHalf = Math.max(0.1, Aoff / Math.SQRT2)
  let bHalf = Math.max(0.1, Boff / Math.SQRT2)
  if (Aoff > 0.2 && Boff > 0.2) {
    const th = b.rotation * DEG
    const c = Math.cos(th)
    const s = Math.sin(th)
    const f1 = Math.pow(aHalf * c + bHalf * s, 2) / (Aoff * Aoff)
      + Math.pow(bHalf * c - aHalf * s, 2) / (Boff * Boff)
    const f2 = Math.pow(aHalf * c - bHalf * s, 2) / (Aoff * Aoff)
      + Math.pow(aHalf * s + bHalf * c, 2) / (Boff * Boff)
    const f = Math.max(1, f1, f2)
    if (f > 1) {
      const k = 1 / Math.sqrt(f)
      aHalf *= k
      bHalf *= k
    }
  }
  const vertical = (b.orient === 'V')
  const availW = vertical ? 2 * bHalf : 2 * aHalf
  const availH = vertical ? 2 * aHalf : 2 * bHalf
  const cplOf = (f) => Math.max(1, Math.floor(availW / (CHAR_W * f)))

  // Default font (the requested fontsize) and the shrink floor (the
  // requested fmin, capped at the default — the floor is never BIGGER than
  // the default).
  const fontDef = Math.min(FONT_MAX, Math.max(FONT_MIN, b.fontsize * 0.06))
  const fontFloor = Math.min(fontDef, Math.max(FONT_MIN, b.fmin * 0.06))
  const srcText = (b.text === '') ? '' : b.text
  let font = fontDef
  let linesRuns = srcText === '' ? [] : wrapAll(srcText, cplOf(font))
  let req = linesRuns.length * LINE_H * font
  // Shrink-to-fit (closed-form loop, bounded): each pass drops the font to
  // exactly fit the current line count, re-wraps (the smaller font holds
  // MORE chars per line → the line count can only drop or hold).
  let guard = 0
  while (req > availH + 1e-9 && font > fontFloor + 1e-9 && guard++ < 16) {
    font = Math.max(fontFloor, availH / (linesRuns.length * LINE_H))
    linesRuns = wrapAll(srcText, cplOf(font))
    req = linesRuns.length * LINE_H * font
  }

  // At the floor, if it STILL overflows: keep the MAXIMAL prefix that fits
  // (whole wrapped lines, trimmed word-by-word from the end) and report the
  // remainder as overflowText — the caller (the panel's auto-split) hands it
  // to the next carousel bubble. kMax < 1 → not even one line fits at the
  // floor: keep everything (the post-render DOM pass may shrink below the
  // floor — the owner's "simple check" — nothing is cut off).
  let keptText = srcText
  let overflowText = ''
  if (srcText !== '' && req > availH + 1e-9) {
    const kMax = Math.floor(availH / (LINE_H * font) + 1e-9)
    if (kMax >= 1) {
      let fitText = srcText
      let g2 = 0
      while (fitText.length > 0 && g2++ < 20000 && wrapAll(fitText, cplOf(font)).length > kMax) {
        const lastSpace = fitText.lastIndexOf(' ')
        if (lastSpace <= 0) break   // one unbreakable word → keep it all
        fitText = fitText.slice(0, lastSpace)
      }
      if (fitText.length > 0 && fitText.length < srcText.length
        && wrapAll(fitText, cplOf(font)).length <= kMax) {
        keptText = fitText
        overflowText = srcText.slice(fitText.length).replace(/^\s+/, '')
        linesRuns = wrapAll(keptText, cplOf(font))
        req = linesRuns.length * LINE_H * font
      }
    }
  }
  const overflow = srcText !== '' && req > availH + 1e-9

  // Line centers, vertically centred on the bubble (H: stacked; V: the same
  // stack, the renderer rotates the whole block 90° about the center).
  const lineH = LINE_H * font
  const yTop = cy - ((linesRuns.length - 1) * lineH) / 2
  linesRuns = linesRuns.map((runs, i) => ({ x: cx, y: yTop + i * lineH, runs }))

  return { cx, cy, rx, ry, font, vertical, lines: linesRuns, overflow, overflowText, keptText }
}

// ---------------------------------------------------------------------------
// The TAIL — absolute page space (independent of the bubble's rotation).
// ---------------------------------------------------------------------------

// Boundary distance of the rotated ellipse (rotated θb, math CCW-up) in the
// ABSOLUTE page direction φ (math CCW-up):
//   s(φ) = rx·ry / sqrt((ry·cos(φ−θb))² + (rx·sin(φ−θb))²)
// (the unrotated ellipse's polar radius, with φ measured from the rotated
// x-axis).
function rimDistance(rx, ry, thetaB, phi) {
  const d = (phi - thetaB) * DEG
  return (rx * ry) / Math.sqrt(Math.pow(ry * Math.cos(d), 2) + Math.pow(rx * Math.sin(d), 2))
}

// A point on the ellipse boundary in the absolute page direction φ:
function rimPoint(geo, thetaB, phi) {
  const s = rimDistance(geo.rx, geo.ry, thetaB, phi)
  const a = phi * DEG
  return [geo.cx + s * Math.cos(a), geo.cy - s * Math.sin(a)]
}

// The tail's geometry in page space (the bubble's rotation does NOT affect
// it). Returns:
//   {
//     t: { c1, c2, apex, d } | null,   // kind T — the two rim anchors (the
//                                      // base half-width), the apex, and `d`
//                                      // = the MERGED outline for an ellipse
//                                      // body (long arc c1→c2 + the two
//                                      // chords — one path, no internal line).
//     circles: [{ cx, cy, r }],        // kind C — 3 tapering bubbles along
//                                      // the tail direction.
//   }
//   null when the bubble has no tail.
// NOTE (the 2026-09-28 revision): the caller (the renderer) picks the kind
// from the BUBBLE TYPE — speech → T, thought → C — and passes the coerced
// tail here, so the stored letter only carries the angle (existing content
// self-heals: a thought with a T tail renders circles).
export function tailGeom(bubble, geo) {
  const b = clampBubble(bubble)
  if (!b.tail) return null
  const thetaB = Number(b.rotation) || 0
  const thetaT = Number(b.tail.deg) || 0
  const m = Math.min(geo.rx, geo.ry)
  const a = thetaT * DEG
  const pt = (d) => [geo.cx + d * Math.cos(a), geo.cy - d * Math.sin(a)]
  const r2 = (p) => `${Math.round(p[0] * 100) / 100} ${Math.round(p[1] * 100) / 100}`

  if (b.tail.kind === 'T') {
    // Speech (ellipse body): the tail grows from the ELLIPSE rim — that IS
    // the visible stroke.
    const s = rimDistance(geo.rx, geo.ry, thetaB, thetaT)
    const baseHalf = 0.18 * m
    const tailLen = 0.45 * m
    // δ = the half-angle (DEGREES, like the other angles) whose rim chord
    // ≈ 2·baseHalf (the base width):
    const delta = Math.asin(Math.min(1, baseHalf / s)) / DEG
    const c1 = rimPoint(geo, thetaB, thetaT - delta)
    const c2 = rimPoint(geo, thetaB, thetaT + delta)
    const apex = pt(s + tailLen)
    // The MERGED outline (speech/ellipse bodies): the LONG arc from c1 to c2
    // (sweep 1 = the screen-CW long way, away from the tail) + the two
    // chords. One path, white fill + one stroke → the field + tail are a
    // single continuous outline (no line across the white interior).
    const d = `M ${r2(c1)} A ${geo.rx} ${geo.ry} ${-thetaB} 1 1 ${r2(c2)} L ${r2(apex)} Z`
    return { t: { c1, c2, apex, d }, circles: [] }
  }

  // kind C — the thought tail: 3 DISTINCT tapering circles from the rim
  // outward (the owner's 2026-10-09 reference: a classic thought bubble —
  // separate dots, each with a fully visible outline, tapering large→small;
  // NOT a fused blob — every dot clears the rim and its predecessor by a
  // visible gap).
  const r1 = 0.27 * m
  const r2r = 0.16 * m
  const r3r = 0.095 * m
  // Thought: the dots start OUTSIDE the VISIBLE cloud — the CLOUD rim in
  // the tail direction. The inscribed ellipse rim (the old start) sits
  // well inside the puffs, so the first dot overlapped the cloud (the
  // owner's round-10 list). Dot radii/gaps are unchanged.
  const s = cloudRim(geo, thetaB, thetaT)
  const d1 = s + 0.30 * r1 + r1
  const d2 = d1 + r1 + 0.45 * r2r + r2r
  const d3 = d2 + r2r + 0.55 * r3r + r3r
  const circles = [
    { cx: geo.cx + d1 * Math.cos(a), cy: geo.cy - d1 * Math.sin(a), r: r1 },
    { cx: geo.cx + d2 * Math.cos(a), cy: geo.cy - d2 * Math.sin(a), r: r2r },
    { cx: geo.cx + d3 * Math.cos(a), cy: geo.cy - d3 * Math.sin(a), r: r3r },
  ].map(c => ({ cx: Math.round(c.cx * 100) / 100, cy: Math.round(c.cy * 100) / 100, r: Math.round(c.r * 100) / 100 }))
  return { t: null, circles }
}

// The THOUGHT body — a puffy cloud. The owner's 2026-10-09 reference:
// "a bunch of semi-circles of varying radii (5 in that example, 1 large,
// 3 medium, 1 small), arranged with their round sides facing OUTWARD at
// VARYING distances from the centre"; the perimeter must be the CIRCLES'
// circumferences, not the fitted ellipse.
//
// The derived constructions of rounds 6-8 (quadratic lobes, the
// ellipse+puff envelope, the seeded circle-union) were all rejected —
// "it's pure luck whether you make an acceptable arrangement or not".
// So the owner TUNED THE SHAPE HIMSELF in an interactive playground
// (scratch/cloud-tuner.html, the exact math of this file) and handed back
// the numbers. The shape is now a LOCKED DATA CONSTANT — no seed, no hash,
// no per-call randomness: what he approved is what ships.
//
//   Puffs in unit space (the 20x10 ellipse, y-up), from the owner's
//   2026-10-09 export: [x, y, r] at the listed angles.
//     [ 17.656,   6.601,  12.10 ]  th =  20.5 deg
//     [ -1.521,   1.299,  18.95 ]  th = 139.5 deg
//     [ -12.565, -4.204,  12.85 ]  th = 198.5 deg
//     [  3.622,  -5.577,  16.40 ]  th = 303.0 deg
//     [ 18.908,  -3.334,   9.35 ]  th = 350.0 deg
//
//   ROUND 11 (the HUG rule, owner 2026-10-10, FINAL): the tuned cloud above
//   is a LOCKED design — the only transform allowed is a RIGID SIMILARITY
//   (uniform scale s + a translation, every distance * s; the shape stays
//   EXACTLY what he tuned, notches and bulges included) chosen so its left
//   and right extremes sit exactly on the 20x10 base rim (x = +-20 — his
//   point checks) and its top/bottom extreme midpoint sits on the base
//   center, so the text (centered on the base center) is centered on the
//   visible stroke in BOTH axes. The text box (inscribed in the 18x8 offset
//   ellipse, centered on the base center) stays locked inside: verified
//   grid-wise, min clearance >= 10px at ppu 5. Because geo = the base
//   ellipse in BOTH the speech and thought render, a size-N thought is
//   width-parity with a size-N speech by construction.
//
//   Outline = the outer envelope of the CIRCLE UNION only, sampled as 240
//   rays from the center (far ray-hit t = b + sqrt(b^2-|o|^2+r^2)).
//
//   For a non-2:1 bubble (ry != rx/2) the unit-space curve is affinely
//   mapped to (rx, ry); the affine map preserves "outside the ellipse", so
//   the clearance holds at any aspect. Rendered INSIDE the bubble's
//   rotate(-th) group, like the ellipse.
// The owner-tuned puffs (unit space, 20x10 ellipse, y-up) — LOCKED DATA,
// not derived. See the comment above for the source (his 2026-10-09
// playground export).
export const CLOUD_PUFFS = [
  { x: 17.656, y: 6.601, r: 12.10 },
  { x: -1.521, y: 1.299, r: 18.95 },
  { x: -12.565, y: -4.204, r: 12.85 },
  { x: 3.622, y: -5.577, r: 16.40 },
  { x: 18.908, y: -3.334, r: 9.35 },
]

// The unit-space pipeline, run ONCE at module load (CLOUD_PUFFS is a LOCKED
// data constant, so the result is deterministic): a single RIGID SIMILARITY
// (uniform scale s + translation — every distance * s), so the shape stays
// EXACTLY the owner-tuned design. No per-puff resizing of any kind: the
// first round-11 attempt added a per-ray safety pass that re-sized
// individual puffs to plug rim dips, and the owner REJECTED it — it changed
// the relative puff sizes, i.e. the design itself.
//   s  = 40 / (R - L)           — the left/right POINT CHECKS (his) land
//                                exactly on the base rim (x = +-20);
//   tx = 20 - s*R,
//   ty = -s*(T+B)/2            — the silhouette's extreme midpoints
//                                (left/right AND top/bottom) sit exactly on
//                                the base center, so the text (centered on
//                                the base center) is centered on the visible
//                                stroke in BOTH axes.
// The design is horizontally asymmetric (R = 29.756 vs L = -25.415), so a
// scale about any single point cannot hug BOTH sides — the translation is
// what lands both point checks on the rim while the shape stays constant.
//   bests[k] = the farthest circle-union hit along ray k;
//   s, tx, ty = the rigid similarity — test/debug pins.
export const CLOUD_UNIT = (() => {
  let R = -Infinity, L = Infinity, T = -Infinity, B = Infinity
  for (const c of CLOUD_PUFFS) {
    R = Math.max(R, c.x + c.r); L = Math.min(L, c.x - c.r)
    T = Math.max(T, c.y + c.r); B = Math.min(B, c.y - c.r)
  }
  const s = 40 / (R - L)
  const tx = 20 - s * R
  const ty = -(s * (T + B)) / 2
  const puffs = CLOUD_PUFFS.map(c => ({ x: s * c.x + tx, y: s * c.y + ty, r: s * c.r }))
  const M = 240
  const bests = new Array(M)
  for (let k = 0; k < M; k++) {
    const a = (k / M) * 2 * Math.PI
    const dx = Math.cos(a), dy = -Math.sin(a) // screen frame (y-down)
    let best = 0
    for (const c of puffs) {
      const ox = c.x, oy = -c.y
      const b = ox * dx + oy * dy
      const disc = b * b - (ox * ox + oy * oy) + c.r * c.r
      if (disc > 0) {
        const t = b + Math.sqrt(disc)
        if (t > best) best = t
      }
    }
    bests[k] = best
  }
  return { puffs, bests, s, tx, ty }
})()

// THE HUG RULE (owner, round 11, FINAL): the bubble's (rx, ry) ellipse IS
// the base ellipse the rendered cloud hugs — the unit cloud is a RIGID
// SIMILARITY (uniform scale + translation) of the owner-tuned design, so
// its left/right extremes sit exactly on the base rim and the silhouette
// is centered on the base center in BOTH axes. The design itself is
// untouched (every distance * s — his notches and bulges, constant).
// Consequences:
//  - a size-N thought bubble is WIDTH-PARITY with a size-N speech bubble
//    by construction (both render from the same (rx, ry); the thought's
//    cloud spans exactly 2*rx, the speech's ellipse exactly 2*rx);
//  - the text box (inscribed in the 18x8 offset ellipse, centered on the
//    base center) keeps its >= 10px clearance to the VISIBLE stroke
//    (the box is verified locked inside the puff union; affine maps
//    preserve it at any aspect);
//  - the rendered cloud is the unit outline scaled 1:1 onto (rx, ry) — no
//    m-factor — so the round-10 "cloud far bigger than the speech" gap is
//    gone and the stroke is centered on the text in both axes.
// The shape itself (CLOUD_PUFFS) is the owner-tuned lock — ONLY the rigid
// similarity (s, tx, ty) moves it.
export function cloudPath(geo) {
  const { bests } = CLOUD_UNIT
  const kx = geo.rx / 20
  const ky = geo.ry / 10
  const M = bests.length
  const f = (v) => Math.round(v * 100) / 100
  const parts = []
  for (let k = 0; k < M; k++) {
    const a = (k / M) * 2 * Math.PI
    const dx = Math.cos(a), dy = -Math.sin(a) // screen frame (y-down)
    parts.push(`${k === 0 ? 'M' : 'L'} ${f(geo.cx + kx * bests[k] * dx)} ${f(geo.cy + ky * bests[k] * dy)}`)
  }
  parts.push('Z')
  return parts.join(' ')
}

// The rendered CLOUD's radial extent, from the bubble center, in the
// ABSOLUTE page direction phi (math CCW-up) for a bubble rotated thetaB —
// i.e. where the VISIBLE stroke is in that direction (the inscribed
// ellipse rim sits INSIDE it). The cloud is drawn inside the bubble's
// rotate(-thetaB) group, which turns a local point at math angle a into
// page direction a + thetaB — so the local angle for a page direction phi
// is a = phi - thetaB (the same substitution rimDistance makes for the
// ellipse). Analytic in the post-contract puffs (smooth; the drawn 240-
// sample polygon agrees within the 1.5-degree chord tolerance).
// Used where chrome must clear the VISIBLE cloud (the owner's round-10
// list): the thought tail's circles start outside it, and the armed bin +
// carousel indicator sit on / above it.
export function cloudRim(geo, thetaB, phi) {
  const { puffs } = CLOUD_UNIT
  const a = (phi - thetaB) * DEG
  const dx = Math.cos(a), dy = Math.sin(a) // math frame (y-up)
  let best = 0
  for (const c of puffs) {
    const b = c.x * dx + c.y * dy
    const disc = b * b - (c.x * c.x + c.y * c.y) + c.r * c.r
    if (disc > 0) {
      const t = b + Math.sqrt(disc)
      if (t > best) best = t
    }
  }
  const kx = geo.rx / 20
  const ky = geo.ry / 10
  return best * Math.sqrt(kx * kx * dx * dx + ky * ky * dy * dy)
}

// ---------------------------------------------------------------------------
// Hit-testing (the editor's drag modes).
// ---------------------------------------------------------------------------

// Rotation-aware point-in-ellipse (the bubble is drawn with rotate(−θ, cx, cy),
// so a screen point maps to the unrotated frame by the transposed matrix).
export function pointInBubble(px, py, bubble, geo) {
  const th = Number(bubble.rotation || 0) * DEG
  const dx = px - geo.cx, dy = py - geo.cy
  const c = Math.cos(th), s = Math.sin(th)
  const lx = c * dx - s * dy
  const ly = s * dx + c * dy
  return (lx * lx) / (geo.rx * geo.rx) + (ly * ly) / (geo.ry * geo.ry) <= 1
}

// Is (px, py) within `band` UNITS of the ellipse boundary? (The stroke-DRAG
// resize hit: the band is measured from the rim, in page units — a few % of
// the page width, so it's a usable finger-width on any preview size.)
export function pointInStrokeBand(px, py, bubble, geo, band = 2) {
  const th = Number(bubble.rotation || 0) * DEG
  const dx = px - geo.cx, dy = py - geo.cy
  const c = Math.cos(th), s = Math.sin(th)
  const lx = c * dx - s * dy
  const ly = s * dx + c * dy
  const t = Math.sqrt(Math.pow(lx / geo.rx, 2) + Math.pow(ly / geo.ry, 2))
  const m = Math.min(geo.rx, geo.ry)
  return Math.abs(t - 1) <= band / m
}

// ---------------------------------------------------------------------------
// Anchor ⇄ center (the dialect stores the bottom-left ANCHOR as page %s).
// ---------------------------------------------------------------------------

export function centerFromAnchor(x, y, rx, ry, pageW, pageH) {
  const Ax = (x / 100) * pageW
  const by = pageH * (1 - y / 100)
  return { cx: Ax + rx, cy: by - ry }
}

export function anchorFromCenter(cx, cy, rx, ry, pageW, pageH) {
  return {
    x: ((cx - rx) / pageW) * 100,
    y: (1 - (cy + ry) / pageH) * 100,
  }
}
