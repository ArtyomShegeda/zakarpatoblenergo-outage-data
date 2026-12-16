import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = join(ROOT, "public");
const API_HOST = "api-outage-zakarpat-energy.inneti.net";
const PAGES_MANIFEST_URL = "https://artyomshegeda.github.io/zakarpatoblenergo-outage-data/schedule.json";
const API_URL = `https://${API_HOST}/api/options?option_key%5B%5D=pw_gpv_image_today&option_key%5B%5D=pw_gpv_image_tomorrow`;
const USER_AGENT =
  "ZakarpatoblenergoOutageSchedulePublisher/1.0 (+https://github.com/ArtyomShegeda/zakarpatoblenergo-outage-data)";
const MAX_API_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const EXPECTED_WIDTH_MIN = 1000;
const EXPECTED_WIDTH_MAX = 3000;
const EXPECTED_HEIGHT_MIN = 260;
const EXPECTED_HEIGHT_MAX = 1000;
const MAX_PIXELS = 4_000_000;

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function getKyivDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Kyiv",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const calendarDate = new Date(Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day) + offsetDays,
  ));
  return calendarDate.toISOString().slice(0, 10);
}

async function fetchWithRetry(url, options, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(25_000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const delayMs = attempt * 2_000;
        log(`Request failed (attempt ${attempt}/${attempts}): ${error.message}; retrying in ${delayMs} ms`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError;
}

async function readLimited(response, maxBytes, label) {
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (declaredLength > maxBytes) {
    throw new Error(`${label} exceeds the ${maxBytes}-byte limit`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > maxBytes) {
    throw new Error(`${label} has an invalid size: ${bytes.length} bytes`);
  }
  return bytes;
}

function validatePng(bytes, label) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(signature)) {
    throw new Error(`${label} is not a valid PNG file`);
  }

  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (
    width < EXPECTED_WIDTH_MIN ||
    width > EXPECTED_WIDTH_MAX ||
    height < EXPECTED_HEIGHT_MIN ||
    height > EXPECTED_HEIGHT_MAX ||
    width * height > MAX_PIXELS
  ) {
    throw new Error(`${label} has unexpected dimensions: ${width}x${height}`);
  }
  return { width, height };
}

async function fetchOptions() {
  const response = await fetchWithRetry(API_URL, {
    headers: {
      Accept: "application/ld+json, application/json",
      "User-Agent": USER_AGENT,
    },
    redirect: "error",
  });
  const bytes = await readLimited(response, MAX_API_BYTES, "Options API response");

  let root;
  try {
    root = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Options API returned invalid JSON");
  }

  const members = root["hydra:member"] ?? root.items;
  if (!Array.isArray(members) || members.length > 100) {
    throw new Error("Options API response does not contain a valid options list");
  }

  const result = {};
  for (const item of members) {
    if (!item || typeof item !== "object") continue;
    if (
      item.option_key === "pw_gpv_image_today" ||
      item.option_key === "pw_gpv_image_tomorrow"
    ) {
      result[item.option_key] = {
        path: typeof item.value === "string" && item.value.trim() ? item.value.trim() : null,
        changedAt: typeof item.date === "string" && item.date.trim() ? item.date.trim() : null,
      };
    }
  }

  if (!Object.hasOwn(result, "pw_gpv_image_today")) {
    throw new Error("Today's schedule option is missing from the API response");
  }
  if (!result["pw_gpv_image_today"].path) {
    throw new Error("Today's schedule image has not been published by the source");
  }
  return result;
}

function resolveImageUrl(path) {
  if (
    typeof path !== "string" ||
    !path.startsWith("/media/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#")
  ) {
    throw new Error("Source returned an unexpected schedule image path");
  }
  const url = new URL(path, `https://${API_HOST}`);
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== API_HOST) {
    throw new Error("Source returned a schedule image URL outside the approved host");
  }
  return url;
}

