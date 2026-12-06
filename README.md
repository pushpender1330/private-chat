# LinkChat

Random-link group chat. Anyone with the link joins, no login. Text, images, video and files.
Stack: Node.js, Express, Socket.io, Multer.

## Run locally
```bash
npm install
npm start
# open http://localhost:3000 and click "Create new chat room"
```

## Deploy

### Render (easiest)
1. Push this folder to a GitHub repo.
2. Render -> New -> Web Service -> pick the repo.
3. Build command: `npm install`  |  Start command: `npm start`
4. Done. Your URL is the app. (Render supports WebSockets out of the box.)
5. To keep messages/files across restarts: add a Disk (paid plan), mount it at `/var/data`, and set env var `DATA_DIR=/var/data`.
   On the free plan the disk is wiped on every restart/deploy.

### Railway / Fly.io
Same commands. Attach a Volume and set `DATA_DIR` to its mount path.

### VPS
`npm install && npm start` behind Nginx/Caddy. Make sure WebSocket upgrade is allowed.

## Env vars
| Name | Default | Purpose |
|---|---|---|
| PORT | 3000 | HTTP port (hosting platforms set this) |
| DATA_DIR | ./data | where db.json and uploads/ are stored |

## Behaviour / limits
- Room = random id in the URL hash (`/#k7x2m-9qp4a`). Anyone with the link can read and write. Treat it as an unlisted link, not private.
- Last 500 messages per room are kept.
- Uploads up to 20 MB. Allowed: png, jpg, gif, webp, mp4, webm, pdf, csv, md, json, txt, zip, doc(x), xls(x), ppt(x). SVG/HTML are blocked on purpose.
- Only the author can delete their own message. This is enforced on the server (a secret per-browser id is stored in localStorage; it is never sent to other users). Clearing browser data means you lose the ability to delete your old messages.
- Basic rate limits: 10 messages per 10 s per connection, 20 uploads per minute per IP.

## Scaling note
Messages are kept in memory + a JSON file, which is fine for a single server instance. For multiple instances or heavy use, move to Redis/Postgres (and Socket.io Redis adapter) and store files on S3/Cloudinary.
