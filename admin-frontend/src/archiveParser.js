// B26.2 — archive markdown → HTML (shared between the admin preview and
// the public page's server-side renderer).
//
// Supports:
//   # heading          → <h2>
//   ## subheading      → <h3>
//   ---                → <hr>
//   [text](url)        → <button class="archive-link"> (resolved against
//                        the link registry — the admin preview passes a
//                        Set of registered URLs; the server passes the DB)
//   ![alt](url)        → <img>
//   *bold* / **bold**  → <strong>
//   _italic_           → <em>
//   [[gate:exclusive]] → <div class="gate-block"><div class="gate-badge">Exclusive</div>
//   [[/gate]]          → </div>
//   (plain text)       → <p>
//
// The `linkRegistry` parameter:
//   - admin preview: a Map of url → { id, isGated } (fetched from the API)
//   - server:        a function url → { id, isGated } (DB lookup)
//   - null/undefined: links render as plain <a> tags (fallback)

export default function renderArchiveMarkdown(markdown, linkRegistry) {
  const esc = s => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  function lookupLink(url) {
    if (!linkRegistry) return null;
    if (typeof linkRegistry === 'function') return linkRegistry(url) || null;
    if (linkRegistry instanceof Map) return linkRegistry.get(url) || null;
    return null;
  }

  function renderInline(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
      // Image: ![alt](url) — allow parentheses in the URL (e.g. thumbnail(8).jpeg)
      const imgMatch = text.slice(i).match(/^!\[([^\]]*)\]\(([^)]+)\)/);
      if (imgMatch) {
        const [, alt, url] = imgMatch;
        out += `<img src="${url}" alt="${esc(alt)}" style="max-width:100%;border-radius:8px;margin:12px 0;">`;
        i += imgMatch[0].length;
        continue;
      }
      // Link: [text](url) — allow parentheses in the URL
      const linkMatch = text.slice(i).match(/^\[([^\]]+)\]\(([^)]+)\)/);
      if (linkMatch) {
        const [, linkText, linkUrl] = linkMatch;
        const linkRow = lookupLink(linkUrl);
        if (linkRow) {
          // Registered link: render as a button (matches the public page).
          const gatedClass = linkRow.isGated
            ? ' class="archive-link archive-link--gated" data-gated="1"'
            : ' class="archive-link"';
          out += `<button${gatedClass} data-link-id="${linkRow.id}">${esc(linkText)}</button>`;
        } else {
          // Unregistered link: render as a clickable anchor so the preview
          // actually follows the link (the public page uses buttons because
          // it has a resolve endpoint; the preview doesn't need that).
          out += `<a class="archive-link" href="${linkUrl}" target="_blank" rel="noopener">${esc(linkText)}</a>`;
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
      // Plain character.
      out += esc(text[i]);
      i++;
    }
    return out;
  }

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

    if (!trimmed) continue;
    if (/^---+$/.test(trimmed)) { html += '<hr>'; continue; }
    if (/^##\s+/.test(trimmed)) { html += `<h3>${renderInline(trimmed.slice(3))}</h3>`; continue; }
    if (/^#\s+/.test(trimmed)) { html += `<h2>${renderInline(trimmed.slice(2))}</h2>`; continue; }
    html += `<p>${renderInline(trimmed)}</p>`;
  }

  if (inGate) html += '<div class="gate-badge">Exclusive</div></div>';
  return html;
}
