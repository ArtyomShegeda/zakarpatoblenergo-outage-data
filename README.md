# Zakarpatoblenergo outage schedule data

This public repository publishes the latest schedule chart images and a JSON manifest for the Android app.

The source collector runs in GitHub Actions every five minutes. It reads the public Inneti options API, downloads the current PNG charts, validates their PNG signature and dimensions, calculates SHA-256 hashes, and deploys the static `public/` directory to GitHub Pages.

The Android app can consume the manifest and images over HTTPS. The app remains responsible for validating the chart date and parsing the 48 half-hour states. Its direct Inneti integration remains available as a fallback.

## Published files

- `/schedule.json` — manifest, schema version, data version, publication time, expected Kyiv dates, image hashes and source option timestamps.
- `/today.png` — today's source chart.
- `/tomorrow.png` — tomorrow's source chart when available.

## GitHub setup

1. In repository **Settings → Pages**, set **Build and deployment → Source** to **GitHub Actions**.
2. Ensure Actions are enabled for this repository.
3. Run **Update and publish schedule → Run workflow** once, or wait for the five-minute schedule.
4. After the first successful deployment, the Pages URL is `https://artyomshegeda.github.io/zakarpatoblenergo-outage-data/`.

The workflow uses the automatically provided `GITHUB_TOKEN`; no personal access token or secret is required.

## Update policy

- The collector checks the source every five minutes.
- It deploys only when a chart hash or expected schedule date changes.
- A failed or invalid fetch does not replace the last published data.
- The current chart images are distributed as-is. Date recognition and outage-grid interpretation remain client-side responsibilities.
