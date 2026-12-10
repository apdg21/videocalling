const express = require('express');
const app = express();
const http = require('http');
const server = http.createServer(app);
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { Server } = require('socket.io');

// ============================================================
// CORS - the frontend lives on Cloudflare Pages, a different origin
// than this Render server. CLIENT_ORIGINS is a comma-separated
// allowlist set in Render's environment; the default keeps the current
// Pages URL working without any configuration.
// ============================================================
const ALLOWED_ORIGINS = (process.env.CLIENT_ORIGINS || 'https://videocalling-7u4.pages.dev')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const io = new Server(server, {
  cors: { origin: ALLOWED_ORIGINS, methods: ["GET", "POST"] }
});

// ============================================================
// Google sign-in
// Browsers obtain an ID token from Google Identity Services and POST
// it to /auth/google. We verify it with Google, then issue our own
// short-lived session JWT that the Socket.IO handshake must present.
//   GOOGLE_CLIENT_ID  OAuth Web client ID from Google Cloud Console
//   SESSION_SECRET    signs session tokens; set a long random value
// ============================================================
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_TTL = '12h';

if (!process.env.SESSION_SECRET) {
  console.warn('⚠️ SESSION_SECRET not set - sessions reset on every restart');
}
if (!GOOGLE_CLIENT_ID) {
  console.warn('⚠️ GOOGLE_CLIENT_ID not set - Google sign-in is disabled');
}

const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

// CORS for the plain HTTP endpoints (Socket.IO has its own config).
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
}

function verifySession(socket) {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  if (!token) throw new Error('unauthorized');
  const payload = jwt.verify(token, SESSION_SECRET);
  if (!payload || !payload.email) throw new Error('unauthorized');
  return payload;
}

io.use((socket, next) => {
  try {
    socket.data.user = verifySession(socket);
    next();
  } catch (err) {
    next(new Error('unauthorized'));
  }
});

app.use(express.json({ limit: '10kb' }));

// ICE servers handed to the browser before it joins a call. STUN alone
// cannot connect peers behind symmetric NAT / mobile-carrier CGNAT, so a
// TURN relay is required for reliable calls on phones. Credentials come
// from Render environment variables, never from source:
//   TURN_URLS       comma-separated, e.g. turn:host:3478?transport=udp,turn:host:3478?transport=tcp
//   TURN_USERNAME
//   TURN_CREDENTIAL
const STUN_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun3.l.google.com:19302' },
  { urls: 'stun:stun4.l.google.com:19302' }
];

const TURN_URLS = (process.env.TURN_URLS || '')
  .split(',')
  .map((url) => url.trim())
  .filter(Boolean);

const ICE_SERVERS = [
  ...STUN_SERVERS,
  ...(TURN_URLS.length && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL
    ? [{
        urls: TURN_URLS,
        username: process.env.TURN_USERNAME,
        credential: process.env.TURN_CREDENTIAL
      }]
    : [])
];

// Only expose the public/ directory. Serving __dirname directly would
// make server.js and package.json downloadable as source.
app.use(express.static(__dirname + '/public'));
app.get('/', (req, res) => res.sendFile(__dirname + '/public/index.html'));
app.get('/health', (req, res) => res.status(200).json({ status: 'OK' }));

app.get('/ice-servers', (req, res) => {
  applyCors(req, res);
  res.status(200).json({ iceServers: ICE_SERVERS });
});

app.get('/config', (req, res) => {
  applyCors(req, res);
  res.status(200).json({ googleClientId: GOOGLE_CLIENT_ID || null });
});

app.options('/config', (req, res) => {
  applyCors(req, res);
  res.sendStatus(204);
});

app.options('/ice-servers', (req, res) => {
  applyCors(req, res);
  res.sendStatus(204);
});

app.options('/auth/google', (req, res) => {
  applyCors(req, res);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.sendStatus(204);
});

// Exchange a Google ID token for our own session token.
app.post('/auth/google', async (req, res) => {
  applyCors(req, res);
  if (!googleClient) {
    return res.status(503).json({ error: 'Google sign-in is not configured' });
  }

  const credential = req.body && req.body.credential;
  if (typeof credential !== 'string' || !credential) {
    return res.status(400).json({ error: 'Missing Google credential' });
  }

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: GOOGLE_CLIENT_ID
    });
    const payload = ticket.getPayload();
    if (!payload || !payload.email_verified) {
      return res.status(401).json({ error: 'Google account email is not verified' });
    }

    const user = {
      sub: payload.sub,
      email: payload.email,
      name: (payload.name || payload.email || 'User').slice(0, 60),
      picture: payload.picture || ''
    };
    const token = jwt.sign(user, SESSION_SECRET, { expiresIn: SESSION_TTL });
    res.status(200).json({ token, user });
  } catch (err) {
    console.error('❌ Google token verification failed:', err.message);
    res.status(401).json({ error: 'Invalid Google credential' });
  }
});

const rooms = new Map();

