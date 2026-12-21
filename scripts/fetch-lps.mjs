#!/usr/bin/env node
// Parses src/pages/taste.md, validates & fetches album artwork + 30s previews
// from iTunes Search API (US/JP) with Deezer fallback, and writes src/data/taste-lps.json.
//
// Usage:
//   node scripts/fetch-lps.mjs                 # sync new/invalid/error entries
//   node scripts/fetch-lps.mjs --incremental   # fast CI/build mode (never fails build on network error)
//   node scripts/fetch-lps.mjs --retry-misses  # also re-check entries with status="miss"
//   node scripts/fetch-lps.mjs --force         # re-fetch all non-skipped entries
//   node scripts/fetch-lps.mjs --audit         # print coverage & quality report without fetching

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTasteFile, makeEntryKey } from "./lib/taste-parser.mjs";
import { detectScript, scoreCandidate } from "./lib/lp-matcher.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const TASTE_PATH = path.join(ROOT, "src/pages/taste.md");
const OVERRIDES_PATH = path.join(ROOT, "src/data/taste-lps-overrides.json");
const OUT_PATH = path.join(ROOT, "src/data/taste-lps.json");
const CACHE_DIR = path.join(ROOT, ".lp-cache");
const CACHE_PATH = path.join(CACHE_DIR, "taste-lps-cache.json");

const sleep = ms => new Promise(r => setTimeout(r, ms));

function computeInputHash(entry, override) {
  return crypto
    .createHash("sha1")
    .update(JSON.stringify({ q: entry.query, o: override || null }))
    .digest("hex")
    .slice(0, 12);
}

class RateLimiter {
  constructor({ burstCount = 6, burstMs = 450, steadyMs = 3100 } = {}) {
    this.burstCount = burstCount;
    this.burstMs = burstMs;
    this.steadyMs = steadyMs;
    this.calls = 0;
    this.lastCall = 0;
  }

  async wait() {
    const spacing = this.calls < this.burstCount ? this.burstMs : this.steadyMs;
    const elapsed = Date.now() - this.lastCall;
    if (this.lastCall > 0 && elapsed < spacing) {
      await sleep(spacing - elapsed);
    }
    this.lastCall = Date.now();
    this.calls++;
  }

  slowDown() {
    this.burstCount = 0;
    this.steadyMs = Math.min(5000, Math.round(this.steadyMs * 1.25));
  }
}

const itunesLimiter = new RateLimiter({ burstCount: 6, burstMs: 450, steadyMs: 3100 });
const deezerLimiter = new RateLimiter({ burstCount: 15, burstMs: 300, steadyMs: 400 });

async function fetchJsonWithRetry(url, limiter, headers = {}) {
  const backoffs = [10000, 25000, 45000];
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    await limiter.wait();
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "jyterencekim.github.io/lp-wall (sync script)",
          ...headers,
        },
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 403 || res.status === 429 || res.status >= 500) {
        limiter.slowDown();
        if (attempt < backoffs.length) {
          const waitMs = backoffs[attempt];
          console.warn(`  [rate/server ${res.status}] waiting ${waitMs / 1000}s before retry...`);
          await sleep(waitMs);
          continue;
        }
        return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }
      const json = await res.json();
      return { ok: true, data: json };
    } catch (err) {
      if (attempt < backoffs.length) {
        await sleep(3000 * (attempt + 1));
        continue;
      }
      return { ok: false, status: 0, error: err?.message || "network error" };
    }
  }
  return { ok: false, status: 0, error: "exhausted retries" };
}

function normalizeItunesResult(r) {
  const artworkUrl = (r.artworkUrl100 || "").replace(/\d+x\d+bb/, "600x600bb");
  return {
    artworkUrl: artworkUrl || null,
    previewUrl: r.previewUrl || null,
    artistName: r.artistName || null,
    trackName: r.trackName || null,
    collectionName: r.collectionName || null,
    externalUrl: r.trackViewUrl || r.collectionViewUrl || null,
  };
}

