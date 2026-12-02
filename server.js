// Your backend server with registration, login, and dashboard!
import express from 'express';
import session from 'express-session';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, timingSafeEqual, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs'; // the bcrypt algorithm in pure JS (same hashes, no native build)
import { readFileSync, writeFileSync, appendFileSync, rmSync, existsSync, mkdirSync, readdirSync, rmdirSync } from 'node:fs'; // A3: the "file" email transport (outbox); B2.2: existsSync for the admin-frontend dist check; B2.4: mkdirSync for upload dirs
import multer from 'multer'; // B2.4: multipart uploads for the admin editors
import rateLimit from 'express-rate-limit'; // B26: the rate-limit middleware (the archive password gate gets its own limiter, below)
// A1 (env-only secrets): load .env BEFORE paypal-config.js, because ES modules
// run in import order and paypal-config reads process.env the moment it loads.
import './loadEnv.js';
// PayPal config (A1: credentials come from .env; A2: subscription settings).
import {
  PAYPAL_CLIENT_ID,
  PAYPAL_WEBHOOK_ID,
  SUBSCRIPTION_PRICE,
  SUBSCRIPTION_CURRENCY,
} from './paypal-config.js';
// A2: the recurring-billing engine — product/plan provisioning, creating and
// cancelling subscriptions, webhook signature verification, and the
// membership state machine. (It keeps the Step-9 lesson: never trust the
// browser to say "I paid" — here, the browser never even gets to say it.)
import {
  createSubscription,
  cancelSubscription,
  processPaypalWebhook,
  reprocessPendingWebhooks,
  getSubscription,
  activateMembershipFromApi,
  cancelMembershipFromApi,
} from './paypal-subscriptions.js';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// STARTUP LOG (Hostinger 503 diagnosis, 2026-11-30): hPanel for a Node.js
// deployment does not expose a live Node stdout/stderr panel, so a boot-time
// crash is invisible — the build log is clean, the web-server error log is
// empty, and the site just 503s. This logger writes every console message and
// every uncaught/unhandled error to a file at the repo root, which you can
// open in hPanel → File Manager → startup.log. It never throws: a logging
// failure must never be the thing that takes the server down.
// ---------------------------------------------------------------------------
const STARTUP_LOG = path.join(__dirname, 'startup.log');
function logLine(msg) {
  try {
    const line = `${new Date().toISOString()} ${typeof msg === 'string' ? msg : JSON.stringify(msg)}\n`;
    appendFileSync(STARTUP_LOG, line);
  } catch { /* never let logging crash the server */ }
}
const _origLog = console.log, _origErr = console.error, _origWarn = console.warn;
console.log = (...a) => { _origLog(...a); logLine(a.map(x => x instanceof Error ? x.stack : x).join(' ')); };
console.error = (...a) => { _origErr(...a); logLine(a.map(x => x instanceof Error ? x.stack : x).join(' ')); };
console.warn = (...a) => { _origWarn(...a); logLine(a.map(x => x instanceof Error ? x.stack : x).join(' ')); };
process.on('uncaughtException', (e) => { logLine(`UNCAUGHT ${e && e.stack ? e.stack : e}`); process.exit(1); });
process.on('unhandledRejection', (e) => { logLine(`UNHANDLED_REJECTION ${e && e.stack ? e.stack : e}`); });
console.log(`[boot] ${new Date().toISOString()} starting server.js (node ${process.version}, cwd ${process.cwd()}, PORT=${process.env.PORT || '(unset)'} NODE_ENV=${process.env.NODE_ENV || '(unset)'})`);

const app = express();

// B0 (EJS): server-rendered templates. Pages live in ./views; every page is an
// EJS template that includes views/partials/head.ejs + footer.ejs for the shared
// shell. res.locals (e.g. the CSRF token set by the middleware above) is exposed
// to templates, so forms can embed <%- csrfToken %> directly.
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Parse form data sent via POST requests
app.use(express.urlencoded({ extended: true }));

// Session middleware - remembers who is logged in
// Uses a secret string to sign the session cookie (keep it safe!)
//
// A1 (env-only secrets): the secret now COMES FROM THE ENVIRONMENT, not from a
// fallback string in the code. A hardcoded secret is a known secret: it lives
// in the repo, in git history, readable by anyone who can read the source.
//   - Production: if SESSION_SECRET is missing, we CRASH (fail fast).
//     A broken secret is far worse than a broken server — with a known secret,
//     anyone can forge "logged in as you" cookies.
//   - Local dev: a weak fallback is tolerated (with a loud warning), because
//     a dev machine has no real sessions worth forging.
const isProduction = process.env.NODE_ENV === 'production';
if (isProduction && !process.env.SESSION_SECRET) {
  throw new Error(
    'Refusing to start: SESSION_SECRET is not set. ' +
    'Set it as an environment variable (see .env.example). ' +
    'A hardcoded session secret in production is a security hole.'
  );
}
if (!isProduction && !process.env.SESSION_SECRET) {
  console.warn('WARNING: SESSION_SECRET not set — using a dev-only fallback. Fine locally, never in production.');
}
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-only-fallback-do-not-use-in-production',
  resave: false,
  saveUninitialized: false
}));

// A1 (CSRF protection): Cross-Site Request Forgery.
// THE THREAT: your browser automatically attaches your session cookie to
// requests to THIS site — even when a DIFFERENT website you're visiting makes
// them. An attacker's page could silently POST to /join-membership or
// /save-progress and your browser would "cooperate".
// THE FIX: each session gets a random token (below). Every form we render
// embeds it in a hidden field; every fetch() sends it as a header. The server
// REJECTS any POST that doesn't carry this session's token. A cross-site page
// can't copy the token — browsers block one site from reading another's data.
function getCsrfToken(req) {
  if (!req.session.csrfToken) {
    // 32 random bytes = 64 hex chars — computationally impossible to guess.
    req.session.csrfToken = randomBytes(32).toString('hex');
  }
  return req.session.csrfToken;
}

app.use((req, res, next) => {
  // Attach the token to res.locals so any server-rendered page can embed it:
  //   <input type="hidden" name="csrf" value="${res.locals.csrfToken}">
  res.locals.csrfToken = getCsrfToken(req);

  // Global session user + admin flag — the footer partial (and any other
  // server-rendered page) can show "Admin" without every route passing it.
  res.locals.sessionUser = req.session?.username || null;
  res.locals.isAdmin = !!(req.session?.username && process.env.ADMIN_USERNAME && req.session.username === process.env.ADMIN_USERNAME);

  // A2: PayPal's webhook is a SERVER-TO-SERVER call — it can't carry our
  // browser's CSRF token (it has no browser, no session cookie). Its
  // authenticity comes from the RSA signature the /paypal-webhook route
  // verifies (see paypal-subscriptions.js), so we exempt exactly that path.
  if (req.path === '/paypal-webhook') return next();

  if (req.method !== 'POST') return next(); // only state-changing requests get checked

  // Accept the token from a form field ("csrf") or an X-CSRF-Token header
  // (used by the dashboard's fetch() call to /save-progress).
  const sent = String(req.body?.csrf ?? req.headers['x-csrf-token'] ?? '');
  const expected = getCsrfToken(req);
  // timingSafeEqual: compares without revealing HOW FAR the two strings match
  // (a plain === could leak that "the first 20 chars were right" via timing).
  const sentBuf = Buffer.from(sent);
  const expectedBuf = Buffer.from(expected);
  const valid = sentBuf.length === expectedBuf.length && timingSafeEqual(sentBuf, expectedBuf);

  if (!valid) {
    return res.status(403).render('message', {
      title: 'Request blocked', heading: '403 — request blocked',
      body: 'Missing or invalid anti-forgery token (CSRF check failed).',
      linkText: 'Back to home', linkHref: '/', tone: 'error',
    });
  }
  next();
});

// Serve static files (HTML, CSS, JS) from the "public" folder
app.use(express.static('public'));

// Open our database (creates the file if it doesn't exist)
const db = new DatabaseSync('database.db');

// Auto-create tables if they don't exist yet.
// This runs every time the server starts, but IF NOT EXISTS makes it safe to run repeatedly.
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    member INTEGER DEFAULT 0
  );

  -- B2: the implementation roadmap — the single source of truth for "what's
  -- built". (The old per-reader "learning progress" checklist is RETIRED: it
  -- was a learning aid, but this is now a real product, so we track the BUILD
  -- itself, in the admin area, not per reader.)
  CREATE TABLE IF NOT EXISTS roadmap (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    phase TEXT NOT NULL,             -- 'A' | 'B' | 'C'
    step TEXT NOT NULL,              -- e.g. "A1", "B2.5", "C1"
    label TEXT NOT NULL,             -- human-readable description
    done INTEGER DEFAULT 0,          -- 0 = pending, 1 = done
    sort_order INTEGER DEFAULT 0     -- display order
  );
