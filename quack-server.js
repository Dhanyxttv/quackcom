/**
 * Quack Intercom - 1-PC Studio Host Server (no npm install needed)
 *
 * Saves the studio (people, buttons, roles, bound Server PC) and every device
 * profile to quack-studio-data.json, and relays live sync, calls and voice.
 *
 * HOW TO RUN ON YOUR STUDIO PC:
 *   1. Put quack-server.js and index.html in the same folder.
 *   2. Run: node quack-server.js
 *   3. For phones / other internet providers, run in a second terminal:
 *        cloudflared tunnel --url http://localhost:8765
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 8765;
const DATA_FILE = process.env.QUACK_DATA || path.join(__dirname, 'quack-studio-data.json');
const MAX_MESSAGE = 2 * 1024 * 1024;
const clients = new Set();
let persisted = { sharedStudioState: null, deviceProfiles: {} };

function loadDisk() {
  if (!fs.existsSync(DATA_FILE)) return;
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    persisted = {
      sharedStudioState: parsed.sharedStudioState || null,
      deviceProfiles: parsed.deviceProfiles || {}
    };
  } catch (e) {
    // Never overwrite a file we could not read: keep it for recovery.
    const backup = DATA_FILE + '.unreadable-' + Date.now();
    fs.renameSync(DATA_FILE, backup);
    console.error('Saved studio file could not be read. Kept a copy at ' + backup);
  }
}

let saveTimer = null;
function writeDisk() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    // Write then rename, so a power cut cannot leave a half-written file.
    fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(persisted, null, 2), 'utf8');
    fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
  } catch (e) {
    console.error('COULD NOT SAVE STUDIO DATA: ' + e.message);
  }
}
function saveDisk() {
  if (!saveTimer) saveTimer = setTimeout(writeDisk, 150);
}

function encodeFrame(data, opcode = 1) {
  const payload = Buffer.from(data, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}
function writeFrame(client, frame) {
  if (client.socket.destroyed) return;
  try { client.socket.write(frame); } catch (e) {}
}
function sendJson(client, obj) {
  writeFrame(client, encodeFrame(JSON.stringify(obj)));
}
function broadcast(obj, exclude = null) {
  const frame = encodeFrame(JSON.stringify(obj));
  for (const c of clients) if (c !== exclude) writeFrame(c, frame);
}

function broadcastPeerList() {
  const byId = new Map();
  for (const c of clients) if (c.userId) byId.set(c.userId, c);
  const peers = [...byId.values()].map((c) => ({
    userId: c.userId,
    name: c.name,
    operatorId: c.operatorId,
    role: c.role,
    localIp: c.localIp,
    serverPort: c.serverPort,
    platform: c.platform,
    hasJoined: c.hasJoined
  }));
  broadcast({ type: 'peer_list', peers });
}

const lower = (s) => String(s || '').trim().toLowerCase();
const isStudioState = (d) => Boolean(d && Array.isArray(d.roster) && Array.isArray(d.buttons));

function mergeJoinedPerson(msg) {
  if (!persisted.sharedStudioState && isStudioState(msg.baseState)) {
    persisted.sharedStudioState = msg.baseState;
  }
  if (!persisted.sharedStudioState) {
    persisted.sharedStudioState = { roster: [], buttons: [], serverPort: String(PORT), customServerUrl: '', serverHost: null };
  }
  const s = persisted.sharedStudioState;
  const p = msg.person;
  const existing = s.roster.find((r) => r.id === p.id) || s.roster.find((r) => lower(r.name) === lower(p.name));

  if (!existing) {
    s.roster.push(p);
  } else if (msg.rejoin) {
    // A returning device must not undo names or roles an admin changed meanwhile.
    existing.deviceUid = msg.userId;
  } else {
    const oldName = existing.name;
    existing.name = p.name;
    existing.role = p.role || existing.role;
    existing.deviceUid = msg.userId;
    for (const b of s.buttons) {
      if (b.mode === 'single' && b.targetName === oldName) {
        b.targetName = existing.name;
        b.targetRole = existing.role;
      }
    }
  }
  if (msg.button && msg.button.id) {
    const exists = s.buttons.some((b) => b.id === msg.button.id || (b.mode === 'single' && lower(b.targetName) === lower(msg.button.targetName)));
    if (!exists) s.buttons.push(msg.button);
  }
  s.updatedBy = p.name;
  s.updatedAt = Date.now();
  if (msg.devicePrefs) persisted.deviceProfiles[msg.userId] = msg.devicePrefs;
  saveDisk();
  return existing || p;
}

// Bitfocus Companion: a button controls only the person named in "user".
const COMPANION_ACTIONS = ['ptt_down', 'ptt_up', 'toggle_mic_mute'];
function currentName(c) {
  const person = persisted.sharedStudioState?.roster.find((r) => r.id === c.operatorId);
  return person ? person.name : c.name;
}
function sendToUser(msg) {
  const user = lower(msg.user);
  const targets = [...clients].filter((c) => c.hasJoined && (lower(currentName(c)) === user || lower(c.operatorId) === user));
  for (const c of targets) sendJson(c, msg);
  return targets.length;
}
function handleCompanion(client, msg) {
  if (!COMPANION_ACTIONS.includes(msg.action)) return;
  const fail = (message) => {
    console.log('Companion button ignored: ' + message);
    sendJson(client, { type: 'error', message });
  };
  if (!lower(msg.user)) return fail('add "user":"Name" to say whose microphone to use');
  if (msg.action !== 'toggle_mic_mute') {
    const key = JSON.stringify([lower(msg.user), msg.buttonId]);
    if (msg.action === 'ptt_down') client.held.set(key, msg);
    else client.held.delete(key);
  }
  if (!sendToUser(msg)) fail('"' + msg.user + '" is not online in Quack Intercom');
}

function handleMessage(client, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.action) { handleCompanion(client, msg); return; }
  switch (msg.type) {
    case 'register_peer': {
      if (!msg.userId) return;
      const firstRegister = client.userId !== msg.userId;
      if (firstRegister && [...clients].some((c) => c !== client && c.userId === msg.userId)) {
        // Page was reloaded before its old connection timed out: others must re-link voice.
        broadcast({ type: 'peer_restarted', userId: msg.userId }, client);
      }
      client.userId = msg.userId;
      client.name = msg.name || 'Studio Device';
      client.operatorId = msg.operatorId || '';
      client.role = msg.role || '';
      client.localIp = msg.localIp || '';
      client.serverPort = msg.serverPort || String(PORT);
      client.platform = msg.platform || '';
      client.hasJoined = Boolean(msg.hasJoined);
      if (firstRegister) {
        sendJson(client, { type: 'device_prefs_sync', prefs: persisted.deviceProfiles[client.userId] || null });
      }
      broadcastPeerList();
      return;
    }
    case 'save_device_prefs':
      if (!msg.userId || !msg.prefs) return;
      persisted.deviceProfiles[msg.userId] = msg.prefs;
      saveDisk();
      return;
    case 'join_studio': {
      if (!msg.userId || !msg.person || !msg.person.name) return;
      const person = mergeJoinedPerson(msg);
      client.userId = msg.userId;
      client.name = person.name;
      client.operatorId = person.id;
      client.role = person.role;
      client.hasJoined = true;
      broadcast({ type: 'studio_state_sync', data: persisted.sharedStudioState, notify: false });
      const joinEvent = { ...(msg.joinEvent || { id: 'join-' + crypto.randomUUID(), ts: Date.now() }), userId: msg.userId, operatorId: person.id, name: person.name, role: person.role };
      broadcast({ type: 'member_joined', joinEvent }, client);
      broadcastPeerList();
      return;
    }
    case 'studio_seed':
      if (persisted.sharedStudioState || !isStudioState(msg.data)) return;
      persisted.sharedStudioState = msg.data;
      saveDisk();
      return;
    case 'studio_state_sync':
      if (!isStudioState(msg.data)) return;
      persisted.sharedStudioState = msg.data;
      saveDisk();
      broadcast({ type: 'studio_state_sync', data: msg.data, notify: true }, client);
      return;
    case 'rtc_signal':
      for (const c of clients) if (c !== client && c.userId === msg.to) sendJson(c, msg);
      return;
    default:
      // Voice packets, talk tallies, and calls.
      broadcast(msg, client);
  }
}

function readFrames(client) {
  while (client.buffer.length >= 2) {
    const b0 = client.buffer[0];
    const b1 = client.buffer[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (client.buffer.length < 4) return;
      len = client.buffer.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (client.buffer.length < 10) return;
      len = Number(client.buffer.readBigUInt64BE(2));
      offset = 10;
    }
    if (!masked || len > MAX_MESSAGE) { client.socket.destroy(); return; }
    if (client.buffer.length < offset + 4 + len) return;
    const mask = client.buffer.subarray(offset, offset + 4);
    const payload = Buffer.from(client.buffer.subarray(offset + 4, offset + 4 + len));
    client.buffer = client.buffer.subarray(offset + 4 + len);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];

    if (opcode === 0x8) { client.socket.end(encodeFrame('', 8)); return; }
    if (opcode === 0x9) { writeFrame(client, encodeFrame(payload, 10)); continue; }
    if (opcode === 0xA) continue;

    client.parts.push(payload);
    client.partsLength += payload.length;
    if (client.partsLength > MAX_MESSAGE) { client.socket.destroy(); return; }
    if (!(b0 & 0x80)) continue; // more fragments to come
    const text = Buffer.concat(client.parts).toString('utf8');
    client.parts = [];
    client.partsLength = 0;
    try {
      handleMessage(client, JSON.parse(text));
    } catch (e) {
      console.error('Ignored a bad message: ' + e.message);
    }
  }
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Place index.html in the same folder as quack-server.js');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
    return;
  }
  if (url === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ app: 'Quack Intercom 1-PC Host', onlineClients: clients.size, savedProfiles: Object.keys(persisted.deviceProfiles).length }));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.on('upgrade', (req, socket, head) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.setNoDelay(true);
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');

  const client = {
    socket, userId: null, name: '', operatorId: '', role: '', localIp: '', serverPort: String(PORT),
    platform: '', hasJoined: false, held: new Map(), buffer: head, parts: [], partsLength: 0, alive: true
  };
  clients.add(client);
  sendJson(client, { type: 'server_hello', hasState: Boolean(persisted.sharedStudioState) });
  if (persisted.sharedStudioState) {
    sendJson(client, { type: 'studio_state_sync', data: persisted.sharedStudioState, notify: false });
  }

  socket.on('data', (chunk) => {
    client.alive = true;
    client.buffer = Buffer.concat([client.buffer, chunk]);
    readFrames(client);
  });
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    // Companion vanished mid-press: release, so no microphone stays open.
    for (const msg of client.held.values()) sendToUser({ ...msg, action: 'ptt_up' });
    if (clients.delete(client)) broadcastPeerList();
  });
});

// Keeps tunnels open and removes phones that lost signal.
setInterval(() => {
  for (const c of clients) {
    if (!c.alive) { c.socket.destroy(); continue; }
    c.alive = false;
    writeFrame(c, encodeFrame('', 9));
  }
}, 20000);

for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => { if (saveTimer) writeDisk(); process.exit(0); });
}

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? 'Port ' + PORT + ' is busy. Is Quack Intercom already running?' : e.message);
  process.exit(1);
});

loadDisk();
server.listen(PORT, '0.0.0.0', () => {
  console.log('Quack Intercom Studio Host: http://localhost:' + PORT);
  console.log('Saving studio setup to: ' + DATA_FILE);
  console.log('For phones / other networks: cloudflared tunnel --url http://localhost:' + PORT);
});
