// B18 round 5 — the TEXT MODE engine (serialization + parsing).
//
// Pure functions, no React / no DOM, so they are unit-testable in isolation.
// The comic is the source of truth; text mode is a PROSE-FIRST view over it.
// The text pane renders a comic as a small markdown dialect:
//
//   [media N]            a MEDIA page (image / video / audio), N = its FROZEN
//                        number (assigned in comic order when text mode is
//                        entered; refreshed only on regenerate).
//   > caption line       a TOP caption = a `>` line immediately BEFORE the
//                        marker; a BOTTOM caption = a `>` line immediately
//                        AFTER it.
//   --- <prose> ---      a CAPTION PAGE (a page with no media), fenced
//                        between two `---` divider lines.
//   %% ... %%            a COMMENT (round 6): visible in the text pane, but
//                        STRIPPED before parsing / applying / copying — it
//                        never renders in the preview, never applies to the
//                        comic, and is lost when the text refreshes. Use it
//                        for agent-generated prompts (danbooru / minimax h3)
//                        that sit alongside the story.
//   >> [N] <type>;    a SPEECH BUBBLE on this media page (B17 substep 2,
//   <size>; <font>;    revised 2026-09-28): N = the CAROUSEL INDEX (optional;
//   <x>/<y>; <W:H>;    `>>` = `>>1` = starts a new carousel group; `>>2`,
//   <rot>; <tail>;    `>>3`, … continue the PREVIOUS bubble's group — the
//   <H/V>; "<text>"    group's pages flip at the < i/N indicator under the
//                        bubble). The line sits IMMEDIATELY AFTER the
//                        [media N] marker, BEFORE the bottom captions;
//                        consecutive `>>` lines are multiple bubbles, in
//                        order. Fields: type (1 = speech, 2 = thought,
//                        3 = no-bubble — text only, no body/tail); size =
//                        the bubble's width as % of the MAX width (1–200);
//                        font = the text size as DEFAULT/MIN (1–200 each;
//                        the min is the shrink-to-fit floor, e.g. `60/30`);
//                        x/y = the bubble's bottom-left corner, % of the
//                        page; W:H = the aspect ratio; rot = the whole
//                        bubble's rotation, degrees; tail = EMPTY (no tail)
//                        | T<deg> / C<deg> — the LETTER is cosmetic: the
//                        shape follows the TYPE (speech = the merged pointy
//                        outline, thought = the tapering circles); the
//                        angle is ABSOLUTE page space; H/V = the text
//                        orientation (H horizontal, V vertical); text = the
//                        dialogue, quoted — inline `*bold*` / `/italic/` /
//                        `_underline_` / `~strike~` markers (stackable).
//                        ALL letter params (H/V, T/C) are
//                        case-INSENSITIVE. A `>>` line ANYWHERE else — or
//                        one that doesn't fully parse — is a BROKEN bubble:
//                        it renders greyed with "PARAMETER ERROR. FIX IN
//                        TEXT MODE." (its raw line round-trips verbatim);
//                        the page's other bubbles are NOT lost.
//
// Everything else the owner types is PROSE: it is preserved in the text pane
// but is NOT part of the comic model, so applying never creates or deletes
// from it (the fault-tolerance rule — "treated as prose / ignored").
//
// ROUND-TRIP CONTRACT: comicToMarkdown(comic) → markdownToBlocks(md) →
// (apply) reproduces the same comic. The serializer and parser below agree on
// the format; a blank line separates every block so the top/bottom caption
// ambiguity between two adjacent markers is always resolved.

const MARKER_RE = /^\[media (\d+)\]\s*$/
const FENCE_RE = /^\s*---\s*$/
const CAP_RE = /^>\s?(.*)$/
const isBlank = (s) => s.trim() === ''