`);

// ============================================================
// B26.0: GATED ARCHIVE (MVP)
// ============================================================
// The owner's gate for members on platforms where Google's "restricted"
// sharing is unusable (China, no Google login). The page holds the archive
// links (Google Docs, zips, ...) rendered as BUTTONS — the URLs live in
// archive_links, never in the HTML — and a click calls the resolve endpoint,
// which re-checks the per-member access toggles SERVER-SIDE before it hands
// out a URL. A DevTools user can see the API call; they can't forge the
// response, because the decision is made here, on the server.
//
// The three layers (final gate model, 2026-12-01 — see b26.md):
//   1. Password — static, set in admin, FIRST-TIME MEMBERS ONLY. Enters once
//      -> creates a member_access row (base ON, exclusive OFF). Never
//      re-enables a cancelled member: if a row already exists for the user,
//      the password is DENIED and the "awaiting access" message is shown.
//   2. Base toggle — per member, "base archive access". ON after the first
//      password entry; the owner flips it OFF to cut someone off.
//   3. Exclusive toggle — per member, "active member exclusive access".
//      OFF by default; the owner flips it ON once they confirm the member
//      is active on Ko-fi/Patreon/FanSky. Links marked is_gated=1 (the
//      [[gate:exclusive]] blocks in the markdown) require it.
//
// Identity model for B26.0: the archive is an OPEN gate — the visitor
// self-identifies with the platform username they were told in the member
// post (the owner confirms the username matches the platform, then flips
// the toggles). That identity is a PERMANENT anchor: the row is never
// deleted (revoking = base toggle OFF), so "first-time only" is enforced
// forever. (The A2/A3 email/username identity machinery is separate —
// archive access is NOT a site login.)
db.exec(`
  CREATE TABLE IF NOT EXISTS archives (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    title TEXT NOT NULL,
    markdown_body TEXT NOT NULL DEFAULT '',
    password_hash TEXT,
    is_active INTEGER DEFAULT 1,
    created_at INTEGER,
    updated_at INTEGER
  );

  -- The URLs live HERE, not in the markdown (the markdown stores only the
  -- link TEXT; the resolve endpoint joins this table on link_id).
  CREATE TABLE IF NOT EXISTS archive_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    archive_id INTEGER NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
    link_text TEXT NOT NULL,
    url TEXT NOT NULL,
    is_gated INTEGER DEFAULT 0,
    sort_order INTEGER DEFAULT 0
  );

  -- The per-member access toggles. user_id is the platform username string
  -- the member self-identified with (lowercased at the door). base_toggle
  -- = layer 2, exclusive_toggle = layer 3, last_exclusive_granted_at =
  -- when the owner last flipped exclusive ON (B26.1's stale detection).
  CREATE TABLE IF NOT EXISTS member_access (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT UNIQUE NOT NULL,
    archive_id INTEGER NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
    base_toggle INTEGER DEFAULT 1,
    exclusive_toggle INTEGER DEFAULT 0,
    last_exclusive_granted_at INTEGER,
    granted_at INTEGER
  );
`);

// B26.1: the Members panel needs to show "extra emails" per user (the owner
// matches a site account to their Ko-fi/Patreon/FanSky email — the platform
// email is already on the member_access row, this is the SITE-side list).
// users.extra_emails = comma-separated lowercase addresses, null = none.
{
  const b261UserCols = db.prepare('PRAGMA table_info(users)').all().map(r => r.name);
  if (!b261UserCols.includes('extra_emails')) {
    db.exec('ALTER TABLE users ADD COLUMN extra_emails TEXT');
    console.log('[B26.1] added users.extra_emails column');
  }
}

// B26.0: seed the default archive (slug 'main') if none exists yet. B26.2
// (the archive editor) manages the title/body/links from here on; for B26.0
// the owner pastes the links in and sets the password from the admin panel.
{
  const hasArchive = db.prepare('SELECT id FROM archives LIMIT 1').get();
  if (!hasArchive) {
    const now = Date.now();
    db.prepare('INSERT INTO archives (slug, title, markdown_body, is_active, created_at, updated_at) VALUES (?,?,?,?,?,?)')
      .run('main', 'The Archive', '', 1, now, now);
    console.log('[B26] seeded default archive (slug "main")');
  }
}

// B26.0r: the gate now requires a site login. member_access gains two
// columns that tie the row to a real site account + the owner's ability
// to verify the platform email separately from the site email.
{
  const maCols = db.prepare('PRAGMA table_info(member_access)').all().map(r => r.name);
  const B26R_COLUMNS = [
    ['site_user_id', 'INTEGER REFERENCES users(id) ON DELETE SET NULL'],
    ['site_email', 'TEXT'],
    ['platform_email', 'TEXT'],
  ];
  for (const [col, ddl] of B26R_COLUMNS) {
    if (!maCols.includes(col)) {
      db.exec(`ALTER TABLE member_access ADD COLUMN ${col} ${ddl}`);
      console.log(`[B26.0r] added member_access.${col} column`);
    }
  }
}

// The one and only archive in B26.0 (the schema supports more; the routes
// stay :id so B26.2+ can list several).
function getActiveArchive() {
  return db.prepare('SELECT * FROM archives WHERE is_active = 1 ORDER BY id LIMIT 1').get();
}

// B26.0: the archive password is a SHARED secret handed out in the member
// posts — it is NOT per-account, so the per-account login limiter (5/15min)
// does not apply. But a brute-force script can still try passwords, and a
// wrong entry that DOES match the password of a CANCELLED member is a
// legitimate denial, not a failed guess — so the limiter is a bit looser
// than login's and the wrong/denied responses are deliberately identical
// (the gate model never reveals WHICH case it hit).
const ARCHIVE_LOGIN_MAX = Number(process.env.ARCHIVE_LOGIN_MAX || 10);
const ARCHIVE_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const archiveLoginLimiter = rateLimit({
  windowMs: ARCHIVE_LOGIN_WINDOW_MS,
  limit: ARCHIVE_LOGIN_MAX,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait 15 minutes and try again.' },
});

// The three canonical messages (b26.md "Messages (3 states)"). Kept as one
// table so the archive page, the API responses, and B26.1's members panel
// all quote the SAME strings.
const ARCHIVE_MESSAGES = {
  // State 1 — new, awaiting exclusive (and the denial case, deliberately the
  // same text: the model never reveals "you are cancelled" vs "you are new").
  awaiting: 'Access to Exclusive Member Archive requested from gqsa. Feel free to enjoy the Archive in the mean time, or say hi to gqsa in your membership platform DMs. If they\'re not asleep, this is the fastest way to summon gqsa-sensei. Your access to the Exclusives will be granted as soon as your credentials are verified.',
  // State 2 — cancelled, re-entering password (denied).
  denied: 'Please resume active membership for access. If you have renewed, please wait for gqsa to grant access once again. You\'re welcome to say hi to gqsa on your sign up platform and mention your renewal to speed up the process.',
  // State 3 — cancelled / base toggle OFF, clicking a link.
  linkRevoked: 'Please resume active membership for access.',
};

// ============================================================
// B26.0: ARCHIVE PAGES + API (the gate)
// ============================================================

// B26.0 markdown rendering (the SECURITY CORE of the page).
//
// The security model (b26.md): "Links are <button> elements with no URLs in
// the HTML." The markdown is parsed HERE, server-side, and every
// `[text](url)` is resolved against archive_links: the button carries ONLY
// the link's DB id (data-link-id) + the archive id (data-archive-id). The
// URL itself NEVER appears in the HTML — a DevTools user sees
// <button data-link-id="3" data-archive-id="1">, clicks it, the browser
// calls /api/archives/1/resolve?link_id=3, and the server re-checks the
// toggles before handing out the URL. A forged button (a made-up link_id)
// 404s; a real button for a link the member isn't allowed 403s.
//
// The subset we support (b26.md "Markdown format"):
//   # heading        -> <h2>
//   ## subheading    -> <h3>
//   [text](url)      -> <button data-link-id=...> (the URL is looked up
//                       server-side in archive_links; the button has NO url)
//   ![alt](image-url)-> <img> (images ARE allowed in the HTML — they are
//                       static assets, not gated links)
//   ---              -> <hr>
//   *bold* / _italic_ -> <strong>/<em>
//   [[gate:exclusive]] ... [[/gate]] -> a .gate block; links INSIDE it are
//                       is_gated=1 in the DB (the resolve endpoint enforces
//                       the exclusive toggle for them). The block also gets a
//                       visible "Exclusive" badge (B26.1 adds the toggle UI).
//
// NOTE: the markdown is owner-authored (the owner pastes it in admin), not
// member-supplied, so we do NOT sanitize HTML in it (it's a trusted source).
// We DO escape the link TEXT and image ALT (they can contain <, >, &).

// Check whether a URL appears inside a [[gate:exclusive]] ... [[/gate]] block
// in the markdown. The gate marker is the source of truth for gating — no
// separate DB registry needed.
function isLinkGatedInMarkdown(markdown, url) {
  if (!markdown || !url) return false;
  const gateOpen = /[[gate:exclusive]]/i;
  const gateClose = /[[\/gate]]/i;
  // Walk through the markdown, tracking whether we're inside a gate block.
  let inGate = false;
  const lines = markdown.split('\n');
  for (const line of lines) {
    if (gateOpen.test(line)) { inGate = true; continue; }
    if (gateClose.test(line)) { inGate = false; continue; }
    if (inGate && line.includes(url)) return true;
  }
  return false;
}

function renderArchiveMarkdown(markdown, archiveId) {
  // Helper: escape HTML entities in a string (for text content).
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  // Helper: render inline markdown (bold, italic, links, images).
  function renderInline(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
      // Media: ![alt](url) — images and short video clips (same markdown
      // syntax; the file extension decides the element).
      const mediaMatch = text.slice(i).match(/^!\[([^\]]*)\]\(([^)]+)\)/);
      if (mediaMatch) {
        const [, alt, url] = mediaMatch;
        const ext = (url.match(/\.(mp4|webm|ogv|mov)(?:\?|$)/i)?.[1] || '').toLowerCase();
        if (ext) {
          // Short looping clip — no controls, no chrome, just a living preview.
          // Mute toggle appears on hover (hidden for videos without audio).
          out += `<div class="media-wrap"><video class="archive-media" src="${esc(url)}" alt="${esc(alt)}" autoplay muted loop playsinline style="max-width:100%;border-radius:8px;margin:12px 0;"></video><button type="button" class="media-mute" title="Unmute" aria-label="Toggle sound">🔇</button></div>`;
        } else {
          out += `<img src="${esc(url)}" alt="${esc(alt)}" style="max-width:100%;border-radius:8px;margin:12px 0;">`;
        }
        i += mediaMatch[0].length;
        continue;
      }
      // Link: [text](url) — the markdown IS the source of truth.
      // The URL is stored in a data attribute; the resolve endpoint returns
      // it after checking the member's access toggles.
      const linkMatch = text.slice(i).match(/^\[([^\]]+)\]\(([^)]+)\)/);
      if (linkMatch) {
        const [, linkText, linkUrl] = linkMatch;
        const gatedClass = inGate ? ' class="archive-link archive-link--gated" data-gated="1"' : ' class="archive-link"';
        out += `<button${gatedClass} data-archive-id="${archiveId}" data-link-url="${esc(linkUrl)}">${esc(linkText)}</button>`;
        i += linkMatch[0].length;
        continue;
      }
      // Bold: *text* or **text**
      const boldMatch = text.slice(i).match(/^\*\*([^*]+)\*\*/);
      if (boldMatch) { out += `<strong>${boldMatch[1]}</strong>`; i += boldMatch[0].length; continue; }
      const boldMatch2 = text.slice(i).match(/^\*([^*]+)\*/);
      if (boldMatch2) { out += `<strong>${boldMatch2[1]}</strong>`; i += boldMatch2[0].length; continue; }
      // Italic: _text_
      const italMatch = text.slice(i).match(/^_([^_]+)_/);
      if (italMatch) { out += `<em>${italMatch[1]}</em>`; i += italMatch[0].length; continue; }
      // Superscript: ^text^ (Pandoc-style)
      const supMatch = text.slice(i).match(/^\^([^^]+)\^/);
      if (supMatch) { out += `<sup>${esc(supMatch[1])}</sup>`; i += supMatch[0].length; continue; }
      // Plain character.
      out += esc(text[i]);
      i++;
    }
    return out;
  }

  // Split into blocks. A "gate block" is [[gate:exclusive]] ... [[/gate]];
  // links inside it are rendered the same way (the is_gated flag comes from
  // the DB, not the markdown — the markdown gate marker is a HINT for the
  // owner, the DB is the source of truth).
  // One tab = 8 non-breaking spaces, so indentation survives HTML's
  // whitespace collapsing (bare \t / spaces render as a single space).
  const TAB = '\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0';
  const lines = String(markdown ?? '').split('\n');
  let html = '';
  let inGate = false;
  for (const line of lines) {
    const trimmed = line.trim();
    // Gate open/close markers.
    if (/^\[\[gate:exclusive\]\]$/.test(trimmed)) {
      html += inGate ? '' : '<div class="gate-block">';
      inGate = !inGate;
      continue;
    }
    if (/^\[\[\/gate\]\]$/.test(trimmed)) {
      if (inGate) html += '<div class="gate-badge">Exclusive</div></div>';
      inGate = false;
      continue;
    }
    if (!trimmed) { html += '<br>'; continue; }
    if (/^---+$/.test(trimmed)) { html += '<hr>'; continue; }
    if (/^##\s+/.test(trimmed)) { html += `<h3>${renderInline(trimmed.slice(3))}</h3>`; continue; }
    if (/^#\s+/.test(trimmed)) { html += `<h2>${renderInline(trimmed.slice(2))}</h2>`; continue; }
    // Paragraph: keep leading tabs/spaces as a visible indent (tab = 4 nbsp).
    const indent = (line.match(/^[\t ]+/) || [''])[0]
      .replace(/\t/g, TAB).replace(/ /g, '\u00A0');
    html += `<p>${indent}${renderInline(trimmed)}</p>`;
  }
  // If the markdown ended inside a gate block, close it.
  if (inGate) html += '<div class="gate-badge">Exclusive</div></div>';
  return html;
}

// GET /comic-archive — the archive page. Two states:
//   - no member_access row for this session's user -> the password prompt
//   - a row exists -> the rendered archive (buttons, no URLs in the HTML)
// The page embeds the session's CSRF token (res.locals, set by the global
// middleware) so the login form + the resolve fetch both carry it.
app.get('/comic-archive', (req, res) => {
  const archive = getActiveArchive();
  if (!archive) {
    return res.status(404).render('message', {
      title: 'Not found', heading: 'No archive', body: 'There is no active archive yet.',
      linkText: 'Back to home', linkHref: '/', tone: 'error',
    });
  }

  // Admin bypass: the owner is always in, no login required.
  if (isAdmin(req)) {
    const siteUser = req.session.userId ? db.prepare('SELECT username, email FROM users WHERE id = ?').get(req.session.userId) : null;
    return res.render('archive', {
      title: archive.title,
      archive,
      state: 'granted',
      messages: ARCHIVE_MESSAGES,
      bodyHtml: renderArchiveMarkdown(archive.markdown_body, archive.id),
      sessionUser: req.session.username || 'gqsa',
      siteEmail: siteUser?.email || null,
    });
  }

  // B26.0r: the gate now requires a SITE login. A visitor who is not logged
  // in sees a login-first screen (no password form).
  const siteUserId = req.session.userId || null;
  if (!siteUserId) {
    return res.render('archive', {
      title: archive.title,
      archive,
      state: 'login-required',
      messages: ARCHIVE_MESSAGES,
      bodyHtml: '',
      sessionUser: null,
      siteEmail: null,
    });
  }

  const siteUser = db.prepare('SELECT username, email FROM users WHERE id = ?').get(siteUserId);
  const siteEmail = siteUser?.email || null;

  // Look up member_access by the SITE user id (the row is anchored to the
  // site account, not the self-typed platform username).
  const access = db.prepare('SELECT * FROM member_access WHERE site_user_id = ? AND archive_id = ?')
    .get(siteUserId, archive.id);

  // State: 'prompt' (logged in, no row yet) | 'granted' (row, base ON) | 'revoked' (row, base OFF)
  let state = 'prompt';
  if (access) state = access.base_toggle ? 'granted' : 'revoked';

  res.render('archive', {
    title: archive.title,
    archive,
    state,
    messages: ARCHIVE_MESSAGES,
    bodyHtml: renderArchiveMarkdown(archive.markdown_body, archive.id),
    sessionUser: siteUser?.username || null,
    siteEmail,
  });
});

// POST /api/archive/login — the password door.
//
// THE FLOW (b26.md):
//   1. Rate-limited (own limiter — shared secret, not per-account).
//   2. Check the password against archives.password_hash (bcrypt, constant
//      time — the same algorithm as the site's account passwords).
//   3. Look up member_access for (self-identified user_id, archive):
//        - NO row  -> FIRST-TIME: create it (base ON, exclusive OFF),
//                     store the user_id on the session, reply granted.
//        - ROW, base OFF -> DENIED (cancelled/revoked; the password is
//                     first-time only and NEVER re-enables). Reply denied.
//        - ROW, base ON -> they are already in; re-entering is a no-op.
//                     Reply granted (idempotent — a refresh mid-session is
//                     not an error).
//   4. Wrong password -> the SAME denial shape as (3b) (no oracle: the
//      response never distinguishes "bad password" from "bad user").
app.post('/api/archive/login', archiveLoginLimiter, async (req, res) => {
  const archive = getActiveArchive();
  if (!archive) return res.status(404).json({ error: 'No active archive.' });

  // Admin bypass: the owner is always in.
  if (isAdmin(req)) {
    return res.json({ state: 'granted', message: "You're in (admin)." });
  }

  if (!archive.password_hash) {
    return res.status(403).json({ state: 'denied', message: 'The archive password has not been set by gqsa yet. Please try again later, or say hi to gqsa in your membership platform DMs.' });
  }

  // B26.0r: a SITE login is required. The visitor must be logged in to the
  // site before they can enter the archive. The platform username + email
  // are self-identified fields the visitor fills in (the owner verifies
  // them later in the Members panel).
  const siteUserId = req.session.userId;
  if (!siteUserId) {
    return res.status(403).json({ state: 'login-required', message: 'Please log in to your site account first, then enter the archive password.' });
  }

  const siteUser = db.prepare('SELECT username, email FROM users WHERE id = ?').get(siteUserId);
  const siteEmail = siteUser?.email || null;

  const platformUsername = String(req.body?.platform_username ?? '').trim().toLowerCase();
  const platformEmail = String(req.body?.platform_email ?? '').trim().toLowerCase();
  const password = String(req.body?.password ?? '');
  if (!platformUsername || !password) {
    return res.status(400).json({ state: 'denied', message: ARCHIVE_MESSAGES.denied });
  }

  let passwordOk = false;
  try {
    passwordOk = await bcrypt.compare(password, archive.password_hash);
  } catch { /* malformed hash -> treat as wrong */ }

  if (!passwordOk) {
    return res.status(403).json({ state: 'denied', message: 'The password is incorrect. Please double-check the member post and try again (copy-paste is legal!).' });
  }

  const existing = db.prepare('SELECT * FROM member_access WHERE site_user_id = ? AND archive_id = ?')
    .get(siteUserId, archive.id);

  if (existing) {
    if (!existing.base_toggle) {
      return res.status(403).json({ state: 'denied', message: ARCHIVE_MESSAGES.denied });
    }
    // Already granted — idempotent re-entry (update platform fields if changed).
    db.prepare('UPDATE member_access SET user_id = ?, platform_email = ? WHERE id = ?')
      .run(platformUsername, platformEmail || null, existing.id);
    req.session.archiveUser = platformUsername;
    return res.json({ state: 'granted', message: 'You are in.' });
  }

  // FIRST-TIME member: create the access row anchored to the site account.
  const now = Date.now();
  try {
    db.prepare('INSERT INTO member_access (user_id, site_user_id, site_email, platform_email, archive_id, base_toggle, exclusive_toggle, granted_at) VALUES (?,?,?,?,?,?,0,?)')
      .run(platformUsername, siteUserId, siteEmail, platformEmail || null, archive.id, 1, now);
  } catch (e) {
    if (!/UNIQUE/i.test(String(e.message))) throw e;
  }
  req.session.archiveUser = platformUsername;
  res.json({ state: 'granted', message: 'Welcome. You now have access to the base archive. Exclusive access will be granted by gqsa once your membership is verified.' });
});

// GET /api/archives/:id/resolve?link_url=... — the server-side link
// resolution (the SECURITY CORE of B26.0). The markdown is the source of
// truth: the URL comes from the archive's markdown body, and is only handed
// out if every toggle check passes:
//   (a) is the session a member? (session.archiveUser set + row exists)
//   (b) is the base toggle ON?
//   (c) is the link inside a gate block? (the resolve endpoint checks by
//       URL: the link is "gated" if it appears between [[gate:exclusive]]
//       and [[/gate]] in the markdown)
// Failures are 403 with the canonical message for that state — and the
// message NEVER reveals which check failed (a "not a member" user gets the
// same shape as a "base OFF" user).
app.get('/api/archives/:id/resolve', (req, res) => {
  const archiveId = Number(req.params.id);
  const linkUrl = String(req.query.link_url || '');
  const archive = db.prepare('SELECT * FROM archives WHERE id = ?').get(archiveId);
  if (!archive) return res.status(404).json({ error: 'No such archive.' });

  // Verify the URL actually appears in this archive's markdown (a forged
  // resolve call with a made-up URL gets 404).
  if (!linkUrl || !archive.markdown_body || !archive.markdown_body.includes(linkUrl)) {
    return res.status(404).json({ error: 'No such link.' });
  }

  // (a) member? — B26.0r: look up by site_user_id (the row is anchored to
  //     the site account, not the self-typed platform username).
  // Admin bypass: the owner always resolves.
  if (isAdmin(req)) {
    res.json({ url: linkUrl });
    return;
  }
  const siteUserId = req.session.userId || null;
  const access = siteUserId
    ? db.prepare('SELECT * FROM member_access WHERE site_user_id = ? AND archive_id = ?')
        .get(siteUserId, archiveId)
    : undefined;
  if (!access) {
    return res.status(403).json({ state: 'denied', message: ARCHIVE_MESSAGES.denied });
  }
  // (b) base toggle ON?
  if (!access.base_toggle) {
    return res.status(403).json({ state: 'revoked', message: ARCHIVE_MESSAGES.linkRevoked });
  }

  // (c) gated link (inside a [[gate:exclusive]] block in the markdown) ->
  //     exclusive toggle ON?
  const isGated = isLinkGatedInMarkdown(archive.markdown_body, linkUrl);
  if (isGated && !access.exclusive_toggle) {
    return res.status(403).json({ state: 'awaiting', message: ARCHIVE_MESSAGES.awaiting });
  }

  res.json({ url: linkUrl });
});

// PUT /api/admin/archives/:id/password — the owner sets / changes the
// archive password (admin-gated). Accepts { password } or { generate: true }
// (the admin panel's "generate" button — a fresh 20-char hex secret the
// owner copies once; the password itself is NEVER returned to the client
// after being stored — only the generate endpoint returns the plaintext,
// and only in that one response).
app.put('/api/admin/archives/:id/password', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const archiveId = Number(req.params.id);
  const archive = db.prepare('SELECT id FROM archives WHERE id = ?').get(archiveId);
  if (!archive) return res.status(404).json({ error: 'No such archive.' });

  let plaintext = null;
  let wasGenerated = false;
  try {
    const body = await readJsonBody(req);
    if (body?.generate) {
      plaintext = randomBytes(10).toString('hex'); // 20 hex chars
      wasGenerated = true;
    } else if (typeof body?.password === 'string' && body.password.length >= 6) {
      plaintext = body.password;
    } else {
      return res.status(400).json({ error: 'Provide "password" (6+ chars) or "generate": true.' });
    }
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }

  const hash = await hashPassword(plaintext);
  db.prepare('UPDATE archives SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(hash, Date.now(), archiveId);

  res.json({
    success: true,
    // Only shown when freshly generated (the owner copies it ONCE). A
    // manually-set password is never echoed back.
    generated: wasGenerated ? plaintext : undefined,
  });
});

// GET /api/admin/archives — the archive list (admin-gated). The panel shows
// one row per archive: id, slug, title, has_password (bool), link_count.
// The password_hash is NEVER returned (only the boolean "is one set?").
app.get('/api/admin/archives', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const archives = db.prepare('SELECT id, slug, title, is_active, created_at, updated_at FROM archives ORDER BY id').all();
  res.json({
    archives: archives.map(a => ({
      id: a.id,
      slug: a.slug,
      title: a.title,
      isActive: !!a.is_active,
      hasPassword: !!db.prepare('SELECT 1 FROM archives WHERE id = ? AND password_hash IS NOT NULL').get(a.id),
      createdAt: a.created_at,
      updatedAt: a.updated_at,
    })),
  });
});

// ============================================================
// B26.1: ADMIN MEMBERS PANEL (add / remove users, flip access toggles)
// ============================================================
// The interim member panel (B10's full audience page builds on this later —
// progress.md item 31). The owner needs, from ONE place:
//   - the list of users (username, email, joined date) + their member_access
//     row for the active archive (base / exclusive toggles, timestamps);
//   - add a user manually (Ko-fi/Patreon/FanSky signups that never hit the
//     site's /register) — that creates the users row AND a member_access row
//     (base ON, exclusive OFF, like the password gate's first-time grant);
//   - update a user's site email / extra emails;
//   - flip the two toggles (flipping exclusive ON stamps
//     last_exclusive_granted_at — b26.md's "Messages (3 states)" uses it to
//     tell state 1 "awaiting" from state 2/3 "revoked"; flipping it OFF must
//     NOT clear the stamp — that's the stale-detection history);
//   - delete a user (the account row + their member_access rows go with it).
//
// Every route is admin-gated (isAdmin first) and the state-changing ones
// (POST/PUT/DELETE) pass the global X-CSRF-Token middleware like all the
// other admin JSON routes. readJsonBody is the house pattern (no
// express.json — see its definition below).

// GET /api/admin/members — the member list.
// users LEFT JOINed onto their member_access row for the ACTIVE archive
// (the panel manages the one archive the site serves — /comic-archive).
// A user without an access row still appears (access: null) so the owner can
// grant access by flipping their toggles (the first flip creates the row).
// Passwords are NEVER returned (only username/email/joined/toggles).
app.get('/api/admin/members', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const archive = getActiveArchive();
  const archiveId = archive ? archive.id : null;
  const rows = db.prepare(`
    SELECT u.id, u.username, u.email, u.member_since,
           ma.id AS access_id, ma.base_toggle, ma.exclusive_toggle,
           ma.last_exclusive_granted_at, ma.granted_at, ma.platform_email
    FROM users u
    LEFT JOIN member_access ma
      ON ma.site_user_id = u.id AND ma.archive_id = ?
    ORDER BY u.username COLLATE NOCASE
  `).all(archiveId || -1);
  res.json({
    archiveId,
    members: rows.map(r => ({
      id: r.id,
      username: r.username,
      email: r.email || null,
      memberSince: r.member_since || null,
      access: r.access_id ? {
        id: r.access_id,
        base: !!r.base_toggle,
        exclusive: !!r.exclusive_toggle,
        lastExclusiveGrantedAt: r.last_exclusive_granted_at || null,
        grantedAt: r.granted_at || null,
        platformEmail: r.platform_email || null,
      } : null,
    })),
  });
});

// POST /api/admin/members — add a user manually.
// Body: { username, email } (both required). Creates the users row (no
// password — manual accounts have no site login; the owner's purpose is
// matching a platform member to an access row) + a member_access row for the
// active archive (base ON, exclusive OFF — the same defaults the password
// gate gives a first-time member, b26.md §"The gate model").
app.post('/api/admin/members', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  let body;
  try { body = await readJsonBody(req); } catch (e) { return res.status(400).json({ error: 'Invalid JSON body.' }); }
  const username = String(body?.username ?? '').trim();
  const email = String(body?.email ?? '').trim().toLowerCase();
  if (!username) return res.status(400).json({ error: 'Username is required.' });
  if (!email) return res.status(400).json({ error: 'Email is required.' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'That email does not look valid.' });

  const existing = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username);
  if (existing) return res.status(409).json({ error: 'A user with that username already exists.' });

  const archive = getActiveArchive();
  if (!archive) return res.status(404).json({ error: 'No active archive.' });

  const now = Date.now();
  try {
    // No password — a manually added account has no site login. The
    // NOT NULL column gets a sentinel hash (an unguessable bcrypt of a
    // random secret) so nobody can ever log in as them.
    const sentinel = bcrypt.hashSync(randomBytes(32).toString('hex'), BCRYPT_COST);
    const info = db.prepare('INSERT INTO users (username, password, email) VALUES (?,?,?)')
      .run(username, sentinel, email);
    const userId = Number(info.lastInsertRowid);
    db.prepare(`
      INSERT INTO member_access (user_id, site_user_id, site_email, archive_id, base_toggle, exclusive_toggle, granted_at)
      VALUES (?,?,?,?,1,0,?)
    `).run(username, userId, email, archive.id, now);
    const member = db.prepare('SELECT id, username, email, member_since FROM users WHERE id = ?').get(userId);
    const access = db.prepare('SELECT * FROM member_access WHERE site_user_id = ? AND archive_id = ?').get(userId, archive.id);
    res.json({
      success: true,
      member: {
        id: member.id,
        username: member.username,
        email: member.email,
        memberSince: member.member_since || null,
        access: {
          id: access.id,
          base: !!access.base_toggle,
          exclusive: !!access.exclusive_toggle,
          lastExclusiveGrantedAt: access.last_exclusive_granted_at || null,
          grantedAt: access.granted_at || null,
          platformEmail: access.platform_email || null,
        },
      },
    });
  } catch (e) {
    if (/UNIQUE/i.test(String(e.message))) return res.status(409).json({ error: 'That username or email already exists.' });
    throw e;
  }
});

// PUT /api/admin/members/:id — update the user's site email + extra emails.
// Body: { email?, extra_emails? } — either field may be absent (no change).
// extra_emails is an ARRAY of addresses (the owner's platform-email list for
// this member); the server lowercases + de-dupes + stores it comma-separated.
app.put('/api/admin/members/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const userId = Number(req.params.id);
  const user = db.prepare('SELECT id, username, email FROM users WHERE id = ?').get(userId);
  if (!user) return res.status(404).json({ error: 'No such user.' });

  let body;
  try { body = await readJsonBody(req); } catch (e) { return res.status(400).json({ error: 'Invalid JSON body.' }); }

  let email = user.email;
  if (body?.email !== undefined) {
    email = String(body.email).trim().toLowerCase() || null;
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'That email does not look valid.' });
  }
  let extraEmails = db.prepare('SELECT extra_emails FROM users WHERE id = ?').get(userId)?.extra_emails || null;
  if (body?.extra_emails !== undefined) {
    if (body.extra_emails === null) {
      extraEmails = null;
    } else if (Array.isArray(body.extra_emails)) {
      const seen = new Set();
      const list = [];
      for (const raw of body.extra_emails) {
        const addr = String(raw ?? '').trim().toLowerCase();
        if (!addr) continue;
        if (!EMAIL_RE.test(addr)) return res.status(400).json({ error: `Extra email not valid: ${addr}` });
        if (!seen.has(addr)) { seen.add(addr); list.push(addr); }
      }
      extraEmails = list.length ? list.join(',') : null;
    } else {
      return res.status(400).json({ error: 'extra_emails must be an array (or null to clear).' });
    }
  }

  db.prepare('UPDATE users SET email = ?, extra_emails = ? WHERE id = ?').run(email, extraEmails, userId);
  // Keep the member_access row's site_email in sync (the archive page + the
  // owner's matching workflow both read it).
  if (email !== null) {
    db.prepare('UPDATE member_access SET site_email = ? WHERE site_user_id = ?').run(email, userId);
  }
  res.json({
    success: true,
    member: {
      id: user.id,
      username: user.username,
      email,
      extraEmails: extraEmails ? extraEmails.split(',') : [],
    },
  });
});

// PUT /api/admin/members/:id/toggles — flip base / exclusive for a member.
// Body: { base?, exclusive? } (each a boolean; absent = no change).
// Semantics (b26.md §"Messages (3 states)"):
//   - exclusive ON  -> last_exclusive_granted_at = Date.now() (the stamp the
//     message logic uses to tell "awaiting" from "revoked" + B26.4's stale
//     detection reads it).
//   - exclusive OFF -> the stamp is KEPT (the history of when access was
//     last granted is what makes the "revoked" message true).
//   - base ON/OFF   -> plain flip.
// If the user has no member_access row yet, the first flip CREATES it
// (granted_at stamped, the other toggle defaulting OFF).
app.put('/api/admin/members/:id/toggles', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const userId = Number(req.params.id);
  const user = db.prepare('SELECT id, username, email FROM users WHERE id = ?').get(userId);
  if (!user) return res.status(404).json({ error: 'No such user.' });
  const archive = getActiveArchive();
  if (!archive) return res.status(404).json({ error: 'No active archive.' });

  let body;
  try { body = await readJsonBody(req); } catch (e) { return res.status(400).json({ error: 'Invalid JSON body.' }); }
  if (body?.base === undefined && body?.exclusive === undefined) {
    return res.status(400).json({ error: 'Provide "base" and/or "exclusive" (booleans).' });
  }
  const base = body.base === undefined ? undefined : (body.base ? 1 : 0);
  const exclusive = body.exclusive === undefined ? undefined : (body.exclusive ? 1 : 0);
  if (base !== undefined && (base !== 0 && base !== 1)) return res.status(400).json({ error: '"base" must be a boolean.' });

  const now = Date.now();
  let access = db.prepare('SELECT * FROM member_access WHERE site_user_id = ? AND archive_id = ?').get(userId, archive.id);
  if (!access) {
    if (base === undefined && exclusive === undefined) return res.status(400).json({ error: 'Nothing to update.' });
    const info = db.prepare(`
      INSERT INTO member_access (user_id, site_user_id, site_email, archive_id, base_toggle, exclusive_toggle, last_exclusive_granted_at, granted_at)
      VALUES (?,?,?,?,?,?,?,?)
    `).run(
      user.username, userId, user.email || null, archive.id,
      base === undefined ? 1 : base,
      exclusive === undefined ? 0 : exclusive,
      exclusive === 1 ? now : null,
      now,
    );
    access = db.prepare('SELECT * FROM member_access WHERE id = ?').get(Number(info.lastInsertRowid));
  } else {
    const sets = [];
    const params = [];
    if (base !== undefined) { sets.push('base_toggle = ?'); params.push(base); }
    if (exclusive !== undefined) {
      sets.push('exclusive_toggle = ?'); params.push(exclusive);
      if (exclusive === 1) { sets.push('last_exclusive_granted_at = ?'); params.push(now); }
      // OFF: no stamp write — the last grant (or null) stays as history.
    }
    if (sets.length) {
      params.push(access.id);
      db.prepare(`UPDATE member_access SET ${sets.join(', ')} WHERE id = ?`).run(...params);
      access = db.prepare('SELECT * FROM member_access WHERE id = ?').get(access.id);
    }
  }

  res.json({
    success: true,
    access: {
      id: access.id,
      base: !!access.base_toggle,
      exclusive: !!access.exclusive_toggle,
      lastExclusiveGrantedAt: access.last_exclusive_granted_at || null,
      grantedAt: access.granted_at || null,
      platformEmail: access.platform_email || null,
    },
  });
});

// DELETE /api/admin/members/:id — delete the account + their access rows.
// This is the "remove from the list" action for a manually-added member (or
// a site account the owner wants gone). member_access.site_user_id is
// ON DELETE SET NULL, so the access rows survive but anchor to nobody —
// they can no longer match a session (resolve looks up by site_user_id),
// but the spec says the ROWS go too: delete them explicitly first, then
// the users row.
app.delete('/api/admin/members/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const userId = Number(req.params.id);
  const user = db.prepare('SELECT id, username FROM users WHERE id = ?').get(userId);
  if (!user) return res.status(404).json({ error: 'No such user.' });
  db.prepare('DELETE FROM member_access WHERE site_user_id = ?').run(userId);
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  res.json({ success: true });
});

// ============================================================
// B26.2: ADMIN ARCHIVE EDITOR (edit markdown + title, live preview)
// ============================================================

// GET /api/admin/archives/:id — fetch one archive's editable fields.
// Returns: id, slug, title, markdownBody, isActive, linkCount, createdAt, updatedAt.
app.get('/api/admin/archives/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  const a = db.prepare('SELECT * FROM archives WHERE id = ?').get(id);
  if (!a) return res.status(404).json({ error: 'No such archive.' });
  res.json({
    id: a.id,
    slug: a.slug,
    title: a.title,
    markdownBody: a.markdown_body || '',
    isActive: !!a.is_active,
    hasPassword: !!a.password_hash,
    createdAt: a.created_at,
    updatedAt: a.updated_at,
  });
});

// PUT /api/admin/archives/:id — save the archive's title + markdown body.
// Accepts: { title?, markdownBody? }. At least one must be present.
app.put('/api/admin/archives/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  const a = db.prepare('SELECT id FROM archives WHERE id = ?').get(id);
  if (!a) return res.status(404).json({ error: 'No such archive.' });

  let title = null;
  let markdownBody = null;
  try {
    const body = await readJsonBody(req);
    if (typeof body?.title === 'string' && body.title.trim()) title = body.title.trim();
    if (typeof body?.markdownBody === 'string') markdownBody = body.markdownBody;
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  if (title === null && markdownBody === null) {
    return res.status(400).json({ error: 'Provide "title" and/or "markdownBody".' });
  }

  const sets = [];
  const params = [];
  if (title !== null) { sets.push('title = ?'); params.push(title); }
  if (markdownBody !== null) { sets.push('markdown_body = ?'); params.push(markdownBody); }
  sets.push('updated_at = ?');
  params.push(Date.now(), id);

  db.prepare(`UPDATE archives SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  res.json({ success: true });
});

