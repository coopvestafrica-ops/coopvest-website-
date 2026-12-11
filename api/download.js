/**
 * APK download handler - GET /api/download
 *
 * Sends the visitor to the current Android build. The site links to this path
 * rather than to a release URL directly, because the asset name is not stable:
 * the build workflow uploads it as "Coopvest-Africa.apk", but a release created
 * from a tag push carries the raw "app-release.apk". Linking the literal name
 * meant the button silently 404'd when the two disagreed.
 *
 * Resolving the newest .apk asset at request time means the button keeps working
 * whichever name the workflow produces, and the release can be republished
 * without touching the site.
 *
 * The release lives in a private repository, so the browser cannot fetch the
 * asset URL directly: an anonymous GET of a private release asset is a 404, not
 * a redirect. Resolving here and handing the visitor the signed URL does work,
 * because GitHub's asset endpoint answers an authenticated caller with a 302 to
 * a time-limited URL on release-assets.githubusercontent.com, and that URL is
 * readable without credentials. The token therefore stays on the server, the
 * browser fetches the ~90 MB file straight from GitHub, and nothing large is
 * proxied through this function.
 *
 * Environment variables:
 *   APK_REPO         owner/repo holding the release (default
 *                    coopvestafrica-ops/Latest-Coopvest, the repo the APK
 *                    workflow builds from on main)
 *   APK_GITHUB_TOKEN token able to read that repo's releases. Required while the
 *                    repo is private: without it the API answers 404.
 *   GITHUB_TOKEN     accepted as a fallback name for the same token
 */
const REPO = process.env.APK_REPO || "coopvestafrica-ops/Latest-Coopvest";
const TOKEN = process.env.APK_GITHUB_TOKEN || process.env.GITHUB_TOKEN || "";
const FALLBACK_PATH = "/download/?apk=unavailable";

// GitHub rate limits per IP and serverless egress is shared. Only the asset id
// is cached: the signed URL it resolves to expires within minutes, so caching
// that would hand later visitors a dead link.
const CACHE_MS = 5 * 60 * 1000;
let cache = { asset: null, at: 0 };

function apiHeaders(extra = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "coopvest-website",
    ...extra,
  };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  return headers;
}

async function resolveApkAsset() {
  if (cache.asset && Date.now() - cache.at < CACHE_MS) return cache.asset;

  const response = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=10`, {
    headers: apiHeaders(),
  });
  if (!response.ok) {
    throw new Error(`GitHub API ${response.status}`);
  }

  const releases = await response.json();
  for (const release of releases) {
    if (release.draft) continue;
    const apk = (release.assets || []).find((a) => a.name.toLowerCase().endsWith(".apk"));
    if (apk) {
      cache = { asset: apk, at: Date.now() };
      return apk;
    }
  }
  throw new Error("no APK asset found in any release");
}

/** Ask GitHub for the signed, time-limited URL behind an asset. */
async function signedAssetUrl(assetId) {
  const response = await fetch(
    `https://api.github.com/repos/${REPO}/releases/assets/${assetId}`,
    {
      headers: apiHeaders({ Accept: "application/octet-stream" }),
      redirect: "manual",
    }
  );
  const location = response.headers.get("location");
  if (!location) {
    throw new Error(`asset ${assetId} did not redirect (${response.status})`);
  }
  return location;
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  try {
    const asset = await resolveApkAsset();
    const url = await signedAssetUrl(asset.id);
    // 302 rather than 307: the target is signed and short-lived, so the browser
    // must come back through this handler for the next download rather than
    // cache a URL that will have expired.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Location", url);
    return res.status(302).end();
  } catch (error) {
    console.error("apk resolve failed:", error.message);
    // Falling back to the releases page stopped working once the release moved
    // to a private repository: that page 404s for a signed-out visitor, so the
    // button led to "Not Found". Our own download page is public and explains
    // what to do, so send them there instead.
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Location", FALLBACK_PATH);
    return res.status(302).end();
  }
}