# Pin Queue: Netlify version

Dashboard (static page) + Netlify functions that replace the Zap.

```
Dashboard  ->  /.netlify/functions/queue  ->  Apps Script  ->  Google Sheet
                                                  ^
Scheduled function post-pin (4x/day)  -----------+--->  Pinterest API
Dashboard generate-pin  ->  NVIDIA NIM / OpenRouter / Gemini
                         ->  Gemini reference image / Hugging Face -> ImgBB
```

- `public/index.html`: the dashboard
- `netlify/functions/queue.mjs`: password-protected proxy, so the real Sheet token never sits in the page
- `netlify/functions/post-pin.mjs`: scheduled; posts ONE Approved row per run
- `netlify/functions/generate-pin.mjs`: creates missing AI copy and pin images for Pending rows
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
| `NVIDIA_API_KEY` | Primary copy and image-prompt provider; comma-separated keys are supported |
| `NVIDIA_MODEL` | NVIDIA NIM model (default: `meta/llama-3.3-70b-instruct`) |
| `OPENROUTER_API_KEY` | Text-only backup provider; comma-separated keys are supported |
| `OPENROUTER_MODEL` | OpenRouter model (default: `openrouter/free`) |
| `GEMINI_API_KEY` | Copy fallback and reference-image generation; comma-separated keys are supported |
| `IMGBB_API_KEY` | Hosts generated images at a public URL |
| `HF_API_TOKEN` | Optional fallback image-generation provider |

## Step 1: Dashboard
The dashboard is already configured for `/.netlify/functions/queue`. On first load, enter the `ADMIN_PASSWORD` value when prompted; it is stored in this browser's local storage, not in the page source. If the password is rejected, the dashboard clears it and asks again. Retry sets a Failed row back to **Approved**, so the next scheduled run can pick it up.

## Step 2: Deploy
1. Put this folder in a GitHub repo, then Netlify > Add new site > Import from Git. No build command is needed.
   (Or use the CLI: `npm i -g netlify-cli`, then `netlify deploy --prod`.)
2. Add the environment variables above, then trigger a redeploy.

## Step 3: Dry-run test
1. Make sure a Sheet row has status `Approved` and filled `image`, `ai_title`, `ai_description`, `affiliate_link`, `board`.
2. Netlify > Functions > `post-pin` > **Run now**.
3. Open the function logs. You should see `DRY RUN. Would post: ...`. The Sheet is not changed.

## Step 4: Pinterest
1. Create your app at developers.pinterest.com. New apps start on Trial access.
2. Trial pins are sandbox only: visible just to you, not public. Public pins need Standard access, which needs a video demo showing the OAuth login and creating a pin.
3. For sandbox testing, check whether the developer portal lets you generate an access token for your app. If it does, put it in `PINTEREST_ACCESS_TOKEN`. It expires, so you'll replace it. (I haven't verified exactly what the portal offers on Trial.)
4. Set `DRY_RUN=false`, keep `PINTEREST_ENV=sandbox`, click **Run now**, and check that the row becomes Posted and the pin appears on your own profile.
5. After Standard access: set `PINTEREST_ENV=production` and use the client ID / secret / refresh token variables.

## Limits to know
- Scheduled functions have a 30 second limit and run in UTC, only on published deploys. Change the hours in `netlify.toml` to suit you.
- One pin per run. Four runs a day = 4 pins a day.
- `board` can be the board's name or its numeric ID. Names must match a board on the connected account.
- `affiliate_link` without `https://` is fixed automatically.
- Generate AI Copy & Image fills missing copy and image data for a row. Copy uses NVIDIA NIM, OpenRouter, or Gemini; generated images use Gemini with a source image or Hugging Face and require ImgBB hosting.
- Copy provider order is NVIDIA NIM, OpenRouter, then Gemini. OpenRouter is text-only; image generation uses Gemini with a source image or Hugging Face, then hosts the result with ImgBB.
- `image` must be a public http(s) URL. Embedded `data:` images are rejected.
- A row stuck on Processing for 20+ minutes is marked Failed. Check Pinterest before retrying it, in case the pin went out.
- Assumes your Apps Script returns the rows as an array (or `{ rows: [...] }`) on GET and accepts `{token, action: "update" | "add", row}` on POST. If your Code.gs differs, adjust `netlify/lib/sheet.mjs`.

## Test locally
`netlify dev` serves the functions on your machine. Link the site first (`netlify link`) so it uses your environment variables.
