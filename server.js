/**
 * OpenClaw Command Center — server.js
 *
 * - Serves /public with Range request support (needed for smooth mobile video)
 * - Auto-detects LAN IP and prints it on startup (same trick as your VAULT server)
 * - GET  /api/data  → returns public/data.json
 * - POST /api/data  → lets OpenClaw / your scripts write new signal JSON
 * - Binds to 0.0.0.0:3000  →  accessible from any device on your WiFi
 * - Runs signal.js on clock-aligned 15-min intervals (:00/:15/:30/:45)
 */

const express    = require('express');
const cors       = require('cors');
const bodyParser = require('body-parser');
const fs         = require('fs');
const path       = require('path');
const os         = require('os');
const dgram      = require('dgram');
const { spawn }  = require('child_process');

const app       = express();
const PORT      = 3000;
const DATA_FILE = path.join(__dirname, 'public', 'data.json');
const PUBLIC    = path.join(__dirname, 'public');

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(cors());
app.use(bodyParser.json({ limit: '1mb' }));

// ── Static file handler with Range support ────────────────────────────────────
// Range requests let mobile browsers seek/stream video without downloading the
// whole file first — same approach used in your VAULT server.
app.use((req, res, next) => {
  let rel = req.path === '/' ? 'index.html' : req.path.slice(1);
  const filePath = path.join(PUBLIC, rel);

  // Security: don't escape the public directory
  if (!filePath.startsWith(PUBLIC)) return res.status(403).end();

  fs.stat(filePath, (err, stat) => {
    if (err || stat.isDirectory()) return next();

    const size    = stat.size;
    const mime    = getMimeType(filePath);
    const range   = req.headers.range;

    if (range) {
      const [s, e]  = range.replace('bytes=', '').split('-');
      const start   = parseInt(s, 10) || 0;
      const end     = Math.min(e ? parseInt(e, 10) : size - 1, size - 1);
      const chunk   = end - start + 1;

      res.writeHead(206, {
        'Content-Type':   mime,
        'Content-Range':  `bytes ${start}-${end}/${size}`,
        'Content-Length': chunk,
        'Accept-Ranges':  'bytes',
      });

      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => res.end());
      stream.pipe(res);
    } else {
      res.writeHead(200, {
        'Content-Type':   mime,
        'Content-Length': size,
        'Accept-Ranges':  'bytes',
      });
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => res.end());
      stream.pipe(res);
    }
  });
});

// ── API: GET /api/data ────────────────────────────────────────────────────────
app.get('/api/data', (req, res) => {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      return res.status(404).json({ error: 'No data yet. Waiting for first signal cycle.' });
    }
    res.json(JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8')));
  } catch (err) {
    res.status(500).json({ error: 'Failed to read data.json', details: err.message });
  }
});

// ── API: POST /api/data ───────────────────────────────────────────────────────
// OpenClaw (or a local Python/Node script) POSTs the new signal array here.
app.post('/api/data', (req, res) => {
  try {
    const payload = req.body;
    if (!Array.isArray(payload)) {
      return res.status(400).json({ error: 'Body must be a JSON array of signal objects.' });
    }
    fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2), 'utf-8');
    const assets = payload.map(p => p.asset).join(', ');
    console.log(`[${new Date().toISOString()}] ✓ Signals updated: ${assets}`);
    res.json({ success: true, updated: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: 'Failed to write data.json', details: err.message });
  }
});

// ── Fallback → index.html ─────────────────────────────────────────────────────
app.use((_req, res) => {
  const idx = path.join(PUBLIC, 'index.html');
  fs.existsSync(idx) ? res.sendFile(idx) : res.status(404).send('index.html not found');
});

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  getLocalIP(ip => {
    console.log('\n  🦞  OpenClaw Command Center\n');
    console.log(`  Local:    http://localhost:${PORT}`);
    console.log(`  Network:  http://${ip}:${PORT}  ← open on your phone`);
    console.log('\n  Press Ctrl+C to stop.\n');
    scheduleAligned(); // start clock-aligned signal runner after server is up
  });
});

// ── Signal Scheduler (clock-aligned: fires at :00 each hour) ──────────────────
function runSignal() {
  console.log(`\n  [${new Date().toISOString()}] 🦞 Launching signal.js...`);
  const child = spawn('node', [path.join(__dirname, 'signal.js')], { stdio: 'inherit' });
  child.on('exit', code => console.log(`  [signal.js] exited with code ${code}\n`));
}

function scheduleAligned() {
  const now      = new Date();
  const ms       = now.getMinutes() * 60000 + now.getSeconds() * 1000 + now.getMilliseconds();
  const interval = 60 * 60 * 1000; // 1 hour
  const msToNext = interval - (ms % interval); // ms until next :00

  console.log(`  ⏱  Signal scheduler armed — next run in ${Math.round(msToNext / 1000)}s (at the next :00)`);

  setTimeout(() => {
    runSignal();                        // fire at exact :00
    setInterval(runSignal, interval);   // then every hour on the hour
  }, msToNext);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Same UDP trick your VAULT code uses — finds the actual outbound interface IP
function getLocalIP(cb) {
  const sock = dgram.createSocket('udp4');
  sock.connect(80, '8.8.8.8', () => {
    const ip = sock.address().address;
    sock.close();
    cb(ip);
  });
  sock.on('error', () => {
    // Fallback: scan network interfaces
    const nets = os.networkInterfaces();
    for (const name of Object.keys(nets)) {
      for (const iface of nets[name]) {
        if (iface.family === 'IPv4' && !iface.internal) return cb(iface.address);
      }
    }
    cb('0.0.0.0');
  });
}

function getMimeType(fp) {
  const map = {
    '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript',
    '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm',
    '.mov': 'video/quicktime', '.ico': 'image/x-icon',
    '.woff': 'font/woff', '.woff2': 'font/woff2',
  };
  return map[path.extname(fp).toLowerCase()] || 'application/octet-stream';
}