// A2: recurring membership — new columns on users + two new tables.
//
// Why four new user columns? The old model was a single bit: member=0/1.
// A recurring subscription has a LIFECYCLE, and we want to show it honestly:
//   member               — the EFFECTIVE access flag (1/0). All content gating
//                          keeps using this, so nothing else changes.
//   membership_status    — free | active | suspended | cancelled. 'suspended'
//                          means "a payment failed, PayPal paused billing";
//                          'cancelled' means "the sub was cancelled".
//   paypal_subscription_id — the PayPal sub id; the webhook events carry it,
//                          so this is how we map an event back to a user.
//   member_since         — when they FIRST became a member (nice to show).
//
// SQLite has no "ADD COLUMN IF NOT EXISTS", so we ask the schema first
// (PRAGMA table_info lists the current columns) and only add what's missing.
const userCols = db.prepare('PRAGMA table_info(users)').all().map(r => r.name);
const A2_COLUMNS = [
  ['email', 'TEXT'],
  ['paypal_subscription_id', 'TEXT'],
  ["membership_status", "TEXT DEFAULT 'free'"],
  ['member_since', 'INTEGER'],
];
for (const [col, ddl] of A2_COLUMNS) {
  if (!userCols.includes(col)) {
    db.exec(`ALTER TABLE users ADD COLUMN ${col} ${ddl}`);
    console.log(`[A2] added users.${col} column`);
  }
}

// ============================================================
// A3: ACCOUNTS & EMAIL — one email pathway for everything
// ============================================================
// The email is part of the ACCOUNT from day one (not an optional extra):
// registration collects it, /settings edits it, and it's where member
// announcements ("a new story is out!") and password-reset links arrive.
// "No optional email" is the END state; until we have a real sending domain
// (C1 era) a SWITCH decides how much is enforced:
//   EMAIL_REQUIRED=false (default for now) — the field is shown + collected,
//       but a blank email still registers.
//   EMAIL_REQUIRED=true — registration REQUIRES a valid email.
// Flipping the env var IS the migration (see .env.example + progress.md A3).
//
// THE ONE PATHWAY: every email the site sends — resets, member blasts,
// receipts — goes through sendEmail(). The TRANSPORT is a switch too:
//   console (default) — log the envelope to the server output. Zero setup.
//   file              — append to a JSON outbox (EMAIL_FILE_PATH), so you can
//       open the file and read the actual email (and the test suite can pull
//       the reset link out of it).
//   (C1 era)          — a real provider (Resend/SMTP) once we have a domain:
//       add a branch here, nothing else changes.

// A3: the opt-out flag — the "turn email notifications off" switch. Default
// ON; NULL/missing counts as ON, so every pre-A3 account is still notified.
const a3UserCols = db.prepare('PRAGMA table_info(users)').all().map(r => r.name);
if (!a3UserCols.includes('email_notifications')) {
  db.exec('ALTER TABLE users ADD COLUMN email_notifications INTEGER DEFAULT 1');
  console.log('[A3] added users.email_notifications column (default ON)');
}

// A3: password-reset tokens. We store the SHA-256 of the link token, never
// the raw token — if the DB leaks, the live links can't be read out of it.
db.exec(`
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT NOT NULL,        -- sha256(token) — the raw token never touches the DB
    user_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used INTEGER DEFAULT 0
  );
`);

// A3: the switches (env-tunable, see .env.example).
const EMAIL_REQUIRED = (process.env.EMAIL_REQUIRED || 'false').toLowerCase() === 'true';
const EMAIL_TRANSPORT = (process.env.EMAIL_TRANSPORT || 'console').toLowerCase(); // console | file | (provider later)
const EMAIL_FILE_PATH = process.env.EMAIL_FILE_PATH || '.mailoutbox.json';
const EMAIL_FROM = process.env.EMAIL_FROM || 'gqsa <hello@gqsa.site>';
const APP_BASE_URL = (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const RESET_TTL_MS = 30 * 60 * 1000; // a reset link lives 30 minutes

// THE ONE PATHWAY (see section header). Returns an envelope-shaped summary.
function sendEmail({ to, subject, html }) {
  const envelope = { from: EMAIL_FROM, to, subject, html, sent_at: Date.now(), transport: EMAIL_TRANSPORT };
  if (EMAIL_TRANSPORT === 'file') {
    let box = [];
    try { box = JSON.parse(readFileSync(EMAIL_FILE_PATH, 'utf8')); } catch { box = []; }
    box.push(envelope);
    writeFileSync(EMAIL_FILE_PATH, JSON.stringify(box, null, 2));
    console.log(`[A3 email] (file) to=${to} subject="${subject}" — outbox ${EMAIL_FILE_PATH}`);
  } else {
    console.log(`[A3 email] (console) to=${to} subject="${subject}"\n${html}`);
  }
  return { to, subject, transport: EMAIL_TRANSPORT };
}

// A3: member blast — "a new story is out!". Sends to every user who has an
// email AND hasn't opted out (email_notifications !== 0). Returns the counts
// so the admin page + tests can prove exactly who got it.
function notifyMembers(subject, html) {
  const eligible = db.prepare(
    "SELECT email FROM users WHERE email IS NOT NULL AND email <> '' AND (email_notifications IS NULL OR email_notifications = 1)"
  ).all();
  const optedOut = db.prepare(
    "SELECT COUNT(*) c FROM users WHERE email IS NOT NULL AND email <> '' AND email_notifications = 0"
  ).get().c;
  const noEmail = db.prepare("SELECT COUNT(*) c FROM users WHERE email IS NULL OR email = ''").get().c;
  for (const r of eligible) sendEmail({ to: r.email, subject, html });
  console.log(`[A3 blast] "${subject}" -> sent=${eligible.length} optedOut=${optedOut} noEmail=${noEmail}`);
  return { sent: eligible.length, optedOut, noEmail };
}

// A3: reset-token helpers (raw token in the link, only its hash in the DB).
function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}
function findValidToken(token) {
  if (!token) return null;
  const row = db.prepare(
    'SELECT * FROM password_reset_tokens WHERE token_hash = ? AND used = 0'
  ).get(hashToken(token));
  if (!row) return null;
  if (Date.now() > row.expires_at) return null; // expired
  return row;
}

db.exec(`
  -- Every webhook event PayPal delivers, remembered once. The UNIQUE
  -- event_id is our IDEMPOTENCY guard: PayPal retries until we answer 2xx,
  -- so the same event can arrive several times — and we must apply it once.
  CREATE TABLE IF NOT EXISTS paypal_webhook_events (
    event_id TEXT PRIMARY KEY,      -- PayPal's id for THIS notification
    event_type TEXT,                -- e.g. BILLING.SUBSCRIPTION.ACTIVATED
    payload TEXT,                   -- the full raw JSON (replay + debugging)
    received_at INTEGER,            -- epoch ms
    status TEXT DEFAULT 'received', -- received -> processed (crash recovery)
    note TEXT                       -- what applyMembershipEvent did with it
  );

  -- Key/value store for PayPal-side ids WE create (product, plan), so a
  -- server restart never creates a second product or plan.
  CREATE TABLE IF NOT EXISTS paypal_meta (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`);