// --- B17 substep 2 — the SPEECH-BUBBLE dialect (the `>>` line) --------------
// The canonical line (bubbleToLine's EXACT output — one space per field):
//   >> [car] <type>; <size>; <font>/<fmin>; <x>/<y>; <W:H>; <rotation>; <tail>; <H/V>; "<text>"
//   >> 1; 40; 50/30; 100/100; 2:1; 15; T270; H; "Hi"
//   >>2 1; 40; 50/30; 100/100; 2:1; 15; T270; H; "More"   (carousel page 2)
// car = the optional CAROUSEL INDEX: `>>` ≡ `>>1` = starts a NEW carousel
// group; `>>2`, `>>3`, … continue the PREVIOUS bubble's group (the group's
// pages flip at the < i/N indicator under the bubble). type is 1 (speech),
// 2 (thought) or 3 (no-bubble — text only) ONLY; size (1-200, def 40) and
// font (1-200, def 50 = the 3.0 standard font) are non-negative; fmin = the
// shrink-to-fit floor (1-200, def 30); x/y MAY be negative or > 100 (a
// bubble overhangs a page edge — SYMMETRICALLY, up to half a radius); the
// other numeric fields accept any non-negative number (lenient — the server
// clamps them); the tail is T<deg>, C<deg>, or EMPTY (no tail) — the LETTER
// is cosmetic (the shape follows the TYPE: speech = merged pointy outline,
// thought = tapering circles); the tail's angle is an ABSOLUTE page-space
// angle (0° = right, 90° = up, CCW) — it does NOT rotate with the bubble;
// H/V = the text orientation (H horizontal — default, V vertical); text is
// ALWAYS the last field (quoted). ALL letter params (H/V, T/C) are
// case-INSENSITIVE. The LEGACY 9-field form (no car, bare font, types 1-2)
// still parses, so old content keeps working (it maps to car 1, fmin 30).
// (stroke is wire-shape only — the dialect does not carry it; the parse
// pins it to the server's default of 1, the only value the app can have,
// so a parsed line is the EXACT wire object — key order and all.)
//
// HAZARD the claim loops guard against: `>> …` matches CAP_RE too
// (^>\s?(.*)$ captures "> …"), so a `>>` line would otherwise be swallowed
// as a caption. BUBBLE_PREFIX_RE is the boundary: both caption-claim loops
// STOP at a `>>`-prefixed line, and the bubble run is consumed right after
// the marker, before the bottom captions.
//
// FAULT TOLERANCE (revised 2026-09-28): a `>>` line that does not FULLY
// parse is a BROKEN bubble — it renders greyed with BUBBLE_ERROR_TEXT and
// its raw line round-trips verbatim (the owner fixes it in text mode); the
// page's other bubbles are NOT lost (the old "one bad line orphans the rest"
// behavior is gone).
const NUM = '\\d+(?:\\.\\d+)?'
// x/y are the bottom-left ANCHOR as page %s and MAY be negative or > 100 (a
// bubble overhangs a page edge — symmetrically, up to half a radius), so they
// use a SIGNED number; every other field stays non-negative.
const SIGNED = `(?:-)?${NUM}`
const BUBBLE_PREFIX_RE = /^>>/
// Revised dialect: >> [car] ; type ; size ; font[/fmin] ; x/y ; W:H ; rot ; tail ; H/V ; "text"
// The car prefix is digits glued to `>>` (`>>2`) or absent (`>>`); it is
// separated from the TYPE by a space OR a `;` (both `>>2 1; …` — the
// serializer's own output — and `>>2; 1; …` parse). Group count is 13 and
// lock-step with lineToBubble below: 1=car 2=type 3=size 4=font 5=fmin
// 6=x 7=y 8=w 9=h 10=rot 11=tail 12=orient 13=text.
const BUBBLE_LINE_RE = new RegExp(
  `^>>(\\d+)?(?:\\s+|;)\\s*(1|2|3)\\s*;\\s*(${NUM})\\s*;\\s*(${NUM})(?:\\s*/\\s*(${NUM}))?\\s*;\\s*(${SIGNED})\\s*/\\s*(${SIGNED})\\s*;\\s*(${NUM})\\s*:\\s*(${NUM})\\s*;\\s*(${NUM})\\s*;`
  + `\\s*(T${NUM}|C${NUM}|)\\s*;\\s*(H|V)\\s*;\\s*"(.*)"\\s*$`,
  'i'
)
// Legacy dialect (pre-2026-09-28): >> type ; size ; font ; x/y ; W:H ; rot ; tail ; H/V ; "text"
const BUBBLE_LINE_RE_LEGACY = new RegExp(
  `^>>\\s*(1|2)\\s*;\\s*(${NUM})\\s*;\\s*(${NUM})\\s*;\\s*(${SIGNED})\\s*/\\s*(${SIGNED})\\s*;\\s*(${NUM})\\s*:\\s*(${NUM})\\s*;`
  + `\\s*(${NUM})\\s*;\\s*(T${NUM}|C${NUM}|)\\s*;\\s*(H|V)\\s*;\\s*"(.*)"\\s*$`,
  'i'
)
// The notice a BROKEN bubble renders with (greyed, in the bubble's place of
// its normal text).
export const BUBBLE_ERROR_TEXT = 'PARAMETER ERROR. FIX IN TEXT MODE.'

