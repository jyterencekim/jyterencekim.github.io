import fs from "node:fs/promises";

// Single-song titles that contain commas and must not be split on ",".
const COMMA_PROTECTED_TITLES = [
  "92년 장마, 종로에서",
  "Good Luck, Babe!",
  "Fuck you, jag älskar dig",
  "Goodbye, Goodbye",
  "Everytime I Feel Your Heart -君と生きたい-",
];

const JUNK_TOKEN_RE = /^etc\.?(\s*\([^)]*\))?$/i;
const PROSE_CHILD_RE = /^(almost all\b|most of\b|etc\.?$)/i;

const NOISE_PARENS_RE =
  /\s*\((?:video|official music video|music video|mv|cover|duet ver\.?|live(?:\s+at\b[^)]*)?|ft\.?[^)]*|feat\.?[^)]*|remastered[^)]*|\d{4}|제\d+회[^)]*|그랜드체이스|이예린|kinderen voor kinderen|super eurobeat)\)\s*/gi;

export function normalizeSpaces(str) {
  return str.replace(/[\u00a0\u3000]/g, " ").replace(/\s+/g, " ").trim();
}

export function stripAllParens(str) {
  return normalizeSpaces(str.replace(/\s*\([^)]*\)\s*/g, " "));
}

export function cleanSongForQuery(song) {
  if (!song) return null;
  let cleaned = normalizeSpaces(song).replace(NOISE_PARENS_RE, " ");
  // Remove trailing "feat. ..." without parens (e.g., "2 phút hơn feat. Wack")
  cleaned = cleaned.replace(/\s+(?:feat\.|ft\.)\s+.+$/i, "");
  // Remove trailing "(feat...)" variant with brackets
  cleaned = cleaned.replace(/\s*\[[^\]]*\]\s*/g, " ");
  cleaned = normalizeSpaces(cleaned);
  return cleaned || stripAllParens(song);
}

/**
 * Extract primary artist query string and helpful search/match aliases
 * from parentheticals or dual-script artist names.
 */
export function extractArtistInfo(artistRaw) {
  const artist = normalizeSpaces(artistRaw);
  const aliases = new Set([artist]);

  // Special "<드라마/CM>" wrappers
  const dramaMatch = artist.match(/<([^>]+)>\s*(OST)?/i);
  if (dramaMatch) {
    aliases.add(normalizeSpaces(`${dramaMatch[1]} ${dramaMatch[2] || ""}`));
  }

  // Extract parenthetical aliases like "渡辺美里 (Misato Watanabe)" or "슈가도넛(SUGAR DONUT)"
  const parenMatches = [...artist.matchAll(/\(([^)]+)\)/g)].map(m =>
    normalizeSpaces(m[1])
  );
  const withoutParens = normalizeSpaces(artist.replace(/\([^)]*\)/g, " "));
  if (withoutParens) aliases.add(withoutParens);

  for (const p of parenMatches) {
    // Split multi-member lists like "Hiromi · Tomoaki Baba · Shun Ishiwaka"
    if (/[·/]/.test(p)) {
      for (const part of p.split(/[·/]/)) {
        const t = normalizeSpaces(part);
        if (t.length >= 2) aliases.add(t);
      }
    } else if (p.length >= 2) {
      aliases.add(p);
    }
  }

  // Handle slash-separated co-artists like "ญาญ่าญิ๋ง / VIIS"
  if (withoutParens.includes(" / ")) {
    for (const part of withoutParens.split(/\s+\/\s+/)) {
      const t = normalizeSpaces(part);
      if (t) aliases.add(t);
    }
  }

  // Handle dual-script names like "謝金燕 Jeannie Hsieh", "SPITZ スピッツ", "달의하루dareharu"
  const mixedTokens = withoutParens.match(
    /^([\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)\s*([A-Za-z][A-Za-z0-9\s.'&-]+)$/u
  );
  if (mixedTokens) {
    aliases.add(normalizeSpaces(mixedTokens[1]));
    aliases.add(normalizeSpaces(mixedTokens[2]));
  }
  const latinThenCjk = withoutParens.match(
    /^([A-Za-z0-9\s.'&-]+?)\s+([\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Hangul}]+)$/u
  );
  if (latinThenCjk) {
    aliases.add(normalizeSpaces(latinThenCjk[1]));
    aliases.add(normalizeSpaces(latinThenCjk[2]));
  }

  // Pick a concise queryArtist: strip noise parens if parenthetical is an alias
  let queryArtist = withoutParens || artist;
  // For "노땐스 (윤상)", keep "노땐스"; for "Blue Giant (...)", keep "Blue Giant".
  // For "T.T.Ma (티티마)", "티티마" or "T.T.Ma" are both in aliases.
  if (queryArtist.includes(" / ")) {
    queryArtist = normalizeSpaces(queryArtist.split(" / ")[0]);
  }

  return {
    artist,
    queryArtist,
    artistAliases: [...aliases].filter(Boolean),
  };
}

/**
 * Find the index of the first artist-song separator outside parentheses.
 */
function findSeparatorOutsideParens(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /\s/.test(ch)) {
      const rest = text.slice(i);
      const m = rest.match(/^(\s+[-–—]\s*)/);
      if (m) {
        return { index: i, length: m[1].length };
      }
    }
  }
  return null;
}

export function splitSongs(songsRaw) {
  let text = normalizeSpaces(songsRaw);
  if (!text) return [];

  // Protect known comma-containing titles with placeholders
  const placeholders = [];
  for (const title of COMMA_PROTECTED_TITLES) {
    const idx = text.toLowerCase().indexOf(title.toLowerCase());
    if (idx !== -1) {
      const token = `__COMMA_TITLE_${placeholders.length}__`;
      placeholders.push(text.slice(idx, idx + title.length));
      text = text.slice(0, idx) + token + text.slice(idx + title.length);
    }
  }

  // Prefer semicolon split when semicolons exist outside parentheses
  let hasOuterSemi = false;
  let depth = 0;
  for (const ch of text) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0) {
      hasOuterSemi = true;
      break;
    }
  }

  const splitter = hasOuterSemi
    ? /;\s*(?![^()]*\))/
    : /,\s*(?![^()]*\))/;

  return text
    .split(splitter)
    .map(part => {
      let restored = part.trim();
      for (let i = 0; i < placeholders.length; i++) {
        restored = restored.replace(`__COMMA_TITLE_${i}__`, placeholders[i]);
      }
      return normalizeSpaces(restored);
    })
    .filter(s => s && !JUNK_TOKEN_RE.test(s));
}

