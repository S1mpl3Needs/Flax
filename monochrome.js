/**
 * Personal Monochrome FLAC Module for BitChord (QuickJS)
 * Zero-server static addon with failover, caching, and fast timeouts.
 */

const INSTANCES = ["[https://singapore-1.monochrome.tf](https://singapore-1.monochrome.tf)", "[https://frankfurt-1.monochrome.tf](https://frankfurt-1.monochrome.tf)", "[https://ohio-1.monochrome.tf](https://ohio-1.monochrome.tf)", "[https://api.monochrome.tf](https://api.monochrome.tf)", "[https://arran.monochrome.tf](https://arran.monochrome.tf)", "[https://triton.squid.wtf](https://triton.squid.wtf)"];

const REQUEST_TIMEOUT_MS = 5000;
const SEARCH_CACHE_TTL_MS = 2 * 60 * 1000;
const STREAM_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 60;

let preferredInstanceIndex = 0;

// Lightweight bounded TTL caches
const searchCache = new Map();
const streamCache = new Map();

function cacheGet(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(map, key, value, ttlMs) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function orderedInstances() {
  const list = [];
  for (let i = 0; i < INSTANCES.length; i++) {
    list.push({
      url: INSTANCES[(preferredInstanceIndex + i) % INSTANCES.length],
      index: (preferredInstanceIndex + i) % INSTANCES.length
    });
  }
  return list;
}

async function fetchJsonWithFailover(pathAndQuery) {
  let lastError = null;

  for (const { url: base, index } of orderedInstances()) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;

    try {
      const res = await fetch(`${base}${pathAndQuery}`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller ? controller.signal : undefined
      });

      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} from ${base}`);
        continue;
      }

      const json = await res.json();
      preferredInstanceIndex = index; // Stick to the healthy mirror
      return json;
    } catch (err) {
      lastError = err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  throw lastError || new Error("All Monochrome instances failed");
}

function extractItems(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.data?.items)) return payload.data.items;
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.tracks)) return payload.tracks;
  return [];
}

function normalizeTrack(item) {
  const artistName =
    Array.isArray(item.artists) && item.artists.length > 0
      ? item.artists.map((a) => a.name).filter(Boolean).join(", ")
      : item.artist?.name || item.artist || "Unknown Artist";

  const coverId = item.album?.cover;
  const artwork = coverId
    ? `https://resources.tidal.com/images/${String(coverId).replace(/-/g, "/")}/640x640.jpg`
    : item.artwork || "";

  const quality = item.audioQuality || "LOSSLESS";

  return {
    id: String(item.id),
    title: item.title || "Unknown Title",
    artist: artistName,
    album: item.album?.title || item.album || "",
    duration: Number(item.duration || 0),
    artwork,
    isrc: item.isrc || undefined,
    quality: quality.includes("HI_RES") ? "hi-res" : "lossless",
    codec: "flac",
    container: "flac"
  };
}

function decodeBase64(str) {
  if (typeof atob === "function") return atob(str);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
  let out = "";
  let i = 0;
  const clean = str.replace(/[^A-Za-z0-9+/=]/g, "");
  while (i < clean.length) {
    const e1 = chars.indexOf(clean[i++]);
    const e2 = chars.indexOf(clean[i++]);
    const e3 = chars.indexOf(clean[i++]);
    const e4 = chars.indexOf(clean[i++]);
    out += String.fromCharCode((e1 << 2) | (e2 >> 4));
    if (e3 !== 64) out += String.fromCharCode(((e2 & 15) << 4) | (e3 >> 2));
    if (e4 !== 64) out += String.fromCharCode(((e3 & 3) << 6) | e4);
  }
  return out;
}

