const API_HOST = "api-outage-zakarpat-energy.inneti.net";
const API_URL = `https://${API_HOST}/api/options?option_key%5B%5D=pw_gpv_image_today&option_key%5B%5D=pw_gpv_image_tomorrow`;
const OWNER = "ArtyomShegeda";
const REPOSITORY = "zakarpatoblenergo-outage-data";
const BRANCH = "main";
const PAGES_MANIFEST_URL = "https://artyomshegeda.github.io/zakarpatoblenergo-outage-data/schedule.json";
const RAW_MANIFEST_URL = `https://raw.githubusercontent.com/${OWNER}/${REPOSITORY}/${BRANCH}/docs/schedule.json`;
const USER_AGENT = "ZakarpatoblenergoOutageSchedulePublisher/2.0";
const MAX_API_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const EXPECTED_WIDTH_MIN = 1000;
const EXPECTED_WIDTH_MAX = 3000;
const EXPECTED_HEIGHT_MIN = 260;
const EXPECTED_HEIGHT_MAX = 1000;
const MAX_PIXELS = 4_000_000;

export default {
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runPublisher(env));
  },

  async fetch() {
    return new Response("Schedule publisher is running.", {
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
};

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function getKyivDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Kyiv",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const date = new Date(Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day) + offsetDays,
  ));
  return date.toISOString().slice(0, 10);
}

async function fetchWithRetry(url, options = {}, attempts = 3) {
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
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > maxBytes) {
    throw new Error(`${label} has an invalid size: ${bytes.length} bytes`);
  }
  return bytes;
}

function validatePng(bytes, label) {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || !signature.every((value, index) => bytes[index] === value)) {
    throw new Error(`${label} is not a valid PNG file`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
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

async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

async function fetchOptions() {
  const response = await fetchWithRetry(API_URL, {
    headers: {
      Accept: "application/ld+json, application/json",
      "User-Agent": USER_AGENT,
    },
    redirect: "follow",
  });
  const bytes = await readLimited(response, MAX_API_BYTES, "Options API response");
  let root;
  try {
    root = JSON.parse(new TextDecoder().decode(bytes));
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
  // An empty today's image path is the source's normal "no planned outages" state.
  // Keep polling on the next Cron run: a chart may still be published later today.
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
    redirect: "follow",
  });
  const bytes = await readLimited(response, MAX_IMAGE_BYTES, label);
  const dimensions = validatePng(bytes, label);
  return {
    bytes,
    sha256: await sha256(bytes),
    width: dimensions.width,
    height: dimensions.height,
    optionChangedAt: option.changedAt,
  };
}

async function readJsonUrl(url, label) {
  const response = await fetch(url, {
    headers: { Accept: "application/json", "Cache-Control": "no-cache", "User-Agent": USER_AGENT },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Unable to read ${label}: HTTP ${response.status}`);
  const bytes = await readLimited(response, MAX_API_BYTES, label);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(`${label} contains invalid JSON`);
  }
}

function toBase64(bytes) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function githubRequest(env, path, options = {}) {
  if (!env.GH_TOKEN) throw new Error("Missing Cloudflare secret GH_TOKEN");
  const response = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GH_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": USER_AGENT,
      ...(options.headers ?? {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const method = (options.method ?? "GET").toUpperCase();
    const detail = body?.message ?? text.slice(0, 500) ?? "unknown error";
    const extra = body?.errors ? `; errors=${JSON.stringify(body.errors)}` : "";
    const documentation = body?.documentation_url ? `; docs=${body.documentation_url}` : "";
    throw new Error(`GitHub API ${method} ${path} failed with HTTP ${response.status}: ${detail}${extra}${documentation}`);
  }
  return body;
}

async function createBlob(env, content, encoding) {
  const result = await githubRequest(
    env,
    `/repos/${OWNER}/${REPOSITORY}/git/blobs`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content, encoding }),
    },
  );
  return result.sha;
}

async function publishGitCommit(env, files, removeToday, removeTomorrow) {
  const ref = await githubRequest(
    env,
    `/repos/${OWNER}/${REPOSITORY}/git/ref/heads/${BRANCH}`,
  );
  const parentSha = ref.object.sha;
  const parent = await githubRequest(
    env,
    `/repos/${OWNER}/${REPOSITORY}/git/commits/${parentSha}`,
  );

  // GitHub returns GitRPC::BadObjectState (422) when a deletion targets
  // a path that is not present in the base tree. Check the current tree first:
  // no_outages can be reported repeatedly while the corresponding PNG is
  // already absent from the repository.
  const currentTree = await githubRequest(
    env,
    `/repos/${OWNER}/${REPOSITORY}/git/trees/${parent.tree.sha}?recursive=1`,
  );
  if (currentTree.truncated) {
    throw new Error("Current Git tree is truncated; refusing to publish an incomplete deletion set");
  }
  const existingPaths = new Set(
    (currentTree.tree ?? [])
      .filter((entry) => entry.type === "blob")
      .map((entry) => entry.path),
  );

  const entries = [];
  for (const file of files) {
    const blobSha = await createBlob(env, file.content, file.encoding);
    entries.push({
      path: `docs/${file.name}`,
      mode: "100644",
      type: "blob",
      sha: blobSha,
    });
  }
  if (removeToday && existingPaths.has("docs/today.png")) {
    entries.push({
      path: "docs/today.png",
      mode: "100644",
      type: "blob",
      sha: null,
    });
  } else if (removeToday) {
    log("Skipping deletion of docs/today.png: file is already absent from the current Git tree");
  }
  if (removeTomorrow && existingPaths.has("docs/tomorrow.png")) {
    entries.push({
      path: "docs/tomorrow.png",
      mode: "100644",
      type: "blob",
      sha: null,
    });
  } else if (removeTomorrow) {
    log("Skipping deletion of docs/tomorrow.png: file is already absent from the current Git tree");
  }

  const tree = await githubRequest(
    env,
    `/repos/${OWNER}/${REPOSITORY}/git/trees`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ base_tree: parent.tree.sha, tree: entries }),
    },
  );
  const commit = await githubRequest(
    env,
    `/repos/${OWNER}/${REPOSITORY}/git/commits`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: `Publish outage schedule data ${new Date().toISOString()}`,
        tree: tree.sha,
        parents: [parentSha],
      }),
    },
  );

  // force=false makes concurrent commits based on the same parent fail as non-fast-forward.
  // Never retry this update blindly: the next Cron run will re-read the branch and source.
  await githubRequest(
    env,
    `/repos/${OWNER}/${REPOSITORY}/git/refs/heads/${BRANCH}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sha: commit.sha, force: false }),
    },
  );
  return commit.sha;
}