export function makeEntryKey(artist, song) {
  const norm = s =>
    normalizeSpaces(s)
      .replace(/[･・]/g, "・")
      .toLowerCase();
  return song ? `${norm(artist)}::${norm(song)}` : norm(artist);
}

function buildEntry(artistRaw, songRaw, note = null) {
  const { artist, queryArtist, artistAliases } = extractArtistInfo(artistRaw);
  const song = songRaw ? normalizeSpaces(songRaw) : null;
  const querySong = cleanSongForQuery(song);
  const label = song ? `${artist} - ${song}` : artist;
  const query = querySong ? `${queryArtist} ${querySong}` : queryArtist;
  const key = makeEntryKey(artist, song);
  return {
    key,
    artist,
    song,
    label,
    note,
    queryArtist,
    querySong,
    artistAliases,
    query,
  };
}

export function parseTasteContent(content) {
  const lines = content.split(/\r?\n/);
  const startIdx = lines.findIndex(l => l.trim().startsWith("## on repeat"));
  if (startIdx === -1) return [];

  const rawEntries = [];
  let currentParent = null;
  let pendingHeader = null;
  let pendingNote = null;

  const flushHeader = () => {
    if (pendingHeader) {
      rawEntries.push(buildEntry(pendingHeader, null, pendingNote));
      pendingHeader = null;
      pendingNote = null;
    }
  };

  for (let i = startIdx + 1; i < lines.length; i++) {
    const rawLine = lines[i];
    if (rawLine.trim().startsWith("## ")) break;
    if (!rawLine.trim()) continue;

    const match = rawLine.match(/^(\s*)-\s+(.+)$/);
    if (!match) continue;

    const indent = match[1].length;
    const text = normalizeSpaces(match[2]);

    if (indent === 0) {
      flushHeader();
      const sep = findSeparatorOutsideParens(text);
      if (sep) {
        const artist = text.slice(0, sep.index).trim();
        const songsRaw = text.slice(sep.index + sep.length).trim();
        const songs = splitSongs(songsRaw);
        if (songs.length > 0) {
          for (const song of songs) {
            rawEntries.push(buildEntry(artist, song));
          }
        } else {
          rawEntries.push(buildEntry(artist, null));
        }
        currentParent = artist;
      } else {
        currentParent = text;
        pendingHeader = text;
        pendingNote = null;
      }
    } else {
      const isCf = /^cf\.\s*/i.test(text);
      const cleaned = normalizeSpaces(text.replace(/^cf\.\s*/i, ""));

      if (PROSE_CHILD_RE.test(cleaned)) {
        if (pendingHeader) {
          pendingNote = cleaned;
        }
        continue;
      }

      const childSep = findSeparatorOutsideParens(cleaned);
      if (isCf || childSep) {
        // Standalone "Artist - Song" (e.g. "cf. Denise - Passion in the night" or "林部智史 - ごめんね (cover)")
        flushHeader();
        if (childSep) {
          const childArtist = cleaned.slice(0, childSep.index).trim();
          const childSongsRaw = cleaned
            .slice(childSep.index + childSep.length)
            .trim();
          const songs = splitSongs(childSongsRaw);
          if (songs.length > 0) {
            for (const song of songs) {
              rawEntries.push(buildEntry(childArtist, song));
            }
          } else {
            rawEntries.push(buildEntry(childArtist, null));
          }
        } else {
          const parts = splitSongs(cleaned);
          for (const p of parts) {
            rawEntries.push(buildEntry(p, null));
          }
        }
      } else {
        pendingHeader = null;
        pendingNote = null;
        const songs = splitSongs(cleaned);
        for (const song of songs) {
          if (currentParent) {
            rawEntries.push(buildEntry(currentParent, song));
          } else {
            rawEntries.push(buildEntry(song, null));
          }
        }
      }
    }
  }
  flushHeader();

  // Deduplicate exact entries, and drop bare artist entries if that artist
  // already has specific track entries (e.g. "Dorian Electra").
  const artistsWithSongs = new Set(
    rawEntries
      .filter(e => e.song !== null)
      .map(e => makeEntryKey(e.artist, null))
  );

  const seen = new Set();
  const deduped = [];
  for (const entry of rawEntries) {
    if (entry.song === null && artistsWithSongs.has(entry.key)) {
      continue;
    }
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    deduped.push(entry);
  }

  return deduped;
}

export async function parseTasteFile(filePath) {
  const content = await fs.readFile(filePath, "utf-8");
  return parseTasteContent(content);
}