// lineToBubble(line) → the parsed bubble object, or null when the line is not
// a `>>` bubble line at all (null = prose — the caller treats the line as
// prose; it never creates or deletes anything). A `>>` line that fails BOTH
// the revised and the legacy parse → a BROKEN bubble: the wire shape with
// default geometry, the notice text, error:true, and raw = the line VERBATIM
// (so bubbleToLine round-trips the owner's broken characters untouched).
// The key order is the WIRE shape (server.js normBubble, lock-step):
// type,size,fontsize,fmin,x,y,w,h,rotation,stroke,tail,text,orient,car
// (,error,raw ONLY on broken bubbles) — so applyDoc's JSON.stringify diff
// compares like with like (the dialect cannot express stroke; the app only
// ever has the server default of 1, which the parse pins).
export function lineToBubble(line) {
  const s = String(line)
  const m = s.match(BUBBLE_LINE_RE)
  if (m) {
    const tail = m[11]
    return {
      type: Number(m[2]),
      size: Number(m[3]),
      fontsize: Number(m[4]),
      fmin: (m[5] != null && m[5] !== '') ? Number(m[5]) : 30,
      x: Number(m[6]),
      y: Number(m[7]),
      w: Number(m[8]),
      h: Number(m[9]),
      rotation: Number(m[10]),
      stroke: 1,
      tail: tail ? { kind: tail[0].toUpperCase(), deg: Number(tail.slice(1)) } : null,
      text: m[13],
      orient: m[12].toUpperCase(),
      car: Math.max(1, Number(m[1] || 1)),
    }
  }
  const l = s.match(BUBBLE_LINE_RE_LEGACY)
  if (l) {
    const tail = l[9]
    return {
      type: Number(l[1]),
      size: Number(l[2]),
      fontsize: Number(l[3]),
      fmin: 30,
      x: Number(l[4]),
      y: Number(l[5]),
      w: Number(l[6]),
      h: Number(l[7]),
      rotation: Number(l[8]),
      stroke: 1,
      tail: tail ? { kind: tail[0].toUpperCase(), deg: Number(tail.slice(1)) } : null,
      text: l[11],
      orient: l[10].toUpperCase(),
      car: 1,
    }
  }
  if (BUBBLE_PREFIX_RE.test(s)) {
    return {
      type: 1, size: 40, fontsize: 50, fmin: 30, x: 50, y: 50, w: 2, h: 1,
      rotation: 0, stroke: 1, tail: null,
      text: BUBBLE_ERROR_TEXT, orient: 'H', car: 1,
      error: true, raw: s,
    }
  }
  return null
}

