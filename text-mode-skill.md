# text-mode-skill — writing for the GQSA comic editor

> **Who this is for.** An AI session (agent) asked to author or edit a story for
> this site's comic editor. Read this top to bottom, then write your output in
> the exact dialect below. The output is pasted into the editor's **text box**
> (the *text mode* pane) and applied with the **Update** button.

The comic is the source of truth. Text mode is a **prose-first view over it**:
a small markdown dialect that the editor parses into pages (media + captions +
caption pages) and applies. Anything you write that the dialect doesn't
recognise is kept as *prose* — preserved in the text pane but **never** turned
into a page. So the bar is low: it is safe to write around the structure.

---

## 1. The six building blocks

| Token | Meaning | Form (exact) |
|---|---|---|
| `[media N]` | a **MEDIA page** (image / video / audio) | one line, `^\[media \d+\]\s*$` — e.g. `[media 1]` |
| `[media ?]` | an **empty media slot** (a placeholder to fill) | one line, exactly `[media ?]` |
| `> text` | a **caption** (top or bottom of a media page) | one line, leading `>` + optional single space |
| `---` | a **CAPTION PAGE** fence (a page with no media) | one line, exactly three dashes (optional surrounding spaces) |
| `%% ... %%` | a **COMMENT** (never rendered / applied / copied) | block, multi-line capable |
| `>> ...` | a **SPEECH BUBBLE** on a media page (dialogue / thought / bare text) | one line, `>> <type>; <size>; … ; "<text>"` — see §1A |

Everything else is **prose** (kept, but not part of the comic).

---

## 1A. Bubbles (`>>` lines) — the sixth building block

A bubble is a **single line** that belongs to a media page. It sits
**immediately after the `[media N]` marker, before any bottom caption**, with
consecutive `>>` lines forming multiple bubbles in order. A `>>` line anywhere
else (or one that does not fully parse) is a **broken bubble** — see below.

### The exact form

```
>> [car] <type>; <size>; <font>/<fmin>; <x>/<y>; <W:H>; <rotation>; <tail>; <H/V>; "<text>"
```

Canonical, paste-ready examples (these are what the editor itself writes):

```
>> 1; 40; 50/30; 100/100; 2:1; 15; T270; H; "Hi there."
>>2 1; 40; 50/30; 100/100; 2:1; 15; T270; H; "…and more."
>> 2; 60; 50/30; 10/10; 2:1; 0; C90; H; "what a day"
>> 3; 40; 50/30; 50/50; 2:1; 0; ; H; "a bare thought, no bubble at all"
```

### The fields (left to right)

| Field | Meaning | Range / form |
|---|---|---|
| `car` | **carousel index** — optional, glued to `>>` (`>>2`, `>>3`) | `>>` or `>>1` = a **new** group; `>>2`, `>>3`, … = continue the *previous* bubble's group. The group's pages flip at the `< i/N` indicator under the bubble. |
| `type` | **what the bubble is** | `1` speech (pointy), `2` thought (cloud of tapering circles), `3` **no bubble** (bare text, no body or tail). |
| `size` | bubble **width** as % of the max width | `1`–`200` (default `40`). |
| `font` | text **size** (the default, before shrink-to-fit) | `1`–`200` (default `50`). |
| `fmin` | the **shrink-to-fit floor** — the font never shrinks below it | `1`–`200` (default `30`). Written `font/fmin`, e.g. `60/30`. |
| `x` / `y` | the bubble's **bottom-left anchor**, % of the page | each `−100`…`200` (may overhang an edge, symmetrically up to half a radius). |
| `W:H` | the bubble's **aspect ratio** | e.g. `2:1` (wide), `1:1` (round). |
| `rotation` | rotate the whole bubble | degrees, `0`–`360`. |
| `tail` | the tail **angle** — or **empty for no tail** | `T<deg>`, `C<deg>`, or empty (see "Tails" below). |
| `H` / `V` | **text orientation** | `H` horizontal (default), `V` vertical. |
| `"<text>"` | the dialogue, **always last, always in double quotes** | see "Inline formatting" below. |

### The two big things to get right

**Type decides the shape. The tail letter is cosmetic.**
The rendered *shape* of a bubble is fixed by `type`, not by the tail letter:

