# Astro VPN download worker

The existing public origin is `https://astro-download.astrovpnofficial.workers.dev`
(verified from the website download redirect). `/v2/*` routes use the shared
server API gateway in `../server-worker/src/`; configure its `V2_*` secrets on
this Worker before deploying the combined source. See `../server-worker/README.md`.

## Premium API gateway

`/api/client/heartbeat` and the supported `/api/premium/*` POST operations are
forwarded to the existing `https://astrovpn.vercel.app` backend. Android uses
this Cloudflare origin first and direct Vercel only after a transport failure,
15-second deadline (including the response body), or HTTP 5xx. It does not
retry HTTP 4xx denials, replay errors, or rate limits. Each attempt has a fresh
signed nonce; the gateway itself never retries requests or follows redirects.

This bypasses the customer's direct route to Vercel, **not** a Vercel backend
outage. Premium subscription checks, profiles, and usage remain on the existing
backend/database. Premium responses are never cached. Only explicit premium
operations and heartbeat registration are proxied, not the website/admin UI.

The gateway signs the Cloudflare-overwritten visitor IP with the existing
`SIGNING_SECRET`. The backend verifies it using `DOWNLOAD_SIGNING_SECRET`
(already required to match for downloads), with a separate HMAC message domain.
Unverified forwarding headers are not trusted. This preserves per-visitor
premium blocks/rate limits and heartbeat limits instead of treating all gateway
customers as one Cloudflare source IP.

Roll out in this order:

1. Deploy the website changes (`premium-proxy.ts`, premium access and heartbeat)
   and verify `DOWNLOAD_SIGNING_SECRET` still matches this Worker's `SIGNING_SECRET`.
2. Verify the combined Worker with `npx wrangler deploy --dry-run`, then deploy it
   with `npx wrangler deploy` after approval. No new Worker secrets are required.
3. Build/release the Android APK with these client changes. Existing installed
   versions remain Vercel-only until updated.

Android defaults to `https://astro-download.astrovpnofficial.workers.dev` as
primary and `https://astrovpn.vercel.app` as fallback. Build-time
`VITE_PREMIUM_API_URL` and `VITE_PREMIUM_FALLBACK_URL` can override those origins;
both must use HTTPS. Prefer a reachable custom Cloudflare domain for Iranian
networks; do not point the app at a new hostname until its Worker routing is live.

If a response is lost after the backend processes it, the fresh-proof retry may
create an unused accounting session. Usage is reported only for the session
actually started by the app; cumulative usage reports retain their existing
deduplication. This is transport failover, not exactly-once request execution.

Local regression checks:

```bash
node --test server-worker/test/premium-proxy.test.mjs server-worker/test/premium-access.test.mjs
```

Run from the website directory. Android's `npm run test:premium` also covers
gateway selection, registration fallback, response-body failures, deadlines,
fresh proofs, definitive denials, and cancellation before a fallback request.

Serves the app binaries **without exposing GitHub** and **without using Vercel bandwidth**.

```
user ──► vercel: /api/download/arm64  (tiny 302, CDN-cached 5 min)
     ──► dl.yourdomain.com/arm64.<exp>.<sig>/AstroVPN-arm64-v8a.apk   (Cloudflare Worker)
              └─ verifies signature + expiry, streams the file from the hidden origin
                 (GitHub release / raw file / R2), cached at Cloudflare's edge
```

- The browser, the page source, `/api/client/version` and the redirects never contain a GitHub URL.
- Links expire (default 6 h, `DOWNLOAD_LINK_TTL_SECONDS` on Vercel). Expired or forged links get a 404 / redirect to the site, so people can't hotlink them.
- Cloudflare Workers have no egress/bandwidth fees. Free plan: 100,000 requests/day.

## 1. Deploy the worker

```bash
cd download-worker
npx wrangler login
cp files.example.json files.json          # edit OWNER/REPO etc. (files.json is git-ignored)
openssl rand -base64 48                   # -> your signing secret
npx wrangler secret put SIGNING_SECRET    # paste it
npx wrangler secret put FILES < files.json
npx wrangler secret put GITHUB_TOKEN      # only if the app repo is private (fine-grained, read-only "Contents")
npx wrangler deploy
```

**Use a custom domain** (uncomment `routes` in `wrangler.toml`). Edge caching only works on a custom domain, and `*.workers.dev` is frequently filtered in Iran.

Set `SITE_URL` in `wrangler.toml` so expired links send people back to the download page.

## 2. Configure Vercel (Project → Settings → Environment Variables)

| Variable | Value |
| --- | --- |
| `DOWNLOAD_BASE_URL` | `https://dl.yourdomain.com` |
| `DOWNLOAD_SIGNING_SECRET` | same value as the worker's `SIGNING_SECRET` |
| `DOWNLOAD_LINK_TTL_SECONDS` | optional, default `21600` (6 h) |
| `ANDROID_VERSION_URL` | optional, e.g. `https://api.github.com/repos/OWNER/REPO/contents/android/version.txt` |
| `WINDOWS_VERSION_URL` | optional, e.g. `https://api.github.com/repos/OWNER/REPO/contents/version.txt` |
| `VERSION_SOURCE_TOKEN` | optional, read-only GitHub token if the repo is private |

Redeploy. If `DOWNLOAD_BASE_URL`/`DOWNLOAD_SIGNING_SECRET` are missing, downloads return 503 (they never fall back to GitHub).

## Source types (`files.json`)

| type | fields | notes |
| --- | --- | --- |
| `github-release` | `repo`, `tag`, `asset` | public or private (with `GITHUB_TOKEN`) |
| `github-file` | `repo`, `ref`, `path` | private files via the API are limited to 100 MB |
| `r2` | `key` | needs the `BUCKET` binding; zero-egress, best for very large files |
| `url` | `url` | any other origin |

After publishing a new build with the same file name, the edge cache refreshes within `CACHE_SECONDS` (default 1 h).