// bubbleToLine(bubble) → the canonical `>>` line (the tail field is EMPTY
// for a no-tail bubble: `…; 15; ; H; "Hi"`). The font is ALWAYS emitted
// `def/min`; the car index is omitted when it is 1 (`>>` ≡ `>>1`). A broken
// bubble (raw present) round-trips its raw line VERBATIM — never "repaired".
export function bubbleToLine(bubble) {
  if (bubble && bubble.raw != null) return bubble.raw
  const num = (v, d) => (v != null && Number.isFinite(Number(v))) ? Number(v) : d
  const tail = (bubble.tail && (bubble.tail.kind === 'T' || bubble.tail.kind === 'C'))
    ? `${bubble.tail.kind}${num(bubble.tail.deg, 0)}` : ''
  const orient = (bubble.orient === 'V') ? 'V' : 'H'
  const car = num(bubble.car, 1)
  return `>>${car > 1 ? car : ''} ${num(bubble.type, 1)}; ${num(bubble.size, 40)}; `
    + `${num(bubble.fontsize, 50)}/${num(bubble.fmin, 30)}; ${num(bubble.x, 50)}/${num(bubble.y, 50)}; `
    + `${num(bubble.w, 2)}:${num(bubble.h, 1)}; ${num(bubble.rotation, 0)}; ${tail}; ${orient}; "${bubble.text ?? ''}"`
}

// --- B18 round 6 — COMMENT-OUT PUNCTUATION ----------------------------------
// `%% ... %%` — a BLOCK COMMENT (multi-line capable). Anything between `%%`
// (inclusive) is STRIPPED before parsing / applying / copying: it is visible
// in the text pane (the owner can edit it) but never rendered in the preview,
// never applied to the comic, and never copied. Intended for agent-generated
// prompts (danbooru tags, minimax h3 prompts, etc.) that the owner wants to
// keep alongside the story without affecting the comic.
//
// The regex matches the FIRST `%%` and the NEXT `%%` (non-greedy), so
// `%% foo %% bar %% baz %%` strips `%% foo %%` and `%% baz %%` (leaving
// ` bar `). Unmatched `%%` (no closing delimiter) is left as-is (prose).
const COMMENT_RE = /%%[\s\S]*?%%/g

// stripComments(md) → the markdown with all `%% ... %%` blocks removed. A
// comment line (a line that is entirely a comment, or part of a multi-line
// comment) is removed ENTIRELY (not just the comment part), so the blocks
// before and after the comment remain adjacent (no blank line between them —
// a blank line would separate a caption from its marker, breaking the
// caption-claiming logic). A comment in the MIDDLE of a line is removed
// (the rest of the line is kept).
export function stripComments(md) {
  const lines = String(md).split('\n')
  const out = []
  let inComment = false
  for (const line of lines) {
    if (inComment) {
      // We are inside a multi-line comment (the opening %% was on a previous
      // line). Look for the closing %% on this line.
      const close = line.indexOf('%%')
      if (close === -1) continue   // still inside the comment
      const after = line.slice(close + 2)
      inComment = false
      if (after.trim() !== '') out.push(after.trim())
      // If `after` is blank, the line is entirely comment — skip it.
    } else if (!line.includes('%%')) {
      // No comment on this line — keep it EXACTLY (blank lines included: they
      // carry meaning — a blank line separates a caption from its marker).
      out.push(line)
    } else {
      // Strip every COMPLETE %% ... %% block on this line (there may be
      // several), leaving the surrounding text intact. (matchAll — String.match
      // with /g returns bare strings without .index.)
      let kept = line
      const matches = [...kept.matchAll(COMMENT_RE)]
      if (matches.length > 0) {
        let rebuilt = ''
        let pos = 0
        for (const m of matches) {
          rebuilt += kept.slice(pos, m.index) + ' '
          pos = m.index + m[0].length
        }
        rebuilt += kept.slice(pos)
        kept = rebuilt
      }
      // A DANGLING %% (an open with no close on this line) starts a
      // multi-line comment: keep the text before it, drop the rest.
      const dangling = kept.indexOf('%%')
      if (dangling !== -1) {
        kept = kept.slice(0, dangling)
        inComment = true
      }
      kept = kept.replace(/\s+/g, ' ').trim()
      if (kept !== '') out.push(kept)
      // If `kept` is blank, the line was entirely comment — skip it.
    }
  }
  return out.join('\n')
}