function extractStreamUrl(payload) {
  const data = payload?.data || payload;
  if (!data) return null;

  if (typeof data.url === "string" && data.url.startsWith("http")) {
    return { url: data.url, quality: data.audioQuality || "LOSSLESS" };
  }
  if (typeof data.streamUrl === "string" && data.streamUrl.startsWith("http")) {
    return { url: data.streamUrl, quality: data.audioQuality || "LOSSLESS" };
  }

  // Handle base64-encoded JSON manifests returned by HiFi/Monochrome mirrors
  if (typeof data.manifest === "string") {
    try {
      const decoded = JSON.parse(decodeBase64(data.manifest));
      const directUrl = Array.isArray(decoded.urls) ? decoded.urls[0] : decoded.url;
      if (directUrl) {
        return {
          url: directUrl,
          quality: data.audioQuality || "LOSSLESS",
          bitDepth: data.bitDepth || (data.audioQuality === "HI_RES_LOSSLESS" ? 24 : 16),
          sampleRate: data.sampleRate || (data.audioQuality === "HI_RES_LOSSLESS" ? 96000 : 44100)
        };
      }
    } catch (_) {
      // Ignore malformed manifest and fall through
    }
  }

  return null;
}

async function search(query, limit = 15) {
  const cleanQuery = String(query || "").trim();
  if (!cleanQuery) return { tracks: [] };

  const cacheKey = `s:${cleanQuery.toLowerCase()}:${limit}`;
  const cached = cacheGet(searchCache, cacheKey);
  if (cached) return cached;

  const payload = await fetchJsonWithFailover(
    `/search/?s=${encodeURIComponent(cleanQuery)}&limit=${encodeURIComponent(limit)}`
  );
  const tracks = extractItems(payload).slice(0, limit).map(normalizeTrack);
  const result = { tracks };
  cacheSet(searchCache, cacheKey, result, SEARCH_CACHE_TTL_MS);
  return result;
}

async function searchByIsrc(isrc) {
  const cleanIsrc = String(isrc || "").trim();
  if (!cleanIsrc) return null;

  const cacheKey = `i:${cleanIsrc.toUpperCase()}`;
  const cached = cacheGet(searchCache, cacheKey);
  if (cached) return cached;

  const payload = await fetchJsonWithFailover(`/search/?i=${encodeURIComponent(cleanIsrc)}`);
  const items = extractItems(payload);
  const track = items.length > 0 ? normalizeTrack(items[0]) : null;
  if (track) cacheSet(searchCache, cacheKey, track, SEARCH_CACHE_TTL_MS);
  return track;
}

async function getStreamUrl(trackId, preferredQuality = "HI_RES_LOSSLESS") {
  const id = String(trackId || "").trim();
  if (!id) throw new Error("Missing track ID");

  const qualities =
    preferredQuality === "LOSSLESS"
      ? ["LOSSLESS", "HIGH"]
      : ["HI_RES_LOSSLESS", "LOSSLESS", "HIGH"];

  const cacheKey = `st:${id}:${qualities[0]}`;
  const cached = cacheGet(streamCache, cacheKey);
  if (cached) return cached;

  for (const quality of qualities) {
    try {
      const payload = await fetchJsonWithFailover(
        `/track/?id=${encodeURIComponent(id)}&quality=${encodeURIComponent(quality)}`
      );
      const resolved = extractStreamUrl(payload);
      if (resolved && resolved.url) {
        const result = {
          streamUrl: resolved.url,
          codec: quality === "HIGH" ? "aac" : "flac",
          container: quality === "HIGH" ? "mp4" : "flac",
          quality: quality === "HI_RES_LOSSLESS" ? "hi-res" : quality === "LOSSLESS" ? "lossless" : "high",
          bitDepth: resolved.bitDepth || (quality === "HI_RES_LOSSLESS" ? 24 : 16),
          sampleRate: resolved.sampleRate || (quality === "HI_RES_LOSSLESS" ? 96000 : 44100)
        };
        cacheSet(streamCache, cacheKey, result, STREAM_CACHE_TTL_MS);
        return result;
      }
    } catch (_) {
      // Try next lower quality tier
    }
  }

  throw new Error(`No playable stream found for track ${id}`);
}

// Export for BitChord QuickJS bridge
const exportsObj = { search, searchByIsrc, getStreamUrl };
if (typeof module !== "undefined" && module.exports) {
  module.exports = exportsObj;
}
if (typeof globalThis !== "undefined") {
  globalThis.MonochromeAddon = exportsObj;
}
