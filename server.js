const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const QRCode = require('qrcode');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function getLocalWiFiIPs() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (/^169\.254\./.test(info.address)) continue;
      let score = 0;
      if (/wi-?fi|wlan|شبكة/i.test(name)) score += 30;
      if (/^192\.168\./.test(info.address)) score += 20;
      else if (/^10\./.test(info.address)) score += 15;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(info.address)) score += 10;
      if (/virtual|vbox|vmware|wsl|hyper-v|docker/i.test(name)) score -= 50;
      candidates.push({ name, address: info.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

function getJoinOrigin(req) {
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
  const cfVisitor = String(req.headers['cf-visitor'] || '');
  let rawProto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const hostNoPort = rawHost.replace(/:\d+$/, '').toLowerCase();

  if (cfVisitor.includes('"https"') || hostNoPort.endsWith('.trycloudflare.com') || hostNoPort.endsWith('.onrender.com')) {
    rawProto = 'https';
  }

  if (hostNoPort === 'localhost' || hostNoPort === '127.0.0.1' || hostNoPort === '::1') {
    const ips = getLocalWiFiIPs();
    if (ips.length > 0) {
      const portPart = rawHost.includes(':') ? rawHost.split(':').pop() : String(PORT);
      return `http://${ips[0].address}:${portPart}`;
    }
  }
  return `${rawProto}://${rawHost}`;
}

function safeSend(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(data));
    } catch (_) {
      // ignore closed socket race
    }
  }
}

// --- Room Store ---
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRoomCode() {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    let code = '';
    for (let i = 0; i < 4; i += 1) {
      code += CODE_CHARS[crypto.randomInt(0, CODE_CHARS.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return String(Date.now()).slice(-4);
}

function generateToken() {
  return crypto.randomBytes(12).toString('hex');
}

function getLobbyPayload(room) {
  return {
    type: 'room:lobby',
    code: room.code,
    started: room.started,
    players: room.players.map((p, idx) => ({
      token: p.token,
      name: p.name,
      connected: p.connected,
      seatIdx: p.seatIdx !== undefined ? p.seatIdx : idx
    }))
  };
}

function getPublicLobbyPayload(room) {
  return {
    type: 'room:lobby',
    code: room.code,
    started: room.started,
    players: room.players.map((p, idx) => ({
      name: p.name,
      connected: p.connected,
      seatIdx: p.seatIdx !== undefined ? p.seatIdx : idx
    }))
  };
}

function broadcastLobby(room) {
  room.lastActive = Date.now();
  if (room.hostWs) safeSend(room.hostWs, getLobbyPayload(room));
  const pub = getPublicLobbyPayload(room);
  room.players.forEach((p) => safeSend(p.ws, pub));
}

function createRoom(hostWs) {
  const code = generateRoomCode();
  const room = {
    code,
    hostWs,
    players: [],
    started: false,
    lastStaticMap: null,
    lastSnapshot: null,
    lastActive: Date.now()
  };
  rooms.set(code, room);
  return room;
}

// --- HTTP Server ---
const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const pathname = decodeURIComponent(reqUrl.pathname || '/');

    if (pathname === '/api/server-info') {
      const ips = getLocalWiFiIPs();
      const joinOrigin = getJoinOrigin(req);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({
        joinOrigin,
        port: PORT,
        ips: ips.map((x) => x.address),
        activeRooms: rooms.size
      }));
      return;
    }

    if (pathname === '/api/qr') {
      const text = reqUrl.searchParams.get('text') || getJoinOrigin(req);
      if (text.length > 500) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('URL too long');
        return;
      }
      const svg = await QRCode.toString(text, {
        type: 'svg',
        margin: 1,
        width: 280,
        color: {
          dark: '#0b1524',
          light: '#ffffff'
        }
      });
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=300'
      });
      res.end(svg);
      return;
    }

    let relPath = pathname === '/' ? '/index.html' : pathname;
    const resolved = path.resolve(PUBLIC_DIR, `.${relPath}`);
    if (!resolved.startsWith(path.resolve(PUBLIC_DIR))) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(resolved, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
      const ext = path.extname(resolved).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      });
      const stream = fs.createReadStream(resolved);
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end('Internal Server Error');
      });
      stream.pipe(res);
    });
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
  }
});

