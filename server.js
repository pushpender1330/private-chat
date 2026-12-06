'use strict';
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');

// ---------- config ----------
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_MSGS_PER_ROOM = 500;
const ROOM_RE = /^[a-z0-9]{3,12}(-[a-z0-9]{3,12})?$/;
const CLIENT_RE = /^[a-f0-9]{32}$/;
const UPLOAD_URL_RE = /^\/uploads\/([a-f0-9]{32}\.[a-z0-9]{2,4})$/;

// SVG/HTML are intentionally NOT allowed (script injection risk).
const ALLOWED = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
  mp4: 'video', webm: 'video',
  pdf: 'file', csv: 'file', md: 'file', json: 'file', txt: 'file',
  zip: 'file', doc: 'file', docx: 'file', xls: 'file', xlsx: 'file', ppt: 'file', pptx: 'file'
};
const extOf = (n) => { const m = /\.([a-z0-9]+)$/i.exec(n || ''); return m ? m[1].toLowerCase() : ''; };

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ---------- tiny JSON persistence ----------
let db = { rooms: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); if (!db.rooms) db.rooms = {}; } catch (e) { /* first run */ }
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(db), (err) => { if (!err) fs.rename(tmp, DB_FILE, () => {}); });
  }, 800);
}
const hashId = (cid) => crypto.createHash('sha256').update(cid).digest('hex').slice(0, 16);
// never leak the secret clientId to other users
const pub = (m) => ({ id: m.id, authorKey: m.authorKey, name: m.name, text: m.text, kind: m.kind, file: m.file || null, ts: m.ts });

// ---------- http ----------
const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); next(); });
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d', index: false, dotfiles: 'deny' }));
app.get('/healthz', (req, res) => res.send('ok'));

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, crypto.randomBytes(16).toString('hex') + '.' + extOf(file.originalname))
  }),
  limits: { fileSize: MAX_FILE_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED[extOf(file.originalname)]) return cb(new Error('type'));
    cb(null, true);
  }
});
const uploadLimiter = rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });

app.post('/upload', uploadLimiter, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      const code = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(code).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File too large (max 20 MB)' : 'File type not allowed' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file' });
    res.json({
      url: '/uploads/' + req.file.filename,
      name: String(req.file.originalname || 'file').replace(/[\r\n]/g, ' ').slice(0, 120),
      size: req.file.size
    });
  });
});

// ---------- realtime ----------
const roomOnline = (room) => (io.sockets.adapter.rooms.get(room) || new Set()).size;
function removeUploadFile(file) {
  if (!file || !file.url) return;
  const m = UPLOAD_URL_RE.exec(file.url);
  if (m) fs.unlink(path.join(UPLOAD_DIR, m[1]), () => {});
}

io.on('connection', (socket) => {
  socket.data.stamps = [];

  socket.on('join', (p, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    if (!p || !ROOM_RE.test(p.room || '') || !CLIENT_RE.test(p.clientId || '')) return ack({ ok: false });
    for (const r of socket.rooms) if (r !== socket.id) { socket.leave(r); io.to(r).emit('online', roomOnline(r)); }
    socket.join(p.room);
    socket.data.room = p.room;
    socket.data.clientId = p.clientId;
    socket.data.authorKey = hashId(p.clientId);
    const list = (db.rooms[p.room] || []).map(pub);
    ack({ ok: true, authorKey: socket.data.authorKey, messages: list, online: roomOnline(p.room) });
    io.to(p.room).emit('online', roomOnline(p.room));
  });

  socket.on('message', (p, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const room = socket.data.room;
    if (!room || !p) return ack({ ok: false });
    // throttle: 10 messages / 10 s
    const now = Date.now();
    socket.data.stamps = socket.data.stamps.filter((t) => now - t < 10000);
    if (socket.data.stamps.length >= 10) return ack({ ok: false, error: 'Slow down' });
    socket.data.stamps.push(now);

    const text = typeof p.text === 'string' ? p.text.trim().slice(0, 1000) : '';
    const name = (typeof p.name === 'string' ? p.name.trim() : '').slice(0, 20) || 'Guest';
    let kind = 'text', file = null;
    if (p.attachment && typeof p.attachment.url === 'string') {
      const m = UPLOAD_URL_RE.exec(p.attachment.url);
      if (!m || !fs.existsSync(path.join(UPLOAD_DIR, m[1]))) return ack({ ok: false, error: 'Bad attachment' });
      const e = extOf(m[1]);
      if (!ALLOWED[e]) return ack({ ok: false, error: 'Bad attachment' });
      kind = ALLOWED[e];
      const size = fs.statSync(path.join(UPLOAD_DIR, m[1])).size;
      file = { url: p.attachment.url, name: String(p.attachment.name || 'file').replace(/[\r\n]/g, ' ').slice(0, 120), size };
    }
    if (!text && !file) return ack({ ok: false });

    const msg = { id: crypto.randomBytes(8).toString('hex'), clientId: socket.data.clientId, authorKey: socket.data.authorKey, name, text, kind, file, ts: now };
    const list = (db.rooms[room] = db.rooms[room] || []);
    list.push(msg);
    while (list.length > MAX_MSGS_PER_ROOM) removeUploadFile(list.shift().file);
    save();
    io.to(room).emit('message', pub(msg));
    ack({ ok: true });
  });

  // only the author (matched by secret clientId) can delete — enforced here on the server
  socket.on('delete', (p, ack) => {
    ack = typeof ack === 'function' ? ack : () => {};
    const room = socket.data.room;
    if (!room || !p || typeof p.id !== 'string') return ack({ ok: false });
    const list = db.rooms[room] || [];
    const i = list.findIndex((m) => m.id === p.id);
    if (i === -1) return ack({ ok: false });
    if (list[i].clientId !== socket.data.clientId) return ack({ ok: false, error: 'Not your message' });
    const [gone] = list.splice(i, 1);
    removeUploadFile(gone.file);
    save();
    io.to(room).emit('deleted', { id: gone.id });
    ack({ ok: true });
  });

  socket.on('disconnecting', () => {
    for (const r of socket.rooms) if (r !== socket.id) setTimeout(() => io.to(r).emit('online', roomOnline(r)), 100);
  });
});

server.listen(PORT, () => console.log('LinkChat running on port ' + PORT));