- `type 1` → a **pointy speech bubble** (a merged pointy outline).
- `type 2` → a **thought cloud** (a ring of tapering circles).
- `type 3` → **no bubble at all** — just the text, floating (no body, no tail).

The `T`/`C` in the tail field is **cosmetic** — it does not change the shape.
What the tail field *does* control is the **angle** the tail points, in
**absolute page space** (`0°` = right, `90°` = up, counter-clockwise). It does
not rotate with the bubble's `rotation`.

**A missing tail is a real state, not a fallback.** Leaving the tail field
**empty** is a *deliberate "no tail"* (a plain body). It is **not** what the
renderer does when it can't draw a tail. In the panel it is the **"None"**
button. So:

- want a tail → write `T<deg>` or `C<deg>`;
- want **no** tail → write an empty tail field (the two `; ;` in a row).

### Case does not matter

Every **letter** parameter is **case-insensitive**: `h`/`H`, `v`/`V`,
`t…`/`T…`, `c…`/`C…` all mean the same thing. `>> 1; 40; 50/30; 0/0; 2:1; 0; t270; h; "hi"`
is valid. (Numbers are numbers — no case.)

### Ranges and clamping

All the 1–200 fields (`size`, `font`, `fmin`) and the geometry fields are
clamped to their documented bounds by the server; out-of-range values are
clamped, not rejected. `x`/`y` may be negative or above 100 (edge overhang).

### Carousels (multiple pages behind one bubble)

- A bubble whose `car` is `>>` / `>>1` **starts a new carousel group**.
- The **next** `>>2`, `>>3`, … line on the page **continues** that group — each
  becomes another "page" of the same bubble.
- The reader flips the group with the `< 1/3` indicator under the bubble.
- A `car` greater than 1 with no group to continue renders that bubble
  standalone.

### Inline formatting (inside the quoted text)

Within the quoted `"<text>"`, wrap a run in one of these markers to style it.
Markers are **stackable in any order** — the formatting of a character is the
**union** of every open marker that spans it:

| Marker | Effect | Example |
|---|---|---|
| `*text*` | **bold** | `*hi*` |
| `/text/` | *italic* | `/hi/` |
| `_text_` | <u>underline</u> | `_hi_` |
| `~text~` | ~~strikethrough~~ | `~hi~` |

Pairing is **global per marker kind** (1st↔2nd, 3rd↔4th, …), so the order you
open them does **not** matter. These all render identically (the `a` is
**bold+italic**):

```
*/*a*/*      */a/*       /*a*/       /*a/*
```

A marker with no partner is kept as a **literal** character (it does not eat
neighbouring text), and degenerate combinations render per that pairing rule
(e.g. `*/a*` → bold `/a`, `*/*a*/` → italic `a*`). If the site already has a
convention for a given effect, that convention wins; otherwise the marker
above is the one to use.

> **Note for agents:** these inline buttons in the hover panel are
> **not part of the keyboard flow** (`tabIndex={-1}`) — they are click-only.
> In text mode, just write the markers.

### Text that is too big: shrink, then split

If the text does not fit the bubble at the default `font`, the renderer
**shrinks** it to `fmin` (the floor). If it still does not fit, it **splits**
the overflow into a **copy bubble** (`car + 1`) and the two become a
**carousel** (the `< i/N` indicator appears at ≥ 2). Nothing is ever clipped
or lost — the words simply move to the next carousel page.

### Broken bubbles (and the error notice)

A `>>` line that is **anywhere other than after a media marker**, or that does
**not fully parse** (missing fields, a bad type, …), becomes a **broken
bubble**: it renders **greyed** with the notice

```
PARAMETER ERROR. FIX IN TEXT MODE.
```

Its raw line **round-trips verbatim** (so you can fix it in text mode without
losing it), and the **other** bubbles on the page are **not** lost. The fix is
always in the text: correct the line, then re-apply.

### Quick bubble recipes

```
# Plain speech bubble, lower-right, pointing down (270°), default size
>> 1; 40; 50/30; 100/100; 2:1; 0; T270; H; "Hello!"

# A thought cloud (type 2), round, pointing up-left, a bit smaller
>> 2; 30; 40/25; 10/90; 1:1; 0; C135; H; "…hmm."

# Bare text, no bubble at all (type 3), no tail (empty field)
>> 3; 40; 50/30; 50/50; 2:1; 0; ; H; "a whisper, no bubble"

# A two-page carousel: same bubble, two "pages" of dialogue
>> 1; 40; 50/30; 100/100; 2:1; 0; T270; H; "Part one."
>>2 1; 40; 50/30; 100/100; 2:1; 0; T270; H; "Part two."
```