function normalizeDeezerResult(r) {
  const artworkUrl = r.album?.cover_xl || r.album?.cover_big || r.album?.cover_medium || null;
  return {
    artworkUrl,
    // Deezer preview URLs are signed and short-lived; omit so static HTML never holds expired MP3 links.
    previewUrl: null,
    artistName: r.artist?.name || null,
    trackName: r.title || null,
    collectionName: r.album?.title || null,
    externalUrl: r.link || null,
  };
}

function pickBestCandidate(entry, rawCandidates, { trustedLookup = false } = {}) {
  let best = null;
  for (let i = 0; i < rawCandidates.length; i++) {
    const c = rawCandidates[i];
    const evalRes = scoreCandidate(entry, c, i, { fromFullQuery: true, trustedLookup });
    if (!evalRes.accepted) continue;
    if (!best || evalRes.score > best.evalRes.score) {
      best = { candidate: c, evalRes };
    }
  }
  return best;
}

async function queryItunesSearch(term, country, limit = 15) {
  const url = `https://itunes.apple.com/search?term=${encodeURIComponent(
    term
  )}&entity=song&country=${country}&limit=${limit}`;
  const res = await fetchJsonWithRetry(url, itunesLimiter);
  if (!res.ok) return { ok: false, error: res.error, results: [] };
  const results = (res.data?.results || []).map(normalizeItunesResult);
  return { ok: true, results };
}

async function queryItunesLookup(id, country = "US") {
  const url = `https://itunes.apple.com/lookup?id=${encodeURIComponent(
    id
  )}&country=${country}`;
  const res = await fetchJsonWithRetry(url, itunesLimiter);
  if (!res.ok) return { ok: false, error: res.error, results: [] };
  const results = (res.data?.results || [])
    .filter(r => r.artworkUrl100)
    .map(normalizeItunesResult);
  return { ok: true, results };
}

async function queryDeezerSearch(term, limit = 10) {
  const url = `https://api.deezer.com/search?q=${encodeURIComponent(term)}&limit=${limit}`;
  const res = await fetchJsonWithRetry(url, deezerLimiter);
  if (!res.ok) return { ok: false, error: res.error, results: [] };
  if (res.data?.error) {
    return { ok: false, error: res.data.error.message || "deezer error", results: [] };
  }
  const results = (res.data?.data || []).map(normalizeDeezerResult);
  return { ok: true, results };
}

