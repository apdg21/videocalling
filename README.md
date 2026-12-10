# Family Video Call

Small WebRTC video-calling app: a Node/Socket.IO signaling server and a
static frontend with Google sign-in, shareable meeting links, a video
grid, layout modes, and text chat.

## How it works

- Everyone signs in with a Google account. The browser receives a Google
  ID token, the server verifies it and issues its own 12-hour session
  token; the Socket.IO handshake must present that token. Names and
  avatars come from the Google account, and there is no anonymous join.
- A meeting is a random room ID carried in the URL (`?room=...`). The
  "New meeting" button generates one and shows a link you can send to
  anyone; opening the link fills in the meeting and the visitor just
  signs in and clicks Join.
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
server.js            Express + Socket.IO signaling server, Google token exchange
public/index.html    The whole frontend (HTML, custom CSS, JS)
public/assets/       Vendored Tailwind build, Font Awesome, Socket.IO client
src/tailwind.css     Tailwind entry file (build input only)
tailwind.config.js   Scans public/**/*.html for used classes
.env.example         Every environment variable the server reads
```

## Google sign-in setup (one time)

1. Open [Google Cloud Console](https://console.cloud.google.com/) and
   create (or pick) a project.
2. **APIs & Services > OAuth consent screen**: choose *External*, set an
   app name and support email. While the app is in *Testing* mode only
   accounts listed under **Test users** can sign in - add your family
   members, or publish the app when you're ready.
3. **APIs & Services > Credentials > Create credentials > OAuth client ID**
   > *Web application*. Under **Authorized JavaScript origins** add:
   - `https://videocalling-7u4.pages.dev` (the Pages frontend)
   - `http://localhost:3000` (local development)

   No redirect URI is needed for the sign-in button.
4. Copy the client ID (ends in `.apps.googleusercontent.com`).

The server checks the Google token server-side (`google-auth-library`) and
signs its own session JWT (`jsonwebtoken`). Set both `GOOGLE_CLIENT_ID`
and `SESSION_SECRET` on the host; see `.env.example`. If either is
missing the server still starts, but sign-in is disabled or sessions
reset on every restart.

## Run locally

```bash
npm install
GOOGLE_CLIENT_ID=your-id.apps.googleusercontent.com \
SESSION_SECRET=any-long-random-string npm start
```

Open http://localhost:3000. Camera/microphone access requires a secure
context: `localhost` works, any other host needs HTTPS. Sign-in works on
localhost once that origin is listed in the OAuth client, and the
account is a test user (while the consent screen is in Testing mode).

## Sharing a meeting

Click **New meeting**: the app generates an ID, puts it in the address
bar, and shows a copyable link such as
`https://videocalling-7u4.pages.dev/?room=4f2c8a9d1e7b3c60`. Everyone who
opens that link signs in, clicks **Join**, and lands in the same call.
The link only grants entry to the room - each visitor still needs their
own Google account.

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
  - `GOOGLE_CLIENT_ID` (**required for sign-in**) - OAuth Web client ID.
  - `SESSION_SECRET` (**required**) - long random string used to sign
    session tokens. Changing it signs everyone out.
  - `CLIENT_ORIGINS` (optional) - comma-separated frontend origins allowed
    by CORS. Defaults to `https://videocalling-7u4.pages.dev`.
  - `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` (optional, recommended) -
    TURN relay credentials. `TURN_URLS` is comma-separated, e.g.
    `turn:host:3478?transport=udp,turns:host:5349?transport=tcp`.
- Redeploy after changing variables so the new dependencies install.
- `GET /health` for uptime checks.
- `GET /ice-servers` returns the ICE configuration the browser uses.
- `GET /config` returns the public Google client ID.
- `POST /auth/google` exchanges a Google ID token for a session token.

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