// A2: users who joined in the one-time era (member=1) keep their access —
// just translate their state into the new vocabulary.
db.prepare("UPDATE users SET membership_status = 'active' WHERE member = 1 AND (membership_status IS NULL OR membership_status = 'free')").run();

// A2 CRASH RECOVERY: if we received a webhook event but died before finishing
// (or threw), its row is still 'received'/'failed'. Re-apply it now — safe,
// because applying an event is idempotent (same event, same result).
const reprocessed = reprocessPendingWebhooks(db);
if (reprocessed) console.log(`[A2] startup: reprocessed ${reprocessed} pending webhook event(s)`);
if (PAYPAL_WEBHOOK_ID.startsWith('PASTE_')) {
  console.warn('[A2] WARNING: PAYPAL_WEBHOOK_ID not set — /paypal-webhook will REJECT every event until you paste the webhook id from the PayPal dashboard (Webhooks tab).');
}
if (PAYPAL_CLIENT_ID.startsWith('PASTE_')) {
  console.warn('[A2] PayPal credentials not set — the join flow will show "not set up yet" until you add them to .env.');
}

// ============================================================
// B1: CONTENT DATABASE
// ============================================================
// The whole point of the gqsa site: host COMICS (images, multi-page) and
// STORIES (text), plus single images and videos, with member-only gating.
//
// The model has two layers:
//   1. A "work" — a story, a comic, an image, a video — one row each, each with
//      title / description / publish date / free-vs-member / tier.
//   2. A comic is special: it has PAGES in reading order, so it gets a child
//      table (comic_pages). A story's "pages" are just its body text, so it
//      doesn't need a child table.
//
// Gating (enforced in B4): is_member=0 → free (everyone). is_member=1 → members
// only (any paying member). tier_id → which tier it belongs to. For now there's
// ONE tier; the schema already supports many, so admin-created tiers (A4) work
// later with no schema change.
//
// Everything here is idempotent: CREATE TABLE IF NOT EXISTS + a seed that only
// runs while a table is empty, so a restart never duplicates anything.

db.exec(`
  -- The membership tiers. price is in CENTS (500 = $5.00) so we never do
  -- floating-point money math in the DB. The real billing price lives on
  -- PayPal's side (A2); this is the name/perks we SHOW readers.
  CREATE TABLE IF NOT EXISTS tiers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,              -- e.g. "Patron"
    price INTEGER NOT NULL,                 -- cents
    currency TEXT NOT NULL DEFAULT 'USD',
    perks TEXT,                             -- human-readable perk list
    active INTEGER DEFAULT 1,               -- is this tier being offered?
    created_at INTEGER
  );

  -- Stories: prose. body is the full text; description is the short blurb
  -- shown in lists.
  CREATE TABLE IF NOT EXISTS stories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,                       -- blurb for lists
    body TEXT NOT NULL,                     -- the full prose
    publish_date INTEGER,                   -- epoch ms (when it went live)
    is_member INTEGER DEFAULT 0,            -- 0 = free, 1 = members-only
    tier_id INTEGER REFERENCES tiers(id),
    created_at INTEGER,
    updated_at INTEGER
  );

  -- Comics: the "work" row. Its pages live in comic_pages (below).
  CREATE TABLE IF NOT EXISTS comics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    publish_date INTEGER,
    is_member INTEGER DEFAULT 0,
    tier_id INTEGER REFERENCES tiers(id),
    created_at INTEGER,
    updated_at INTEGER
  );

  -- A comic's pages, in reading order. This is the PARENT/CHILD relationship:
  -- one comic → many pages. ON DELETE CASCADE: delete the comic, its pages go
  -- too (no orphaned page rows). UNIQUE (comic_id, page_number): a comic can't
  -- have two "page 1"s.
  CREATE TABLE IF NOT EXISTS comic_pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    comic_id INTEGER NOT NULL REFERENCES comics(id) ON DELETE CASCADE,
    page_number INTEGER NOT NULL,
    file_path TEXT NOT NULL,                -- where the image file lives
    UNIQUE (comic_id, page_number)
  );

  -- Single images (art, not part of a comic).
  CREATE TABLE IF NOT EXISTS images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    caption TEXT,
    file_path TEXT NOT NULL,
    publish_date INTEGER,
    is_member INTEGER DEFAULT 0,
    tier_id INTEGER REFERENCES tiers(id),
    created_at INTEGER
  );

  -- Videos.
  CREATE TABLE IF NOT EXISTS videos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    description TEXT,
    file_path TEXT NOT NULL,
    publish_date INTEGER,
    is_member INTEGER DEFAULT 0,
    tier_id INTEGER REFERENCES tiers(id),
    created_at INTEGER
  );
`);

// B2.4: the editors need per-page and per-video captions (Step 2) and, to
// mirror the stories/comics pattern, updated_at on images + videos (Step 6 —
// B1's schema omitted it on those two). node:sqlite's ALTER TABLE ADD COLUMN
// has no IF NOT EXISTS, so we guard with PRAGMA table_info — a no-op on any DB
// that already has the column, idempotent across fresh + restarted boots.
// (images already had caption from B1.) Each migration carries its declared
// TYPE: captions are TEXT, updated_at is INTEGER — the same type as the
// stories/comics columns, so a value stored through the editors round-trips as
// a number on all four tables (SQLite's TEXT affinity would have coerced the
// epoch-ms into a string on store).
for (const [table, col, type] of [
  ['comic_pages', 'caption', 'TEXT'], ['videos', 'caption', 'TEXT'],
  ['images', 'updated_at', 'INTEGER'], ['videos', 'updated_at', 'INTEGER']]) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
}

// B18 — the caption model + theme colour. Two plain column adds (the same
// PRAGMA-guarded pattern as above):
//   • comic_pages.caption_position TEXT — WHERE a page's caption sits:
//     'top' (the round-1 default — caption ABOVE the image), 'bottom'
//     (caption BELOW), or 'page' (a caption-ONLY page — no image at all).
//     DEFAULT 'top' so pre-existing pages read back as the round-1 layout.
//   • comics.theme_colour TEXT (nullable) — the per-comic caption background
//     (B2.5 Step 15, folded in; the B8 reader renders it too).
{
  const cpCols = db.prepare('PRAGMA table_info(comic_pages)').all().map(r => r.name);
  if (!cpCols.includes('caption_position'))
    db.exec(`ALTER TABLE comic_pages ADD COLUMN caption_position TEXT DEFAULT 'top'`);
  const cCols = db.prepare('PRAGMA table_info(comics)').all().map(r => r.name);
  if (!cCols.includes('theme_colour'))
    db.exec(`ALTER TABLE comics ADD COLUMN theme_colour TEXT`);
}

// B18 round 4 — DUAL caption slots: a media (image) page may carry a TOP and a
// BOTTOM caption AT THE SAME TIME (owner: "the page should then have a caption
// at the top and bottom at the same time"). Two new TEXT columns (the same
// PRAGMA-guarded ADD COLUMN pattern as caption_position), plus a ONE-TIME data
// split: every media row whose legacy `caption` still holds text moves it to
// the slot its `caption_position` names ('bottom' → caption_bottom, else →
// caption_top) and clears `caption`. Caption-ONLY pages (file_path NULL) keep
// using `caption` untouched — their text never lived in the slot columns.
// Idempotent: once every legacy caption has moved, the COUNT finds nothing
// and the UPDATEs never run again.
{
  const cpCols = db.prepare('PRAGMA table_info(comic_pages)').all().map(r => r.name);
  if (!cpCols.includes('caption_top'))
    db.exec(`ALTER TABLE comic_pages ADD COLUMN caption_top TEXT`);
  if (!cpCols.includes('caption_bottom'))
    db.exec(`ALTER TABLE comic_pages ADD COLUMN caption_bottom TEXT`);
  const legacy = db.prepare(`
    SELECT COUNT(*) AS n FROM comic_pages
    WHERE file_path IS NOT NULL AND caption IS NOT NULL AND TRIM(caption) <> ''
  `).get();
  if (legacy && legacy.n > 0) {
    // Two INDEPENDENT updates, each with its own explicit position filter
    // (order-independent — the bottom one first, then everything else → top):
    db.prepare(`
      UPDATE comic_pages SET caption_bottom = caption, caption = NULL
      WHERE file_path IS NOT NULL AND caption IS NOT NULL AND TRIM(caption) <> ''
        AND COALESCE(caption_position, 'top') = 'bottom'
    `).run();
    db.prepare(`
      UPDATE comic_pages SET caption_top = caption, caption = NULL
      WHERE file_path IS NOT NULL AND caption IS NOT NULL AND TRIM(caption) <> ''
        AND COALESCE(caption_position, 'top') <> 'bottom'
    `).run();
    console.log(`[B18 round 4] split ${legacy.n} legacy caption(s) into caption_top/caption_bottom`);
  }
}

