# Family Video Call

Small WebRTC video-calling app: a Node/Socket.IO signaling server and a
static frontend with a video grid, layout modes, and text chat.

## How it works

- The browser joins a room over Socket.IO and exchanges SDP offers/answers
  and ICE candidates with the other participants.
- The new joiner sends the offers; existing members answer. This avoids
  competing peer connections when two people join at the same moment.
- Media flows peer-to-peer (full mesh). There is no media server and
  nothing is recorded.
- Mute and camera state are relayed so every tile shows accurate dots and
  an avatar when a participant's camera is off.
- When the socket reconnects, the client rejoins the room automatically
  and rebuilds its peer connections.

## Project layout

```
server.js            Express + Socket.IO signaling server
public/index.html    The whole frontend (HTML, custom CSS, JS)
public/assets/       Vendored Tailwind build, Font Awesome, Socket.IO client
src/tailwind.css     Tailwind entry file (build input only)
tailwind.config.js   Scans public/**/*.html for used classes
```

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000. Camera/microphone access requires a secure
context: `localhost` works, any other host needs HTTPS.

## Rebuilding the CSS

`public/assets/tailwind.css` is generated and committed so the static host
needs no build step. After adding Tailwind classes to the HTML, rebuild:

```bash
npm run build:css
```

## Deploy

### Signaling server (Render)

- Start command: `npm start`
- Environment variables:
  - `CLIENT_ORIGINS` (optional) - comma-separated frontend origins allowed
    by CORS. Defaults to `https://videocalling-7u4.pages.dev`.
  - `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` (optional, recommended) -
    TURN relay credentials. `TURN_URLS` is comma-separated, e.g.
    `turn:host:3478?transport=udp,turns:host:5349?transport=tcp`.
- `GET /health` for uptime checks.
- `GET /ice-servers` returns the ICE configuration the browser uses.

### Frontend (Cloudflare Pages)

- Output directory: `public`
- `public/index.html` holds `BACKEND_URL` near the top of its script; point
  it at the Render service URL.
- No build step required; vendored assets are committed.

## Notes

- TURN is strongly recommended. STUN alone fails on mobile-carrier CGNAT
  and symmetric NAT; without TURN some calls connect with no audio/video.
- TURN credentials are sent to browsers by design. Prefer short-lived
  credentials from your provider when it offers them.
- Free Render instances sleep after inactivity. The client shows
  "Connecting" and rejoins once the server wakes up.