// comicToMarkdown(pages) → { markdown, numberToPageId }
//   pages            — the comic's pages in page_number order. A page is a
//                      MEDIA page when file_path is non-null, else a CAPTION
//                      page (or an empty 'media' slot, serialized like a bare
//                      marker the owner can fill).
//   markdown         — the text-pane string.
//   numberToPageId   — Map<number, pageId>: the FROZEN media numbers (1..N in
//                      comic order). The apply engine resolves each [media N]
//                      through this map; a number NOT in the map is a NEW
//                      media placeholder.
export function comicToMarkdown(pages) {
  const numberToPageId = new Map() // number → pageId (for the apply engine)
  const pageToNumber = new Map()   // pageId → number (for serializing the marker)
  let n = 0
  for (const p of pages) {
    if (p.file_path) { n += 1; numberToPageId.set(n, p.id); pageToNumber.set(p.id, n) }
  }
  const out = []
  for (const p of pages) {
    if (p.file_path) {
      const num = pageToNumber.get(p.id)
      if (p.caption_top) for (const line of String(p.caption_top).split('\n')) out.push('> ' + line)
      out.push(`[media ${num}]`)
      // B17 — the bubble lines: IMMEDIATELY after the marker, before the
      // bottom captions (the canonical placement; the parser claims them).
      if (p.bubbles && p.bubbles.length) for (const b of p.bubbles) out.push(bubbleToLine(b))
      if (p.caption_bottom) for (const line of String(p.caption_bottom).split('\n')) out.push('> ' + line)
    } else {
      const isSlot = (p.caption_position === 'media')
      if (isSlot) {
        // An EMPTY media slot has no frozen number (it is not yet real media).
        // Render it as a bare placeholder the owner fills by dragging a file in.
        out.push('[media ?]')
      } else {
        out.push('---')
        for (const line of String(p.caption ?? '').split('\n')) out.push(line)
        out.push('---')
      }
    }
    out.push('') // blank line separates every block (top/bottom disambiguation)
  }
  const markdown = out.join('\n').replace(/\n+$/, '')
  return { markdown, numberToPageId }
}