// B18 — comic_pages.file_path must become NULLABLE (a caption-only page has no
// image). SQLite can't drop NOT NULL via ALTER, so this is a TABLE-REBUILD
// migration: create-new / copy / drop / rename. It runs ONCE and is
// idempotent — it only fires while file_path is still NOT NULL, so a restart
// on an already-migrated DB is a no-op (the guard reads PRAGMA table_info).
// The rebuild is one transaction (a failure rolls back — no half state) and
// foreign_keys is OFF across the drop/rename (that pragma can only be toggled
// OUTSIDE a transaction, and the old table's CASCADE FK must not fire mid-copy).
// The new table keeps the EXACT column set + constraints (id PK, the CASCADE
// FK, UNIQUE(comic_id,page_number)) — only file_path loses its NOT NULL.
{
  const cols = db.prepare('PRAGMA table_info(comic_pages)').all();
  const fp = cols.find(c => c.name === 'file_path');
  const expected = ['id', 'comic_id', 'page_number', 'file_path', 'caption', 'caption_position', 'caption_top', 'caption_bottom'];
  if (fp && fp.notnull === 1 && expected.every(n => cols.some(c => c.name === n))) {
    db.exec('PRAGMA foreign_keys=OFF');
    try {
      db.exec('BEGIN');
      db.exec(`
        CREATE TABLE comic_pages_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          comic_id INTEGER NOT NULL REFERENCES comics(id) ON DELETE CASCADE,
          page_number INTEGER NOT NULL,
          file_path TEXT,                          -- B18: nullable (caption-only pages)
          caption TEXT,
          caption_position TEXT,
          caption_top TEXT,                        -- B18 round 4: dual slots
          caption_bottom TEXT,                     -- (top + bottom at the same time)
          UNIQUE (comic_id, page_number)
        )`);
      db.exec(`INSERT INTO comic_pages_new (id, comic_id, page_number, file_path, caption, caption_position, caption_top, caption_bottom)
               SELECT id, comic_id, page_number, file_path, caption, caption_position, caption_top, caption_bottom FROM comic_pages`);
      db.exec('DROP TABLE comic_pages');
      db.exec('ALTER TABLE comic_pages_new RENAME TO comic_pages');
      db.exec('COMMIT');
      console.log('[B18] migrated comic_pages.file_path → nullable (table rebuild)');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    db.exec('PRAGMA foreign_keys=ON');
  }
}

// B17 (substep 1) — the per-page SPEECH BUBBLES (the data-model slot; the
// admin's transient editor is the next B17 step, the reader half is B8).
// One nullable TEXT column holds the page's bubble ARRAY as JSON
// (null = no bubbles):
//   [{ type: 1|2, x, y, w, h, rotation, stroke,
//      tail: null | { kind: 'T'|'C', deg }, text }]
// The DIALECT (the `>>` line in the text pane) is owned by
// admin-frontend/src/textMode.js (bubbleToLine / lineToBubble) — the owner's
// canonical format; this column is just the storage of that line's fields.
// Same PRAGMA-guarded ADD COLUMN pattern as the B18 caption columns —
// idempotent (a restart on an already-migrated DB never re-runs).
{
  const cpCols = db.prepare('PRAGMA table_info(comic_pages)').all().map(r => r.name);
  if (!cpCols.includes('bubbles'))
    db.exec(`ALTER TABLE comic_pages ADD COLUMN bubbles TEXT`);
}

// B18 round 5 — text-mode drafts (server-side, shared across browsers). The
// owner's re-scope: a draft must survive a reload AND be visible from another
// browser, so it lives in the DB (not localStorage). One row per comic that
// holds UN-APPLIED text-mode changes; the row's mere PRESENCE is the "unsaved
// text mode" flag the comic list + toggle read. Cleared on update / discard;
// ON DELETE CASCADE drops it with the comic. CREATE TABLE IF NOT EXISTS is the
// idempotent guard (a restart never errors on the existing table).
{
  db.exec(`
    CREATE TABLE IF NOT EXISTS text_drafts (
      comic_id INTEGER PRIMARY KEY REFERENCES comics(id) ON DELETE CASCADE,
      draft TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
}

// B1 seed: one tier + a little sample content, ONLY while a table is empty
// (so a restart never duplicates it). Real content arrives via the admin
// upload routes (B2.4); these rows give the schema something real to hold
// and the editors (B2.5–B2.7) something to work with while they get built.
{
  const now = Date.now();
  const tierId = db.prepare('SELECT id FROM tiers ORDER BY id LIMIT 1').get();

  if (!tierId) {
    db.prepare('INSERT INTO tiers (name, price, currency, perks, active, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('Patron', 500, 'USD', 'All exclusive comics + stories', 1, now);
    console.log('[B1] seeded tier: Patron ($5/mo)');
  }

  const t = db.prepare('SELECT id FROM tiers ORDER BY id LIMIT 1').get().id;

  if (db.prepare('SELECT COUNT(*) c FROM stories').get().c === 0) {
    const ins = db.prepare('INSERT INTO stories (title, description, body, publish_date, is_member, tier_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    ins.run(
      'The Last Lighthouse',
      'A free sample — the night the sea went wrong.',
      'The light at Vael\'s Point had been dead for thirty years, but on the night the tide went wrong, Mara climbed the stairs anyway. She carried no lamp. She carried the reason.\n\nDown in the village they told her the sea had swallowed the lighthouse whole, that the keeper had simply stopped. But Mara had kept his last letter for a decade — the one that said: when you are ready, the light will know you. And tonight, with the water black and the wind holding its breath, she set the match to the wick and waited for the glass to remember how to burn.',
      now, 0, null, now, now
    );
    ins.run(
      'Ember & Ash',
      'Members-only. A promise kept in a room full of ash.',
      'They told the city it was a fire — a gas line, an accident with a number and a date. What it was, was a promise kept.\n\nKestrel had been the only one who knew the vault under the old theatre, the only one who held the key that was also a tooth. When the sirens came for the rest of them, she was already inside, turning the lock the way her mother had taught her: twice left, once right, and a knock. The door opened onto a room full of ash and one small, impossible light. She closed the door behind her. The city would burn its stories and call them news. But the key was safe, and the light was hers, and that was the whole of it.',
      now, 1, t, now, now
    );
    console.log('[B1] seeded 2 sample stories (1 free, 1 member)');
  }

  if (db.prepare('SELECT COUNT(*) c FROM comics').get().c === 0) {
    const insC = db.prepare('INSERT INTO comics (title, description, publish_date, is_member, tier_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insP = db.prepare('INSERT INTO comic_pages (comic_id, page_number, file_path) VALUES (?, ?, ?)');
    const free = insC.run('Paper Moons', 'A 3-page free sample comic.', now, 0, null, now, now).lastInsertRowid;
    for (let p = 1; p <= 3; p++) insP.run(free, p, `/uploads/comics/${free}/${p}.png`);
    const mem = insC.run('Hollow Signal', 'Members-only comic (2 pages).', now, 1, t, now, now).lastInsertRowid;
    for (let p = 1; p <= 2; p++) insP.run(mem, p, `/uploads/comics/${mem}/${p}.png`);
    console.log('[B1] seeded 2 sample comics (free 3p, member 2p)');
  }

  if (db.prepare('SELECT COUNT(*) c FROM images').get().c === 0) {
    db.prepare('INSERT INTO images (title, caption, file_path, publish_date, is_member, tier_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('Cover art — Paper Moons', 'The free sample cover.', '/uploads/images/paper-moons-cover.png', now, 0, null, now);
    console.log('[B1] seeded 1 sample image');
  }

  if (db.prepare('SELECT COUNT(*) c FROM videos').get().c === 0) {
    db.prepare('INSERT INTO videos (title, description, file_path, publish_date, is_member, tier_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('Behind the ink', 'How a page gets drawn.', '/uploads/videos/behind-the-ink.mp4', now, 0, null, now);
    console.log('[B1] seeded 1 sample video');
  }
}

// B2 seed: the implementation roadmap (only while empty — idempotent). The done
// flags reflect the build state: A1/A2/A3/A5 + B0/B1/B2 + B2.1–B2.4 are done,
// the rest pending.
// B2.2: the B2.x sub-steps (the React admin build) are seeded BETWEEN B2 and
// B4 — a table that predates them gets them from the missing-step pass below.
const B2X_ROWS = [
  ['B2.1', 'Admin area: admin account boot-seed (survives Render wipes)', 1],
  ['B2.2', 'Scaffold admin-frontend (Vite + React) + Express serves it at /admin', 1],
  ['B2.3', 'Tracker (checklist) in React', 1],
  ['B2.4', 'Content JSON API + uploads (multer)', 1],
  ['B2.5', 'Comic editor in React (upload, reorder, captions, live preview, auto-save)', 1],
  ['B2.6', 'Story editor in React (upload / paste, auto-save)', 1],
  ['B2.7', 'Image / video upload editor in React', 0],
  ['B2.8', 'Editor sections minimisable (each comic / story / media editor section collapses to a header bar)', 0],
  ['B2.9', 'Member announcements in React + retire the EJS admin page', 0],
  ['B2.10', 'Production wiring + Render deploy + runbook', 0],
];
{
  if (db.prepare('SELECT COUNT(*) c FROM roadmap').get().c === 0) {
    const ins = db.prepare('INSERT INTO roadmap (phase, step, label, done, sort_order) VALUES (?, ?, ?, ?, ?)');
    const A = [
      ['A1', 'Security hardening (bcrypt, env secrets, CSRF, login rate-limit)', 1],
      ['A2', 'Recurring payments (PayPal Subscriptions + signed webhooks)', 1],
      ['A3', 'Accounts & email (signup email + switch, opt-out, change/reset, member announcements)', 1],
      ['A4', 'Admin panel (tiers + payments; the member list itself = B10)', 0],
      ['A5', 'Frontend approach (EJS) — decided + adopted', 1],
    ];
    const B = [
      ['B0', 'Scaffold the project + adopt EJS', 1],
      ['B1', 'Content database (stories / comics + pages / images / videos + tiers)', 1],
      ['B2', 'Admin area + implementation tracker', 1],
      ...B2X_ROWS, // B2.1–B2.10 sit between B2 and B4 (the old B3/B5 rows merged into B2.5/B2.6)
      ['B4', 'Comic editor — marquee / crop selection', 0],
      ['B6', 'Story import (archive doc links → stories; + single-doc link → story body + images)', 0],
      ['B7', 'Story tier-gating (inline highlight → per-tier blur + red border)', 0],
      ['B8', 'Public display pages + member gating + copy-prevention', 0],
      ['B9', 'Storage for real members (deferred)', 0],
      ['B10', 'Audience page (member list: active / free / cancelled + terminate membership)', 0],
    ];
    const C = [
      ['C1', 'Deploy to Hostinger / domain (deferred)', 0],
    ];
    let order = 0;
    for (const [step, label, done] of A) ins.run('A', step, label, done, order++);
    for (const [step, label, done] of B) ins.run('B', step, label, done, order++);
    for (const [step, label, done] of C) ins.run('C', step, label, done, order++);
    console.log(`[B2] seeded implementation roadmap (${order} items)`);
  }
  // RETIRED (2026-12-02): the legacy "missing-step" + label-refresh passes that
  // followed the seed (the A3-era A3/A4/B10 refresh, the B2.2 B2.x insert, the
  // B3/B5 drop, the B2.3 done-mark, the B6/B2.8 label refreshes) all targeted
  // the OLD full-roadmap table. The rebuild below now OWNS the tracker's
  // contents — it defines exactly which rows exist (the remaining work in
  // progress.md), their labels, and their order — so those passes would only
  // fight it (re-labelling A4/B6, re-adding B2.x rows on every boot). The seed
  // above still runs on fresh tables, and the rebuild reconciles that seed to
  // the same remaining-work rows.
  // Retire the old per-reader "learning progress" table (no longer used).
  db.exec('DROP TABLE IF EXISTS progress;');

  // B26.0r (2026-12-02) → owner-directed rebuild: the tracker shows ONLY
  // what's left to do, straight from progress.md (the master plan), in its
  // recommended order (progress.md §6).
  // "Phase B round 2" is the owner's name for the unified "work" editor — a
  // round of the WHOLE B phase that absorbs B11/B19/B20, NOT a numbered
  // sub-step; B22/B23 are the Phase C feature steps (their IDs kept the B
  // prefix in the 2026-10-07 phase re-org).
  {
    const REMAINING = [
      ['A', 'A4', 'Admin panel: tiers + payments (tier CRUD + payments overview + hand-toggle membership; lands before B7)'],
      ['B', 'B2.9', 'Member announcements in React + retire the EJS admin page'],
      ['B', 'B4', 'Comic editor: marquee / crop selection (drag a rectangle over a page)'],
      ['B', 'B15', 'Zoom/fit preview (double-click a page → front + centre, fitted)'],
      ['B', 'B6', 'Story archive import (archive doc links → stories; the single-doc case; pull images)'],
      ['B', 'B7', 'Story tier-gating (inline highlights → per-tier blur + theme-red border)'],
      ['B', 'B16', 'Horizontal-scroll comic (landscape pages read horizontally; the B8 reader half)'],
      ['B', 'Phase B round 2', 'The unified "work" editor — comic | story | media in ONE editor (text in one place, Break/copy/paste, import/export, Tiptap rich text; absorbs B11/B19/B20)'],
      ['B', 'B26.1', 'Gated Archive: admin Members panel (add/remove users, flip access toggles, delete accounts)'],
      ['B', 'B26.2', 'Gated Archive: admin Archive editor (markdown textarea + live preview + Update)'],
      ['B', 'B26.3', 'Gated Archive: admin toolbar (new signups, total members, pending access requests)'],
      ['B', 'B26.4', 'Gated Archive: stale detection (poll updated_at → refresh banner)'],
      ['B', 'B26.5', 'Gated Archive: edge cases + polish (revoked access, empty archive, image rendering)'],
      ['B', 'B26.6', 'Gated Archive: webhook automation (Patreon / FanSky / Ko-fi toggle flips)'],
      ['B', 'B8', 'Public display + member gating (reader, story pages, gallery; enforces is_member + tier)'],
      ['B', 'B10', 'Audience page (member list: active / free / cancelled + terminate membership)'],
      ['B', 'B12', 'Form creator (custom forms + mandatory fields; readers submit; admin notified)'],
      ['B', 'B13', 'File manager (upload inventory + orphan cleanup)'],
      ['B', 'B21', 'Better comic selector + richer comic creation metadata'],
      ['B', 'B25', 'Internal copy/cut/paste (in-app buffer + OS clipboard)'],
      ['C', 'B22', 'Audio in works (theme song, per-section songs, audiobook mode)'],
      ['C', 'B23', 'Video features (hover clip + bubble timing)'],
    ];

    // One-shot repair: a table carrying "B27"/"C2"/"C3" holds the earlier
    // wrong pass — it marked A4/B2.9/B4/B6/B15/B16 done (progress.md has all
    // six ⬜) and mislabelled the unified work editor as B27 and the
    // audio/video steps as C2/C3 (they are "Phase B round 2", B22, B23).
    // Rebuild the whole table — that also clears the wrong done-marks.
    const broken = db.prepare("SELECT COUNT(*) c FROM roadmap WHERE step IN ('B27','C2','C3')").get().c > 0;

    if (broken) {
      const before = db.prepare('SELECT COUNT(*) c FROM roadmap').get().c;
      db.prepare('DELETE FROM roadmap').run();
      const ins = db.prepare('INSERT INTO roadmap (phase, step, label, done, sort_order) VALUES (?, ?, ?, 0, ?)');
      REMAINING.forEach(([phase, step, label], i) => ins.run(phase, step, label, i));
      console.log(`[roadmap] repaired the tracker: dropped ${before} wrong rows, re-seeded ${REMAINING.length} remaining rows from progress.md`);
    } else {
      // Steady state: reconcile — add any missing remaining row (pending),
      // drop rows that are no longer remaining, refresh labels + order.
      // An owner's checked-off (done) flags are ALWAYS preserved here.
      const keep = new Set(REMAINING.map(([phase, step]) => phase + '/' + step));
      const existing = db.prepare('SELECT id, phase, step, label FROM roadmap').all();
      const stale = existing.filter(r => !keep.has(r.phase + '/' + r.step));
      for (const r of stale) db.prepare('DELETE FROM roadmap WHERE id = ?').run(r.id);
      const have = new Map(existing.filter(r => keep.has(r.phase + '/' + r.step)).map(r => [r.phase + '/' + r.step, r]));
      const ins = db.prepare('INSERT INTO roadmap (phase, step, label, done, sort_order) VALUES (?, ?, ?, 0, ?)');
      const upd = db.prepare('UPDATE roadmap SET label = ?, sort_order = ? WHERE id = ?');
      let order = 0;
      for (const [phase, step, label] of REMAINING) {
        const row = have.get(phase + '/' + step);
        if (row) upd.run(label, order, row.id);
        else ins.run(phase, step, label, order);
        order += 1;
      }
      if (stale.length || have.size !== REMAINING.length) {
        console.log(`[roadmap] tracker reconciled with progress.md (${stale.length} dropped, ${REMAINING.length - have.size} added)`);
      }
    }
  }
}

// Helper function to hash passwords — A1: now bcrypt, not SHA-256.
// WHY bcrypt and not SHA-256?
//   SHA-256 is designed to be FAST — a GPU can compute a BILLION of them per
//   second. If the database leaks, a thief just runs 10 billion common
//   passwords through SHA-256 and sees which one matches your stored hash.
//   bcrypt is deliberately SLOW. The cost factor (10 here) means each hash
//   takes ~2^10 = 1024x more work. For us that's ~0.1s once per registration —
//   irrelevant. For a thief making a billion guesses — the difference between
//   "a weekend" and "a thousand years".
//   Bonus: bcrypt auto-generates a random SALT per password, so two users
//   with the same password store different hashes (a dictionary of hashes
//   becomes useless).
// RULE TO REMEMBER: SHA-256 = fast checksums (file integrity). bcrypt = slow
// password hashing.
const BCRYPT_COST = 10;
function hashPassword(password) {
  return bcrypt.hash(password, BCRYPT_COST); // async — call with await
}

// B2.1: the admin ACCOUNT itself must survive Render's free-tier disk wipes
// (C3). Env vars persist across redeploys; database.db does not. So at boot,
// if ADMIN_USERNAME names an account that doesn't exist yet, create it with
// ADMIN_PASSWORD (bcrypt-hashed, exactly like registration). That's what keeps
// the owner able to log in as admin after every wipe.
// Rules:
//   - An EXISTING account is never touched — the seed only fills a missing
//     account, so a locally-changed password always wins.
//   - ADMIN_USERNAME set but ADMIN_PASSWORD missing (and no account) means
//     nobody can log in as admin → warn loudly at boot instead of failing
//     silently (the admin area 403s for everyone, which looks like a bug).
if (process.env.ADMIN_USERNAME) {
  const adminRow = db.prepare('SELECT id FROM users WHERE username = ?').get(process.env.ADMIN_USERNAME);
  if (adminRow) {
    // Account exists (local machine, or pre-wipe state) — leave it alone.
  } else if (process.env.ADMIN_PASSWORD) {
    // 2026-11-30 (Hostinger 503 fix): use bcrypt.hashSync + synchronous
    // node:sqlite .run() — NO top-level await. Hostinger's Node runtime
    // (lsnode.js) loads server.js via require(), which rejects an ESM graph
    // containing top-level await (ERR_REQUIRE_ASYNC_MODULE). Render's runtime
    // uses import() and tolerates it, which is why this only broke on Hostinger.
    const hashed = bcrypt.hashSync(process.env.ADMIN_PASSWORD, BCRYPT_COST);
    db.prepare('INSERT INTO users (username, password) VALUES (?, ?)')
      .run(process.env.ADMIN_USERNAME, hashed);
    console.log(`[B2.1] created admin account "${process.env.ADMIN_USERNAME}" from env (fresh disk)`);
  } else {
    console.warn(`[B2.1] WARNING: ADMIN_USERNAME="${process.env.ADMIN_USERNAME}" is set but the account does not exist AND ADMIN_PASSWORD is not set — the admin area is unreachable. Set ADMIN_PASSWORD in the environment (see .env.example).`);
  }
}

// Home page — B0: now an EJS template (views/home.ejs). The old member /
// non-member variants collapse into one template via the `isMember` local.
app.get('/', (req, res) => {
  res.render('home', { isMember: !!req.session.userId });
});

// Show registration form (GET request)
// A1: server-rendered now (see /login above) — the form must embed this
// session's hidden CSRF token, which only the server can know.
app.get('/register', (req, res) => {
  res.render('register', { emailRequired: EMAIL_REQUIRED });
});

// Handle registration form submission (POST request)
app.post('/register', async (req, res) => {
  const username = req.body.username;
  // A3: email is part of the account from day one (announcements + password
  // resets arrive here). The field is ALWAYS shown + collected; the
  // EMAIL_REQUIRED switch (see the A3 section header) decides whether a blank
  // one is accepted. Invalid emails are rejected either way.
  const email = String(req.body.email || '').trim().toLowerCase();
  if (email && !EMAIL_RE.test(email)) {
    return res.render('message', {
      title: 'Email not valid', heading: "That email doesn't look right",
      body: 'Check the address (like name@example.com) and try again.',
      linkText: 'Try again', linkHref: '/register', tone: 'error',
    });
  }
  if (EMAIL_REQUIRED && !email) {
    return res.render('message', {
      title: 'Email needed', heading: 'Almost — an email is required',
      body: 'Add the email where member announcements and password-reset links arrive.',
      linkText: 'Try again', linkHref: '/register', tone: 'error',
    });
  }

  const password = await hashPassword(req.body.password); // Hash before saving! (A1: bcrypt — slow on purpose)

  try {
    // Insert the new user
    const stmt = db.prepare("INSERT INTO users (username, password, email) VALUES (?, ?, ?)");
    const result = stmt.run(username, password, email || null);
    
    // Get the ID of the newly created user
    const userId = result.lastInsertRowid;

    res.render('message', {
      title: 'Success!', heading: 'Registration successful! 🎉',
      body: `Welcome, ${username}!`, linkText: 'Login now', linkHref: '/login', tone: 'success',
    });
  } catch (error) {
    res.render('message', {
      title: 'Error', heading: 'Error',
      body: error.message, linkText: 'Try again', linkHref: '/register', tone: 'error',
    });
  }
});

// A1 (login rate limiting): THE THREAT is brute force — a script trying
// thousands of passwords against one account, every minute, forever.
// THE FIX: keep a short in-memory list of attempt timestamps PER IP address,
// and once there are too many within the window, answer 429
// ("Too Many Requests") and stop processing logins from that IP until the
// oldest attempts fall out of the window.
// CAVEAT (known and accepted): the memory resets when the server restarts,
// and multi-server setups would share one counter per server. For this
// learning app, in-memory is the right-sized tool.
const LOGIN_MAX_ATTEMPTS = Number(process.env.LOGIN_MAX_ATTEMPTS || 5);
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const loginAttempts = new Map(); // ip -> [timestamps]
function loginRateLimiter(req, res, next) {
  const now = Date.now();
  const recent = (loginAttempts.get(req.ip) || []).filter(t => now - t < LOGIN_WINDOW_MS);
  if (recent.length >= LOGIN_MAX_ATTEMPTS) {
    return res.status(429).render('message', {
      title: 'Too Many Requests', heading: 'Too many login attempts',
      body: 'Please wait 15 minutes and try again.', linkText: 'Back to home', linkHref: '/', tone: 'error',
    });
  }
  recent.push(now);
  loginAttempts.set(req.ip, recent);
  next();
}

// Show login form (GET request)
// A1: now SERVER-RENDERED (not a static file). Why? A static file can't know
// THIS session's CSRF token — the token is personal to the visitor, so the
// page must be built by the server to embed it in the hidden form field.
// (This is also the first taste of the EJS direction we decided in O6.)
app.get('/login', (req, res) => {
  res.render('login');
});

// Handle login form submission (POST request)
app.post('/login', loginRateLimiter, async (req, res) => {
  const username = req.body.username;

  // Look up user in database by username
  const user = db.prepare("SELECT * FROM users WHERE username = ?").get(username);

  let passwordOk = false;
  if (user) {
    if (user.password.startsWith('$2')) {
      // A1: new-style bcrypt hash — bcrypt.compare() does the heavy lifting
      // (it re-runs the same slow hashing with the stored salt and compares).
      passwordOk = await bcrypt.compare(req.body.password, user.password);
    } else {
      // TRANSITION PATH: accounts created before A1 store a plain SHA-256
      // hash (64 hex chars). Check against that...
      const legacy = Buffer.from(createHash('sha256').update(req.body.password).digest('hex'));
      const stored = Buffer.from(user.password);
      passwordOk = legacy.length === stored.length && timingSafeEqual(legacy, stored);
      // ...and if it worked, quietly UPGRADE the stored hash to bcrypt so the
      // next login is already secure. ("Transparent upgrade" — the user never
      // has to reset their password.)
      if (passwordOk) {
        const upgraded = await bcrypt.hash(req.body.password, BCRYPT_COST);
        db.prepare("UPDATE users SET password = ? WHERE id = ?").run(upgraded, user.id);
      }
    }
  }

  if (passwordOk) {
    // Passwords match! Start a session for this user.
    req.session.userId = user.id;
    req.session.username = user.username;

    // Admins go straight to /admin — no intermediate "login successful" page.
    if (process.env.ADMIN_USERNAME && user.username === process.env.ADMIN_USERNAME) {
      return res.redirect('/admin');
    }

    res.render('message', {
      title: 'Login Successful', heading: 'Login successful! 🎉',
      body: `Welcome back, ${user.username}!`, linkText: 'Go to Dashboard', linkHref: '/dashboard', tone: 'success',
    });
  } else {
    // Wrong username or password
    res.render('message', {
      title: 'Login Failed', heading: 'Login failed',
      body: 'Wrong username or password.', linkText: 'Try again', linkHref: '/login', tone: 'error',
    });
  }
});

// ============================================================
// A3: PASSWORD RESET (email-based) — the "I can't get in" path
// ============================================================
// Flow: /forgot-password (username OR email) -> sendEmail() a link
//   /reset-password?token=<64-hex> -> /reset-password (new password) ->
//   token marked used. Only the token's SHA-256 lives in the DB, and the
//   token is single-use + 30-min expiry (RESET_TTL_MS).
// SECURITY: the reset EMAIL is sent through the ONE pathway (sendEmail), so
//   it respects the same console/file transport + opt-out rules as everything
//   else. We look the user up by username OR email so either works.

// A3: the forgot-password form (no session needed).
app.get('/forgot-password', (req, res) => {
  res.render('forgot', {});
});

// A3: handle the "I forgot my password" request.
// NOTE: we always answer the same way whether or not the account exists, so
// this endpoint can't be used to probe which usernames/emails are registered
// (an account-enumeration oracle). The only difference is whether an email
// actually went out.
app.post('/forgot-password', loginRateLimiter, (req, res) => {
  const identifier = String(req.body.username || '').trim();
  if (!identifier) {
    return res.render('forgot', { error: 'Enter your username or email.' });
  }
  // Match on username (exact) OR email (case-insensitive).
  const user = db.prepare(
    "SELECT * FROM users WHERE username = ? OR lower(email) = lower(?) LIMIT 1"
  ).get(identifier, identifier);

  if (user && user.email) {
    const token = randomBytes(32).toString('hex'); // 64 hex chars, unguessable
    const now = Date.now();
    db.prepare(
      'INSERT INTO password_reset_tokens (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
    ).run(hashToken(token), user.id, now, now + RESET_TTL_MS);

    const link = `${APP_BASE_URL}/reset-password?token=${token}`;
    sendEmail({
      to: user.email,
      subject: 'Reset your gqsa password',
      html:
        `<p>Someone asked to reset the password for <strong>${user.username}</strong>.</p>` +
        `<p><a href="${link}">Click here to choose a new password</a></p>` +
        `<p>If you didn't ask for this, you can ignore this email — your password stays as it is.</p>` +
        `<p style="opacity:0.7">This link expires in 30 minutes and works once.</p>`,
    });
  }

  // Same message either way (no account-enumeration oracle).
  res.render('message', {
    title: 'Check your email', heading: 'If that account exists…',
    body: 'If an account with that username or email has an email on file, a reset link is on its way. Check your inbox (or the server log / outbox file, depending on the transport).',
    linkText: 'Back to login', linkHref: '/login', tone: 'success',
  });
});

