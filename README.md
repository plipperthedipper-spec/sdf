# Backrooms Online

The game (`public/index.html`) plus a small multiplayer server (`server.js`).
**No `npm install` needed**: the server uses only Node's built-in modules (Node 18+).

## Run it on your own computer (test with friends on the same Wi-Fi)

```bash
node server.js
```

Open <http://localhost:3000>. Friends on your network open `http://<your-computer-ip>:3000`.
Click **Multiplayer → Create room**, share the 4-digit code, friends click **Join**.

## Put it online (so anyone can join)

The server serves the game *and* the multiplayer connection from one address, so you only deploy one thing.
Pick any host that runs Node or Docker. You need a host that supports **WebSockets** (all of these do).

### Render (free tier, easiest)
1. Put this folder in a GitHub repository.
2. On <https://render.com>: **New → Web Service** → pick the repo. Render reads `render.yaml`
   (or set Build Command: `npm install`, Start Command: `npm start`).
3. When it finishes you get `https://your-name.onrender.com`. Send that link to friends.
   (Free instances sleep after ~15 min idle; the first load then takes ~30 s.)

### Railway / Fly.io / any Docker host
- Railway: *New Project → Deploy from GitHub*; it uses the `Procfile`.
- Docker: `docker build -t backrooms . && docker run -p 8080:8080 backrooms`.
- Fly.io: `fly launch` (it detects the Dockerfile), internal port 8080.

### A VPS (DigitalOcean, Hetzner, ...)
```bash
PORT=3000 node server.js          # or use pm2: pm2 start server.js --name backrooms
```
Put Nginx/Caddy in front for HTTPS. For Nginx the WebSocket location needs:
```
location /ws { proxy_pass http://127.0.0.1:3000; proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; proxy_read_timeout 3600s; }
```
Caddy does this automatically: `yourdomain.com { reverse_proxy 127.0.0.1:3000 }`.

> The game must be opened over **https://** when your server is https (the browser then uses `wss://` automatically).

## Hosting the game page somewhere else (GitHub Pages, itch.io, ...)
Deploy `server.js` as above, then on the static site open **Multiplayer** and type your server address
(e.g. `your-name.onrender.com`) into the **Server** box. When the game is opened from the server itself that box hides itself.

## Settings (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | port to listen on (hosts like Render/Railway set this for you) |
| `HOST` | 0.0.0.0 | interface to bind |
| `MAX_ROOMS` | 500 | simultaneous rooms |
| `ALLOWED_ORIGINS` | *(any)* | comma-separated list, e.g. `https://you.github.io` to stop other sites using your server |

`GET /healthz` returns `{"ok":true,"rooms":N}` for uptime monitors.

## How it works
The server is a relay: it creates 4-digit rooms (up to 10 players), tells everyone who is in the room,
and forwards positions, shots, kills, monster state, chat and admin commands between players.
The game logic runs in each player's browser. It re-checks the admin password, rate-limits each connection,
and sanitises every message before forwarding it.

## Files
- `server.js`: static host + WebSocket relay (zero dependencies)
- `public/index.html`: the game
- `test/protocol_test.mjs`: run `PORT=3000 node server.js` then `PORT=3000 node test/protocol_test.mjs` (Node 22+)

## 3D engine (three.js)
The game loads three.js r128 from a CDN (cdnjs, then jsDelivr as a fallback). To make the game fully self-contained,
download <https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js> and save it as `public/three.min.js`;
it is used automatically if both CDNs are unreachable.