async function resolveEntry(entry, override) {
  const now = new Date().toISOString();
  const inputHash = computeInputHash(entry, override);

  if (override?.skip) {
    return {
      key: entry.key,
      artist: entry.artist,
      song: entry.song,
      label: entry.label,
      note: entry.note,
      status: "skip",
      source: "override",
      artworkUrl: null,
      previewUrl: null,
      foundArtist: null,
      foundTrack: null,
      foundAlbum: null,
      externalUrl: null,
      matchScore: 0,
      inputHash,
      checkedAt: now,
    };
  }

  let hadNetworkError = false;

  // 1. Direct iTunes lookup override if specified
  if (override?.itunesId) {
    const lookupRes = await queryItunesLookup(override.itunesId, override.country || "US");
    if (!lookupRes.ok) hadNetworkError = true;
    const best = pickBestCandidate(entry, lookupRes.results, { trustedLookup: true });
    if (best) {
      return {
        key: entry.key,
        artist: entry.artist,
        song: entry.song,
        label: entry.label,
        note: entry.note,
        status: "ok",
        source: "override",
        artworkUrl: best.candidate.artworkUrl,
        previewUrl: best.candidate.previewUrl,
        foundArtist: best.candidate.artistName,
        foundTrack: best.candidate.trackName,
        foundAlbum: best.candidate.collectionName,
        externalUrl: best.candidate.externalUrl,
        matchScore: best.evalRes.score,
        inputHash,
        checkedAt: now,
      };
    }
  }

  // 2. Build search queries and storefronts
  const query = override?.query || entry.query;
  const script = detectScript(query);
  const storefronts = override?.country
    ? [override.country]
    : script.hasKana || (script.hasHan && !script.hasHangul)
      ? ["JP", "US"]
      : ["US", "JP"];
  const limit = override?.limit || 15;

  // For override queries that specify a different track/artist spelling, allow matching against override too
  const evalEntry = override?.query
    ? {
        ...entry,
        artistAliases: [...(entry.artistAliases || []), override.query.split(" ")[0]],
        querySong: override.query.split(" ").slice(1).join(" ") || entry.querySong,
      }
    : entry;

  for (const country of storefronts) {
    const res = await queryItunesSearch(query, country, limit);
    if (!res.ok) {
      hadNetworkError = true;
      continue;
    }
    const best = pickBestCandidate(evalEntry, res.results, {
      trustedLookup: Boolean(override?.trustFirst),
    });
    if (best) {
      return {
        key: entry.key,
        artist: entry.artist,
        song: entry.song,
        label: entry.label,
        note: entry.note,
        status: "ok",
        source: override?.query ? "override" : "itunes",
        artworkUrl: best.candidate.artworkUrl,
        previewUrl: best.candidate.previewUrl,
        foundArtist: best.candidate.artistName,
        foundTrack: best.candidate.trackName,
        foundAlbum: best.candidate.collectionName,
        externalUrl: best.candidate.externalUrl,
        matchScore: best.evalRes.score,
        inputHash,
        checkedAt: now,
      };
    }
    // If US search failed and there's an alternate alias (e.g. parenthetical English artist name), try it on US
    if (country === "US" && entry.artistAliases?.length > 1 && !override?.query) {
      const altArtist = entry.artistAliases.find(a => a !== entry.queryArtist && /[A-Za-z]/.test(a));
      if (altArtist) {
        const altQuery = entry.querySong ? `${altArtist} ${entry.querySong}` : altArtist;
        const altRes = await queryItunesSearch(altQuery, "US", 15);
        if (altRes.ok) {
          const altBest = pickBestCandidate(evalEntry, altRes.results);
          if (altBest) {
            return {
              key: entry.key,
              artist: entry.artist,
              song: entry.song,
              label: entry.label,
              note: entry.note,
              status: "ok",
              source: "itunes",
              artworkUrl: altBest.candidate.artworkUrl,
              previewUrl: altBest.candidate.previewUrl,
              foundArtist: altBest.candidate.artistName,
              foundTrack: altBest.candidate.trackName,
              foundAlbum: altBest.candidate.collectionName,
              externalUrl: altBest.candidate.externalUrl,
              matchScore: altBest.evalRes.score,
              inputHash,
              checkedAt: now,
            };
          }
        }
      }
    }
  }

  // 3. Deezer fallback (uses strict matcher; permanent album cover, null previewUrl)
  const dzQueries = [query];
  if (entry.artistAliases?.length > 1 && !override?.query) {
    const altArtist = entry.artistAliases.find(a => a !== entry.queryArtist && /[A-Za-z]/.test(a));
    if (altArtist) {
      dzQueries.push(entry.querySong ? `${altArtist} ${entry.querySong}` : altArtist);
    }
  }
  for (const dq of dzQueries) {
    const dzRes = await queryDeezerSearch(dq, 10);
    if (!dzRes.ok) {
      hadNetworkError = true;
      continue;
    }
    const dzBest = pickBestCandidate(evalEntry, dzRes.results);
    if (dzBest) {
      return {
        key: entry.key,
        artist: entry.artist,
        song: entry.song,
        label: entry.label,
        note: entry.note,
        status: "ok",
        source: "deezer",
        artworkUrl: dzBest.candidate.artworkUrl,
        previewUrl: null,
        foundArtist: dzBest.candidate.artistName,
        foundTrack: dzBest.candidate.trackName,
        foundAlbum: dzBest.candidate.collectionName,
        externalUrl: dzBest.candidate.externalUrl,
        matchScore: dzBest.evalRes.score,
        inputHash,
        checkedAt: now,
      };
    }
  }

  return {
    key: entry.key,
    artist: entry.artist,
    song: entry.song,
    label: entry.label,
    note: entry.note,
    status: hadNetworkError ? "error" : "miss",
    source: null,
    artworkUrl: null,
    previewUrl: null,
    foundArtist: null,
    foundTrack: null,
    foundAlbum: null,
    externalUrl: null,
    matchScore: 0,
    inputHash,
    checkedAt: now,
  };
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf-8"));
  } catch {
    return null;
  }
}