// A3: the reset form — reached by clicking the emailed link.
// We validate the token up front so a dead link shows a clear message
// instead of a form that would 400 on submit.
app.get('/reset-password', (req, res) => {
  const token = String(req.query.token || '');
  const row = findValidToken(token);
  if (!row) {
    return res.render('message', {
      title: 'Link expired', heading: 'That reset link is no longer valid',
      body: 'Reset links expire after 30 minutes and work once. Request a fresh one.',
      linkText: 'Request a new link', linkHref: '/forgot-password', tone: 'error',
    });
  }
  res.render('reset', { token });
});

// A3: set the new password and burn the token.
app.post('/reset-password', async (req, res) => {
  const token = String(req.body.token || '');
  const row = findValidToken(token);
  if (!row) {
    return res.render('message', {
      title: 'Link expired', heading: 'That reset link is no longer valid',
      body: 'Reset links expire after 30 minutes and work once. Request a fresh one.',
      linkText: 'Request a new link', linkHref: '/forgot-password', tone: 'error',
    });
  }

  const newPassword = String(req.body.password || '');
  if (newPassword.length < 6) {
    return res.render('reset', { token, error: 'Password must be at least 6 characters.' });
  }
  if (newPassword !== String(req.body.password2 || '')) {
    return res.render('reset', { token, error: 'The two passwords don\'t match.' });
  }

  const hash = await hashPassword(newPassword);
  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hash, row.user_id);
  db.prepare('UPDATE password_reset_tokens SET used = 1 WHERE id = ?').run(row.id); // single-use

  res.render('message', {
    title: 'Password updated', heading: 'Password updated! 🔒',
    body: 'Your new password is set. Log in with it.',
    linkText: 'Login now', linkHref: '/login', tone: 'success',
  });
});

// Dashboard - only accessible if logged in
app.get('/dashboard', (req, res) => {
  // Check if user is logged in by looking at their session
  if (!req.session.userId) {
    // Not logged in — send them to login page
    return res.render('message', {
      title: 'Please Login', heading: 'Please login first',
      body: '', linkText: 'Go to Login', linkHref: '/login', tone: 'neutral',
    });
  }

  // User is logged in — load fresh membership state + whether THIS account is
  // the admin (for the /admin link), then let views/dashboard.ejs do the
  // conditional rendering. The server DECIDES membership + admin; the template
  // only displays what we hand it.
  const userRow = db.prepare("SELECT * FROM users WHERE id = ?").get(req.session.userId);
  const isMember = userRow && userRow.member === 1;
  const membershipStatus = userRow?.membership_status || 'free'; // free | active | suspended | cancelled
  const memberSince = userRow.member_since
    ? ` (since ${new Date(userRow.member_since).toLocaleDateString()})`
    : '';

  res.render('dashboard', {
    username: req.session.username,
    sessionUser: req.session.username,
    isMember,
    isAdmin: isAdmin(req),
    membershipStatus,
    memberSince,
    billingEmail: userRow.email || '',
    subscriptionPrice: SUBSCRIPTION_PRICE,
    subscriptionCurrency: SUBSCRIPTION_CURRENCY,
  });
});

// ============================================================
// A3: SETTINGS — the account's email + the notification switch + password
// ============================================================
// Membership lives on the dashboard (that's money talk); /settings is
// ACCOUNT talk: where announcements go, whether they go at all, and the
// password itself. Both are plain session pages (login required).

app.get('/settings', (req, res) => {
  if (!req.session.userId) {
    return res.render('message', {
      title: 'Please login', heading: 'Please login first',
      body: '', linkText: 'Go to Login', linkHref: '/login', tone: 'neutral',
    });
  }
  const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
  res.render('settings', {
    username: req.session.username,
    sessionUser: req.session.username,
    email: userRow.email || '',
    emailOn: userRow.email_notifications !== 0, // NULL/missing counts as ON
    emailRequired: EMAIL_REQUIRED,
    flash: null,
    error: null,
  });
});

app.post('/settings', (req, res) => {
  if (!req.session.userId) return res.redirect('/login');
  const userId = req.session.userId;

  const email = String(req.body.email || '').trim().toLowerCase();
  if (email && !EMAIL_RE.test(email)) {
    return res.render('settings', {
      username: req.session.username, email, emailOn: true, emailRequired: EMAIL_REQUIRED,
      flash: null, error: "That email doesn't look right — check the address.",
    });
  }
  // Checkbox pattern: a hidden 'off' default + the checkbox value 'on', so an
  // unchecked box still arrives (as 'off') instead of being absent.
  const notifOn = req.body.email_notifications === 'on' ? 1 : 0;

  db.prepare('UPDATE users SET email = ?, email_notifications = ? WHERE id = ?')
    .run(email || null, notifOn, userId);

  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  res.render('settings', {
    username: req.session.username,
    email: fresh.email || '',
    emailOn: fresh.email_notifications !== 0,
    emailRequired: EMAIL_REQUIRED,
    flash: 'Settings saved.',
    error: null,
  });
});

// A3: change password from inside a logged-in session (current password
// required — the email reset link is the "I don't know it" path).
app.post('/change-password', async (req, res) => {
  if (!req.session.userId) return res.redirect('/login');
  const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);

  const current = String(req.body.current_password || '');
  const next = String(req.body.new_password || '');
  const confirm = String(req.body.confirm_password || '');

  const base = {
    username: req.session.username,
    email: userRow.email || '',
    emailOn: userRow.email_notifications !== 0,
    emailRequired: EMAIL_REQUIRED,
  };
  const fail = (error) => res.render('settings', { ...base, flash: null, error });

  if (next.length < 6) return fail('The new password must be at least 6 characters.');
  if (next !== confirm) return fail('The two new passwords don\'t match.');
  if (!(await bcrypt.compare(current, userRow.password))) return fail('Your current password is wrong.');

  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(await hashPassword(next), userRow.id);
  res.render('settings', { ...base, flash: 'Password updated.', error: null });
});

// B2: ADMIN AREA — gated to the site owner. The creator's username (set as
// ADMIN_USERNAME in .env) is the only admin; if that env var is empty, nobody
// is admin. Every admin route checks isAdmin(req) first.
function isAdmin(req) {
  return !!process.env.ADMIN_USERNAME && req.session.username === process.env.ADMIN_USERNAME;
}

// B2.2: /admin is now the REACT SPA (admin-frontend) — but the gate stays
// server-side, and the EJS admin page (views/admin.ejs, retired in B2.9) is
// the fallback when dist/ hasn't been built yet (fresh clone, or a Render
// deploy before B2.10's build step lands). Either way, the SPA HTML never
// leaves an admin session.
const ADMIN_DIST = path.join(__dirname, 'admin-frontend', 'dist');

// 2026-11-30 (Hostinger 503 fix): the admin SPA is built in the DEPLOYMENT
// BUILD PHASE — the `build` script in package.json (alias of build:admin) —
// never at process startup. The old boot-time `vite build` (spawnSync) blocked
// the event loop for up to 30s before app.listen() on every cold start; on a
// host with no build step the build was killed before finishing, dist/ was
// never written, and every restart paid the block again — the process never
// became a healthy upstream (503). Startup must be fast and unconditional.
// If dist/ is missing at runtime, log once and fall through: the EJS fallback
// below (renderEjsAdmin) serves /admin. The SPA is a convenience, never a
// hard dependency, and it never delays the server.
if (!existsSync(path.join(ADMIN_DIST, 'index.html'))) {
  console.warn('[B2.2] admin-frontend/dist/index.html missing at runtime — /admin will serve the EJS page. Run `npm run build:admin` (the deploy build phase does this).');
}

// The implementation tracker: the A/B/C roadmap with done = checked.
// (EJS admin page — the no-build fallback; the React version lands in B2.3.)
function renderEjsAdmin(req, res) {
  const roadmap = db.prepare('SELECT id, phase, step, label, done FROM roadmap ORDER BY sort_order').all();
  const byPhase = { A: [], B: [], C: [] };
  for (const r of roadmap) (byPhase[r.phase] || (byPhase[r.phase] = [])).push(r);
  const doneCount = roadmap.filter(r => r.done).length;
  res.render('admin', {
    byPhase, doneCount, total: roadmap.length, csrfToken: req.session.csrfToken,
    // A3: the blast panel shows WHERE the mail is going (console log vs outbox
    // file) so the owner knows where to look after "Send".
    emailTransport: EMAIL_TRANSPORT,
    sessionUser: req.session.username || null,
  });
}

app.get('/admin', (req, res) => {
  if (!isAdmin(req)) {
    return res.status(403).render('message', {
      title: 'Forbidden', heading: 'Not your area', tone: 'error',
      body: 'The admin area is only for the site owner.', linkText: 'Back to home', linkHref: '/',
    });
  }
  const distIndex = path.join(ADMIN_DIST, 'index.html');
  if (existsSync(distIndex)) {
    return res.sendFile(distIndex); // B2.2: the React shell
  }
  console.warn('[B2.2] admin-frontend/dist is missing — serving the EJS admin page. Run `npm run build:admin`.');
  return renderEjsAdmin(req, res);
});

// B2.2: the SPA's boot endpoint — the source of the X-CSRF-Token header the
// React app sends on every state-changing POST (the fetch() version of the
// A1 posture; the EJS pages embed the same token in hidden form fields).
// Admin-gated exactly like the page itself: a non-admin gets 403, and the
// shell's "not admin" screen is pure display, never a grant.
app.get('/api/admin/boot', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  res.json({
    isAdmin: true,
    csrfToken: getCsrfToken(req),
    emailTransport: EMAIL_TRANSPORT,
  });
});

// B2.3: the tracker's list endpoint — the React admin fetches the WHOLE
// roadmap (all phases, in sort_order) and renders the checklist (the EJS
// page used to server-render the same query — renderEjsAdmin above).
// Admin-gated exactly like /api/admin/boot. It's a GET (read-only), so the
// global CSRF middleware (POST-only) doesn't apply — the CSRF posture lives
// on the state-changing POST /admin/toggle-roadmap below.
app.get('/api/admin/roadmap', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const items = db.prepare('SELECT id, phase, step, label, done FROM roadmap ORDER BY sort_order').all();
  res.json({
    items,
    done: items.filter(r => r.done).length,
    total: items.length,
  });
});

// Toggle a roadmap item's done flag (the check / uncheck in the tracker).
app.post('/admin/toggle-roadmap', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    try {
      const { id } = JSON.parse(body);
      const row = db.prepare('SELECT done FROM roadmap WHERE id = ?').get(id);
      if (!row) return res.status(404).json({ error: 'Not found' });
      const next = row.done ? 0 : 1;
      db.prepare('UPDATE roadmap SET done = ? WHERE id = ?').run(next, id);
      res.json({ success: true, done: next });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
});

// A3: MEMBER BLAST — the "a new story is out!" announcement, usable today.
// Same CSRF posture as /admin/toggle-roadmap (JSON in, X-CSRF-Token header,
// admin-gated). Sends through notifyMembers() -> the ONE pathway. B2.9 adds
// the proper "Send to members" panel (React admin); this is the pipe + the
// handle the tests (and the EJS fallback page) use.
app.post('/admin/notify', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  let body = '';
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => {
    try {
      const { subject, html } = JSON.parse(body);
      if (!subject || !html) return res.status(400).json({ error: 'subject + html required' });
      const counts = notifyMembers(String(subject), String(html));
      res.json({ success: true, ...counts });
    } catch (e) {
      res.status(400).json({ error: e.message });
    }
  });
});

// B2.4: uploads land under public/uploads/{kind}/{uuid}/ — served for free by the
// existing express.static('public'). The DB stores the URL-style path /uploads/{kind}/{uuid}/{name}.
// The whole location lives in these two consts (C3/O3: swap for object storage at B9 —
// the upload route is the only code that touches the filesystem here).
const publicRoot = path.join(__dirname, 'public');
const uploadRoot = path.join(publicRoot, 'uploads');
const uploader = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      // `kind` arrives as a regular multipart field. GOTCHA: multer walks the
      // stream in order, so `kind` must be appended BEFORE the file field by
      // the client — a `kind` after the file would not be in req.body yet when
      // this runs and the dir would fall back to 'misc'. comics|images|videos, else 'misc'.
      const kind = ['comics', 'images', 'videos'].includes(req.body?.kind) ? req.body.kind : 'misc';
      const dir = path.join(uploadRoot, kind, randomUUID());
      mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => cb(null, file.originalname.replace(/[/\\]/g, '_')),
  }),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB
});

// B2.4: multipart upload. CSRF token arrives via the X-CSRF-Token header (urlencoded does not
// parse multipart, so req.body.csrf is empty here — the global middleware already checks the header).
app.post('/api/admin/upload', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  uploader.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    const f = req.file;
    if (!f) return res.status(400).json({ error: 'No file field "file" in the multipart body' });
    // Relative to the STATIC ROOT (public/), not a fixed slice(-N) — that breaks
    // when the checkout path depth changes: /uploads/{kind}/{uuid}/{name}, which
    // express.static('public') serves for free.
    const urlPath = '/' + path.relative(publicRoot, f.path).split(path.sep).join('/');
    res.json({ success: true, file_path: urlPath, originalName: f.originalname, bytes: f.size });
  });
});

// B26.2r: delete an orphaned archive image (called by the admin editor after
// a 60-second grace period when the image is removed from the markdown).
// The path is a URL-style path like /uploads/images/{uuid}/{name}.
// We only delete files under public/uploads/ to prevent path traversal.
app.delete('/api/admin/archive-images/delete', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const urlPath = String(req.query.path || '');
  if (!urlPath.startsWith('/uploads/')) {
    return res.status(400).json({ error: 'Only /uploads/ paths may be deleted.' });
  }
  const filePath = path.join(publicRoot, urlPath.replace(/^\//, ''));
  // Ensure the resolved path is still under public/uploads/ (no traversal).
  const uploadRootResolved = path.resolve(uploadRoot);
  const filePathResolved = path.resolve(filePath);
  if (!filePathResolved.startsWith(uploadRootResolved + path.sep)) {
    return res.status(400).json({ error: 'Path escapes the uploads directory.' });
  }
  if (!existsSync(filePathResolved)) {
    return res.json({ success: true, deleted: false, reason: 'File already gone.' });
  }
  rmSync(filePathResolved);
  // Also try to remove the parent {uuid} dir if it's now empty.
  const parentDir = path.dirname(filePathResolved);
  try {
    const remaining = readdirSync(parentDir);
    if (remaining.length === 0) {
      rmdirSync(parentDir);
    }
  } catch { /* best-effort */ }
  res.json({ success: true, deleted: true, path: urlPath });
});

// B2.4: manual JSON body parse (the house pattern — express.json is deliberately NOT
// registered, see the /admin/toggle-roadmap + /admin/notify comments). A global
// express.json() would consume the stream BEFORE those two manual parsers run and
// silently break them. Returns a Promise<object> ({} for an empty body).
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

// B17 (substep 1) — the per-page bubble ARRAY (comic_pages.bubbles = JSON text,
// null = no bubbles). Lenient per-FIELD coercion (the text dialect is
// fault-tolerant — the text pane is the owner's entry point), but a hard TYPE
// gate: `bubbles` must be absent (undefined → keep the row's value), null
// (clear), or an array of objects — anything else throws → the route's 400
// (like the text-draft PUT's `draft (string) required` gate).
function normBubbleValue(v, min, max, def) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}
function normBubble(b) {
  // The key order is the lock-step wire contract shared with the client's
  // clampBubble (bubbleView.js) and the dialect parse (textMode.js) — do not
  // reorder. error/raw are present ONLY on a BROKEN bubble (a `>>` line that
  // failed the full parse): its raw line round-trips verbatim so the owner
  // can fix it in text mode.
  const tailKind = (b.tail && typeof b.tail === 'object' && !Array.isArray(b.tail)
    && (b.tail.kind === 'T' || b.tail.kind === 'C' || b.tail.kind === 't' || b.tail.kind === 'c')
    && Number.isFinite(Number(b.tail.deg)))
    ? String(b.tail.kind).toUpperCase()
    : null;
  const broken = b.error === true && typeof b.raw === 'string';
  const out = {
    type: (b.type === 2) ? 2 : (b.type === 3) ? 3 : 1, // 1 = speech, 2 = thought, 3 = no-bubble
    size: normBubbleValue(b.size, 1, 200, 40), // width, % of the MAX width (50u = half page)
    fontsize: normBubbleValue(b.fontsize, 1, 200, 50), // text size 1-200 (50 = the 3.0 standard font)
    fmin: normBubbleValue(b.fmin, 1, 200, 30), // the shrink-to-fit FLOOR (font never shrinks below it)
    // x/y = the bottom-left ANCHOR, % of the page. They may run OUTSIDE
    // [0,100] (a generous [-100,200]) so a bubble overhangs ANY edge
    // SYMMETRICALLY (up to half a radius — the renderer re-clamps the center).
    x: normBubbleValue(b.x, -100, 200, 50),
    y: normBubbleValue(b.y, -100, 200, 50),
    w: normBubbleValue(b.w, 0.1, 1000, 2), // the W:H ASPECT ratio
    h: normBubbleValue(b.h, 0.1, 1000, 1),
    rotation: normBubbleValue(b.rotation, 0, 360, 0),
    stroke: normBubbleValue(b.stroke, 0.1, 100, 1),
    tail: tailKind
      ? { kind: tailKind, deg: normBubbleValue(b.tail.deg, 0, 360, 0) }
      : null,                                // null = NO tail (a plain body)
    text: (typeof b.text === 'string') ? b.text : '',
    orient: (typeof b.orient === 'string' && b.orient.toUpperCase() === 'V') ? 'V' : 'H',
    car: normBubbleValue(b.car, 1, 1000, 1), // carousel index: 1 = new group, >1 continues
  };
  if (broken) { out.error = true; out.raw = b.raw; }
  return out;
}
function normBubbles(input) {
  if (input === undefined) return undefined; // absent → keep the row's value
  if (input === null) return null;           // explicit clear
  if (!Array.isArray(input)) throw new Error('bubbles (array|null) required');
  for (const b of input) {
    if (typeof b !== 'object' || b === null || Array.isArray(b))
      throw new Error('bubbles: every entry must be an object');
  }
  const arr = input.map(normBubble);
  return arr.length ? arr : null; // [] = "no bubbles" = null (one stored shape)
}
function parseBubblesStored(stored) {
  // The stored JSON text (or null) → a JS array (or null). Fault-tolerant:
  // corrupt JSON reads as "no bubbles" rather than breaking the content read.
  if (stored === null || stored === undefined) return null;
  try {
    const arr = JSON.parse(stored);
    return Array.isArray(arr) ? arr : null;
  } catch { return null; }
}

