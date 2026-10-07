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
// Conventions (locked in b17.md, substep 2 DESIGN + the owner's revision):
//  - Angles are MATH convention: 0° = right, 90° = up, positive
//    counter-clockwise. Screen (y-down) direction for angle θ is
//    (cos θ, −sin θ). The SVG rotation for a bubble rotated θ is
//    rotate(−θ, cx, cy) (SVG's rotate is clockwise-positive).
//  - The TAIL angle is ABSOLUTE page space (it does NOT rotate with the
//    bubble — owner's revision pt 2).
//  - The bubble's (x, y) anchor is its BOTTOM-LEFT CORNER, in page
//    percentages (x % of width, y % from the bottom edge) — the dialect.
//  - SIZE = the bubble's WIDTH as a % of the MAX width (MAX_W = 50 units =
//    half the page width): rx = size/100 · MAX_W / 2, and ry = rx · h/w
//    (the W:H aspect). The size is FIXED — the text fits inside it (standard
//    font → shrink-to-floor → clip), never the other way round (owner's
//    revision pt 3 + 9).
//  - The overhang is ≤ half a radius (owner's revision pt 12): the center is
//    clamped to [half-radius, page − half-radius] on each axis.

const DEG = Math.PI / 180

// The MAX bubble width, in units (50 = half the 100-unit page width). A
// bubble of size 100 spans the middle half of the page width.
export const MAX_W = 50

// Dialogue type sizes, in units (1 unit = 1% of the page width): the
// STANDARD size, and the shrink FLOOR (below it the text is CLIPPED by the
// ellipse — the reader gets a smaller bubble, never a shrinking font
// mid-type — owner's revision pt 9).
export const FONT_STD = 3.0
export const FONT_MIN = 1.5
// The MAX font (fontsize 100 maps here). The fontsize parameter (1–100,
// default 50) maps linearly to the starting font:
//   font = clamp(fontsize · 0.06, FONT_MIN, FONT_MAX)
// (50 → 3.0 = FONT_STD, so the default is unchanged; shrink-to-fit still
// applies below — owner's revision pt 8: an explicit text-size parameter).
export const FONT_MAX = 6.0
// The text box = 80% of the ellipse extent in each direction.
const TEXT_INSET = 0.8
// Average character width ≈ 0.52 · font (a comic face is wide); line height
// = 1.25 · font.
const CHAR_W = 0.52
const LINE_H = 1.25

// clamp one numeric field to [lo, hi], falling back to the default when not finite
function num(v, d, lo, hi) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d
}

// The default a NEW bubble gets (the server's own defaults — placement appends
// exactly this, then arms the editor on it). The key order is the lock-step
// wire contract shared with the server's normBubble — do not reorder.
export const DEFAULT_BUBBLE = {
  type: 1, size: 40, fontsize: 50, x: 50, y: 50, w: 2, h: 1, rotation: 0,
  stroke: 1, tail: null, text: '', orient: 'H',
}

// Normalize ANY input to the stable wire shape (the key order is the lock-step
// contract shared with the server — do not reorder).
export function clampBubble(b = {}) {
  const o = (b && typeof b === 'object') ? b : {}
  const type = Number(o.type) === 2 ? 2 : 1
  const tail = (o.tail && typeof o.tail === 'object' && !Array.isArray(o.tail)
    && (o.tail.kind === 'T' || o.tail.kind === 'C'))
    ? { kind: o.tail.kind, deg: num(o.tail.deg, 0, 0, 360) }
    : null
  return {
    type,
    size: num(o.size, 40, 1, 100),
    fontsize: num(o.fontsize, 50, 1, 100),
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
    orient: (o.orient === 'V') ? 'V' : 'H',
  }
}

// Word-wrap `text` into lines of at most `cpl` characters (spaces wrap; a word
// longer than cpl is hard-chopped). Forced newlines (\n) are preserved.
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

// ---------------------------------------------------------------------------
// The BUBBLE layout — fixed size, standard font, shrink-to-floor, clip.
// ---------------------------------------------------------------------------