function buildCacheMap(entryByKey, overrides, ...sources) {
  const cache = new Map();
  for (const doc of sources) {
    if (!doc?.entries) continue;
    const isV2 = doc.version === 2;
    for (const raw of doc.entries) {
      const key = raw.key || makeEntryKey(raw.artist || "", raw.song || null);
      const parsed = entryByKey.get(key);
      if (!parsed) continue;

      if (isV2) {
        const prev = cache.get(key);
        if (!prev || (raw.checkedAt && (!prev.checkedAt || raw.checkedAt > prev.checkedAt))) {
          cache.set(key, raw);
        }
      } else {
        // Migrate v1: only keep non-fuzzy entries with artwork that pass strict v2 scoring!
        if (raw.fuzzy || !raw.artworkUrl) continue;
        const override = overrides[parsed.label] || overrides[parsed.key];
        if (override?.query || override?.skip || override?.itunesId) continue;
        const evalRes = scoreCandidate(parsed, {
          artworkUrl: raw.artworkUrl,
          previewUrl: raw.previewUrl || null,
          artistName: raw.foundArtist,
          trackName: raw.foundTrack,
          collectionName: raw.foundAlbum,
        });
        if (!evalRes.accepted) continue;

        cache.set(key, {
          key,
          artist: parsed.artist,
          song: parsed.song,
          label: parsed.label,
          note: parsed.note,
          status: "ok",
          source: "itunes",
          artworkUrl: raw.artworkUrl,
          previewUrl: raw.previewUrl || null,
          foundArtist: raw.foundArtist || null,
          foundTrack: raw.foundTrack || null,
          foundAlbum: raw.foundAlbum || null,
          externalUrl: raw.trackViewUrl || raw.externalUrl || null,
          matchScore: evalRes.score,
          inputHash: computeInputHash(parsed, override),
          checkedAt: doc.generatedAt || new Date().toISOString(),
        });
      }
    }
  }
  return cache;
}

function summarize(entries) {
  return {
    total: entries.length,
    ok: entries.filter(e => e.status === "ok").length,
    miss: entries.filter(e => e.status === "miss").length,
    skip: entries.filter(e => e.status === "skip").length,
    error: entries.filter(e => e.status === "error").length,
    withPreview: entries.filter(e => e.status === "ok" && Boolean(e.previewUrl)).length,
  };
}

async function writeOutputs(entries, { writeCache = false } = {}) {
  const out = {
    version: 2,
    generatedAt: new Date().toISOString(),
    stats: summarize(entries),
    entries,
  };
  await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
  await fs.writeFile(OUT_PATH, JSON.stringify(out, null, 2) + "\n");

  if (writeCache) {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await fs.writeFile(CACHE_PATH, JSON.stringify(out, null, 2) + "\n");
  }
  return out;
}

