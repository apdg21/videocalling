const express = require('express');
const app = express();
const http = require('http');
const server = http.createServer(app);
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
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.status(200).json({ iceServers: ICE_SERVERS });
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

io.on('connection', (socket) => {
  console.log('✅ User connected:', socket.id);
  socket.on('join-room', (roomName, displayName) => {
    try {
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
        displayName: displayName || `User${socket.id.substring(0, 6)}`,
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
    socket.to(data.room).emit('chat-message', {
      message: data.message,
      userId: socket.id,
      userName: data.userName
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
