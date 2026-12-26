// filterWorker.js
//
// Search pipeline, in order of what happens to text:
//   1. normalize()      – NFKD fold (full-width→ASCII, half-width kana→full),
//                         strip Latin accents, recompose kana voicing marks,
//                         lowercase, fold katakana→hiragana.
//   2. kanaToRomaji()   – Hepburn-ish romaji for any kana runs, so "inochi"
//                         matches いのち / イノチ. Kanji passes through
//                         unchanged (the exported `Romaji` field covers kanji
//                         when KaraPlayer provides it).
//   3. Strict matching  – every query token must appear (substring) in the
//                         song's haystack (title + romaji) or its code.
//   4. Fuzzy fallback   – only when strict matching finds nothing: tokens may
//                         match words with 1–2 typos (bounded edit distance).
//
// NOTE: normalize() is duplicated in script.js for match highlighting.
// If you change it here, change it there too.

let allSongsData = [];

// Unique word -> array of song indices (into allSongsData). The fuzzy pass
// runs edit distance against unique words instead of every word of every
// song, which is roughly an order of magnitude less work.
let wordIndex = new Map();

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

// Katakana (ァ..ヶ) → hiragana. Runs after NFKD, so half-width katakana has
// already been folded to full-width katakana by that point.
function foldKana(str) {
    return str.replace(/[\u30a1-\u30f6]/g,
        c => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function normalize(str) {
    return foldKana(
        String(str)
            .normalize('NFKD')                 // full-width → ASCII, ガ → カ+゙
            .replace(/[\u0300-\u036f]/g, '')   // strip Latin accents only
            .normalize('NFC')                  // recompose カ+゙ → ガ
            .toLowerCase()
    );
}

// Word splitter for building the word list used by prefix scoring and fuzzy
// matching. NFKD has already folded ／｜（）！？ etc. to ASCII, but the CJK
// brackets and music symbols below survive normalization, so list them.
const WORD_SPLIT_RE = /[\s\-–—_/⧸().,:;|【】「」『』〈〉《》［\]\[{}'"!?♬♪♫&＆+~〜・×☆★＊*#、。！？…‥]+/;

function splitWords(str) {
    return str.split(WORD_SPLIT_RE).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Kana → romaji (Hepburn-ish). Input is expected to be normalized already,
// i.e. all kana is hiragana. Non-kana characters pass through unchanged.
// ---------------------------------------------------------------------------

const ROMAJI_DIGRAPHS = {
    'きゃ': 'kya', 'きゅ': 'kyu', 'きょ': 'kyo',
    'しゃ': 'sha', 'しゅ': 'shu', 'しょ': 'sho', 'しぇ': 'she',
    'ちゃ': 'cha', 'ちゅ': 'chu', 'ちょ': 'cho', 'ちぇ': 'che',
    'にゃ': 'nya', 'にゅ': 'nyu', 'にょ': 'nyo',
    'ひゃ': 'hya', 'ひゅ': 'hyu', 'ひょ': 'hyo',
    'みゃ': 'mya', 'みゅ': 'myu', 'みょ': 'myo',
    'りゃ': 'rya', 'りゅ': 'ryu', 'りょ': 'ryo',
    'ぎゃ': 'gya', 'ぎゅ': 'gyu', 'ぎょ': 'gyo',
    'じゃ': 'ja',  'じゅ': 'ju',  'じょ': 'jo',  'じぇ': 'je',
    'ぢゃ': 'ja',  'ぢゅ': 'ju',  'ぢょ': 'jo',
    'びゃ': 'bya', 'びゅ': 'byu', 'びょ': 'byo',
    'ぴゃ': 'pya', 'ぴゅ': 'pyu', 'ぴょ': 'pyo',
    'ふぁ': 'fa',  'ふぃ': 'fi',  'ふぇ': 'fe',  'ふぉ': 'fo', 'ふゅ': 'fyu',
    'ゔぁ': 'va',  'ゔぃ': 'vi',  'ゔぇ': 've',  'ゔぉ': 'vo',
    'てぃ': 'ti',  'でぃ': 'di',  'とぅ': 'tu',  'どぅ': 'du', 'でゅ': 'dyu',
    'うぃ': 'wi',  'うぇ': 'we',  'うぉ': 'wo',  'いぇ': 'ye',
    'つぁ': 'tsa', 'つぃ': 'tsi', 'つぇ': 'tse', 'つぉ': 'tso'
};

const ROMAJI_MONO = {
    'あ': 'a', 'い': 'i', 'う': 'u', 'え': 'e', 'お': 'o',
    'か': 'ka', 'き': 'ki', 'く': 'ku', 'け': 'ke', 'こ': 'ko',
    'が': 'ga', 'ぎ': 'gi', 'ぐ': 'gu', 'げ': 'ge', 'ご': 'go',
    'さ': 'sa', 'し': 'shi', 'す': 'su', 'せ': 'se', 'そ': 'so',
    'ざ': 'za', 'じ': 'ji', 'ず': 'zu', 'ぜ': 'ze', 'ぞ': 'zo',
    'た': 'ta', 'ち': 'chi', 'つ': 'tsu', 'て': 'te', 'と': 'to',
    'だ': 'da', 'ぢ': 'ji', 'づ': 'zu', 'で': 'de', 'ど': 'do',
    'な': 'na', 'に': 'ni', 'ぬ': 'nu', 'ね': 'ne', 'の': 'no',
    'は': 'ha', 'ひ': 'hi', 'ふ': 'fu', 'へ': 'he', 'ほ': 'ho',
    'ば': 'ba', 'び': 'bi', 'ぶ': 'bu', 'べ': 'be', 'ぼ': 'bo',
    'ぱ': 'pa', 'ぴ': 'pi', 'ぷ': 'pu', 'ぺ': 'pe', 'ぽ': 'po',
    'ま': 'ma', 'み': 'mi', 'む': 'mu', 'め': 'me', 'も': 'mo',
    'や': 'ya', 'ゆ': 'yu', 'よ': 'yo',
    'ら': 'ra', 'り': 'ri', 'る': 'ru', 'れ': 're', 'ろ': 'ro',
    'わ': 'wa', 'ゐ': 'i', 'ゑ': 'e', 'を': 'o', 'ん': 'n',
    'ぁ': 'a', 'ぃ': 'i', 'ぅ': 'u', 'ぇ': 'e', 'ぉ': 'o',
    'ゃ': 'ya', 'ゅ': 'yu', 'ょ': 'yo', 'ゎ': 'wa',
    'ゔ': 'vu', 'ゕ': 'ka', 'ゖ': 'ke'
};

const HAS_HIRAGANA_RE = /[\u3041-\u3096\u309d\u309e\u30fc]/;

function kanaToRomaji(str) {
    if (!HAS_HIRAGANA_RE.test(str)) return str;
    let out = '';
    let sokuon = false; // pending っ doubles the next consonant
    for (let i = 0; i < str.length; ) {
        const ch = str[i];
        if (ch === 'っ') { sokuon = true; i++; continue; }
        if (ch === 'ー') { // long-vowel mark: repeat the previous vowel
            const last = out[out.length - 1];
            if (last && 'aeiou'.includes(last)) out += last;
            i++;
            continue;
        }
        let roma = null;
        const two = str.substr(i, 2);
        if (ROMAJI_DIGRAPHS[two] !== undefined) { roma = ROMAJI_DIGRAPHS[two]; i += 2; }
        else if (ROMAJI_MONO[ch] !== undefined)  { roma = ROMAJI_MONO[ch];  i += 1; }
        if (roma !== null) {
            if (sokuon) {
                out += roma.startsWith('ch') ? 't' : roma[0]; // っち → tchi
                sokuon = false;
            }
            out += roma;
        } else {
            sokuon = false; // っ before a non-kana char: drop it
            out += ch;
            i++;
        }
    }
    return out;
}

// ---------------------------------------------------------------------------
// Boilerplate words that appear in thousands of YouTube karaoke titles.
// Used only for RANKING (a match on a real word beats a match on these),
// never for filtering.
// ---------------------------------------------------------------------------

const BOILERPLATE = new Set([
    'karaoke', 'からおけ', 'instrumental', 'いんすと', 'いんすとぅるめんたる',
    'lyrics', 'lyric', 'romanized', 'romaji', 'romajinized',
    'guide', 'がいど', 'がいどなし', 'がいどめろでぃ', 'がいどめろでぃー',
    'かいとなし', 'noguidemelody', 'melody', 'めろでぃ', 'めろでぃー',
    'version', 'ver', 'official', 'video', 'audio', 'mv', 'pv',
    'off', 'vocal', 'offvocal', 'おふぼーかる', 'こーらす',
    'cover', 'かばー', 'short', 'full', 'tv', 'size', 'さいず',
    'with', 'without', 'no', 'only', 'jp', 'jpop', 'visualizer',
    '歌詞', 'ふりがな', '練習用', 'かし', 'inst'
]);

// ---------------------------------------------------------------------------
// Bounded edit distance (Levenshtein) for the fuzzy fallback.
// Returns the best of: whole-word distance, or distance to any prefix of
// `word` (so a typo'd query token still matches while someone is typing).
// Returns Infinity when the distance exceeds maxDist.
// ---------------------------------------------------------------------------

function boundedFuzzyDistance(token, word, maxDist) {
    const m = token.length;
    const n = word.length;
    if (n < m - maxDist) return Infinity; // word too short to ever match

    let prev = new Array(n + 1);
    let curr = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;

    let best = Infinity;
    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        let rowMin = i;
        const tc = token.charCodeAt(i - 1);
        for (let j = 1; j <= n; j++) {
            const cost = (tc === word.charCodeAt(j - 1)) ? 0 : 1;
            const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            curr[j] = v;
            if (v < rowMin) rowMin = v;
        }
        if (rowMin > maxDist) return Infinity; // early abandon
        [prev, curr] = [curr, prev];
    }
    // Whole-word distance:
    if (prev[n] < best) best = prev[n];
    // Prefix distance: token vs word[0..j] for j near the token length.
    const lo = Math.max(0, m - maxDist);
    const hi = Math.min(n, m + maxDist);
    for (let j = lo; j <= hi; j++) {
        if (prev[j] < best) best = prev[j];
    }
    return best <= maxDist ? best : Infinity;
}

function maxEditsFor(token) {
    if (token.length <= 2) return 0;
    if (token.length <= 5) return 1;
    return 2;
}

// ---------------------------------------------------------------------------
// Query preparation: each token gets variants (as-typed + romaji of any kana)
// so a kana query also matches romanized titles.
// ---------------------------------------------------------------------------

function tokenVariants(token) {
    const variants = [token];
    const roma = kanaToRomaji(token);
    if (roma !== token) variants.push(roma);
    return variants;
}

// ---------------------------------------------------------------------------
// Worker protocol
// ---------------------------------------------------------------------------

const MAX_DISPLAY_ITEMS = 450; // Max songs sent back for the table

self.onmessage = function (event) {
    if (event.data.type === 'load') {
        loadSongs().catch(error => {
            self.postMessage({ type: 'error', message: error.message });
        });
    } else if (event.data.type === 'filter') {
        filterSongs(event.data.term);
    }
};

// Reads KaraPlayer's export (Setup > Library > Export library JSON, with
// "Compress for GitHub" on). The full library is over 20 MB unpacked, so it is
// read as it arrives: the export has one entry per line. Without that file the
// older, uncompressed KaraokeList_Auto.json is used.
async function readSongs(add) {
    let response = await fetch('KaraokeList_Auto.json.gz');
    if (response.status === 404) {
        response = await fetch('KaraokeList_Auto.json');
        if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
        for (const entry of await response.json()) addEntry(entry, add);
        return;
    }
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);

    let stream = response.body;
    // A server that says so in this header has the browser unpack the file.
    if (!response.headers.get('Content-Encoding')) {
        const size = Number(response.headers.get('Content-Length'));
        let received = 0;
        let shown = 0;
        stream = stream.pipeThrough(new TransformStream({
            transform(chunk, controller) {
                received += chunk.length;
                const percent = size ? Math.floor(received / size * 100) : 0;
                if (percent > shown) {
                    shown = percent;
                    self.postMessage({ type: 'progress', percent });
                }
                controller.enqueue(chunk);
            }
        })).pipeThrough(new DecompressionStream('gzip'));
    }

    const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
    let rest = '';
    const addLine = line => {
        const text = line.trim().replace(/,$/, '');
        if (text && text !== '[' && text !== ']') addEntry(JSON.parse(text), add);
    };
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const lines = (rest + value).split('\n');
        rest = lines.pop();
        lines.forEach(addLine);
    }
    addLine(rest);
}

// An entry is one song or, in newer exports, all library songs of one artist:
// [artist, readings, code, title, readings, code, title, readings, ...]
function addEntry(entry, add) {
    if (!Array.isArray(entry)) {
        add(entry);
        return;
    }
    const [artist, artistReadings] = entry;
    for (let i = 2; i < entry.length; i += 3) {
        const [code, title, titleReadings] = entry.slice(i, i + 3);
        add({
            Source: 'KaraPlayer',
            Number: code,
            TitleAndArtist: artist ? `${title} / ${artist}` : title,
            Romaji: `${titleReadings} ${artistReadings}`.trim()
        });
    }
}

// Long vowels are often typed short: "tokyo" for "toukyou".
function shortenVowels(romaji) {
    return romaji.replace(/ou|([aeiou])\1/g, m => m[0]);
}

function indexSong(song) {
    // Only YouTube videos can play online. Lists from before KaraPlayer have
    // no Source: every song in them is a video.
    const fromYouTube = !song.Source || song.Source === 'YT';
    const songCode = String((fromYouTube ? song.SongCode : song.Number) || 'N/A');

    // KaraPlayer ends its own songs' titles with the code, e.g. " [JP 100307]".
    // The code has its own column here.
    let titleAndArtist = String(song.TitleAndArtist || 'Unknown Title');
    const suffix = ` [${song.Source} ${song.Number}]`;
    if (!fromYouTube && titleAndArtist.endsWith(suffix)) {
        titleAndArtist = titleAndArtist.slice(0, -suffix.length);
    }

    const normTitle = normalize(titleAndArtist);
    const fields = new Set([normTitle, kanaToRomaji(normTitle)]);
    // A title or artist with kana is found without its spaces and marks too:
    // "東 京の…" by "東京". KaraPlayer leaves these spellings to this page.
    const joined = normTitle.split(/[/⧸]/).map(part => part.replace(/[^\p{L}\p{N}]+/gu, ''));
    for (const part of joined) if (HAS_HIRAGANA_RE.test(part)) {
        fields.add(kanaToRomaji(part));
        fields.add(shortenVowels(kanaToRomaji(part)));
    }
    if (song.Romaji) {
        // KaraPlayer lists each reading as one word: "binetsunotsuki harunaruna".
        const romaji = normalize(song.Romaji);
        for (const reading of song.Source ? romaji.split(' ') : [romaji]) {
            fields.add(reading);
            // Not for words the title has in Latin letters, or "red" would find "CREED".
            if (!joined.some(part => part.includes(reading))) fields.add(shortenVowels(reading));
        }
    }

    return {
        SongCode: songCode,
        TitleAndArtist: titleAndArtist,
        // Set by the desktop tool for カラオケ歌っちゃ王 videos (Japanese-only
        // on-screen lyrics). Omitted from the JSON when false, so coerce.
        JapaneseOnly: song.JapaneseOnly === true,
        Video: fromYouTube && /^[\w-]{11}$/.test(songCode),
        _date: fromYouTube ? String(song.DateString || '') : '',
        _library: !fromYouTube,
        _searchCode: songCode.toLowerCase(),
        // One field per line, so a line break marks where each one starts and ends.
        _haystack: '\n' + [...fields].join('\n') + '\n'
    };
}

// The order of songs that match a search equally well: the library's own songs
// from A to Z, then the videos, newest first.
function sortSongs(songs) {
    const sortKeys = new Map();
    for (const song of songs) {
        const title = song._haystack.slice(1, song._haystack.indexOf('\n', 1));
        const key = title.replace(/^[^\p{L}\p{N}]+/u, ''); // "(Sittin' On) The Dock" goes under S
        sortKeys.set(song, (/^[a-z]/.test(key) ? '0' : '1') + key); // A-Z before numbers and other scripts
    }
    songs.sort((a, b) => {
        if (a._library !== b._library) return a._library ? -1 : 1;
        if (a._date !== b._date) return a._date > b._date ? -1 : 1;
        const keyA = sortKeys.get(a);
        const keyB = sortKeys.get(b);
        if (keyA !== keyB) return keyA < keyB ? -1 : 1;
        return a._searchCode < b._searchCode ? -1 : 1;
    });
}

async function loadSongs() {
    const songs = [];
    await readSongs(song => songs.push(indexSong(song)));
    sortSongs(songs);
    allSongsData = songs;
    self.postMessage({ type: 'loaded', totalSongs: allSongsData.length });
}

function filterSongs(rawTerm) {
    const fullTerm = normalize(String(rawTerm || '').trim());
    const tokens = splitOnSpace(fullTerm);

    if (tokens.length === 0) {
        // Before a search the page opens with the newest videos.
        const videos = allSongsData.filter(song => !song._library);
        const library = allSongsData.filter(song => song._library);
        postResults([...videos, ...library], [], false);
        return;
    }

    const variantsPerToken = tokens.map(tokenVariants);
    // The readings from KaraPlayer have no spaces, so try the search without them too.
    const fullVariants = [...new Set([...tokenVariants(fullTerm), ...tokenVariants(tokens.join(''))])];

    // ---- Pass 1: strict (every token is a substring somewhere) ----
    // Songs are grouped by score. Each group keeps the order of the list.
    const groups = [];
    for (const song of allSongsData) {
        if (!variantsPerToken.every(variants => containsAny(song, variants))) continue;
        const score = scoreStrict(song, variantsPerToken, fullVariants);
        (groups[score] ||= []).push(song);
    }
    let matches = groups.flat();
    let fuzzy = false;

    // ---- Pass 2: fuzzy fallback, only when strict found nothing ----
    // A number is a song code, and a similar code is a different song.
    if (matches.length === 0 && fullTerm.length >= 3 && !/^\d+$/.test(fullTerm)) {
        fuzzy = true;
        matches = fuzzyMatches(variantsPerToken);
    }

    postResults(matches, tokens, fuzzy);
}

function containsAny(song, variants) {
    return variants.some(v => song._haystack.includes(v) || song._searchCode.includes(v));
}

function fuzzyMatches(variantsPerToken) {
    if (wordIndex.size === 0) buildWordIndex();

    // For each token, map songIdx -> fewest edits, via the unique-word index.
    const tokenMaps = variantsPerToken.map(variants => {
        const map = new Map();
        const tests = variants.map(v => ({ v, k: maxEditsFor(v), pieces: tokenPieces(v) }));
        for (const [word, songIdxs] of wordIndex) {
            let best = Infinity;
            for (const { v, k, pieces } of tests) {
                if (word.startsWith(v)) { best = 0; break; }
                if (k === 0 || word.length < v.length - k) continue;
                if (!pieces.some(piece => word.includes(piece))) continue;
                // Only the start of a longer word can match.
                best = Math.min(best, boundedFuzzyDistance(v, word.slice(0, v.length + k), k));
            }
            if (best === Infinity) continue;
            for (const idx of songIdxs) {
                const prev = map.get(idx);
                if (prev === undefined || best < prev) map.set(idx, best);
            }
        }
        return map;
    });

    // Candidates: any song that fuzzy-matched at least one token. Then
    // verify every token matches it (fuzzily via the map, or as a plain
    // substring for mid-word hits the word index can't see).
    const candidates = new Set();
    for (const map of tokenMaps) for (const idx of map.keys()) candidates.add(idx);

    const matches = [];
    for (const idx of candidates) {
        let totalEdits = 0;
        for (let i = 0; i < variantsPerToken.length; i++) {
            totalEdits += tokenMaps[i].get(idx)
                ?? (containsAny(allSongsData[idx], variantsPerToken[i]) ? 0 : Infinity);
        }
        if (totalEdits !== Infinity) matches.push({ idx, totalEdits });
    }
    matches.sort((a, b) => a.totalEdits - b.totalEdits || a.idx - b.idx);
    return matches.map(m => allSongsData[m.idx]);
}

// Built on the first misspelled search, so the page is ready sooner.
function buildWordIndex() {
    allSongsData.forEach((song, idx) => {
        for (const word of new Set(splitWords(song._haystack))) {
            const list = wordIndex.get(word);
            if (list) list.push(idx);
            else wordIndex.set(word, [idx]);
        }
    });
}

// With k typos allowed, at least one of k + 1 pieces of the token is intact.
// Looking for those first skips the slow comparison for nearly every word.
function tokenPieces(token) {
    const count = maxEditsFor(token) + 1;
    const pieces = [];
    for (let i = 0; i < count; i++) {
        pieces.push(token.slice(
            Math.floor(i * token.length / count), Math.floor((i + 1) * token.length / count)));
    }
    return pieces;
}

function splitOnSpace(str) {
    return str.split(/\s+/).filter(Boolean);
}

// Lower score = better match.
//   0 exact song code, 1 exact title, 2 title prefix, 3 every token starts a
//   *meaningful* word, 4 every token starts a word, 5 song-code hit,
//   6 substring match anywhere.
function scoreStrict(song, variantsPerToken, fullVariants) {
    const text = song._haystack;
    if (fullVariants.includes(song._searchCode)) return 0;
    // KaraPlayer writes its own songs as "Title / Artist".
    if (fullVariants.some(fv => text.includes(`\n${fv}\n`) || text.includes(`\n${fv} / `))) return 1;
    if (fullVariants.some(fv => text.includes(`\n${fv}`))) return 2;

    if (variantsPerToken.every((variants, i) =>
        startsWord(text, variants, true) || joinsNeighbour(text, variantsPerToken, i))) return 3;
    if (variantsPerToken.every(variants => startsWord(text, variants, false))) return 4;

    if (fullVariants.some(fv => song._searchCode.includes(fv))) return 5;
    return 6;
}

function startsWord(text, variants, meaningful) {
    return variants.some(v => {
        for (let i = text.indexOf(v); i !== -1; i = text.indexOf(v, i + 1)) {
            if (!WORD_SPLIT_RE.test(text[i - 1])) continue;
            if (!meaningful) return true;
            let end = i + v.length;
            while (!WORD_SPLIT_RE.test(text[end])) end++;
            if (!BOILERPLATE.has(text.slice(i, end))) return true;
        }
        return false;
    });
}

// "utada hikaru" is one word in KaraPlayer's readings: "utadahikaru".
function joinsNeighbour(text, variantsPerToken, i) {
    return [i - 1, i + 1].some(n => variantsPerToken[n]?.some(
        before => variantsPerToken[i].some(v => text.includes(before + v))));
}

// Strip the private underscore fields, and send only the songs the table shows.
function postResults(songs, tokens, fuzzy) {
    self.postMessage({
        type: 'results',
        songs: songs.slice(0, MAX_DISPLAY_ITEMS).map(s => ({
            SongCode: s.SongCode,
            TitleAndArtist: s.TitleAndArtist,
            JapaneseOnly: s.JapaneseOnly,
            Video: s.Video
        })),
        total: songs.length,
        tokens: tokens,
        fuzzy: fuzzy
    });
}
