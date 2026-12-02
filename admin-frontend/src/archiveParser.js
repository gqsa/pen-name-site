// B26.2 — archive markdown → HTML (shared between the admin preview and
// the public page's server-side renderer).
//
// The markdown IS the source of truth — there is no link registry.
// Links render as buttons with data-link-url (matching the public page);
// the admin preview shows them as clickable anchors for convenience.
//
// Supports:
//   # heading          → <h2>
//   ## subheading      → <h3>
//   ---                → <hr>
//   [text](url)        → <button class="archive-link"> (public) / <a> (preview)
//   ![alt](url)        → <img>
//   *bold* / **bold**  → <strong>
//   _italic_           → <em>
//   ^superscript^      → <sup>
//   [[gate:exclusive]] → <div class="gate-block"><div class="gate-badge">Exclusive</div>
//   [[/gate]]          → </div>
//   blank line         → <br> (spacing control)
//   (plain text)       → <p>

export default function renderArchiveMarkdown(markdown, isPreview = true) {
  const esc = s => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  function renderInline(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
      // Media: ![alt](url) — images and short video clips (the file extension
      // decides the element). Same markdown syntax as images.
      const mediaMatch = text.slice(i).match(/^!\[([^\]]*)\]\(([^)]+)\)/);
      if (mediaMatch) {
        const [, alt, url] = mediaMatch;
        const ext = (url.match(/\.(mp4|webm|ogv|mov)(?:\?|$)/i)?.[1] || '').toLowerCase();
        if (ext) {
          out += `<div class="media-wrap"><video class="archive-media" src="${esc(url)}" alt="${esc(alt)}" autoplay muted loop playsinline style="max-width:100%;border-radius:8px;margin:12px 0;"></video><button type="button" class="media-mute" title="Unmute" aria-label="Toggle sound">🔇</button></div>`;
        } else {
          out += `<img src="${esc(url)}" alt="${esc(alt)}" style="max-width:100%;border-radius:8px;margin:12px 0;">`;
        }
        i += mediaMatch[0].length;
        continue;
      }
      // Link: [text](url) — allow parentheses in the URL
      const linkMatch = text.slice(i).match(/^\[([^\]]+)\]\(([^)]+)\)/);
      if (linkMatch) {
        const [, linkText, linkUrl] = linkMatch;
        const gatedClass = inGate ? ' class="archive-link archive-link--gated" data-gated="1"' : ' class="archive-link"';
        if (isPreview) {
          // Admin preview: button styled like the public page, but clickable
          // (href on a <button> doesn't work, so we use an <a> with button
          // styling via the .archive-link class).
          out += `<a${gatedClass} href="${esc(linkUrl)}" target="_blank" rel="noopener">${esc(linkText)}</a>`;
        } else {
          // Public page: button with data-link-url (the resolve endpoint
          // checks access before handing out the URL).
          out += `<button${gatedClass} data-link-url="${esc(linkUrl)}">${esc(linkText)}</button>`;
        }
        i += linkMatch[0].length;
        continue;
      }
      // Bold: **text** or *text*
      const bold2 = text.slice(i).match(/^\*\*([^*]+)\*\*/);
      if (bold2) { out += `<strong>${esc(bold2[1])}</strong>`; i += bold2[0].length; continue; }
      const bold1 = text.slice(i).match(/^\*([^*]+)\*/);
      if (bold1) { out += `<strong>${esc(bold1[1])}</strong>`; i += bold1[0].length; continue; }
      // Italic: _text_
      const ital = text.slice(i).match(/^_([^_]+)_/);
      if (ital) { out += `<em>${esc(ital[1])}</em>`; i += ital[0].length; continue; }
      // Superscript: ^text^ (Pandoc-style)
      const sup = text.slice(i).match(/^\^([^^]+)\^/);
      if (sup) { out += `<sup>${esc(sup[1])}</sup>`; i += sup[0].length; continue; }
      // Plain character.
      out += esc(text[i]);
      i++;
    }
    return out;
  }

  // One tab = 8 non-breaking spaces, so indentation survives HTML's
  // whitespace collapsing (bare \t and spaces would render as one space).
  const TAB = '\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0';

  const lines = String(markdown ?? '').split('\n');
  let html = '';
  let inGate = false;

  for (const line of lines) {
    const trimmed = line.trim();

    // Gate markers.
    if (/^\[\[gate:exclusive\]\]$/.test(trimmed)) {
      if (!inGate) {
        html += '<div class="gate-block">';
        inGate = true;
      }
      continue;
    }
    if (/^\[\[\/gate\]\]$/.test(trimmed)) {
      if (inGate) {
        html += '<div class="gate-badge">Exclusive</div></div>';
        inGate = false;
      }
      continue;
    }

    if (!trimmed) {
      // Blank line = vertical space.
      html += '<br>';
      continue;
    }
    if (/^---+$/.test(trimmed)) { html += '<hr>'; continue; }
    if (/^##\s+/.test(trimmed)) { html += `<h3>${renderInline(trimmed.slice(3))}</h3>`; continue; }
    if (/^#\s+/.test(trimmed)) { html += `<h2>${renderInline(trimmed.slice(2))}</h2>`; continue; }
    // Paragraph: keep leading tabs/spaces as a visible indent (tab = 4 nbsp).
    const indent = (line.match(/^[\t ]+/) || [''])[0]
      .replace(/\t/g, TAB).replace(/ /g, '\u00A0');
    html += `<p>${indent}${renderInline(trimmed)}</p>`;
  }

  if (inGate) html += '<div class="gate-badge">Exclusive</div></div>';
  return html;
}