// Remove a user from one room, notify the remaining participants, and
// drop the room once it's empty. Shared by leave-room and disconnect.
function removeUserFromRoom(socket, roomName) {
  const room = rooms.get(roomName);
  if (!room || !room.has(socket.id)) return;

  const userName = room.get(socket.id).displayName;
  room.delete(socket.id);
  socket.to(roomName).emit('user-disconnected', socket.id);
  console.log(`⬅️ ${socket.id} (${userName}) left room ${roomName}`);

  if (room.size === 0) {
    rooms.delete(roomName);
    console.log(`🗑️ Room ${roomName} deleted (empty)`);
  }
}

// Room names come from the URL (?room=...), so restrict them to a
// predictable, shareable character set instead of trusting arbitrary input.
const ROOM_NAME_RE = /^[A-Za-z0-9_-]{4,64}$/;

io.on('connection', (socket) => {
  console.log('✅ User connected:', socket.id);
  socket.on('join-room', (roomName) => {
    try {
      // Identity comes exclusively from the verified Google session token
      // attached to the handshake. Anything the client sends is ignored.
      const account = socket.data.user;
      const displayName = (account.name || account.email || 'User').slice(0, 60);
      if (typeof roomName !== 'string' || !ROOM_NAME_RE.test(roomName)) {
        socket.emit('error', { message: 'Invalid meeting link' });
        return;
      }
      console.log(`🎯 ${socket.id} joining room ${roomName} as ${displayName}`);
      // Leave previous rooms
      for (const r of socket.rooms) {
        if (r !== socket.id) socket.leave(r);
      }
      socket.join(roomName);
      if (!rooms.has(roomName)) {
        rooms.set(roomName, new Map());
      }
      const room = rooms.get(roomName);
      // Add/update user. Media flags are kept here so a late joiner can
      // be told who already joined muted or with the camera off.
      const user = {
        id: socket.id,
        displayName,
        email: account.email,
        picture: account.picture || '',
        joinedAt: Date.now(),
        video: true,
        audio: true
      };
      room.set(socket.id, user);
      console.log(`📊 Room ${roomName} has ${room.size} users`);
      // Get existing users (excluding self)
      const otherUsers = Array.from(room.values()).filter(user => user.id !== socket.id);

      // Send room info to the new user
      socket.emit('room-joined', {
        users: otherUsers,
        room: roomName
      });
      // Notify others about new user, including their current media state
      socket.to(roomName).emit('user-connected', {
        id: user.id,
        displayName: user.displayName,
        picture: user.picture,
        video: user.video,
        audio: user.audio
      });
    } catch (err) {
      console.error('❌ Error join-room:', err);
      socket.emit('error', { message: 'Failed to join room' });
    }
  });
  // Explicit leave (the Leave button) without disconnecting the socket,
  // so the user can join another room afterwards. Without this handler
  // the other participants never hear about it and keep a ghost tile.
  socket.on('leave-room', (roomName) => {
    try {
      if (!roomName || !socket.rooms.has(roomName)) return;
      removeUserFromRoom(socket, roomName);
      socket.leave(roomName);
    } catch (err) {
      console.error('❌ Error leave-room:', err);
    }
  });

  socket.on('offer', (data) => {
    console.log(`📤 Offer from ${socket.id} to ${data.to}`);
    socket.to(data.to).emit('offer', {
      offer: data.offer,
      from: socket.id,
      room: data.room
    });
  });
  socket.on('answer', (data) => {
    console.log(`📤 Answer from ${socket.id} to ${data.to}`);
    socket.to(data.to).emit('answer', {
      answer: data.answer,
      from: socket.id,
      room: data.room
    });
  });
  socket.on('ice-candidate', (data) => {
    socket.to(data.to).emit('ice-candidate', {
      candidate: data.candidate,
      from: socket.id,
      room: data.room
    });
  });
  socket.on('chat-message', (data) => {
    if (!data || !data.room || !socket.rooms.has(data.room)) return;
    const room = rooms.get(data.room);
    const user = room && room.get(socket.id);
    if (!user) return;
    if (typeof data.message !== 'string' || !data.message.trim()) return;
    socket.to(data.room).emit('chat-message', {
      message: data.message.slice(0, 2000),
      userId: socket.id,
      userName: user.displayName
    });
  });
  socket.on('user-media-update', (data) => {
    if (!data || !data.room || !socket.rooms.has(data.room)) return;

    const room = rooms.get(data.room);
    const user = room && room.get(socket.id);
    if (user) {
      user.video = data.video !== false;
      user.audio = data.audio !== false;
    }

    socket.to(data.room).emit('user-media-update', {
      userId: socket.id,
      video: user ? user.video : data.video !== false,
      audio: user ? user.audio : data.audio !== false
    });
  });
  socket.on('disconnect', () => {
    console.log('❌ User disconnected:', socket.id);
    // Iterate over a snapshot: removeUserFromRoom may delete from rooms.
    for (const roomName of [...rooms.keys()]) {
      removeUserFromRoom(socket, roomName);
    }
  });
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