async function runPublisher(env) {
  try {
    log("Fetching current schedule image options");
    const options = await fetchOptions();
    const [todayImage, tomorrowImage] = await Promise.all([
      downloadImage(options.pw_gpv_image_today, "Today's schedule image"),
      downloadImage(options.pw_gpv_image_tomorrow, "Tomorrow's schedule image"),
    ]);

    const branchManifest = await readJsonUrl(RAW_MANIFEST_URL, "current GitHub manifest");
    const previous = branchManifest ?? await readJsonUrl(
      PAGES_MANIFEST_URL,
      "previous Pages manifest",
    );

    const todayDate = getKyivDate(0);
    const tomorrowDate = getKyivDate(1);
    const now = new Date().toISOString();
    const todayStatus = todayImage ? "published" : "no_outages";
    const tomorrowStatus = tomorrowImage ? "published" : "no_outages";
    const previousTodayStatus = previous?.today?.status
      ?? (previous?.today?.sha256 ? "published" : null);
    const previousTomorrowStatus = previous?.tomorrow?.status
      ?? (previous?.tomorrow?.sha256 ? "published" : null);
    const todayStatusChangedAt =
      previousTodayStatus === todayStatus && previous?.today?.expectedDate === todayDate
        ? previous?.today?.statusChangedAt ?? previous?.publishedAt ?? now
        : now;
    const tomorrowStatusChangedAt =
      previousTomorrowStatus === tomorrowStatus && previous?.tomorrow?.expectedDate === tomorrowDate
        ? previous?.tomorrow?.statusChangedAt ?? previous?.publishedAt ?? now
        : now;
    const todayChanged =
      previousTodayStatus !== todayStatus ||
      (previous?.today?.sha256 ?? null) !== (todayImage?.sha256 ?? null) ||
      previous?.today?.expectedDate !== todayDate;
    const tomorrowChanged =
      previousTomorrowStatus !== tomorrowStatus ||
      (previous?.tomorrow?.sha256 ?? null) !== (tomorrowImage?.sha256 ?? null) ||
      previous?.tomorrow?.expectedDate !== tomorrowDate;

    // Force the initial branch publication even when Pages already has identical files.
    if (
      branchManifest &&
      !todayChanged &&
      !tomorrowChanged &&
      branchManifest.schemaVersion === 1
    ) {
      log(`No schedule changes detected; today status=${todayStatus}; skipping GitHub publication`);
      return;
    }

    const dataVersion = Number.isSafeInteger(previous?.dataVersion)
      ? previous.dataVersion + 1
      : 1;
    const manifest = {
      schemaVersion: 1,
      dataVersion,
      publishedAt: now,
      timezone: "Europe/Kyiv",
      source: "Zakarpattiaoblenergo / Inneti public options API",
      today: todayImage
        ? {
            status: "published",
            expectedDate: todayDate,
            sha256: todayImage.sha256,
            width: todayImage.width,
            height: todayImage.height,
            optionChangedAt: todayImage.optionChangedAt,
            file: "today.png",
          }
        : {
            status: "no_outages",
            expectedDate: todayDate,
            statusChangedAt: todayStatusChangedAt,
            optionChangedAt: options.pw_gpv_image_today.changedAt,
            file: null,
          },
      tomorrow: tomorrowImage
        ? {
            status: "published",
            expectedDate: tomorrowDate,
            sha256: tomorrowImage.sha256,
            width: tomorrowImage.width,
            height: tomorrowImage.height,
            optionChangedAt: tomorrowImage.optionChangedAt,
            file: "tomorrow.png",
          }
        : {
            status: "no_outages",
            expectedDate: tomorrowDate,
            statusChangedAt: tomorrowStatusChangedAt,
            optionChangedAt: options.pw_gpv_image_tomorrow?.changedAt ?? null,
            file: null,
          },
    };

    const files = [
      ...(todayImage
        ? [{ name: "today.png", content: toBase64(todayImage.bytes), encoding: "base64" }]
        : []),
      ...(tomorrowImage
        ? [{ name: "tomorrow.png", content: toBase64(tomorrowImage.bytes), encoding: "base64" }]
        : []),
      { name: "schedule.json", content: JSON.stringify(manifest, null, 2) + "\n", encoding: "utf-8" },
    ];
    const commitSha = await publishGitCommit(env, files, !todayImage, !tomorrowImage);
    log(
      `Published data version ${dataVersion} in commit ${commitSha}; today status=${todayStatus}; today SHA-256=${todayImage?.sha256 ?? "none"}; tomorrow=${tomorrowImage ? tomorrowImage.sha256 : "not published"}`,
    );
  } catch (error) {
    console.error(`Schedule publication failed: ${error.stack ?? error.message}`);
    throw error;
  }
}
