const express = require('express');
const cors    = require('cors');
const { v4: uuid } = require('uuid');
const fs   = require('fs');
const path = require('path');

const PORT    = 3847;
const DB_FILE = path.join(__dirname, 'tracking-data.json');

const app = express();
app.use(cors());
app.use(express.json());

/* ── Persistence ─────────────────────────────────────────────────────────── */
function readDB() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { return { links: {} }; }
}
function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

/* ── 1x1 transparent PNG ─────────────────────────────────────────────────── */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQAB' +
  'Nl7BcQAAAABJRU5ErkJggg==', 'base64'
);

/* ══════════════════════════════════════════════════════════════════════════
   POST /api/create — create a new tracking link
   Body: { contactName, label? }
   Returns: { success, id, trackingUrl }
══════════════════════════════════════════════════════════════════════════*/
app.post('/api/create', (req, res) => {
  const { contactName, label } = req.body;
  if (!contactName) return res.json({ success: false, error: 'contactName required' });
  const id  = uuid().split('-')[0];   // short 8-char ID
  const db  = readDB();
  db.links[id] = {
    id,
    contactName,
    label: label || '',
    createdAt: Date.now(),
    visits: []
  };
  writeDB(db);
  const trackingUrl = `http://localhost:${PORT}/t/${id}`;
  console.log(`[+] Created link ${id} for "${contactName}" → ${trackingUrl}`);
  res.json({ success: true, id, trackingUrl });
});