// size (1–100) → the ellipse's rx in units (size = width as % of MAX_W).
export function radiusFromSize(size) {
  return (Math.min(100, Math.max(1, Number(size) || 40)) / 100) * MAX_W / 2
}

// the reverse (a stroke-DRAG resize maps pointer distance → size):
export function sizeFromDist(distUnits) {
  const s = (2 * Math.max(0, distUnits) / MAX_W) * 100
  return Math.min(100, Math.max(1, Math.round(s * 10) / 10))
}

// Fit the bubble: the ellipse from (size, W:H), the center from the
// bottom-left anchor (clamped so the overhang ≤ half a radius), and the text
// (standard font → shrink to the floor → overflow flagged for clipping).
// Returns everything in unit space:
//   { cx, cy, rx, ry, font, vertical, lines: [{ text, x, y }], overflow }
export function fitBubble(bubble, pageW = 100, pageH = 150) {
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

  // The text box: 80% of the ellipse extent. For V (vertical) text the
  // WRAP-direction extent is the ellipse's HEIGHT and the LINE-STACK extent
  // its WIDTH; for H it is the other way round.
  const vertical = (b.orient === 'V')
  const availW = vertical ? TEXT_INSET * 2 * ry : TEXT_INSET * 2 * rx
  const availH = vertical ? TEXT_INSET * 2 * rx : TEXT_INSET * 2 * ry
  const cplOf = (f) => Math.max(1, Math.floor(availW / (CHAR_W * f)))

  // Starting font = the requested fontsize (·0.06, clamped to the floor/
  // cap). If the text still doesn't fit at that size, shrink-to-fit below
  // (to FONT_MIN, then clip) — the requested size is honoured when it fits.
  let font = Math.min(FONT_MAX, Math.max(FONT_MIN, b.fontsize * 0.06))
  let lines = (b.text === '') ? [] : wrapText(b.text, cplOf(font))
  let req = lines.length * LINE_H * font
  if (req > availH) {
    // shrink-to-fit (one pass, then re-wrap at the smaller font):
    font = Math.max(FONT_MIN, availH / (lines.length * LINE_H))
    lines = wrapText(b.text, cplOf(font))
    req = lines.length * LINE_H * font
  }
  const overflow = req > availH   // below the floor → the renderer CLIPS

  // Line centers, vertically centred on the bubble (H: stacked; V: the same
  // stack, the renderer rotates the whole block 90° about the center).
  const lineH = LINE_H * font
  const yTop = cy - ((lines.length - 1) * lineH) / 2
  lines = lines.map((t, i) => ({ text: t, x: cx, y: yTop + i * lineH }))

  return { cx, cy, rx, ry, font, vertical, lines, overflow }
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
//     circles: [{ cx, cy, r }],        // kind C — 2–3 tapering bubbles along
//                                      // the tail direction.
//   }
//   null when the bubble has no tail.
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

  // kind C — the thought tail: 2–3 tapering circles from the rim outward.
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
// VARIES deterministically in [1.03, 1.30] — a sin-hash of the bump index +
// the bubble's optional `seed` — so the cloud reads as organic (big and
// small bulges, irregular) rather than a uniform scallop (owner's revision
// pt 5). Mid-angles are evenly spaced; the whole thing is a pure function
// (NO Math.random) so identical input gives identical output (test-locked).
// Rendered INSIDE the bubble's rotate(−θ) group, like the ellipse.
export function cloudPath(geo, bumps = 12, seed = 0) {
  const N = Math.max(3, Math.floor(bumps))
  const P = (a) => [geo.cx + geo.rx * Math.cos(a), geo.cy - geo.ry * Math.sin(a)]
  const f = (v) => Math.round(v * 100) / 100
  const parts = [`M ${f(P(0)[0])} ${f(P(0)[1])}`]
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * 2 * Math.PI
    const a1 = ((i + 1) / N) * 2 * Math.PI
    const am = (a0 + a1) / 2
    // Deterministic per-bump scale in [1.03, 1.30] (a GLSL-style sin-hash):
    const h = 0.5 + 0.5 * Math.sin((i + 1) * 12.9898 + seed * 78.233)
    const scale = 1.03 + h * 0.27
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