// markdownToBlocks(md) → an ORDERED array of blocks, each:
//   { type: 'media', number, top, bottom, bubbles }   a [media N] marker +
//     captions + the bubble run (null when the text has none), or
//   { type: 'media', number: null, top, bottom, bubbles }  a bare [media ?]
//     slot (its `>>` lines, typed under the slot, ride the new page), or
//   { type: 'captionPage', text }            a ---fenced prose block.
// Fault-tolerant: unrecognized lines are ignored (never create / delete). A
// `>` line is a caption only when adjacent (no blank line) to a marker; a
// fence must be well-formed (exactly three dashes) to delimit a caption page;
// a `>>` line adjacent (consecutive) after a marker is a bubble — a BROKEN
// one (a parse failure) becomes the error bubble, never prose; a `>>` line
// anywhere else is prose (the B17 placement rule, owner 2026-09-28).
export function markdownToBlocks(md) {
  // B18 round 6 — strip comments (%% ... %%) BEFORE parsing: they are visible
  // in the text pane but never rendered in the preview or applied to the comic.
  const lines = stripComments(String(md)).split('\n')
  const n = lines.length
  const blocks = []
  const consumed = new Set()

  // 1) Caption pages: pair the well-formed fences (1st+2nd, 3rd+4th, …). An
  //    odd trailing fence (and its content) is prose — ignored, never a page.
  const fenceIdx = []
  for (let i = 0; i < n; i++) if (FENCE_RE.test(lines[i])) fenceIdx.push(i)
  for (let f = 0; f + 1 < fenceIdx.length; f += 2) {
    const start = fenceIdx[f]
    const end = fenceIdx[f + 1]
    const textLines = []
    for (let i = start + 1; i < end; i++) { textLines.push(lines[i]); consumed.add(i) }
    consumed.add(start); consumed.add(end)
    blocks.push({ type: 'captionPage', text: textLines.join('\n'), _pos: start })
  }

  // 2) Media markers, in line order, each claiming its adjacent `>` captions.
  //    A `>` line already claimed (consumed) is never double-assigned: between
  //    two markers with no blank line it belongs to the PREVIOUS marker's
  //    bottom (top-to-bottom reading); a blank line hands it to the NEXT
  //    marker's top.
  for (let i = 0; i < n; i++) {
    if (consumed.has(i)) continue
    const line = lines[i]
    const slot = /^\[media \?\]\s*$/.test(line)
    const m = slot ? null : line.match(MARKER_RE)
    if (!slot && !m) continue
    const number = slot ? null : Number(m[1])

    let k = i - 1
    const topLines = []
    while (k >= 0) {
      // A `>>`-prefixed line is a bubble (or prose) — it is NEVER a caption,
      // and a `>>` line above the marker is prose (the placement rule), so it
      // is a top-claim boundary (CAP_RE would otherwise match it).
      if (consumed.has(k) || isBlank(lines[k]) || MARKER_RE.test(lines[k]) || FENCE_RE.test(lines[k]) || /^\[media \?\]\s*$/.test(lines[k]) || BUBBLE_PREFIX_RE.test(lines[k])) break
      const cm = lines[k].match(CAP_RE)
      if (!cm) break
      topLines.unshift(cm[1]); consumed.add(k); k -= 1
    }
    // B17 — the bubble run: consecutive `>>` lines IMMEDIATELY after the
    // marker (before any bottom caption) are this page's bubbles, in order.
    // Revised 2026-09-28: a `>>` line that doesn't fully parse is a BROKEN
    // bubble (lineToBubble returns the greyed error bubble, never null) — it
    // JOINS the run, so one bad line no longer orphans the page's other
    // bubbles. Non-`>>` lines end the run as before.
    const bubbles = []
    let l = i + 1
    while (l < n) {
      const bub = lineToBubble(lines[l])
      if (!bub) break
      bubbles.push(bub); consumed.add(l); l += 1
    }
    const bottomLines = []
    while (l < n) {
      if (consumed.has(l) || isBlank(lines[l]) || MARKER_RE.test(lines[l]) || FENCE_RE.test(lines[l]) || /^\[media \?\]\s*$/.test(lines[l]) || BUBBLE_PREFIX_RE.test(lines[l])) break
      const cm = lines[l].match(CAP_RE)
      if (!cm) break
      bottomLines.push(cm[1]); consumed.add(l); l += 1
    }

    blocks.push({ type: 'media', number, top: topLines.join('\n'), bottom: bottomLines.join('\n'), bubbles: bubbles.length ? bubbles : null, _pos: i })
    consumed.add(i)
  }

  blocks.sort((a, b) => a._pos - b._pos)
  for (const b of blocks) delete b._pos
  return blocks
}

