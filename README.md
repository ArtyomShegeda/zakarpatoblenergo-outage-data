# Zakarpatoblenergo outage schedule data

This public repository publishes the latest schedule chart images and a JSON manifest for the Android app.

The schedule collector runs as a Cloudflare Worker Cron Trigger every five minutes. It reads the public Inneti options API, downloads the current PNG charts, validates their PNG signature and dimensions, calculates SHA-256 hashes, and publishes changed data to this repository through one atomic Git commit. GitHub Pages serves the `docs/` directory from the `main` branch.

The Android app can consume the manifest and images over HTTPS. The app remains responsible for validating the chart date and parsing the 48 half-hour states. Its direct Inneti integration remains available as a fallback.

## Published files

- `/schedule.json` — manifest, schema version, data version, publication time, expected Kyiv dates, per-day status, image hashes and source option timestamps.
- `/today.png` — today's source chart, only while Inneti has published one.
- `/tomorrow.png` — tomorrow's source chart, only while Inneti has published one.

The public URLs remain:

- https://artyomshegeda.github.io/zakarpatoblenergo-outage-data/schedule.json
- https://artyomshegeda.github.io/zakarpatoblenergo-outage-data/today.png
- https://artyomshegeda.github.io/zakarpatoblenergo-outage-data/tomorrow.png

## Deployment

### GitHub Pages

In repository **Settings → Pages → Build and deployment**:

1. Set **Source** to **Deploy from a branch**.
2. Select branch `main`.
3. Select folder `/docs`.
4. Save.

The Worker writes `docs/schedule.json` and whichever chart images are currently published in one Git commit. When Inneti leaves today's image option empty, the Worker publishes `today.status = "no_outages"` and removes `docs/today.png` from the current Pages tree. This is a normal source state, not a fetch failure; the Worker keeps checking every five minutes, so a chart published later that day is picked up. The deletion is a normal Git commit: the previous image remains recoverable from repository history. The same rule applies to an unavailable tomorrow image.

### Cloudflare Worker

The Worker source is `worker/index.js`; its Wrangler configuration is `wrangler.toml`.

1. Create or open the Worker named `zakarpatoblenergo-outage-publisher`.
2. Deploy the contents of `worker/index.js`.
3. Add a Worker secret named `GH_TOKEN`. It must be a fine-grained GitHub token restricted to this repository with **Contents: Read and write** and **Metadata: Read-only**.
4. Add the Cron Trigger `*/5 * * * *` (every five minutes).
5. Save and deploy, then inspect the Worker logs after the first scheduled run.

Never put the token in source code, ordinary variables, or this repository. The token is used only to create Git objects and advance the `main` branch.

The Worker uses the Git Data API to create image blobs, a manifest blob, one tree and one commit. It advances `main` with a non-force update; if another invocation has already advanced the branch, the stale update is rejected instead of overwriting the newer commit. The next Cron run retries from the latest branch state.

### GitHub Actions

GitHub Actions is retained only for JavaScript syntax validation. It no longer performs schedule collection or Pages deployment. The previous five-minute Actions schedule has been removed to avoid competing publishers.

## Update policy

- The Worker checks the source every five minutes.
- It publishes only when an image hash, expected Kyiv date or per-day status changes, and always performs the initial migration into `docs/`.
- An explicitly empty image path means `no_outages` for that day: the image is removed from the current Pages tree, while its previous versions remain in Git history. The Worker continues polling, so a chart published later is picked up.
- A failed or invalid API request does not replace the last published data.
- Today's and tomorrow's charts are independently optional; consumers must inspect each day's `status` before loading its image.
- The current chart images are distributed as-is. Date recognition and outage-grid interpretation remain client-side responsibilities.