function printAudit(doc) {
  const entries = doc.entries || [];
  const stats = summarize(entries);
  const bySource = {};
  for (const e of entries) {
    const s = e.source || "none";
    bySource[s] = (bySource[s] || 0) + 1;
  }
  console.log("=== LP Metadata Audit ===");
  console.log("Generated:", doc.generatedAt);
  console.log("Stats:", stats);
  console.log("Sources:", bySource);

  const okSorted = entries
    .filter(e => e.status === "ok")
    .sort((a, b) => (a.matchScore ?? 1) - (b.matchScore ?? 1));
  console.log("\nLowest 20 accepted match scores:");
  for (const e of okSorted.slice(0, 20)) {
    console.log(
      `  [${(e.matchScore ?? 0).toFixed(2)} ${e.source}] "${e.label}" => ${e.foundArtist} — ${e.foundTrack} (${e.foundAlbum})`
    );
  }

  const misses = entries.filter(e => e.status === "miss" || e.status === "error");
  console.log(`\nMisses / Errors (${misses.length}):`);
  for (const e of misses) {
    console.log(`  [${e.status}] ${e.label}`);
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const isAudit = args.has("--audit");
  const isIncremental = args.has("--incremental");
  const retryMisses = args.has("--retry-misses");
  const force = args.has("--force");

  const entries = await parseTasteFile(TASTE_PATH);
  const overrides = (await readJsonSafe(OVERRIDES_PATH)) || {};
  const existingOut = await readJsonSafe(OUT_PATH);
  const existingCache = await readJsonSafe(CACHE_PATH);

  if (isAudit) {
    if (!existingOut) {
      console.error("No taste-lps.json found to audit.");
      process.exit(1);
    }
    printAudit(existingOut);
    return;
  }

  const entryByKey = new Map(entries.map(e => [e.key, e]));
  const cacheMap = buildCacheMap(entryByKey, overrides, existingOut, existingCache);

  const toFetch = [];
  for (const e of entries) {
    const override = overrides[e.label] || overrides[e.key] || null;
    const hash = computeInputHash(e, override);
    const cached = cacheMap.get(e.key);

    if (force && !override?.skip) {
      toFetch.push({ entry: e, override });
      continue;
    }
    if (!cached || cached.inputHash !== hash) {
      toFetch.push({ entry: e, override });
      continue;
    }
    if (cached.status === "error" || (retryMisses && cached.status === "miss")) {
      toFetch.push({ entry: e, override });
      continue;
    }
  }

  // Fast exit when nothing needs fetching
  const currentOrderMatches =
    existingOut?.version === 2 &&
    existingOut.entries?.length === entries.length &&
    existingOut.entries.every((e, idx) => e.key === entries[idx].key);

  if (toFetch.length === 0 && currentOrderMatches) {
    if (isIncremental || process.env.CI) {
      await fs.mkdir(CACHE_DIR, { recursive: true });
      await fs.writeFile(CACHE_PATH, JSON.stringify(existingOut, null, 2) + "\n");
    }
    console.log(`[lps] up to date (${existingOut.stats.ok}/${existingOut.stats.total} sleeves)`);
    return;
  }

  console.log(
    `[lps] parsed ${entries.length} tracks; cached=${cacheMap.size}, fetching=${toFetch.length}`
  );

  // Merge function to assemble full ordered array at any checkpoint
  const buildOrdered = () =>
    entries.map(e => {
      const c = cacheMap.get(e.key);
      if (c) {
        return {
          ...c,
          artist: e.artist,
          song: e.song,
          label: e.label,
          note: e.note,
        };
      }
      return {
        key: e.key,
        artist: e.artist,
        song: e.song,
        label: e.label,
        note: e.note,
        status: "miss",
        source: null,
        artworkUrl: null,
        previewUrl: null,
        foundArtist: null,
        foundTrack: null,
        foundAlbum: null,
        externalUrl: null,
        matchScore: 0,
        inputHash: computeInputHash(e, overrides[e.label] || overrides[e.key] || null),
        checkedAt: new Date().toISOString(),
      };
    });

  let interrupted = false;
  const onSigInt = async () => {
    if (interrupted) process.exit(1);
    interrupted = true;
    console.log("\n[lps] interrupted — saving checkpoint...");
    await writeOutputs(buildOrdered(), { writeCache: true });
    process.exit(0);
  };
  process.on("SIGINT", onSigInt);

  let done = 0;
  let newOk = 0;
  for (const { entry, override } of toFetch) {
    try {
      const resolved = await resolveEntry(entry, override);
      cacheMap.set(entry.key, resolved);
      if (resolved.status === "ok") newOk++;
    } catch (err) {
      console.warn(`[lps] error resolving "${entry.label}": ${err?.message || err}`);
      if (!isIncremental) throw err;
    }
    done++;
    if (done % 20 === 0 || done === toFetch.length) {
      console.log(`  [${done}/${toFetch.length}] resolved (ok=${newOk})`);
      await writeOutputs(buildOrdered(), { writeCache: isIncremental || Boolean(process.env.CI) });
    }
  }

  process.off("SIGINT", onSigInt);
  const finalDoc = await writeOutputs(buildOrdered(), {
    writeCache: true,
  });
  console.log(
    `[lps] wrote ${OUT_PATH} -> ok=${finalDoc.stats.ok}, miss=${finalDoc.stats.miss}, skip=${finalDoc.stats.skip}, error=${finalDoc.stats.error}, previews=${finalDoc.stats.withPreview}`
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