---

## 2. The hard rules (these are what break if ignored)

1. **A blank line separates every block.** Put a blank line between a media
   block and the next block, and around caption pages. The serializer does this
   for you on round-trip; do the same when authoring.
2. **A caption is a `>` line *immediately* adjacent to its marker.**
   - A **top** caption = `>` line(s) with **no blank line** directly **above**
     the marker.
   - A **bottom** caption = `>` line(s) with **no blank line** directly
     **below** the marker.
   - A blank line between a `>` line and a marker **detaches** the caption — it
     becomes prose.
3. **A caption page is fenced between two `---` lines.** Fences pair in order
   (1st+2nd, 3rd+4th, …). A lone trailing `---` (odd count) is prose, not a
   page. The text between the pair is the page's content.
4. **Media numbers are `1..N` in comic order** when the editor assigns them.
   A number the comic doesn't have yet (or a bare `[media ?]`) becomes a **new
   empty media slot** the owner fills by dragging a file in.
5. **Real media is never deleted by applying.** A `[media N]` you don't mention
   is kept (appended at the end). Mentioning it re-orders it and sets its
   captions. (Deleting pages is a separate, confirmed action in the UI.)
6. **Comments (`%% ... %%`) vanish before parsing.** They are visible in the
   text pane, but they are **never rendered in the preview, never applied to
   the comic, and never copied.** A comment-only line is removed *entirely* (so
   the blocks around it stay adjacent — a stray blank line would detach a
   caption). A `%% ... %%` in the middle of a line removes just that span.
   - **Edge:** a `%%` with no closing `%%` on that line opens a multi-line
     comment that runs until the next `%%`.
7. **A bubble (`>>` line) belongs to the media page it touches.** It must sit
   **immediately after the `[media N]` marker, before any bottom caption**.
   A `>>` line anywhere else — or one that does not fully parse — is a
   **broken bubble**: rendered greyed as `PARAMETER ERROR. FIX IN TEXT MODE.`,
   its raw line kept verbatim, and the page's other bubbles preserved.

---

## 3. Where comments come in (the agent-prompt workflow)

This is the main reason comments exist. When you are generating a story that
needs **artwork prompts** (e.g. danbooru tags for the illustrator, or minimax
`h3` prompts for video), put those prompts in **comments** next to the media
slot they belong to. They stay in the text pane for the owner to read / copy,
but they do **not** affect the preview or the comic.

