// Pure matching, script detection, Hangul romanization, and candidate scoring.

const CHO = [
  "g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "",
  "j", "jj", "ch", "k", "t", "p", "h",
];
const JUNG = [
  "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae",
  "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i",
];
const JONG = [
  "", "k", "k", "ks", "n", "nj", "nh", "t", "l", "lk", "lm", "lb",
  "ls", "lt", "lp", "lh", "m", "p", "ps", "t", "t", "ng", "t", "t",
  "k", "t", "p", "t",
];

export function hangulToLatin(str) {
  if (!str) return "";
  let out = "";
  for (const ch of str) {
    const code = ch.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const s = code - 0xac00;
      const cho = Math.floor(s / (21 * 28));
      const jung = Math.floor((s % (21 * 28)) / 28);
      const jong = s % 28;
      out += CHO[cho] + JUNG[jung] + JONG[jong];
    } else {
      out += ch;
    }
  }
  return out;
}

export function detectScript(str = "") {
  return {
    hasHangul: /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/.test(str),
    hasKana: /[\u3040-\u309f\u30a0-\u30ff]/.test(str),
    hasHan: /[\u4e00-\u9fff]/.test(str),
    hasThai: /[\u0e00-\u0e7f]/.test(str),
    hasCyrillic: /[\u0400-\u04ff]/.test(str),
    hasLatin: /[A-Za-z]/.test(str),
  };
}

export function isMostlyLatin(str = "") {
  const s = detectScript(str);
  return s.hasLatin && !s.hasHangul && !s.hasKana && !s.hasHan && !s.hasThai && !s.hasCyrillic;
}

export function normalizeText(str = "") {
  return str
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/['’`´"]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function stripCandidateTrackNoise(str = "") {
  return str
    .replace(/\s*[\[(](?:remastered|deluxe|bonus|radio edit|album version|single version|mono|stereo|feat\.?|ft\.?)[^\])]*[\])]/gi, " ")
    .replace(/\s+-\s+(?:single|ep|remastered.*|live.*)$/i, "")
    .trim();
}

export function diceSimilarity(rawA, rawB) {
  const a = normalizeText(rawA).replace(/\s+/g, "");
  const b = normalizeText(rawB).replace(/\s+/g, "");
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) {
    return a === b ? 1 : 0;
  }

  // Strong containment boost for exact token/word matches (e.g. "charlixcx" vs "charlixcxfeat...")
  const bigramsA = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const count = bigramsA.get(bg) || 0;
    if (count > 0) {
      intersection++;
      bigramsA.set(bg, count - 1);
    }
  }
  return (2 * intersection) / (a.length - 1 + (b.length - 1));
}

