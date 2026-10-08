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
  const s = rimDistance(geo.rx, geo.ry, thetaB, thetaT)
  const a = thetaT * DEG
  const pt = (d) => [geo.cx + d * Math.cos(a), geo.cy - d * Math.sin(a)]
  const r2 = (p) => `${Math.round(p[0] * 100) / 100} ${Math.round(p[1] * 100) / 100}`

  if (b.tail.kind === 'T') {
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

  // kind C — the thought tail: 3 tapering circles from the rim outward
  // (the owner's "smaller circles of tapering size" — never pointy).
  const r1 = 0.26 * m
  const r2r = 0.17 * m
  const r3r = 0.10 * m
  const d1 = s + 0.55 * r1
  const d2 = d1 + 0.75 * r1 + 0.55 * r2r
  const d3 = d2 + 0.75 * r2r + 0.55 * r3r
  const circles = [
    { cx: geo.cx + d1 * Math.cos(a), cy: geo.cy - d1 * Math.sin(a), r: r1 },
    { cx: geo.cx + d2 * Math.cos(a), cy: geo.cy - d2 * Math.sin(a), r: r2r },
    { cx: geo.cx + d3 * Math.cos(a), cy: geo.cy - d3 * Math.sin(a), r: r3r },
  ].map(c => ({ cx: Math.round(c.cx * 100) / 100, cy: Math.round(c.cy * 100) / 100, r: Math.round(c.r * 100) / 100 }))
  return { t: null, circles }
}

// The THOUGHT body — a cloud: N quadratic bumps around the (unrotated)
// ellipse. Each bump's control point is pushed out by a per-bump scale that
// VARIES strongly in [0.95, 1.38] (a sin-hash of the bump index + the
// bubble's optional `seed`) AND its mid-angle is JITTERED by a second hash,
// so the bumps are neither uniform nor evenly spaced — the owner's 2026-09-28
// pt 3: the BOTTOM of the cloud used to read as a plain ellipse; the inward
// dips (scale < 1) + the angular jitter break the smooth arc everywhere, not
// just at the top. A pure function (NO Math.random) — identical input gives
// identical output (test-locked). Rendered INSIDE the bubble's rotate(−θ)
// group, like the ellipse.
export function cloudPath(geo, bumps = 12, seed = 0) {
  const N = Math.max(3, Math.floor(bumps))
  const P = (a) => [geo.cx + geo.rx * Math.cos(a), geo.cy - geo.ry * Math.sin(a)]
  const f = (v) => Math.round(v * 100) / 100
  const h = (n) => 0.5 + 0.5 * Math.sin(n * 12.9898 + seed * 78.233)
  const parts = [`M ${f(P(0)[0])} ${f(P(0)[1])}`]
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * 2 * Math.PI
    const a1 = ((i + 1) / N) * 2 * Math.PI
    // Per-bump scale in [0.95, 1.38] (inward dips + outward bulges) and a
    // per-bump angle jitter (±35% of one slot) — two independent hashes.
    const scale = 0.95 + h(i + 1) * 0.43
    const jitter = (h(i + 101) - 0.5) * (2 * Math.PI / N) * 0.35
    const am = (a0 + a1) / 2 + jitter
    const mx = geo.cx + scale * geo.rx * Math.cos(am)
    const my = geo.cy - scale * geo.ry * Math.sin(am)
    const p1 = P(a1)
    parts.push(`Q ${f(mx)} ${f(my)} ${f(p1[0])} ${f(p1[1])}`)
  }
  parts.push('Z')
  return parts.join(' ')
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
