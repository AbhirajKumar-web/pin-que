# Pin Queue: Netlify version

Dashboard (static page) + Netlify functions that replace the Zap.

```
Dashboard  ->  /.netlify/functions/queue  ->  Apps Script  ->  Google Sheet
                                                  ^
Scheduled function post-pin (3x/day)  -----------+--->  Pinterest Carousel Pins
Dashboard Run Now -> /.netlify/functions/automation-run (password-protected)
Dashboard generate-pin  ->  Gemini / OpenRouter / optional NVIDIA NIM
                         ->  Cloudflare Workers AI cover + Amazon images -> ImgBB
```

- `public/index.html`: the dashboard
- `netlify/functions/queue.mjs`: password-protected proxy, so the real Sheet token never sits in the page
- `netlify/functions/post-pin.mjs`: scheduled; generates missing content and posts one Pending or Approved row per run
- `netlify/functions/automation-run.mjs`: password-protected on-demand run using the same posting pipeline
- `netlify/functions/automation-status.mjs`: exposes sanitized runtime mode and schedule status to the dashboard
- `netlify/functions/generate-pin.mjs`: creates India-focused AI copy, a hook cover, and slide images
- `netlify/lib/sheet.mjs`: shared Sheet helper
- `netlify.toml`: schedule (UTC)

## Safe defaults
- `DRY_RUN` is ON until you set `DRY_RUN=false`. It only logs what it would post.
- Pinterest SANDBOX is used until you set `PINTEREST_ENV=production`.

## Environment variables (Netlify > Site configuration > Environment variables)

| Name | Value |
|---|---|
| `SHEET_API_URL` | Your Apps Script web app URL |
| `SHEET_TOKEN` | The TOKEN constant in your Code.gs |
| `ADMIN_PASSWORD` | A long password you choose; you type it into the dashboard |
| `DRY_RUN` | `true` (default) or `false` |
| `PINTEREST_ENV` | `sandbox` (default) or `production` |
| `PINTEREST_ACCESS_TOKEN` | Fixed token (expires, see Step 4) |
| `PINTEREST_CLIENT_ID`, `PINTEREST_CLIENT_SECRET`, `PINTEREST_REFRESH_TOKEN` | Preferred once you have Standard access; the function renews the token itself |
| `NVIDIA_API_KEY` | Optional final copy fallback; comma-separated keys are supported |
| `NVIDIA_MODEL` | NVIDIA NIM model (default: `meta/llama-3.3-70b-instruct`) |
| `OPENROUTER_API_KEY` | Text-only backup provider; comma-separated keys are supported |
| `OPENROUTER_MODEL` | OpenRouter model (default: `openrouter/free`) |
| `GEMINI_API_KEY` | Primary copy provider; comma-separated keys are supported |
| `IMGBB_API_KEY` | Hosts generated images at a public URL |
| `HF_API_TOKEN` | Optional fallback image-generation provider |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Optional Workers AI credentials for Slide 1 hook covers |
| `ENABLE_CLOUDFLARE_COVER` | `true` by default; skip generated covers when false |
| `ENABLE_AI_IMAGE_GEN` | `false` by default; keeps secondary product-image generation disabled |
| `REQUIRE_APPROVAL` | `false` by default; set true to post only Approved rows |

## Step 1: Dashboard
The dashboard is already configured for `/.netlify/functions/queue`. On first load, enter the `ADMIN_PASSWORD` value when prompted; it is stored in this browser's local storage, not in the page source. If the password is rejected, the dashboard clears it and asks again. The Autopilot Status bar shows the runtime mode and next IST run; **Run Autopilot Now** uses the password-protected on-demand function. Retry sets a Failed row back to **Approved**, so the next scheduled run can pick it up.

## Step 2: Deploy
1. Put this folder in a GitHub repo, then Netlify > Add new site > Import from Git. No build command is needed.
   (Or use the CLI: `npm i -g netlify-cli`, then `netlify deploy --prod`.)
2. Add the environment variables above, then trigger a redeploy.

## Step 3: Dry-run test
1. Make sure a Sheet row has status `Pending` or `Approved`, plus `affiliate_link`, `board`, and one or more https URLs in `source_image`.
2. Netlify > Functions > `post-pin` > **Run now**.
3. Open the function logs. You should see `DRY RUN. Would post: ...` including the generated carousel payload. Pinterest is not called; generated content and image URLs may be saved to the Sheet.

## Step 4: Pinterest
1. Create your app at developers.pinterest.com. New apps start on Trial access.
2. Trial pins are sandbox only: visible just to you, not public. Public pins need Standard access, which needs a video demo showing the OAuth login and creating a pin.
3. For sandbox testing, check whether the developer portal lets you generate an access token for your app. If it does, put it in `PINTEREST_ACCESS_TOKEN`. It expires, so you'll replace it. (I haven't verified exactly what the portal offers on Trial.)
4. Set `DRY_RUN=false`, keep `PINTEREST_ENV=sandbox`, click **Run now**, and check that the row becomes Posted and the pin appears on your own profile.
5. After Standard access: set `PINTEREST_ENV=production` and use the client ID / secret / refresh token variables.

## Limits to know
- Scheduled functions have a 30 second limit and run in UTC, only on published deploys. The configured `30 3,8,15 * * *` schedule is 03:30, 08:30, and 15:30 UTC (09:00, 14:00, and 21:00 IST).
- One pin per run. Three runs a day = 3 pins a day. Pending rows are eligible unless `REQUIRE_APPROVAL=true`.
- `board` can be the board's name or its numeric ID. Names must match a board on the connected account.
- `affiliate_link` without `https://` is fixed automatically.
- Copy provider order is Gemini, OpenRouter, then optional NVIDIA NIM; OpenRouter is text-only. Each copy LLM request has a 6-second timeout. Copy includes an India-focused title/description, a short hook, and a cover prompt.
- Cloudflare Workers AI can create Slide 1, which is hosted on ImgBB. Up to four deduplicated https `source_image` URLs are uploaded in parallel; failed uploads fall back to their original URLs. Final slide URLs are newline-separated in `image`.
- Two to five images are posted as a Carousel Pin. If Pinterest rejects the carousel with HTTP 400, the function retries once with the first Amazon product image as a single-image pin.
- A row stuck on Processing for 20+ minutes is marked Failed. Check Pinterest before retrying it, in case the pin went out.
- Assumes your Apps Script returns the rows as an array (or `{ rows: [...] }`) on GET and accepts `{token, action: "update" | "add", row}` on POST. If your Code.gs differs, adjust `netlify/lib/sheet.mjs`.

## Test locally
`netlify dev` serves the functions on your machine. Link the site first (`netlify link`) so it uses your environment variables.