// --- WebSocket Relay Server ---
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.role = null; // 'host' | 'player'
  ws.roomCode = null;
  ws.playerToken = null;

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch (_) {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    // --- HOST MESSAGES ---
    if (msg.type === 'host:create') {
      const room = createRoom(ws);
      ws.role = 'host';
      ws.roomCode = room.code;
      safeSend(ws, { type: 'room:created', code: room.code });
      safeSend(ws, getLobbyPayload(room));
      return;
    }

    if (msg.type === 'host:resume') {
      const code = String(msg.code || '').trim().toUpperCase();
      let room = rooms.get(code);
      if (!room) {
        room = createRoom(ws);
        ws.role = 'host';
        ws.roomCode = room.code;
        safeSend(ws, { type: 'room:created', code: room.code });
        safeSend(ws, getLobbyPayload(room));
        return;
      }
      room.hostWs = ws;
      room.lastActive = Date.now();
      ws.role = 'host';
      ws.roomCode = room.code;
      safeSend(ws, { type: 'room:created', code: room.code });
      safeSend(ws, getLobbyPayload(room));
      return;
    }

    if (msg.type === 'host:kick' && ws.role === 'host') {
      const room = rooms.get(ws.roomCode);
      if (!room || room.started) return;
      const targetToken = String(msg.token || '');
      const idx = room.players.findIndex((p) => p.token === targetToken);
      if (idx !== -1) {
        const removed = room.players.splice(idx, 1)[0];
        safeSend(removed.ws, { type: 'room:kicked', message: 'تم إخراجك من الغرفة بواسطة المضيف' });
        broadcastLobby(room);
      }
      return;
    }

    if (msg.type === 'host:start' && ws.role === 'host') {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      room.started = true;
      room.lastActive = Date.now();
      const seatMap = (msg.seatMap && typeof msg.seatMap === 'object') ? msg.seatMap : {};
      room.players.forEach((p, idx) => {
        if (seatMap[p.token] !== undefined) {
          p.seatIdx = seatMap[p.token];
        } else {
          p.seatIdx = idx;
        }
        safeSend(p.ws, {
          type: 'room:started',
          code: room.code,
          seatIdx: p.seatIdx,
          token: p.token
        });
      });
      broadcastLobby(room);
      return;
    }

    if (msg.type === 'host:reset' && ws.role === 'host') {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      room.started = false;
      room.lastStaticMap = null;
      room.lastSnapshot = null;
      room.players.forEach((p, idx) => {
        p.seatIdx = idx;
      });
      broadcastLobby(room);
      return;
    }

    if (msg.type === 'host:static' && ws.role === 'host') {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      room.lastActive = Date.now();
      room.lastStaticMap = msg.staticMap;
      const packet = JSON.stringify({ type: 'room:static', staticMap: msg.staticMap });
      room.players.forEach((p) => {
        if (p.ws && p.ws.readyState === WebSocket.OPEN) {
          try {
            p.ws.send(packet);
          } catch (_) {}
        }
      });
      return;
    }

    if (msg.type === 'host:state' && ws.role === 'host') {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      room.lastActive = Date.now();
      room.lastSnapshot = msg.snapshot;
      const packet = JSON.stringify({ type: 'room:state', snapshot: msg.snapshot });
      room.players.forEach((p) => {
        if (p.ws && p.ws.readyState === WebSocket.OPEN) {
          try {
            p.ws.send(packet);
          } catch (_) {}
        }
      });
      return;
    }

    // --- PLAYER MESSAGES ---
    if (msg.type === 'player:join') {
      const code = String(msg.code || '').trim().toUpperCase();
      const name = String(msg.name || '').trim().slice(0, 18);
      const token = msg.token ? String(msg.token) : '';
      const room = rooms.get(code);

      if (!room) {
        safeSend(ws, { type: 'error', message: 'رمز الغرفة غير صحيح أو الغرفة مغلقة' });
        return;
      }

      // Check reconnect by saved token (works even if game already started!)
      let player = token ? room.players.find((p) => p.token === token) : null;
      if (player) {
        player.ws = ws;
        player.connected = true;
        if (name) player.name = name;
        ws.role = 'player';
        ws.roomCode = room.code;
        ws.playerToken = player.token;
        safeSend(ws, {
          type: 'player:joined',
          code: room.code,
          token: player.token,
          name: player.name,
          seatIdx: player.seatIdx,
          started: room.started
        });
        if (room.started && room.lastStaticMap) {
          safeSend(ws, { type: 'room:static', staticMap: room.lastStaticMap });
        }
        if (room.started && room.lastSnapshot) {
          safeSend(ws, { type: 'room:state', snapshot: room.lastSnapshot });
        }
        broadcastLobby(room);
        return;
      }

      if (room.started) {
        safeSend(ws, { type: 'error', message: 'المباراة بدأت بالفعل ولا يمكن انضمام لاعبين جدد' });
        return;
      }

      if (room.players.length >= 10) {
        safeSend(ws, { type: 'error', message: 'الغرفة ممتلئة (الحد الأقصى 10 لاعبين)' });
        return;
      }

      const finalName = name || `لاعب ${room.players.length + 1}`;
      player = {
        token: generateToken(),
        name: finalName,
        ws,
        connected: true,
        seatIdx: room.players.length
      };
      room.players.push(player);
      ws.role = 'player';
      ws.roomCode = room.code;
      ws.playerToken = player.token;
      safeSend(ws, {
        type: 'player:joined',
        code: room.code,
        token: player.token,
        name: player.name,
        seatIdx: player.seatIdx,
        started: false
      });
      broadcastLobby(room);
      return;
    }

    if (msg.type === 'player:action' && ws.role === 'player') {
      const room = rooms.get(ws.roomCode);
      if (!room || !room.hostWs) return;
      const player = room.players.find((p) => p.token === ws.playerToken);
      if (!player) return;
      room.lastActive = Date.now();
      safeSend(room.hostWs, {
        type: 'room:action',
        seatIdx: player.seatIdx,
        token: player.token,
        action: String(msg.action || ''),
        payload: msg.payload || {}
      });
    }
  });

  ws.on('close', () => {
    if (!ws.roomCode) return;
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    if (ws.role === 'host' && room.hostWs === ws) {
      room.hostWs = null;
      room.lastActive = Date.now();
    } else if (ws.role === 'player' && ws.playerToken) {
      const player = room.players.find((p) => p.token === ws.playerToken);
      if (player && player.ws === ws) {
        player.connected = false;
        player.ws = null;
        broadcastLobby(room);
      }
    }
  });
});

// Ping/pong keep-alive every 25s
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch (_) {}
      return;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  });
}, 25000);

// Clean up abandoned rooms inactive > 30 minutes
const cleanupInterval = setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [code, room] of rooms.entries()) {
    const anyPlayerConnected = room.players.some((p) => p.connected);
    if (!room.hostWs && !anyPlayerConnected && room.lastActive < cutoff) {
      rooms.delete(code);
    }
  }
}, 5 * 60 * 1000);

server.on('close', () => {
  clearInterval(heartbeatInterval);
  clearInterval(cleanupInterval);
});

server.listen(PORT, HOST, () => {
  const ips = getLocalWiFiIPs();
  console.log('====================================================');
  console.log('  ⚔  معارك (Maarik Web) يعمل الآن بنجاح!');
  console.log(`  💻 على الكمبيوتر / الشاشة:  http://localhost:${PORT}`);
  if (ips.length > 0) {
    console.log(`  📱 من الجوالات (Wi-Fi):   http://${ips[0].address}:${PORT}`);
  }
  console.log('====================================================');
});