// toPlainText(md) → the text with the punctuation markup REMOVED (the copy
// button's "plain text"): the `>` caption prefixes, the `---` fences, and the
// [media x] / [media ?] markers are all stripped, leaving the plain prose +
// caption text (the actual words, in order). Blank runs are collapsed.
export function toPlainText(md) {
  // B18 round 6 — strip comments (%% ... %%) BEFORE converting: they are never
  // copied (the owner wants the actual words, not the agent prompts).
  return stripComments(String(md))
    .split('\n')
    .map((line) => {
      // B17 — a valid `>>` bubble line copies as its actual words (the quoted
      // dialogue); a BROKEN `>>` line copies its RAW characters as-is (not the
      // error notice); a non-`>>` line is prose AS-IS (returned before CAP_RE,
      // which would otherwise swallow `>> …` and copy it as "> …").
      if (BUBBLE_PREFIX_RE.test(line)) {
        const bub = lineToBubble(line)
        if (bub && !bub.error) return bub.text
        return line // broken or prose — the owner's exact characters
      }
      const cap = line.match(CAP_RE)
      if (cap) return cap[1]
      if (FENCE_RE.test(line)) return ''
      if (MARKER_RE.test(line) || /^\[media \?\]\s*$/.test(line)) return ''
      return line
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// buildTargetDoc(blocks, numberToPageId, pages, theme) → the applyDoc target
//   { pages: [...], theme } in TEXT ORDER. This is the bridge from the parsed
//   blocks to the existing applyDoc primitive:
//     • [media N] whose N is in numberToPageId  → the EXISTING media page,
//       re-ordered to this position, its top/bottom slots set from the block.
//     • [media N] / [media ?] with no mapped N   → a NEW empty 'media' slot at
//       this position (created on apply; the owner fills it by dragging in).
//     • a captionPage block                     → a NEW caption page here.
//   Existing media pages NOT referenced by any block are KEPT (real media is
//   never deleted) and appended, in their current order, at the END. Existing
//   caption pages / slots not reproduced by the text are dropped (file-less
//   pages are derived from the text).
export function buildTargetDoc(blocks, numberToPageId, pages, theme) {
  const pageById = new Map(pages.map((p) => [p.id, p]))
  const target = []
  const referenced = new Set()
  // Claim existing caption pages by text (in comic order) so a lossless
  // round-trip REUSES their ids instead of deleting + recreating them. A page
  // claimed here survives in the target (not dropped); unclaimed caption pages
  // are the ones the text no longer represents → dropped (the delete feature).
  const claimableCaps = pages
    .filter((p) => !p.file_path && p.caption_position !== 'media')
    .map((p) => ({ page: p, claimed: false }))
  const claimCaption = (text) => {
    const hit = claimableCaps.find((c) => !c.claimed && (c.page.caption ?? '') === text)
    if (hit) { hit.claimed = true; return hit.page }
    return null
  }
  let seq = 0 // fresh, unique id for every NEW page (placeholder or caption)
  for (const block of blocks) {
    if (block.type === 'media') {
      const pid = block.number != null ? numberToPageId.get(block.number) : undefined
      if (pid != null && pageById.has(pid)) {
        const p = pageById.get(pid)
        referenced.add(pid)
        target.push({
          id: p.id,
          file_path: p.file_path,
          caption: p.caption ?? null,
          caption_top: block.top || null,
          caption_bottom: block.bottom || null,
          caption_position: p.caption_position || 'top',
          // B17 — the page's bubbles as the text pane carries them (null when
          // the text has none — an explicit clear, not "keep the old ones").
          bubbles: block.bubbles ?? null,
        })
      } else {
        // A NEW media placeholder (a typed number the comic doesn't have yet,
        // or a bare [media ?] slot). Fresh non-numeric id → applyDoc treats it
        // as an addition and the server creates it as a file-less 'media' slot.
        target.push({
          id: `textnew-${seq}`,
          file_path: null,
          caption: null,
          caption_top: null,
          caption_bottom: null,
          caption_position: 'media',
          // B17 — bubbles typed under the [media ?] slot ride along to the
          // new page (they are placed on that page in the text pane).
          bubbles: block.bubbles ?? null,
        })
        seq += 1
      }
    } else if (block.type === 'captionPage') {
      const existing = claimCaption(block.text)
      if (existing) {
        // Reuse the existing caption page (its id preserved) — a lossless
        // round-trip reproduces the SAME page, not a delete + recreate.
        target.push({
          id: existing.id,
          file_path: null,
          caption: block.text,
          caption_top: null,
          caption_bottom: null,
          caption_position: 'page',
          bubbles: null, // B17 — caption pages carry no bubbles (no media)
        })
      } else {
        // A NEW caption page (no existing page carries this exact text).
        target.push({
          id: `textnew-${seq}`,
          file_path: null,
          caption: block.text,
          caption_top: null,
          caption_bottom: null,
          caption_position: 'page',
          bubbles: null, // B17 — caption pages carry no bubbles (no media)
        })
        seq += 1
      }
    }
  }
  // KEEP unreferenced real media (never delete real media) — appended at end.
  for (const p of pages) {
    if (p.file_path && !referenced.has(p.id)) {
      target.push({
        id: p.id,
        file_path: p.file_path,
        caption: p.caption ?? null,
        caption_top: p.caption_top ?? null,
        caption_bottom: p.caption_bottom ?? null,
        caption_position: p.caption_position || 'top',
        // B17 — the KEPT page is UNTOUCHED by the text: its stored bubbles
        // survive (the text pane's view of them is exactly these lines).
        bubbles: p.bubbles ?? null,
      })
    }
  }
  return { pages: target, theme }
}