Place a comment **adjacent to its `[media N]` marker** (above or below — it
doesn't matter to the parser, only to the reader). One prompt per line or
block; group them for readability.

```
[media 1]
%% danbooru: 1girl, solo, smile, looking_at_viewer, soft_lighting, pastel_background %%
%% minimax h3: slow zoom-in on a smiling girl, gentle morning light, 8s loop %%
> The first thing you notice is how calm she looks.
```

After the owner applies, this becomes **one media page** (an empty slot if the
comic has no media yet) with the bottom caption *"The first thing you notice
…"*. The two `%% … %%` lines are **gone from the comic** — they live only in
the text pane (and are dropped again the next time the text regenerates).

---

## 4. A complete, paste-ready example

This is a whole story the way an agent should emit it. Paste it into the text
box, hit **Update**, and the comic is built: three media slots (with captions),
two caption-only pages, and the artwork prompts parked in comments.

```
The rain had just stopped when Mara pushed the door open.

[media 1]
%% danbooru: 1girl, wet_hair, umbrella, city_street, rain, blue_hair, cozy_jacket %%
%% minimax h3: raindrops falling off an umbrella, soft city bokeh, 6s, slow motion %%
>> 1; 40; 50/30; 100/100; 2:1; 0; T270; H; "It's *finally* stopped."
> She did not run. She had never been in a hurry to be anywhere.

[media 2]
%% danbooru: 1girl, cafe_interior, steam, coffee_cup, warm_light, afternoon %%
>> 2; 35; 45/30; 10/90; 1:1; 0; C90; H; "/same as always…/"
> The barista already knew her order.

---
Chapter two — the letter.

She found it tucked behind the register, the paper soft with age.
---

[media 3]
%% danbooru: 1girl, reading, close_up, expressive_eyes, emotional, tear %%
>> 1; 40; 50/30; 100/100; 2:1; 0; T270; H; "You *kept* this? All this time?"
>>2 1; 40; 50/30; 100/100; 2:1; 0; T270; H; "I couldn't let it go."
>> 3; 40; 50/30; 50/95; 2:1; 0; ; H; "(a whisper, no bubble at all)"
> Some words you only understand the second time you read them.

---
Epilogue.

The city kept its secrets, but it had given her one.
---
```

**What this applies to:**
- `[media 1]`, `[media 2]`, `[media 3]` → three media pages (empty slots the
  owner fills by dragging the generated artwork in), each with its bottom
  caption.
- The two `--- … ---` blocks → two **caption pages** (the "letter" scene and the
  "epilogue").
- Every `%% … %%` line → **stripped** (never in the preview / comic / copy).
- The other prose lines → kept in the text pane, **not** turned into pages.

The owner then generates the art from the danbooru / minimax prompts, drops the
files onto the three empty slots, and edits captions / prose in place.

---

## 5. Do / Don't

**Do**
- Blank-line between blocks.
- Keep captions *touching* their marker (top above, bottom below).
- Put each `>>` bubble line **immediately after its `[media N]` marker**, before
  any bottom caption.
- Use `type 1` (speech), `type 2` (thought cloud), or `type 3` (bare text, no
  bubble) — the **type** is what picks the shape.
- Leave the tail field **empty** for a deliberate "no tail" (it is a real state,
  not a renderer fallback).
- Stack inline markers in any order (`*/*a*/*` ≡ `/*a*/`); the union wins.
- Use `>>2`, `>>3`, … to continue a bubble's carousel group.
- Fence caption pages with an even number of `---`.
- Put artwork / video prompts in `%% … %%` comments.
- Use `[media ?]` (or an unused number) for a slot you know will be filled later.

**Don't**
- Put a blank line between a `>` caption and its marker (it detaches).
- Put a `>>` line after prose or a caption (it becomes a broken bubble).
- Use a bubble's `T`/`C` tail letter to change its shape — the shape follows
  the **type**; the letter only carries the tail angle.
- Expect the order you open inline markers to matter (pairing is per-marker,
  global — `*/a/*` and `/*a/*` render the same).
- Use `--` or `----` as a fence (must be exactly three dashes).
- Expect prose to become pages — it won't (it's kept as prose only).
- Rely on comments surviving a text regeneration (they're dropped by design —
  that's the "excluded stuff not affecting the source of truth" behaviour).
- Delete real media by omission — unmentioned media is kept, not removed.

---

## 6. Quick reference — the dialect at a glance

```
PROSE LINE                                   (kept, never a page)

> top caption                                (must touch the marker below)
[media 3]                                    (a media page, frozen number 3)
>> 1; 40; 50/30; 100/100; 2:1; 0; T270; H; "a bubble"   (after the marker, before the bottom caption)
>>2 1; 40; 50/30; 100/100; 2:1; 0; T270; H; "page 2"    (continues that bubble's carousel)
>> 3; 40; 50/30; 50/50; 2:1; 0; ; H; "bare text"        (type 3, no bubble, no tail)
> bottom caption                             (must touch the marker above)

---                                          (fence OPEN)
caption page text — any number of lines
---                                          (fence CLOSE)

%% danbooru: 1girl, ... %%                   (comment — never rendered/applied)
%% minimax h3: slow zoom, 8s loop %%         (comment — multi-line ok)

[media ?]                                    (empty media slot — owner fills it)
```

**The `>>` line at a glance** (field order is fixed):

```
>> [car]  <type>; <size>; <font>/<fmin>; <x>/<y>; <W:H>; <rot>; <tail>; <H|V>; "<text>"
    └── 1 = new group, >1 = continue ┘
type  1 speech · 2 thought · 3 bare text
tail  T<deg> · C<deg> · empty = no tail (real state, not a fallback)
```

The round-trip contract: `comic → markdown → blocks → apply` reproduces the
same comic. Author to this dialect and the editor will compile it, keep the
prompts out of the source of truth, and leave the comic ready to edit.