function tokenOverlap(rawA, rawB) {
  const ta = new Set(normalizeText(rawA).split(" ").filter(Boolean));
  const tb = new Set(normalizeText(rawB).split(" ").filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let common = 0;
  for (const t of ta) {
    if (tb.has(t)) common++;
  }
  return (2 * common) / (ta.size + tb.size);
}

export function textSimilarity(a, b) {
  if (!a || !b) return 0;
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  // Exact substring match when meaningful (>= 4 chars)
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  const paddedLonger = ` ${longer} `;
  const hasWordContained =
    shorter.length >= 3 && paddedLonger.includes(` ${shorter} `);

  const dice = diceSimilarity(na, nb);
  const tok = tokenOverlap(na, nb);
  const base = Math.max(dice, tok);
  return hasWordContained ? Math.max(base, 0.85) : base;
}

// Known cross-script & shorthand artist equivalences
const ARTIST_EQUIVALENTS = {
  "elo": ["electric light orchestra"],
  "녹색지대": ["green zone"],
  "레이지본": ["lazybone"],
  "이상은": ["lee tzsche", "lee sang eun"],
  "브라운 아이드 걸스": ["brown eyed girls"],
  "오마이걸": ["oh my girl"],
  "세븐틴": ["seventeen"],
  "티아라": ["t ara", "tara"],
  "주주클럽": ["juju club"],
  "베이비복스": ["baby v o x", "baby vox"],
  "빛과 소금": ["light and salt"],
  "남녀공학": ["coed school"],
  "백지영": ["baek z young", "baek ji young"],
  "박정현": ["lena park", "park jung hyun"],
  "박효신": ["park hyo shin"],
  "신해철": ["shin hae chul"],
  "정경화": ["jung kyunghwa"],
  "변진섭": ["byun jin sub"],
  "박인희": ["park in hui"],
  "윤복희": ["yoon bock hee"],
  "정태춘": ["joung tae choon", "cheong tae choon"],
  "박은옥": ["park eun ohk"],
  "서문탁": ["seo moon tak"],
  "박미경": ["park mi kyung"],
  "윤미래": ["yoon mirae", "yoonmirae"],
  "유승준": ["yoo seung jun"],
  "장사익": ["jang sa ik"],
  "임현정": ["lim hyun jung"],
  "원미연": ["won mi yeon"],
  "유키카": ["yukika"],
  "권은비": ["kwon eunbi", "kwon eun bi"],
  "유하": ["youha"],
  "걸스데이": ["girls day"],
  "써니힐": ["sunny hill"],
  "크레용팝": ["crayon pop"],
  "브로콜리 너마저": ["broccoli you too"],
  "달의하루": ["dareharu"],
  "소유진": ["so yoo jin", "so yujin"],
  "유채영": ["yoo chae young"],
  "이박사": ["lee bak sa", "e pak sa"],
  "林原めぐみ": ["megumi hayashibara"],
  "鬼束ちひろ": ["chihiro onitsuka"],
  "奥井亜紀": ["aki okui"],
  "小松未歩": ["miho komatsu"],
  "高橋洋子": ["yoko takahashi"],
  "槇原敬之": ["noriyuki makihara"],
  "徳永英明": ["hideaki tokunaga"],
  "德永英明": ["hideaki tokunaga"],
  "シャ乱q": ["sharan q"],
  "中島美嘉": ["mika nakashima"],
  "中島 美嘉": ["mika nakashima"],
  "中島みゆき": ["miyuki nakashima"],
  "ゆず": ["yuzu"],
  "渡辺美里": ["misato watanabe"],
  "木村由姫": ["yuki kimura"],
  "髙橋真梨子": ["mariko takahashi"],
  "林部智史": ["satoshi hayashibe"],
  "華原朋美": ["tomomi kahala", "tomomi kahara"],
  "米倉千尋": ["chihiro yonekura"],
  "小椋佳": ["kei ogura"],
  "スキマスイッチ": ["sukima switch"],
  "k a r d": ["kard"],
  "m o v e": ["move"],
  "n ex t": ["next", "n ex t"],
  "charlie xcx": ["charli xcx"],
  "neil sekada": ["neil sedaka"],
};

function expandArtistVariants(entry) {
  const variants = new Set();
  const baseList = [
    entry.artist,
    entry.queryArtist,
    ...(entry.artistAliases || []),
  ].filter(Boolean);

  for (const raw of baseList) {
    variants.add(raw);
    const norm = normalizeText(raw);
    if (norm) variants.add(norm);

    if (detectScript(raw).hasHangul) {
      variants.add(hangulToLatin(raw));
    }

    // Check equivalence map on whole string and comma/ampersand split parts
    for (const part of [raw, ...raw.split(/[,&·]/).map(s => s.trim())]) {
      const pNorm = normalizeText(part);
      const eq = ARTIST_EQUIVALENTS[pNorm] || ARTIST_EQUIVALENTS[part.toLowerCase()];
      if (eq) {
        for (const alias of eq) variants.add(alias);
      }
      if (detectScript(part).hasHangul) {
        variants.add(hangulToLatin(part));
      }
    }
  }
  return [...variants].filter(Boolean);
}

const DISQUALIFY_RE =
  /\b(karaoke|instrumental|tribute|backing track|ringtone|lullaby|music box|8-?bit|piano cover|acoustic cover|lo-?fi cover|sped up|slowed|originally performed by|in the style of|made famous by|covered by|as made famous|dj fingerblast|songs to have .* to)\b|노래방|반주|가라오케|\bmr\b|カラオケ|オルゴール|ガイド無し|歌っちゃ王|スーパー☆キラキラ/i;

const DJ_MIX_RE = /\(dj mix\)|\[mixed\]/i;
const REMIX_RE = /\b(remix|club mix|radio mix|dub mix|vip mix)\b/i;
const LIVE_RE = /\b(live|concert tour)\b/i;
const ALT_LANG_RE = /\b(japanese ver\.?|japanese version|english ver\.?|english version|korean ver\.?|korean version)\b/i;
const COMPILATION_RE = /\b(greatest hits|best|complete collection|ultimate collection|all time best|gold|anthology|reboot yourself|reply youth)\b/i;

export function isDisqualifiedCandidate(entry, candidate) {
  if (!candidate || !candidate.artworkUrl) return true;

  const entryText = `${entry.artist || ""} ${entry.song || ""}`;
  const candText = `${candidate.artistName || ""} ${candidate.trackName || ""} ${candidate.collectionName || ""}`;

  if (DISQUALIFY_RE.test(candText) && !DISQUALIFY_RE.test(entryText)) {
    return true;
  }
  if (DJ_MIX_RE.test(candText) && !/\bmix\b/i.test(entryText)) {
    return true;
  }
  return false;
}

export function computeArtistScore(entry, candidateArtist) {
  if (!candidateArtist) return 0;
  const candVariants = [candidateArtist];
  if (detectScript(candidateArtist).hasHangul) {
    candVariants.push(hangulToLatin(candidateArtist));
  }
  // Also split featuring / multi-artist strings
  for (const part of candidateArtist.split(/(?:,|&|\bfeat\.?\b|\bft\.?\b)/i)) {
    const t = part.trim();
    if (t) {
      candVariants.push(t);
      if (detectScript(t).hasHangul) candVariants.push(hangulToLatin(t));
    }
  }

  const entryVariants = expandArtistVariants(entry);
  let best = 0;
  for (const ev of entryVariants) {
    for (const cv of candVariants) {
      const sim = textSimilarity(ev, cv);
      if (sim > best) best = sim;
    }
  }
  return best;
}

export function computeTrackScore(entry, candidateTrack) {
  if (!entry.song || !candidateTrack) return 0;
  const querySong = entry.querySong || entry.song;
  const candClean = stripCandidateTrackNoise(candidateTrack);

  const entryForms = [entry.song, querySong];
  if (detectScript(querySong).hasHangul) {
    entryForms.push(hangulToLatin(querySong));
  }

  const candForms = [candidateTrack, candClean];
  if (detectScript(candClean).hasHangul) {
    candForms.push(hangulToLatin(candClean));
  }

  let best = 0;
  for (const ef of entryForms) {
    for (const cf of candForms) {
      const sim = textSimilarity(ef, cf);
      if (sim > best) best = sim;
    }
  }
  return best;
}

/**
 * Evaluate a search candidate for an entry.
 * Returns { accepted, score, artistScore, trackScore, reason }.
 */
export function scoreCandidate(entry, candidate, rankIndex = 0, opts = {}) {
  if (isDisqualifiedCandidate(entry, candidate)) {
    return { accepted: false, score: 0, artistScore: 0, trackScore: 0, reason: "disqualified" };
  }

  const { fromFullQuery = true, trustedLookup = false } = opts;
  const artistScore = computeArtistScore(entry, candidate.artistName);
  const trackScore = entry.song ? computeTrackScore(entry, candidate.trackName) : 1;

  if (trustedLookup) {
    return { accepted: true, score: 1, artistScore, trackScore, reason: "lookup" };
  }

  const entryText = `${entry.artist || ""} ${entry.song || ""}`;
  const candText = `${candidate.trackName || ""} ${candidate.collectionName || ""}`;

  // Artist-only entries
  if (!entry.song) {
    const artistScript = detectScript(entry.artist);
    const candArtistScript = detectScript(candidate.artistName);
    const crossScriptArtist =
      (artistScript.hasHangul || artistScript.hasKana || artistScript.hasHan) &&
      isMostlyLatin(candidate.artistName);

    const accepted =
      artistScore >= 0.5 ||
      (crossScriptArtist && fromFullQuery && rankIndex === 0 && !candArtistScript.hasHan);

    if (!accepted) {
      return { accepted: false, score: 0, artistScore, trackScore, reason: "artist-mismatch" };
    }
    let score = artistScore;
    if (COMPILATION_RE.test(candText)) score -= 0.05;
    if (candidate.previewUrl) score += 0.04;
    return { accepted: true, score, artistScore, trackScore, reason: "artist-only" };
  }

  // Track entries
  const songScript = detectScript(entry.querySong || entry.song);
  const artistScript = detectScript(entry.artist);
  const candTrackScript = detectScript(candidate.trackName);

  const querySongIsNonLatin =
    songScript.hasHangul || songScript.hasKana || songScript.hasHan || songScript.hasThai || songScript.hasCyrillic;
  const queryArtistIsNonLatin =
    artistScript.hasHangul || artistScript.hasKana || artistScript.hasHan || artistScript.hasThai || artistScript.hasCyrillic;

  const sameScript =
    (!querySongIsNonLatin && isMostlyLatin(candidate.trackName)) ||
    (songScript.hasHangul && candTrackScript.hasHangul) ||
    ((songScript.hasKana || songScript.hasHan) && (candTrackScript.hasKana || candTrackScript.hasHan));

  let accepted = false;
  let reason = "";

  if (sameScript) {
    if (
      (artistScore >= 0.45 && trackScore >= 0.45) ||
      (artistScore >= 0.8 && trackScore >= 0.35) ||
      (trackScore >= 0.8 && artistScore >= 0.35)
    ) {
      accepted = true;
      reason = "same-script";
    }
  } else {
    // Cross-script (e.g. Hangul/JP query vs Romanized or English-translated iTunes metadata).
    // Never trust song-only fallback here, and guard against HK/Chinese or unrelated tracks!
    const candTrackIsChineseOnly =
      candTrackScript.hasHan && !candTrackScript.hasKana && songScript.hasHangul;

    if (fromFullQuery && !candTrackIsChineseOnly) {
      const strongArtistLatinTrack =
        artistScore >= 0.5 &&
        querySongIsNonLatin &&
        isMostlyLatin(candidate.trackName) &&
        rankIndex <= 2;

      const strongTrackMatch =
        trackScore >= 0.65 &&
        rankIndex <= 1 &&
        (artistScore >= 0.25 || queryArtistIsNonLatin);

      if (
        (artistScore >= 0.4 && trackScore >= 0.3) ||
        strongArtistLatinTrack ||
        strongTrackMatch
      ) {
        accepted = true;
        reason = "cross-script";
      }
    }
  }

  if (!accepted) {
    return {
      accepted: false,
      score: 0,
      artistScore,
      trackScore,
      reason: "score-below-threshold",
    };
  }

  // Soft ranking tie-breakers among valid matches
  let score = artistScore * 0.48 + trackScore * 0.48;
  if (REMIX_RE.test(candText) && !REMIX_RE.test(entryText)) score -= 0.16;
  if (LIVE_RE.test(candText) && !LIVE_RE.test(entryText)) score -= 0.14;
  if (ALT_LANG_RE.test(candText) && !ALT_LANG_RE.test(entryText)) score -= 0.15;
  if (COMPILATION_RE.test(candText)) score -= 0.06;
  if (candidate.previewUrl) score += 0.05;
  if (rankIndex === 0) score += 0.02;

  return {
    accepted: true,
    score: Number(score.toFixed(4)),
    artistScore: Number(artistScore.toFixed(3)),
    trackScore: Number(trackScore.toFixed(3)),
    reason,
  };
}