/* ══════════════════════════════════════════════════════════════════════════
   GET /t/:id — tracking page
   This is the URL sent in WhatsApp messages. When ANYONE opens it,
   we log the visit. The page loads instantly and records the hit.
   
   OG TAGS — these create the link preview in WhatsApp:
   - og:title, og:description → text shown in the preview card
   - og:image → thumbnail image shown in the preview card
   The OG image URL points to our pixel endpoint, so we also get a hit
   when WhatsApp fetches the preview (at send time from WA servers).
══════════════════════════════════════════════════════════════════════════*/
app.get('/t/:id', (req, res) => {
  const db   = readDB();
  const link = db.links[req.params.id];
  if (!link) return res.status(404).send('Not found');

  const now  = Date.now();
  const ip   = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
  const ua   = req.headers['user-agent'] || '';
  const ref  = req.headers['referer'] || '';

  // Avoid double-counting same IP within 3 seconds
  const recent = link.visits[link.visits.length - 1];
  const isDupe = recent && (now - recent.at < 3000) && recent.ip === ip;

  if (!isDupe) {
    link.visits.push({ at: now, ip, ua: ua.substring(0, 200), ref, source: 'page' });
    writeDB(db);
    console.log(`[HIT] Link ${req.params.id} (${link.contactName}) — visit #${link.visits.length} from ${ip}`);
  }

  const pixelUrl = `http://localhost:${PORT}/px/${req.params.id}.png?_=${now}`;
  const ogImage  = `http://localhost:${PORT}/og/${req.params.id}.png`;
  const count    = link.visits.length;

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Check this out</title>
  <meta property="og:title" content="You have a new update">
  <meta property="og:description" content="Tap to see what's new">
  <meta property="og:image" content="${ogImage}">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="Updates">
  <style>
    *{margin:0;padding:0;box-sizing:border-box}
    body{min-height:100vh;display:flex;align-items:center;justify-content:center;
         background:linear-gradient(135deg,#667eea,#764ba2);font-family:-apple-system,sans-serif;color:#fff}
    .card{background:rgba(255,255,255,.15);backdrop-filter:blur(12px);border-radius:20px;
          padding:40px;text-align:center;max-width:360px;margin:20px}
    .icon{font-size:48px;margin-bottom:16px}
    h1{font-size:22px;font-weight:700;margin-bottom:8px}
    p{font-size:14px;opacity:.85;line-height:1.5}
    .sub{margin-top:16px;font-size:12px;opacity:.5}
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">📬</div>
    <h1>Thanks for checking!</h1>
    <p>This update has been viewed.</p>
    <p class="sub">Views: ${count}</p>
  </div>
  <img src="${pixelUrl}" width="1" height="1" style="position:absolute;opacity:0">
</body>
</html>`);
});

/* ══════════════════════════════════════════════════════════════════════════
   GET /og/:id.png — OG image for link preview
   Serves a small branded image. Also logs the fetch.
   WhatsApp fetches this when generating the link preview on SEND.
   Some clients may re-fetch it on OPEN (not guaranteed).
══════════════════════════════════════════════════════════════════════════*/
app.get('/og/:id.png', (req, res) => {
  const id = req.params.id.replace('.png', '');
  const db = readDB();
  const link = db.links[id];

  if (link) {
    const now = Date.now();
    const ip  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const recent = link.visits[link.visits.length - 1];
    const isDupe = recent && (now - recent.at < 5000) && recent.ip === ip;
    if (!isDupe) {
      link.visits.push({ at: now, ip, ua: (req.headers['user-agent']||'').substring(0,200), source: 'og_image' });
      writeDB(db);
      console.log(`[OG] Link ${id} (${link.contactName}) — OG image fetched from ${ip}`);
    }
  }

  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'no-store, no-cache');
  res.send(PIXEL);
});

/* ══════════════════════════════════════════════════════════════════════════
   GET /px/:id.png — tracking pixel (loaded on page visit)
══════════════════════════════════════════════════════════════════════════*/
app.get('/px/:id.png', (req, res) => {
  const id = req.params.id.replace('.png', '');
  const db = readDB();
  const link = db.links[id];

  if (link) {
    const now = Date.now();
    const ip  = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
    const recent = link.visits[link.visits.length - 1];
    const isDupe = recent && (now - recent.at < 3000) && recent.ip === ip;
    if (!isDupe) {
      link.visits.push({ at: now, ip, ua: (req.headers['user-agent']||'').substring(0,200), source: 'pixel' });
      writeDB(db);
    }
  }

  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Expires', '0');
  res.send(PIXEL);
});

/* ══════════════════════════════════════════════════════════════════════════
   GET /api/stats — all tracking stats
══════════════════════════════════════════════════════════════════════════*/
app.get('/api/stats', (req, res) => {
  const db    = readDB();
  const stats = {};
  for (const [id, link] of Object.entries(db.links)) {
    const name = link.contactName;
    if (!stats[name]) stats[name] = { totalOpens: 0, links: [] };
    const userVisits = link.visits.filter(v =>
      v.source === 'page' || v.source === 'pixel'
    );
    stats[name].totalOpens += userVisits.length;
    stats[name].links.push({
      id,
      label: link.label,
      openCount: userVisits.length,
      totalVisits: link.visits.length,
      createdAt: link.createdAt,
      lastVisit: link.visits.length ? link.visits[link.visits.length - 1].at : null
    });
  }
  res.json({ success: true, stats });
});

/* ── Per-contact stats ───────────────────────────────────────────────────── */
app.get('/api/stats/:contact', (req, res) => {
  const db    = readDB();
  const name  = req.params.contact;
  const links = Object.values(db.links).filter(l => l.contactName === name);
  if (!links.length) return res.json({ success: true, totalOpens: 0, links: [] });
  let total = 0;
  const out = links.map(l => {
    const userVisits = l.visits.filter(v => v.source === 'page' || v.source === 'pixel');
    total += userVisits.length;
    return { id: l.id, openCount: userVisits.length, visits: l.visits };
  });
  res.json({ success: true, totalOpens: total, links: out });
});

/* ── Delete ───────────────────────────────────────────────────────────────── */
app.delete('/api/link/:id', (req, res) => {
  const db = readDB();
  delete db.links[req.params.id];
  writeDB(db);
  res.json({ success: true });
});

app.delete('/api/clear', (req, res) => {
  writeDB({ links: {} });
  res.json({ success: true });
});

/* ── Health ───────────────────────────────────────────────────────────────── */
app.get('/api/ping', (req, res) => {
  res.json({ status: 'ok', links: Object.keys(readDB().links).length });
});

/* ── Start ────────────────────────────────────────────────────────────────── */
app.listen(PORT, () => {
  console.log(`\n  Tracking server running on http://localhost:${PORT}`);
  console.log(`  Links are created automatically by the extension.\n`);
});