async function downloadImage(option, label) {
  if (!option?.path) return null;
  const url = resolveImageUrl(option.path);
  const response = await fetchWithRetry(url, {
    headers: {
      Accept: "image/png",
      "User-Agent": USER_AGENT,
    },
    redirect: "error",
  });
  const bytes = await readLimited(response, MAX_IMAGE_BYTES, label);
  const dimensions = validatePng(bytes, label);
  return {
    bytes,
    sha256: sha256(bytes),
    width: dimensions.width,
    height: dimensions.height,
    sourceUrl: url.toString(),
    optionChangedAt: option.changedAt,
  };
}

async function readPreviousManifest() {
  const response = await fetch(PAGES_MANIFEST_URL, {
    headers: { Accept: "application/json", "Cache-Control": "no-cache", "User-Agent": USER_AGENT },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });

  // A 404 is expected before the first successful Pages deployment.
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Unable to read the previous Pages manifest: HTTP ${response.status}`);
  }

  const bytes = await readLimited(response, MAX_API_BYTES, "Previous Pages manifest");
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Previously published Pages manifest contains invalid JSON");
  }
}

async function writeAtomic(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp`;
  await writeFile(temporaryPath, bytes);
  await rename(temporaryPath, path);
}

async function main() {
  log("Fetching current schedule image options");
  const options = await fetchOptions();

  const [todayImage, tomorrowImage] = await Promise.all([
    downloadImage(options.pw_gpv_image_today, "Today's schedule image"),
    downloadImage(options.pw_gpv_image_tomorrow, "Tomorrow's schedule image"),
  ]);

  if (!todayImage) {
    throw new Error("Today's schedule image is unavailable; keeping the previous publication");
  }

  const previous = await readPreviousManifest();
  const todayDate = getKyivDate(0);
  const tomorrowDate = getKyivDate(1);

  const todayChanged =
    previous?.today?.sha256 !== todayImage.sha256 ||
    previous?.today?.expectedDate !== todayDate;
  const tomorrowChanged =
    (previous?.tomorrow?.sha256 ?? null) !== (tomorrowImage?.sha256 ?? null) ||
    (previous?.tomorrow?.expectedDate ?? null) !== (tomorrowImage ? tomorrowDate : null);

  if (!todayChanged && !tomorrowChanged && previous?.schemaVersion === 1) {
    log("No chart changes detected; skipping Pages deployment");
    if (process.env.GITHUB_OUTPUT) {
      const { appendFile } = await import("node:fs/promises");
      await appendFile(process.env.GITHUB_OUTPUT, "changed=false\n");
    }
    return;
  }

  const dataVersion = Number.isSafeInteger(previous?.dataVersion)
    ? previous.dataVersion + 1
    : 1;
  const publishedAt = new Date().toISOString();

  await writeAtomic(join(PUBLIC_DIR, "today.png"), todayImage.bytes);
  if (tomorrowImage) {
    await writeAtomic(join(PUBLIC_DIR, "tomorrow.png"), tomorrowImage.bytes);
  } else {
    await rm(join(PUBLIC_DIR, "tomorrow.png"), { force: true });
  }

  const manifest = {
    schemaVersion: 1,
    dataVersion,
    publishedAt,
    timezone: "Europe/Kyiv",
    source: "Zakarpattiaoblenergo / Inneti public options API",
    today: {
      expectedDate: todayDate,
      sha256: todayImage.sha256,
      width: todayImage.width,
      height: todayImage.height,
      optionChangedAt: todayImage.optionChangedAt,
      file: "today.png",
    },
    tomorrow: tomorrowImage
      ? {
          expectedDate: tomorrowDate,
          sha256: tomorrowImage.sha256,
          width: tomorrowImage.width,
          height: tomorrowImage.height,
          optionChangedAt: tomorrowImage.optionChangedAt,
          file: "tomorrow.png",
        }
      : null,
  };

  await writeAtomic(
    join(PUBLIC_DIR, "schedule.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );

  if (process.env.GITHUB_OUTPUT) {
    const { appendFile } = await import("node:fs/promises");
    await appendFile(process.env.GITHUB_OUTPUT, "changed=true\n");
  }

  log(`Prepared data version ${dataVersion}; today SHA-256=${todayImage.sha256}; tomorrow=${tomorrowImage ? tomorrowImage.sha256 : "not published"}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