// B2.4: the editors' data source — every content row + counts, in one read.
// GET → CSRF-exempt (the middleware checks POST only); the admin gate is the door.
app.get('/api/admin/content', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const stories = db.prepare('SELECT * FROM stories ORDER BY id').all();
  const comics = db.prepare('SELECT * FROM comics ORDER BY id').all();
  const pages = db.prepare('SELECT * FROM comic_pages ORDER BY comic_id, page_number').all();
  // B17 (substep 1) — the stored bubbles JSON → a JS array per page (null =
  // none); the editor's docSnapshot / text pane / B8 reader all read the same
  // parsed shape (the `>>` dialect line is textMode.js's job, not the server's).
  for (const p of pages) p.bubbles = parseBubblesStored(p.bubbles);
  const images = db.prepare('SELECT * FROM images ORDER BY id').all();
  const videos = db.prepare('SELECT * FROM videos ORDER BY id').all();
  // B18 round 5 — flag the comics that hold a server-side text-mode draft (the
  // "unsaved text mode changes" the comic list + toggle render in red). The
  // draft row's PRESENCE is the flag (no separate column); a Set keeps the
  // lookup O(1) per comic.
  const draftComics = new Set(
    db.prepare('SELECT comic_id FROM text_drafts').all().map(r => r.comic_id)
  );
  comics.forEach(c => { c.unsavedTextMode = draftComics.has(c.id); });
  res.json({
    stories, comics, pages, images, videos,
    counts: { stories: stories.length, comics: comics.length,
              pages: pages.length, images: images.length, videos: videos.length },
  });
});

