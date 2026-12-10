# anikoto-3

Cloudflare Workers anime streaming API scraper.

## Domains
| Priority | URL |
|----------|-----|
| Primary  | `https://anikoto.cz` |
| Fallback | `https://reanime.cz` |

## Endpoints
| Route | Description |
|-------|-------------|
| `GET /` | API info & routes |
| `GET /metadata/:id?source=anilist\|mal` | Anime metadata |
| `GET /map/:anilistId` | Cross-platform ID mappings |
| `GET /episodes/:anilistId` | Episode list (sub/dub) |
| `GET /watch/anikoto/:id/:audio/anikoto-:ep` | Direct stream extraction |
| `GET /api/watch/:anilistId/:lang/:ep` | Unified playback endpoint |
| `GET /api/hls/:anilistId/:lang/:ep` | Resolved HLS playlist |
| `GET /api/subtitles?url=` | Subtitle converter (ASS/SRT→WebVTT) |
| `GET /api/proxy?url=&referer=` | Media CORS proxy |

## Setup
```bash
npm install
npm run dev      # local dev
npm run deploy   # deploy to Cloudflare
```

## GitHub Upload
```bash
git init && git add . && git commit -m "Initial commit"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/anikoto-3.git
git push -u origin main
```