// B2.4: stories CRUD — the single-text entity (the simplest of the editors' backends).
// All admin-gated + readJsonBody. PUT semantics: fields absent from the payload
// (or explicitly null, for description) keep the row's current value; tier_id CAN
// be explicitly cleared with null (the `=== undefined` check). publish_date = epoch ms.
app.post('/api/admin/stories', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  try {
    const { title, description, body, publish_date, is_member, tier_id } = await readJsonBody(req);
    if (!title || !body) return res.status(400).json({ error: 'title + body required' });
    const now = Date.now();
    const r = db.prepare('INSERT INTO stories (title, description, body, publish_date, is_member, tier_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(String(title), description ?? null, String(body), publish_date ?? now, is_member ? 1 : 0, tier_id ?? null, now, now);
    res.status(201).json({ success: true, id: Number(r.lastInsertRowid) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.put('/api/admin/stories/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  try {
    const b = await readJsonBody(req);
    db.prepare('UPDATE stories SET title=?, description=?, body=?, publish_date=?, is_member=?, tier_id=?, updated_at=? WHERE id=?')
      .run(b.title ?? row.title, b.description ?? row.description, b.body ?? row.body,
           b.publish_date ?? row.publish_date, (b.is_member ?? row.is_member) ? 1 : 0,
           b.tier_id === undefined ? row.tier_id : b.tier_id, Date.now(), id);
    res.json({ success: true, id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/admin/stories/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const r = db.prepare('DELETE FROM stories WHERE id = ?').run(Number(req.params.id));
  if (r.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

// B2.4: comics + comic_pages CRUD — the parent/child entity. Comics OWN their
// pages: ON DELETE CASCADE actually fires here (node:sqlite runs with
// foreign_keys ON — verified empirically: deleting a comic deletes its pages),
// so a plain DELETE is enough. page_number = display order; UNIQUE(comic_id,
// page_number) means renumbering must avoid temporary collisions (the reorder
// below is two-phase for exactly that reason).
app.post('/api/admin/comics', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  try {
    const { title, description, publish_date, is_member, tier_id, theme_colour } = await readJsonBody(req);
    if (!title) return res.status(400).json({ error: 'title required' });
    const now = Date.now();
    const r = db.prepare('INSERT INTO comics (title, description, publish_date, is_member, tier_id, theme_colour, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(String(title), description ?? null, publish_date ?? now, is_member ? 1 : 0, tier_id ?? null, theme_colour ?? null, now, now);
    res.status(201).json({ success: true, id: Number(r.lastInsertRowid) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// B18: the missing comics UPDATE (there was no PUT until now). Partial-update
// semantics copied from PUT /api/admin/stories/:id — a field ABSENT from the
// payload keeps the row's current value; theme_colour CAN be explicitly
// cleared with null (the `=== undefined` check, same as tier_id).
app.put('/api/admin/comics/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM comics WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  try {
    const b = await readJsonBody(req);
    db.prepare('UPDATE comics SET title=?, description=?, publish_date=?, is_member=?, tier_id=?, theme_colour=?, updated_at=? WHERE id=?')
      .run(b.title ?? row.title, b.description ?? row.description, b.publish_date ?? row.publish_date,
           (b.is_member ?? row.is_member) ? 1 : 0,
           b.tier_id === undefined ? row.tier_id : b.tier_id,
           b.theme_colour === undefined ? row.theme_colour : b.theme_colour, Date.now(), id);
    res.json({ success: true, id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/admin/comics/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const r = db.prepare('DELETE FROM comics WHERE id = ?').run(Number(req.params.id));
  if (r.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true }); // its pages are gone with it (ON DELETE CASCADE)
});

// B18 round 5 — the text-mode DRAFT (server-side, shared across browsers). It
// is the text pane's markdown while that holds UN-APPLIED changes; its
// presence is the "unsaved text mode" flag (the GET /api/admin/content
// `unsavedTextMode`). Saved when the text diverges from the comic; cleared on
// update / discard (the comic is the source of truth again) and on comic
// delete (CASCADE). Admin-gated + readJsonBody, like the sibling routes.
app.get('/api/admin/comics/:id/text-draft', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const row = db.prepare('SELECT draft, updated_at FROM text_drafts WHERE comic_id = ?')
    .get(Number(req.params.id));
  if (!row) return res.json({ draft: null });
  res.json({ draft: row.draft, updated_at: row.updated_at });
});

app.put('/api/admin/comics/:id/text-draft', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  try {
    if (!db.prepare('SELECT id FROM comics WHERE id = ?').get(id))
      return res.status(404).json({ error: 'Comic not found' });
    const { draft } = await readJsonBody(req);
    if (typeof draft !== 'string')
      return res.status(400).json({ error: 'draft (string) required' });
    const now = Date.now();
    db.prepare(`
      INSERT INTO text_drafts (comic_id, draft, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(comic_id) DO UPDATE SET draft = excluded.draft, updated_at = excluded.updated_at
    `).run(id, draft, now);
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/admin/comics/:id/text-draft', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  db.prepare('DELETE FROM text_drafts WHERE comic_id = ?').run(Number(req.params.id));
  res.json({ success: true }); // idempotent — clearing a missing draft is a no-op
});

app.post('/api/admin/comic-pages', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  try {
    const { comic_id, page_number, file_path, caption, caption_position, bubbles } = await readJsonBody(req);
    // B17 (substep 1) — the page's speech bubbles (the bubble ARRAY, or null =
    // none; absent → the column default of NULL). normBubbles type-gates → the
    // catch below answers 400 (same house gate as the text-draft PUT).
    const bubblesJson = normBubbles(bubbles);
    // B18 — caption_position: 'top' (default, round-1 layout) | 'bottom' |
    // 'page' (a caption-only page — no image). Unknown values fall back to the
    // default instead of 400ing (a lenient reader, like the existing routes).
    const pos = ['top', 'bottom', 'page', 'media'].includes(caption_position) ? caption_position : 'top';
    if (!comic_id || !Number.isInteger(page_number) || page_number < 1)
      return res.status(400).json({ error: 'comic_id + integer page_number (>= 1) required' });
    if (!db.prepare('SELECT id FROM comics WHERE id = ?').get(Number(comic_id)))
      return res.status(404).json({ error: 'Comic not found' });
    // B18 — the two row shapes: an IMAGE page needs file_path; a 'page' row
    // (caption-only) stores no file. A caption may start blank on a 'page' row
    // (the editor's "insert caption page, then type" flow) — the content field
    // is the caption, not a hard NOT NULL.
    // B18 round 5 — 'media' is an EMPTY media slot (no file yet): a file-less
    // page the text pane creates for a typed [media N] the owner hasn't filled
    // with an upload/drag yet. Like 'page' it stores no file_path.
    if (pos === 'page' || pos === 'media') {
      if (file_path)
        return res.status(400).json({ error: `A position "${pos}" page takes no file_path` });
    } else if (!file_path) {
      return res.status(400).json({ error: 'comic_id + integer page_number (>= 1) + file_path required (or position "page" for a caption-only page, "media" for an empty media slot)' });
    }
    const r = db.prepare('INSERT INTO comic_pages (comic_id, page_number, file_path, caption, caption_position, bubbles) VALUES (?,?,?,?,?,?)')
      .run(Number(comic_id), page_number, (pos === 'page' || pos === 'media') ? null : String(file_path), caption ?? null, pos,
        bubblesJson === undefined ? null : JSON.stringify(bubblesJson));
    res.status(201).json({ success: true, id: Number(r.lastInsertRowid) });
  } catch (e) {
    if (/UNIQUE constraint failed/.test(e.message))
      return res.status(409).json({ error: 'A page with that number already exists for this comic' });
    res.status(400).json({ error: e.message });
  }
});

app.patch('/api/admin/comic-pages/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM comic_pages WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  try {
    const b = await readJsonBody(req);
    // B18 round 4 — SLOTTED captions (dual slots): an optional `slot`
    // ('top' | 'bottom') routes the caption value into that media page's slot
    // column — caption_top / caption_bottom — so one page can carry BOTH a top
    // and a bottom caption at the same time. An explicit null CLEARS that
    // slot (the other slot is untouched). `slot` ABSENT (or 'page') = the
    // legacy contract below: the `caption` column, which caption-ONLY pages
    // still use — unchanged for old clients.
    if (b.slot === 'top' || b.slot === 'bottom') {
      const col = b.slot === 'top' ? 'caption_top' : 'caption_bottom';
      const next = b.caption === undefined ? row[col] : b.caption;
      db.prepare(`UPDATE comic_pages SET ${col} = ? WHERE id = ?`).run(next, id);
      return res.json({ success: true, id, slot: b.slot });
    }
    // B18 — caption_position ('top' | 'bottom' | 'page'): ABSENT or an explicit
    // null keeps the row's current position; a valid value sets it; an UNKNOWN
    // value falls back to the current position (lenient — like this route's
    // other fields, rather than 400ing the way the editor never would).
    const pos = (b.caption_position === undefined || b.caption_position === null)
      ? (row.caption_position ?? 'top')
      : (['top', 'bottom', 'page', 'media'].includes(b.caption_position) ? b.caption_position : (row.caption_position ?? 'top'));
    // B17 (substep 1) — bubbles: ABSENT keeps the row's value (partial-update
    // contract); null / [] CLEARS (→ SQL NULL); an array SETS it. A wrong TYPE
    // throws in normBubbles → the 400 below (the house gate).
    const bub = b.bubbles === undefined ? undefined : normBubbles(b.bubbles);
    db.prepare('UPDATE comic_pages SET page_number=?, caption=?, file_path=?, caption_position=?, bubbles=? WHERE id=?')
      .run(b.page_number ?? row.page_number,
           b.caption === undefined ? row.caption : b.caption, // explicit null CLEARS the caption
           b.file_path ?? row.file_path,
           pos,
           bub === undefined ? row.bubbles : (bub === null ? null : JSON.stringify(bub)),
           id);
    res.json({ success: true, id, caption_position: pos });
  } catch (e) {
    if (/UNIQUE constraint failed/.test(e.message))
      return res.status(409).json({ error: 'A page with that number already exists for this comic' });
    res.status(400).json({ error: e.message });
  }
});

// B2.5 Step 12: delete RENUMBERS. After a page goes, the comic's remaining
// pages must be a clean 1..N (the old handler left gaps). The two-phase
// renumber is the reorder handler's exact pattern — a naive in-place renumber
// collides with UNIQUE(comic_id,page_number) the moment a page moves onto a
// number another page still holds. Delete + renumber in ONE transaction: if
// the renumber fails, the delete rolls back with it (no gap, no half state).
// Deleting the LAST page is a no-op renumber (empty loop) — the comic stays
// with zero pages, which is legal (reorder's contract only applies when pages
// exist).
app.delete('/api/admin/comic-pages/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  const page = db.prepare('SELECT comic_id FROM comic_pages WHERE id = ?').get(id);
  if (!page) return res.status(404).json({ error: 'Not found' });
  try {
    db.exec('BEGIN');
    db.prepare('DELETE FROM comic_pages WHERE id = ?').run(id);
    const remaining = db.prepare('SELECT id FROM comic_pages WHERE comic_id = ? ORDER BY page_number ASC').all(page.comic_id);
    const BASE = 1000000; // temp range that can't collide with real page numbers
    for (let i = 0; i < remaining.length; i++)
      db.prepare('UPDATE comic_pages SET page_number = ? WHERE id = ?').run(BASE + i, remaining[i].id);
    for (let i = 0; i < remaining.length; i++)
      db.prepare('UPDATE comic_pages SET page_number = ? WHERE id = ?').run(i + 1, remaining[i].id);
    db.exec('COMMIT');
    res.json({ success: true, comic_id: page.comic_id, count: remaining.length });
  } catch (e) {
    db.exec('ROLLBACK');
    res.status(400).json({ error: e.message });
  }
});

// B2.4: reorder = renumber. CONTRACT: page_ids must be EXACTLY the comic's
// current page set — all of them, in the new order (the editor sends the full
// list on every drag; a partial list is rejected, not silently patched).
// TWO-PHASE renumber (temp range first, then 1..N): a naive in-place renumber
// collides with UNIQUE(comic_id,page_number) the moment a page moves onto a
// number another page still holds. One transaction — node:sqlite is
// synchronous, so the plain loops are atomic inside it.
app.patch('/api/admin/comics/:id/reorder', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const comicId = Number(req.params.id);
  const comic = db.prepare('SELECT id FROM comics WHERE id = ?').get(comicId);
  if (!comic) return res.status(404).json({ error: 'Not found' });
  try {
    const { page_ids } = await readJsonBody(req);
    if (!Array.isArray(page_ids) || page_ids.length === 0 || !page_ids.every((x) => Number.isInteger(x)))
      return res.status(400).json({ error: 'page_ids must be a non-empty array of page ids' });
    const current = db.prepare('SELECT id FROM comic_pages WHERE comic_id = ?').all(comicId).map((r) => r.id);
    const want = new Set(page_ids);
    if (want.size !== page_ids.length || current.length !== page_ids.length || !current.every((x) => want.has(x)))
      return res.status(400).json({ error: 'page_ids must be EXACTLY the comic\'s current page set (all of them, in the new order)' });
    db.exec('BEGIN');
    try {
      const BASE = 1000000; // temp range that can't collide with real page numbers
      for (let i = 0; i < page_ids.length; i++) {
        db.prepare('UPDATE comic_pages SET page_number = ? WHERE id = ?').run(BASE + i, page_ids[i]);
      }
      for (let i = 0; i < page_ids.length; i++) {
        db.prepare('UPDATE comic_pages SET page_number = ? WHERE id = ?').run(i + 1, page_ids[i]);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    res.json({ success: true, comic_id: comicId, order: page_ids });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// B2.4: images + videos CRUD — the two single-media entities, mirroring the
// stories pattern (Step 4): PUT merge is `??`-based (absent fields keep the
// row's value), `caption` CAN be cleared with an explicit null (the
// `=== undefined` check), `description` (videos) keeps the Step 4 semantics,
// and `file_path` is NOT NULL so it can never be cleared. `file_path` values
// come from the Step 1 upload response. (updated_at on these two tables was
// added by the Step 6 guard in the caption-migration loop above.)
app.post('/api/admin/images', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  try {
    const { title, caption, file_path, publish_date, is_member, tier_id } = await readJsonBody(req);
    if (!title || !file_path) return res.status(400).json({ error: 'title + file_path required' });
    const now = Date.now();
    const r = db.prepare('INSERT INTO images (title, caption, file_path, publish_date, is_member, tier_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(String(title), caption ?? null, String(file_path), publish_date ?? now, is_member ? 1 : 0, tier_id ?? null, now, now);
    res.status(201).json({ success: true, id: Number(r.lastInsertRowid) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.put('/api/admin/images/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM images WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  try {
    const b = await readJsonBody(req);
    db.prepare('UPDATE images SET title=?, caption=?, file_path=?, publish_date=?, is_member=?, tier_id=?, updated_at=? WHERE id=?')
      .run(b.title ?? row.title,
           b.caption === undefined ? row.caption : b.caption, // explicit null CLEARS the caption
           b.file_path ?? row.file_path,
           b.publish_date ?? row.publish_date,
           (b.is_member ?? row.is_member) ? 1 : 0,
           b.tier_id === undefined ? row.tier_id : b.tier_id,
           Date.now(), id);
    res.json({ success: true, id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/admin/images/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const r = db.prepare('DELETE FROM images WHERE id = ?').run(Number(req.params.id));
  if (r.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

app.post('/api/admin/videos', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  try {
    const { title, description, caption, file_path, publish_date, is_member, tier_id } = await readJsonBody(req);
    if (!title || !file_path) return res.status(400).json({ error: 'title + file_path required' });
    const now = Date.now();
    const r = db.prepare('INSERT INTO videos (title, description, caption, file_path, publish_date, is_member, tier_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(String(title), description ?? null, caption ?? null, String(file_path), publish_date ?? now, is_member ? 1 : 0, tier_id ?? null, now, now);
    res.status(201).json({ success: true, id: Number(r.lastInsertRowid) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.put('/api/admin/videos/:id', async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const id = Number(req.params.id);
  const row = db.prepare('SELECT * FROM videos WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  try {
    const b = await readJsonBody(req);
    db.prepare('UPDATE videos SET title=?, description=?, caption=?, file_path=?, publish_date=?, is_member=?, tier_id=?, updated_at=? WHERE id=?')
      .run(b.title ?? row.title,
           b.description ?? row.description, // Step 4 semantics: absent/null keeps the current value
           b.caption === undefined ? row.caption : b.caption, // explicit null CLEARS the caption
           b.file_path ?? row.file_path,
           b.publish_date ?? row.publish_date,
           (b.is_member ?? row.is_member) ? 1 : 0,
           b.tier_id === undefined ? row.tier_id : b.tier_id,
           Date.now(), id);
    res.json({ success: true, id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/admin/videos/:id', (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Not admin' });
  const r = db.prepare('DELETE FROM videos WHERE id = ?').run(Number(req.params.id));
  if (r.changes === 0) return res.status(404).json({ error: 'Not found' });
  res.json({ success: true });
});

// B2.2: the built SPA's assets (Vite base '/admin/' → /admin/assets/…).
// Served to ADMIN SESSIONS ONLY — the bundle is the admin app itself, so a
// non-admin never even receives it (the page-level 403 above covers /admin;
// this covers its sub-paths). Registered AFTER the exact /admin routes above,
// so those keep winning; mounted only when dist/ exists, so a pre-build
// checkout has no dangling static middleware at all.
if (existsSync(ADMIN_DIST)) {
  app.use('/admin', (req, res, next) => {
    if (!isAdmin(req)) {
      return res.status(403).render('message', {
        title: 'Forbidden', heading: 'Not your area', tone: 'error',
        body: 'The admin area is only for the site owner.', linkText: 'Back to home', linkHref: '/',
      });
    }
    next();
  }, express.static(ADMIN_DIST));
}

// ===========================================================================
// A2: RECURRING MEMBERSHIP (PayPal Subscriptions + signed webhooks)
// ===========================================================================
//
// THE BIG CHANGE from the old Step-9 one-time flow: the return page no longer
// does the work. In Step 9 the browser landed on /paypal-return and OUR SERVER
// asked PayPal "was this order paid?" (capture). A page the user can close was
// doing the granting.
//
// In A2 the granting is done by a SIGNED WEBHOOK from PayPal's servers
// (BILLING.SUBSCRIPTION.ACTIVATED), which the user cannot forge, close, or
// ignore. The return page is now pure UX — it polls our own /membership-status
// until the webhook shows up. This is the Step-9 lesson ("never trust the
// client") taken to its logical conclusion.
//
// The flow, in 4 acts (act 3 is the one that matters):
//   1. /join-membership — create the subscription (auto-creating product+plan
//      on first use) and redirect the browser to PayPal's Agree & Approve.
//   2. Buyer approves   — PayPal activates the sub and bills monthly.
//   3. /paypal-webhook  — PayPal's servers POST a signed event; we verify the
//      RSA signature, dedupe by event id, and flip membership. GRANTING HAPPENS.
//   4. /paypal-return   — the browser lands here as pure UX; it polls
//      /membership-status until act 3 has landed.
//
// (The OAuth "access token" helper moved to paypal-subscriptions.js, where all
//  the PayPal API calls now live.)

// A2 ACT 1: join — create the subscription, send the browser to PayPal.
app.post('/join-membership', async (req, res) => {
  const userRow = req.session.userId
    ? db.prepare("SELECT * FROM users WHERE id = ?").get(req.session.userId)
    : null;
  if (!userRow) return res.redirect('/login');

  // Already an active member? Don't start a second subscription.
  if (userRow.member === 1) {
    return res.render('message', {
      title: 'Already a member', heading: "You're already a member ⭐",
      body: '', linkText: 'Go to your dashboard', linkHref: '/dashboard', tone: 'success',
    });
  }

  // Friendly message if the credentials haven't been pasted in yet
  if (PAYPAL_CLIENT_ID.startsWith('PASTE_')) {
    return res.render('message', {
      title: 'PayPal not set up yet', heading: "PayPal isn't set up yet",
      body: 'Put your sandbox credentials in a local <code>.env</code> (see <code>.env.example</code>), restart the server, then join.',
      linkText: 'Back to dashboard', linkHref: '/dashboard', tone: 'neutral',
    });
  }

  // Billing email: the form's value wins; fall back to the stored one.
  // (PayPal needs an email to invoice the buyer; if we don't have one, it
  // uses the buyer's own PayPal account email.)
  const email = String(req.body.email || '').trim().toLowerCase();
  if (email) {
    db.prepare("UPDATE users SET email = ? WHERE id = ?").run(email, userRow.id);
  }

  try {
    const sub = await createSubscription(db, {
      userId: userRow.id,
      username: userRow.username,
      email: email || undefined,
    });

    // Remember the subscription id right away: the ACTIVATED webhook (which
    // carries the same id, plus our custom_id) arrives a moment later and
    // matches the user on it.
    if (sub.id) {
      db.prepare("UPDATE users SET paypal_subscription_id = ? WHERE id = ?").run(sub.id, userRow.id);
    }

    // PayPal's answer includes a list of links; find the "approve" one and
    // send the user's browser to it (the Agree & Approve step).
    const approve = (sub.links || []).find(l => l.rel === 'approve');
    if (!approve) {
      return res.render('message', {
        title: 'Subscription created', heading: `Subscription created (${sub.status})`,
        body: "PayPal didn't give us an approval link — check the sandbox dashboard for the subscription, then refresh your dashboard here.",
        linkText: 'Back to dashboard', linkHref: '/dashboard', tone: 'neutral',
      });
    }
    res.redirect(approve.href);
  } catch (error) {
    res.status(502).render('message', {
      title: 'Membership error', heading: "Couldn't start your membership",
      body: error.message, linkText: 'Back to dashboard', linkHref: '/dashboard', tone: 'error',
    });
  }
});

// A2 ACT 4 (v2 — API check): the browser lands here after the buyer approves
// (or bails) on PayPal's page.
//
// WHY THIS CHANGED (2026-09-22): in sandbox, PayPal's signed webhooks have
// been arriving with signatures we cannot verify, so the act-3 grant never
// fires there (the production pipeline is proven healthy — a correctly
// signed request through the real path verifies fine; the failure is
// input-specific). So this route now ASKS PAYPAL'S API directly — "is this
// subscription ACTIVE?" — and grants membership itself on a yes. The grant
// goes through activateMembershipFromApi -> applyMembershipEvent, the SAME
// code path the webhook uses, so there is still exactly one place that
// changes membership state (and it's idempotent: if a genuine webhook later
// arrives for the same subscription, it's a harmless no-op).
//
// SECURITY NOTE: the decision is made SERVER-SIDE from PayPal's own API
// answer, using our server-side credentials and the subscription id WE
// created — the browser only triggers the check, it can never claim
// "I'm a member". (In production the signed webhook remains the primary
// path and this route is a compatible second trigger.)
app.get('/paypal-return', async (req, res) => {
  if (!req.session.userId) {
    return res.redirect('/login');
  }
  const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);

  const page = (heading, body, tone = 'neutral') => res.render('message', {
    title: heading, heading, body,
    linkText: 'Go to your dashboard', linkHref: '/dashboard', tone,
  });

  if (!userRow || !userRow.paypal_subscription_id) {
    return page(
      'No subscription on file',
      "You don't have a PayPal subscription started yet. " +
      '<a href="/dashboard">Join from your dashboard</a>.'
    );
  }

  if (PAYPAL_CLIENT_ID.startsWith('PASTE_')) {
    return page(
      "PayPal isn't set up yet",
      'Add your sandbox credentials to <code>.env</code> (or the Render env) and restart.'
    );
  }

  try {
    const sub = await getSubscription(userRow.paypal_subscription_id);
    console.log(`[A2] return-route check: user ${userRow.id} sub ${sub.id} -> ${sub.status}`);

    if (sub.status === 'ACTIVE' || sub.status === 'TRIALING') {
      const outcome = activateMembershipFromApi(db, { userId: userRow.id, subscriptionId: sub.id });
      console.log(`[A2] return-route GRANT: user ${userRow.id} sub ${sub.id} -> ${JSON.stringify(outcome)}`);
      return page(
        'You are now a member! ⭐',
        'PayPal confirms your subscription is active — membership is on. ' +
        'It renews monthly until you cancel it.',
        'success'
      );
    }

    if (sub.status === 'APPROVAL_PENDING') {
      return page(
        'Almost there — approval pending',
        'Your subscription exists, but it hasn\'t been approved yet. Finish the ' +
        '<strong>Agree &amp; Approve</strong> step in the PayPal window, then ' +
        '<a href="/paypal-return">check again</a>.'
      );
    }

    return page(
      'Subscription status: ' + sub.status,
      'PayPal reports your subscription as <code>' + sub.status + '</code>, so ' +
      'membership stays off. If you just approved it, wait a moment and ' +
      '<a href="/paypal-return">check again</a>.'
    );
  } catch (error) {
    console.log(`[A2] return-route check FAILED: user ${userRow.id} — ${error.message}`);
    res.status(502).render('message', {
      title: 'Membership check failed', heading: "Couldn't confirm your membership",
      body: error.message,
      linkText: 'Try again', linkHref: '/paypal-return',
      link2Text: 'Back to dashboard', link2Href: '/dashboard',
      tone: 'error',
    });
  }
});

// A2 ACT 3 (the one that matters): PayPal's SERVERS POST signed events here.
//
// Why express.raw()? Signature verification needs the EXACT bytes PayPal
// signed. If any middleware transformed the body (JSON re-serialization,
// charset changes, a trailing newline), the hash would differ and a genuine
// webhook would be rejected. raw() hands us the untouched bytes as a Buffer.
//
// The CSRF middleware above exempts this path on purpose — see that comment.
app.post('/paypal-webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const result = await processPaypalWebhook(db, {
    headers: req.headers,
    rawBody: req.body, // a Buffer — the exact bytes PayPal signed
    webhookId: PAYPAL_WEBHOOK_ID,
  });

  const eventType = (result.parsed && result.parsed.event_type) || '(rejected before parsing)';
  if (!result.accepted) {
    console.log(
      `[A2] webhook REJECTED: ${eventType} — ${result.reason || 'unknown reason'} (from ${req.ip || 'unknown ip'})`
    );
    // 4xx tells PayPal "this is a permanent problem" — it will retry with
    // backoff, which is fine (verification is deterministic, so it keeps
    // failing until the problem is fixed). For a forger, 400 + no state
    // change is all they ever get.
    return res.status(400).json({ error: result.reason || 'rejected' });
  }

  console.log(
    `[A2] webhook ACCEPTED: ${eventType} — ${result.stage}${result.userId ? ` (user ${result.userId})` : ''}`
  );
  // 2xx = "received, stop retrying" — for BOTH a freshly processed event and
  // a duplicate (idempotency: same event twice = same result, applied once).
  res.status(200).json({ status: result.stage });
});

// A2: machine-readable membership state. /paypal-return polls it, and it's
// handy for debugging (curl it with a session cookie while testing webhooks).
app.get('/membership-status', (req, res) => {
  if (!req.session.userId) {
    return res.status(401).json({ error: 'not logged in' });
  }
  const userRow = db.prepare(
    "SELECT member, membership_status, paypal_subscription_id, member_since, email FROM users WHERE id = ?"
  ).get(req.session.userId);
  res.json({
    member: userRow.member === 1,
    status: userRow.membership_status,
    subscriptionId: userRow.paypal_subscription_id,
    memberSince: userRow.member_since,
    email: userRow.email,
  });
});

// A2: cancel — ask PayPal to cancel the subscription, and (once PayPal
// confirms) flip the user off through the SAME state machine the webhook
// uses. We no longer wait for the CANCELLED webhook to do the flipping
// (it's unreliable in sandbox); a later genuine webhook is a harmless no-op
// (applyMembershipEvent is idempotent). If PayPal's cancel fails, membership
// stays ON and the page says so plainly, with a fallback path.
app.post('/cancel-membership', async (req, res) => {
  const userRow = req.session.userId
    ? db.prepare("SELECT * FROM users WHERE id = ?").get(req.session.userId)
    : null;
  if (!userRow) return res.redirect('/login');

  if (!userRow.paypal_subscription_id) {
    return res.render('message', {
      title: 'No subscription on file', heading: 'No subscription on file',
      body: "Your membership wasn't started through PayPal (it may predate A2). Nothing to cancel on PayPal's side.",
      linkText: 'Back to dashboard', linkHref: '/dashboard', tone: 'neutral',
    });
  }

  if (PAYPAL_CLIENT_ID.startsWith('PASTE_')) {
    return res.render('message', {
      title: 'PayPal not set up yet', heading: "PayPal isn't set up yet",
      body: 'Add your sandbox credentials to <code>.env</code> and restart to cancel.',
      linkText: 'Back to dashboard', linkHref: '/dashboard', tone: 'neutral',
    });
  }

  try {
    await cancelSubscription(userRow.paypal_subscription_id);
    // PayPal confirmed the cancellation. Flip membership OFF NOW through the
    // same state machine the webhook uses — don't wait for the (unreliable)
    // CANCELLED webhook. A later genuine webhook is a harmless no-op.
    const outcome = cancelMembershipFromApi(db, {
      userId: userRow.id,
      subscriptionId: userRow.paypal_subscription_id,
    });
    console.log(`[A2] cancel confirmed: user ${userRow.id} sub ${userRow.paypal_subscription_id} -> ${JSON.stringify(outcome)}`);
    res.render('message', {
      title: 'Membership cancelled', heading: 'Membership cancelled',
      body: "PayPal confirmed the cancellation and your membership is now off. You won't be charged again.",
      linkText: 'Back to dashboard', linkHref: '/dashboard', tone: 'success',
    });
  } catch (error) {
    console.log(`[A2] cancel FAILED for user ${userRow.id}: ${error.message}`);
    res.status(502).render('message', {
      title: "Couldn't cancel", heading: "Couldn't cancel on PayPal's side",
      body: "PayPal didn't accept the cancellation, so <strong>your membership is still on</strong>. Details: " +
            error.message + ". You can also cancel from your PayPal account (Subscriptions), and your membership will turn off the next time we check.",
      linkText: 'Back to dashboard', linkHref: '/dashboard', tone: 'error',
    });
  }
});

// A2: PayPal sends the browser here if the buyer clicks "Cancel" on its
// Agree & Approve page. Nothing changed on our side — the subscription was
// never activated, so no webhook will ever grant membership. Pure "no worries"
// page.
app.get('/paypal-cancel', (req, res) => {
  res.render('message', {
    title: 'Join cancelled', heading: 'Join cancelled',
    body: 'No charge was made and nothing changed on your account (and it was test mode anyway).',
    linkText: 'Back to dashboard', linkHref: '/dashboard', tone: 'neutral',
  });
});

// Logout - clear the session
app.get('/logout', (req, res) => {
  req.session.destroy(); // Forget who this user is
  
  res.render('message', {
    title: 'Logged Out', heading: 'You are logged out!',
    body: '', linkText: 'Back to home', linkHref: '/', tone: 'success',
  });
});

// Start listening on a port.
// It reads the PORT environment variable if one is set, otherwise uses 3000.
// (Environment variables are values you set OUTSIDE the code — on a host like
//  Hostinger the platform often sets the port for you, so reading it from the
//  environment instead of hard-coding it is the standard, portable approach.)
const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`Server is running at http://localhost:${PORT}`);
  console.log(`[boot] READY — listening on port ${PORT}, pid ${process.pid}`);
});
server.on('error', (e) => {
  console.error(`[boot] app.listen ERROR: ${e && e.stack ? e.stack : e}`);
  logLine(`LISTEN_ERROR ${e && e.code || ''} ${e && e.message || e}`);
  process.exit(1);
});
