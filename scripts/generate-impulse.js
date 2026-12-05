#!/usr/bin/env node

/**
 * Daily impulse generator for Lumen.
 *
 * 1. Fetches today's Gospel reference from USCCB
 * 2. Fetches actual Bible text from Bolls.life (public domain, no API key needed)
 * 3. Calls Magisterium AI API for each language (de, en, pl)
 * 4. Writes JSON to impulses/<date>.json + impulses/latest.json
 *
 * NO user data is ever sent to any API — only the Gospel reference.
 * Bible texts are PUBLIC DOMAIN (Elberfelder 1871, KJV, Biblia Gdańska 1881).
 * Only the Magisterium API key is needed (MAGISTERIUM_API_KEY env var).
 */

const fs = require('fs');
const path = require('path');

// ── Configuration ──────────────────────────────────────────────────
const MAGISTERIUM_API_URL = 'https://www.magisterium.com/api/v1/chat/completions';
const API_KEY = process.env.MAGISTERIUM_API_KEY;
const BOLLS_API_BASE = 'https://bolls.life';
const LANGUAGES = ['de', 'en', 'pl', 'es', 'it', 'fr', 'pt'];
const API_TIMEOUT_MS = 120000; // 120s timeout — Magisterium API can be slow

// Bible versions on Bolls.life — ALL public domain, no copyright issues
const BOLLS_VERSIONS = {
  de: { id: 'ELB', name: 'Elberfelder 1871' },
  en: { id: 'KJV', name: 'King James Version' },
  pl: { id: 'BG', name: 'Biblia Gdańska 1881' },
};

// Spanisch, Italienisch und Franzoesisch kommen NICHT von Bolls.life: dort gibt
// es fuer diese Sprachen ausschliesslich urheberrechtlich geschuetzte Fassungen
// (geprueft 26.08.2026: RV1960, NVI, NTV, LBLA, Nuova Riveduta 2006). Statt einer
// Lizenz liegen die vier Evangelien als gemeinfreie Textdateien im Repo — mehr
// braucht die Tageslesung nie, und der Lauf wird dadurch unabhaengig von einer
// fremden API. Erzeugt von scripts/extract-gospels.py.
const LOCAL_BIBLES = {
  es: { file: 'bibles/gospels-es.json', name: 'Reina-Valera 1909' },
  it: { file: 'bibles/gospels-it.json', name: 'Riveduta 1927' },
  fr: { file: 'bibles/gospels-fr.json', name: 'Augustin Crampon 1923' },
  // Portugiesisch (Brasilien), 07.10.2026: Bíblia Portuguesa Mundial, laut
  // ebible.org/porbrbsl/copyright.htm "Public Domain". Erzeugt von
  // scripts/extract-gospels-pt.py (dort Herkunft und Grenzen der Fassung).
  pt: { file: 'bibles/gospels-pt.json', name: 'Bíblia Portuguesa Mundial' },
};
const localBibleCache = {};

function loadLocalBible(lang) {
  if (localBibleCache[lang] !== undefined) return localBibleCache[lang];
  const conf = LOCAL_BIBLES[lang];
  try {
    const pfad = path.join(__dirname, '..', conf.file);
    localBibleCache[lang] = JSON.parse(fs.readFileSync(pfad, 'utf-8'));
  } catch (err) {
    console.warn(`  ⚠️ Lokale Bibel [${lang}] nicht lesbar: ${err.message}`);
    localBibleCache[lang] = null;
  }
  return localBibleCache[lang];
}

/** Verse aus der lokalen Datei zusammensetzen — gleiche Rueckgabe wie Bolls.life. */
function localBibleText(lang, bookNumber, chapter, ranges) {
  const bibel = loadLocalBible(lang);
  if (!bibel) return null;
  const teile = [];
  const fehlend = [];
  for (const r of ranges) {
    const kapitel = bibel.books?.[String(bookNumber)]?.[String(r.chapter)];
    if (!kapitel) {
      console.warn(`  ⚠️ [${lang}] Buch ${bookNumber} Kapitel ${r.chapter} fehlt in der lokalen Bibel`);
      return null;
    }
    const letzter = Math.max(...Object.keys(kapitel).map(Number).filter(Number.isFinite));
    const bis = r.verseEnd === Infinity ? letzter : r.verseEnd;
    for (let v = r.verseStart; v <= bis; v++) {
      const vers = kapitel[String(v)];
      if (vers && vers.trim()) teile.push(vers);
      else fehlend.push(`${r.chapter},${v}`);
    }
  }
  // Nicht stumm kuerzen: Crampon 1923 zaehlt in vier Kapiteln anders als die
  // uebliche Zaehlung (Mt 17,27 · Mk 4,41 · Mk 9,50 · Joh 11,57 stehen dort im
  // Vers davor). Inhaltlich fehlt nichts, aber wenn hier etwas ANDERES fehlt,
  // soll es im Protokoll stehen statt unbemerkt zu verschwinden.
  if (fehlend.length) {
    console.warn(`  ⚠️ [${lang}] Verse ohne Text: ${fehlend.join(' · ')} `
      + `(bei Crampon bekannte Zaehlungsverschiebung, sonst pruefen)`);
  }
  if (!teile.length) return null;
  const text = teile.join(' ').replace(/\s+/g, ' ').trim();
  console.log(`  ✅ Lokal [${lang}] (${bibel.translation}): ${text.substring(0, 80)}...`);
  return { text, reference: bibel.translation };
}

// ── USCCB Gospel Parser ────────────────────────────────────────────

const bibleBookMaps = {
  de: {
    matthew: 'Matthäus', mark: 'Markus', luke: 'Lukas', john: 'Johannes',
    mt: 'Matthäus', mk: 'Markus', lk: 'Lukas', jn: 'Johannes',
    matt: 'Matthäus', mrk: 'Markus', luk: 'Lukas', joh: 'Johannes',
  },
  en: {
    matthew: 'Matthew', mark: 'Mark', luke: 'Luke', john: 'John',
    mt: 'Matthew', mk: 'Mark', lk: 'Luke', jn: 'John',
    matt: 'Matthew', mrk: 'Mark', luk: 'Luke', joh: 'John',
  },
  pl: {
    matthew: 'Mateusz', mark: 'Marek', luke: 'Łukasz', john: 'Jan',
    mt: 'Mateusz', mk: 'Marek', lk: 'Łukasz', jn: 'Jan',
    matt: 'Mateusz', mrk: 'Marek', luk: 'Łukasz', joh: 'Jan',
  },
  es: {
    matthew: 'Mateo', mark: 'Marcos', luke: 'Lucas', john: 'Juan',
    mt: 'Mateo', mk: 'Marcos', lk: 'Lucas', jn: 'Juan',
    matt: 'Mateo', mrk: 'Marcos', luk: 'Lucas', joh: 'Juan',
  },
  it: {
    matthew: 'Matteo', mark: 'Marco', luke: 'Luca', john: 'Giovanni',
    mt: 'Matteo', mk: 'Marco', lk: 'Luca', jn: 'Giovanni',
    matt: 'Matteo', mrk: 'Marco', luk: 'Luca', joh: 'Giovanni',
  },
  fr: {
    matthew: 'Matthieu', mark: 'Marc', luke: 'Luc', john: 'Jean',
    mt: 'Matthieu', mk: 'Marc', lk: 'Luc', jn: 'Jean',
    matt: 'Matthieu', mrk: 'Marc', luk: 'Luc', joh: 'Jean',
  },
  pt: {
    matthew: 'Mateus', mark: 'Marcos', luke: 'Lucas', john: 'João',
    mt: 'Mateus', mk: 'Marcos', lk: 'Lucas', jn: 'João',
    matt: 'Mateus', mrk: 'Marcos', luk: 'Lucas', joh: 'João',
  },
};
// Backwards compat
const bibleBookGermanMap = bibleBookMaps.de;

function getLocalIsoDate() {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  return formatter.format(new Date());
}

function toUsccbDateSlug(isoDate) {
  const [year, month, day] = isoDate.split('-');
  return `${month}${day}${year.slice(-2)}`;
}

function toLocalizedDisplayReference(reference, lang = 'de') {
  const normalized = reference.replace(/\s+/g, ' ').trim();
  const match = normalized.match(/^([1-3]?\s?[A-Za-z.]+)\s+([0-9].*)$/);
  if (!match) return normalized;
  const bookRaw = match[1].replace(/\./g, '').trim();
  const chapterVerse = match[2].replace(/:/g, ',');
  const bookMap = bibleBookMaps[lang] || bibleBookMaps.de;
  const localBook = bookMap[bookRaw.toLowerCase()] || bookRaw;
  return `${localBook} ${chapterVerse}`;
}

// Backwards compat alias
function toGermanDisplayReference(reference) {
  return toLocalizedDisplayReference(reference, 'de');
}

function parseUsccbMarkdown(markdown) {
  const lines = markdown.split(/\r?\n/);
  let title = '';
  let reference = '';

  for (const line of lines) {
    if (!line.startsWith('## ')) continue;
    const candidate = line.slice(3).trim();
    if (!candidate) continue;
    if (/^Get the Daily Readings/i.test(candidate)) continue;
    title = candidate;
    break;
  }

  let isInGospelSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^###\s+Gospel\b/i.test(line)) {
      isInGospelSection = true;
      continue;
    }
    if (isInGospelSection && /^###\s+/.test(line)) break;
    if (!isInGospelSection) continue;
    const referenceMatch = line.match(/\[([^\]]+)\]\(/);
    if (referenceMatch) {
      reference = referenceMatch[1].trim();
      break;
    }
  }

  return { title, reference };
}

// ── Evangelizo.org — Primary Gospel source ────────────────────────

function parseEvangelizoReference(shortTitle) {
  // shortTitle looks like: 'John <font dir="ltr">15,18-21.</font>'
  // Strip HTML tags, trailing period, normalize
  const clean = shortTitle.replace(/<[^>]*>/g, '').replace(/\.\s*$/, '').trim();
  // "John 15,18-21" → "John 15:18-21" (Bolls.life uses colon)
  const reference = clean.replace(/(\d+),(\d+)/, '$1:$2');
  return reference;
}

async function fetchGospelFromEvangelizo(isoDate) {
  const dateSlug = isoDate.replace(/-/g, ''); // 2026-05-09 → 20260509
  const stUrl = `https://feed.evangelizo.org/v2/reader.php?date=${dateSlug}&type=reading_st&lang=AM&content=GSP`;
  const ltUrl = `https://feed.evangelizo.org/v2/reader.php?date=${dateSlug}&type=reading_lt&lang=AM&content=GSP`;

  console.log(`Fetching Evangelizo: ${stUrl}`);
  const [stResp, ltResp] = await Promise.all([
    fetch(stUrl),
    fetch(ltUrl),
  ]);

  if (!stResp.ok) throw new Error(`Evangelizo fetch failed: ${stResp.status}`);

  const shortTitle = await stResp.text();
  const longTitle = ltResp.ok ? await ltResp.text() : '';

  const reference = parseEvangelizoReference(shortTitle);
  if (!reference || reference.length < 3) {
    throw new Error(`Could not parse Evangelizo reference from: "${shortTitle}"`);
  }

  // Extract title from long title (strip HTML)
  const title = longTitle.replace(/<[^>]*>/g, '').trim() || 'Daily Gospel';

  console.log(`  ✅ Evangelizo: "${reference}" (${title})`);
  return {
    reference,
    referenceDisplay: toGermanDisplayReference(reference),
    title,
  };
}

// ── USCCB — Fallback Gospel source ────────────────────────────────

async function fetchGospelFromUsccb(isoDate) {
  const slug = toUsccbDateSlug(isoDate);
  const url = `https://bible.usccb.org/bible/readings/${slug}.cfm.md`;

  console.log(`Fetching USCCB (fallback): ${url}`);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`USCCB fetch failed: ${resp.status}`);

  const markdown = await resp.text();
  // Check for bot protection page
  if (markdown.includes('Checking connection') || markdown.includes('noindex, nofollow')) {
    throw new Error('USCCB returned bot protection page instead of readings');
  }
  const { title, reference } = parseUsccbMarkdown(markdown);

  if (!reference) {
    throw new Error('Could not find Gospel reference in USCCB response');
  }

  return {
    reference,
    referenceDisplay: toGermanDisplayReference(reference),
    title: title || 'Daily Gospel',
  };
}

async function fetchGospelReference(isoDate) {
  // Try Evangelizo first (reliable, no bot protection)
  try {
    return await fetchGospelFromEvangelizo(isoDate);
  } catch (err) {
    console.warn(`⚠️ Evangelizo failed: ${err.message}`);
  }

  // Fallback to USCCB
  try {
    return await fetchGospelFromUsccb(isoDate);
  } catch (err) {
    console.warn(`⚠️ USCCB also failed: ${err.message}`);
  }

  throw new Error('All Gospel sources failed (Evangelizo + USCCB)');
}

// ── Bolls.life — Fetch Bible text (public domain, no API key) ─────

/**
 * Map English book names (from USCCB) to Bolls.life book numbers.
 * Bolls.life uses sequential numbering: Genesis=1 ... Revelation=66.
 * Includes Catholic deuterocanonical books and common USCCB name variants.
 */
const BOOK_TO_NUMBER = {
  'genesis': 1, 'exodus': 2, 'leviticus': 3, 'numbers': 4,
  'deuteronomy': 5, 'joshua': 6, 'judges': 7, 'ruth': 8,
  '1 samuel': 9, '2 samuel': 10, '1 kings': 11, '2 kings': 12,
  '1 chronicles': 13, '2 chronicles': 14, 'ezra': 15, 'nehemiah': 16,
  'esther': 17, 'job': 18, 'psalms': 19, 'psalm': 19, 'proverbs': 20,
  'ecclesiastes': 21, 'song of solomon': 22, 'song of songs': 22,
  'isaiah': 23, 'jeremiah': 24, 'lamentations': 25,
  'ezekiel': 26, 'daniel': 27,
  'hosea': 28, 'joel': 29, 'amos': 30, 'obadiah': 31,
  'jonah': 32, 'micah': 33, 'nahum': 34, 'habakkuk': 35,
  'zephaniah': 36, 'haggai': 37, 'zechariah': 38, 'malachi': 39,
  'matthew': 40, 'matt': 40, 'mt': 40,
  'mark': 41, 'mk': 41, 'mrk': 41,
  'luke': 42, 'lk': 42, 'luk': 42,
  'john': 43, 'jn': 43, 'joh': 43,
  'acts': 44, 'romans': 45, '1 corinthians': 46, '2 corinthians': 47,
  'galatians': 48, 'ephesians': 49, 'philippians': 50, 'colossians': 51,
  '1 thessalonians': 52, '2 thessalonians': 53,
  '1 timothy': 54, '2 timothy': 55, 'titus': 56, 'philemon': 57,
  'hebrews': 58, 'james': 59,
  '1 peter': 60, '2 peter': 61,
  '1 john': 62, '2 john': 63, '3 john': 64,
  'jude': 65, 'revelation': 66,
};

/**
 * Parse a gospel reference into verse segments, each with its own chapter.
 *
 * Formats seen in practice (gemessen ueber alle impulses/*.json, 05.12.2026):
 *  - USCCB:      "Matthew 6:1-6, 16-18"        (", " trennt Abschnitte)
 *  - Evangelizo: "Matt 9:35-38.10,1.6-8"       ("." trennt, "C,V" wechselt das Kapitel)
 *  - Passion:    "John 18:1—19:42"             (Bereich ueber die Kapitelgrenze)
 * Bis 05.12.2026 wurde alles als EIN Kapitel gelesen: aus Mt 9,35-38.10,1.6-8
 * wurden Mt 9,1.6-8.10.35-38 (Hinweis Hoerer Michael Wolf). Darum traegt jetzt
 * jeder Abschnitt sein Kapitel, und die Reihenfolge der Angabe bleibt erhalten.
 *
 * Returns { bookNumber, chapter, ranges: [{ chapter, verseStart, verseEnd }] }
 * (chapter = erstes Kapitel; verseEnd = Infinity heisst "bis Kapitelende").
 */
function parseReference(reference) {
  const normalized = reference.replace(/\s+/g, ' ').replace(/[–—]/g, '-').trim();

  const match = normalized.match(/^([1-3]?\s?[A-Za-z]+(?:\s+of\s+[A-Za-z]+)?)\s+(\d+):(.+)$/);
  if (!match) {
    console.warn(`  ⚠️ Could not parse reference: "${reference}"`);
    return null;
  }

  const bookRaw = match[1].trim().toLowerCase();
  const firstChapter = parseInt(match[2], 10);
  const versePart = match[3].trim().replace(/\.\s*$/, '');

  const bookNumber = BOOK_TO_NUMBER[bookRaw];
  if (!bookNumber) {
    console.warn(`  ⚠️ Unknown book: "${bookRaw}"`);
    return null;
  }

  const SEG = /^(?:(\d+)[,:])?(\d+)[a-z]?(?:\s*-\s*(?:(\d+)[,:])?(\d+)[a-z]?)?$/;
  const ranges = [];
  let chapter = firstChapter;
  const addSegment = (seg) => {
    const m = seg.trim().match(SEG);
    if (!m) return false;
    if (m[1]) chapter = parseInt(m[1], 10);
    const start = parseInt(m[2], 10);
    if (m[3]) {
      const endChapter = parseInt(m[3], 10);
      if (endChapter <= chapter) return false;
      ranges.push({ chapter, verseStart: start, verseEnd: Infinity });
      for (let c = chapter + 1; c < endChapter; c++) ranges.push({ chapter: c, verseStart: 1, verseEnd: Infinity });
      chapter = endChapter;
      ranges.push({ chapter, verseStart: 1, verseEnd: parseInt(m[4], 10) });
    } else {
      const end = m[4] ? parseInt(m[4], 10) : start;
      ranges.push({ chapter, verseStart: start, verseEnd: end });
    }
    return true;
  };

  // "." und ";" trennen immer; "," nur mit Leerzeichen danach (ohne = Kapitel,Vers)
  for (const segment of versePart.split(/\s*[;.]\s*|,\s+/)) {
    if (!segment.trim()) continue;
    if (addSegment(segment)) continue;
    // Notnagel fuer "1-6,16-18" ohne Leerzeichen: Komma als Abschnittstrenner
    if (!segment.split(',').every(addSegment)) {
      console.warn(`  ⚠️ Could not parse verse segment "${segment}" in "${reference}"`);
      return null;
    }
  }

  if (ranges.length === 0) {
    console.warn(`  ⚠️ Could not parse verses: "${versePart}"`);
    return null;
  }

  return { bookNumber, chapter: firstChapter, ranges };
}

function formatRanges(ranges) {
  return ranges
    .map(r => `${r.chapter},${r.verseStart}${r.verseEnd === r.verseStart ? '' : '-' + (r.verseEnd === Infinity ? 'Ende' : r.verseEnd)}`)
    .join(' · ');
}

/**
 * Uebersetzer-Fussnoten aus dem Bolls.life-Verstext entfernen.
 *
 * Zwei Konventionen bei den Fassungen, die wir nutzen (gemessen 28.08.2026 ueber
 * alle vier Evangelien):
 *  - KJV steckt JEDE Fussnote in <sup> (231 Stueck, nie etwas anderes) -> pauschal weg.
 *  - Elberfelder 1871 nutzt <i>, teils verschachtelt (887 Stueck) -- ABER auch fuer
 *    echte Klammern, die zum Vers gehoeren: Joh 1,15 besteht komplett aus einer.
 *    Darum wird <i> von innen nach aussen aufgeloest und nur dann verworfen, wenn
 *    der Inhalt eine erkennbare Anmerkung ist. Sonst faellt nur das Tag, der Text
 *    bleibt. Einen Vers zu verlieren waere weit schlimmer als eine Notiz zu viel.
 *  - Biblia gdanska (pl) hat gar keine Tags.
 * Rest nach dem Filter: ELB 94 Klammern statt 887, KJV 35 (alles echter Text),
 * kein einziger Vers wird leer.
 */
const NOTE_MARKER = /^\(?\s*(?:O\.|o\.|Eig\.|W\.|And\.|and\.|d\.\s*[hi]\.|Vergl\.|vergl\.|S\.\s|s\.\s|Nach\s+and|od\.|Griech\.|Hebr\.|Anm\.|Woertl\.|Wörtl\.|Buchst\.|Im\s+Griech|A\.\s*L\.)/;
// Querverweise wie "(Jes. 7,14)", "(Micha 5,1)", "(5. Mose 6,5)"
const CROSS_REF = /^\(?\s*(?:\d\.\s*)?[A-ZÄÖÜ][a-zäöüA-ZÄÖÜ]{1,12}\.?\s*\d+\s*,\s*\d+[\d.,\-–;\s]*\)?$/;
// Metasprache, die es nur in einer Anmerkung gibt: Elberfelder zitiert das
// glossierte Wort mit ''…'' und argumentiert ueber Handschriften und Grundtext.
const NOTE_TELL = /''|\bViell\.|\bwahrsch\.|\bHandschrift|\bvergl\.|\bgriech\.|\bhebr\.|\bLesart/;

function istAnmerkung(inhalt) {
  const s = inhalt.trim();
  return NOTE_MARKER.test(s) || CROSS_REF.test(s) || NOTE_TELL.test(s);
}

function stripVerseNotes(html) {
  let out = String(html).replace(/<sup\b[^>]*>[\s\S]*?<\/sup>/gi, '');
  // innerstes <i>…</i> zuerst, bis keines mehr da ist
  const innerstes = /<i\b[^>]*>((?:(?!<i\b)[\s\S])*?)<\/i>/i;
  for (let schutz = 0; schutz < 50; schutz++) {
    const m = out.match(innerstes);
    if (!m) break;
    out = out.slice(0, m.index) + (istAnmerkung(m[1]) ? ' ' : ` ${m[1]} `) + out.slice(m.index + m[0].length);
  }
  return out
    .replace(/<S>\d+<\/S>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Fetch Bible text for a single language, supporting multi-range references.
 * Fetches the full chapter once and filters by all verse ranges.
 */
async function fetchBibleTextMultiRange(translation, bookNumber, chapter, ranges, lang) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

  try {
    console.log(`  📖 Fetching Bolls.life [${lang}]: ${translation} book=${bookNumber} ${formatRanges(ranges)}...`);

    // Jedes Kapitel einmal holen, dann die Abschnitte IN DER REIHENFOLGE der Angabe zusammensetzen
    const kapitel = {};
    for (const c of [...new Set(ranges.map(r => r.chapter))]) {
      const url = `${BOLLS_API_BASE}/get-text/${translation}/${bookNumber}/${c}/`;
      const resp = await fetch(url, { signal: controller.signal });
      if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        console.warn(`  ⚠️ Bolls.life [${lang}] ch=${c} ${resp.status}: ${body.substring(0, 200)}`);
        return null;
      }
      const verses = await resp.json();
      if (!Array.isArray(verses) || verses.length === 0) {
        console.warn(`  ⚠️ Bolls.life [${lang}] ch=${c}: No verses returned`);
        return null;
      }
      kapitel[c] = verses;
    }

    const filtered = ranges.flatMap(r =>
      kapitel[r.chapter].filter(v => v.verse >= r.verseStart && v.verse <= r.verseEnd)
    );
    if (filtered.length === 0) {
      console.warn(`  ⚠️ Bolls.life [${lang}]: No verses in requested ranges`);
      return null;
    }

    const text = filtered
      .map((v) => stripVerseNotes(v.text))
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    const versionName = BOLLS_VERSIONS[lang]?.name || translation;
    console.log(`  ✅ Bolls.life [${lang}] (${versionName}): ${text.substring(0, 80)}...`);
    return { text, reference: versionName };
  } catch (err) {
    console.warn(`  ⚠️ Bolls.life [${lang}] error:`, err.message);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch Bible text for all languages from Bolls.life.
 * Returns { de, en, pl } with { text, reference } per language, or null on total failure.
 * No API key needed — all public domain translations.
 */
async function fetchAllBibleTexts(reference) {
  const parsed = parseReference(reference);
  if (!parsed) {
    console.warn('  ⚠️ Skipping Bible text fetch — could not parse reference');
    return null;
  }

  const { bookNumber, chapter, ranges } = parsed;
  console.log(`\n📖 Fetching Bible text: book=${bookNumber} ${formatRanges(ranges)}\n`);

  const results = {};
  for (const lang of LANGUAGES) {
    if (LOCAL_BIBLES[lang]) {
      results[lang] = localBibleText(lang, bookNumber, chapter, ranges);
      continue;
    }
    const version = BOLLS_VERSIONS[lang];
    if (!version) continue;
    results[lang] = await fetchBibleTextMultiRange(version.id, bookNumber, chapter, ranges, lang);
  }

  // At least one language must succeed
  const successCount = Object.values(results).filter(Boolean).length;
  if (successCount === 0) return null;

  return results;
}

// ── Magisterium AI API ─────────────────────────────────────────────

function buildPrompt(gospelRef, lang) {
  const langLabel = lang === 'de' ? 'Deutsch' : lang === 'pl' ? 'Polnisch' : 'Englisch';
  const langDu = lang === 'de' ? 'Duze den Leser' : lang === 'pl' ? 'Zwracaj się per "ty"' : 'Use "you" (informal)';

  return {
    system: `Du bist ein katholischer geistlicher Begleiter in der ignatianischen Tradition. Antworte ausschließlich mit validem JSON. Kein Markdown, keine Codeblöcke, kein umschließender Text – nur das reine JSON-Objekt.`,
    user: `Das heutige Tagesevangelium: ${gospelRef}

Erstelle einen universellen Morgenimpuls auf ${langLabel} als JSON:
{"impuls":{"title":"...","text":"..."},"mitnahme":{"title":"${lang === 'de' ? 'Eine Frage für heute' : lang === 'pl' ? 'Pytanie na dziś' : 'A question for today'}","text":"..."},"tieferReingehen":{"titel":"...","text":"...","gedanken":["...","...","..."],"uebung":"..."}}

Regeln:
- ${langDu}
- 2-3 Sätze pro Impuls-Text, lebensnah und warm
- Die Frage (mitnahme) soll konkret und alltagstauglich sein
- tieferReingehen: theologisch fundiert (Kirchenväter, Ignatius, KKK), 3 Gedanken, 1 praktische Übung
- Kein Moralisieren, keine Angst-Rhetorik, ignatianisch-barmherzig
- Beziehe dich auf das Tagesevangelium
- ALLE Bibelzitate und Verweise müssen auf ${langLabel} sein — NIEMALS Zitate in einer anderen Sprache (kein Englisch in deutschen Texten, kein Deutsch in englischen Texten etc.)
- KEINE Fußnoten, Quellenverweise oder Referenzmarker wie [^1] oder [1] im Text`,
  };
}

/** Strip Magisterium AI footnote references like [^3], [^6][^7], [^1^], (cf. [^1]) etc. */
function stripFootnotes(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/\s*\[\^?\d+\^?\]/g, '')  // [^3], [1], [^12], [^1^] (with optional leading space)
    .replace(/\s*\(cf\.\s*\)/g, '')    // leftover empty "(cf. )" after stripping
    .replace(/\s{2,}/g, ' ')           // collapse double spaces
    .trim();
}

function parseImpulseJson(content) {
  let cleaned = content.trim();

  // Strip markdown code fences if present
  const fenceMatch = cleaned.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  // Find the outermost JSON object
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  const parsed = JSON.parse(cleaned);

  // Validate required fields
  if (!parsed.impuls?.title || !parsed.impuls?.text) {
    throw new Error('Missing impuls.title or impuls.text');
  }
  if (!parsed.mitnahme?.text) {
    throw new Error('Missing mitnahme.text');
  }
  if (!parsed.tieferReingehen?.titel || !parsed.tieferReingehen?.text) {
    throw new Error('Missing tieferReingehen fields');
  }
  if (!Array.isArray(parsed.tieferReingehen.gedanken)) {
    parsed.tieferReingehen.gedanken = [parsed.tieferReingehen.gedanken || ''];
  }

  return {
    impuls: { title: stripFootnotes(parsed.impuls.title), text: stripFootnotes(parsed.impuls.text) },
    mitnahme: {
      title: stripFootnotes(parsed.mitnahme.title) || 'Eine Frage für heute',
      text: stripFootnotes(parsed.mitnahme.text),
    },
    tieferReingehen: {
      titel: stripFootnotes(parsed.tieferReingehen.titel),
      text: stripFootnotes(parsed.tieferReingehen.text),
      gedanken: parsed.tieferReingehen.gedanken.map(stripFootnotes),
      uebung: stripFootnotes(parsed.tieferReingehen.uebung || ''),
    },
  };
}

async function callMagisterium(gospelRef, lang) {
  const { system, user } = buildPrompt(gospelRef, lang);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

  try {
    console.log(`  Calling Magisterium API for lang=${lang}...`);
    const resp = await fetch(MAGISTERIUM_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const body = await resp.text().catch(() => '');
      throw new Error(`Magisterium API ${resp.status}: ${body.substring(0, 200)}`);
    }

    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error('Empty response from Magisterium API');

    const impulse = parseImpulseJson(content);
    console.log(`  ✅ ${lang}: "${impulse.impuls.title}"`);
    return impulse;
  } finally {
    clearTimeout(timeout);
  }
}

// ── Main ───────────────────────────────────────────────────────────

async function main() {
  // Seit 01.06.2026: KEINE KI-Reflexion mehr (Magisterium entfernt).
  // Dieses Script erzeugt nur noch das Tagesevangelium (Referenz + Bibeltext)
  // aus öffentlichen Quellen — Grundlage für die TTS-Audio-Generierung.
  //
  // Zieldatum ist per Argument setzbar (YYYY-MM-DD), damit der Tag im VORAUS
  // erzeugt werden kann. Grund (24.08.2026): Nutzer östlich von Europa haben
  // ihren Kalendertag schon Stunden vor uns — bei einem Nutzer in UTC+8 war um
  // 06:49 Ortszeit weder Impuls noch Audio des Tages da (beides entsteht erst
  // gegen 01:15/01:45 UTC). Evangelizo und USCCB liefern kommende Tage bereits
  // aus, deshalb kostet die Vorproduktion nichts.
  const argDate = (process.argv[2] || '').trim();
  if (argDate && !/^\d{4}-\d{2}-\d{2}$/.test(argDate)) {
    console.error(`❌ Ungültiges Datum: ${argDate} (erwartet YYYY-MM-DD)`);
    process.exit(2);
  }
  const berlinToday = getLocalIsoDate();
  const today = argDate || berlinToday;
  console.log(`\n📅 Generating impulse for ${today}\n`);

  // 1. Fetch Gospel reference
  let gospel;
  try {
    gospel = await fetchGospelReference(today);
    console.log(`📖 Gospel: ${gospel.referenceDisplay} (${gospel.reference})\n`);
  } catch (err) {
    console.error('❌ Failed to fetch Gospel reference:', err.message);
    process.exit(1);
  }

  // 2. Fetch Bible text (Bolls.life, public domain, no API key needed)
  //    Non-critical — continues even if it fails
  let gospelTexts = null;
  try {
    gospelTexts = await fetchAllBibleTexts(gospel.reference);
  } catch (err) {
    console.warn('⚠️ Bible text fetch failed (non-critical):', err.message);
  }

  // 3. Write JSON files (nur Evangelium — keine KI-Reflexion)
  const gospelRefs = {};
  for (const lang of LANGUAGES) {
    gospelRefs[lang] = toLocalizedDisplayReference(gospel.reference, lang);
  }

  const output = {
    date: today,
    gospelRef: gospel.referenceDisplay, // backwards compat (German)
    gospelRefOriginal: gospel.reference,
    gospelRefs, // per-language: { de: "Matthäus 6,1-6", en: "Matthew 6,1-6", pl: "Mateusz 6,1-6" }
    generatedAt: new Date().toISOString(),
    gospelTexts: gospelTexts || null,
  };

  const impulsesDir = path.join(__dirname, '..', 'impulses');
  fs.mkdirSync(impulsesDir, { recursive: true });

  const datePath = path.join(impulsesDir, `${today}.json`);
  const latestPath = path.join(impulsesDir, 'latest.json');
  const jsonStr = JSON.stringify(output, null, 2);

  fs.writeFileSync(datePath, jsonStr, 'utf-8');
  console.log(`\n✅ Written: impulses/${today}.json (Tagesevangelium, ohne KI)`);

  // latest.json bedeutet unverändert "der heutige Berliner Tag" — ein
  // vorproduzierter Folgetag darf sie NICHT überschreiben, sonst zieht
  // ~/bin/lumen-tts-generate (das latest.json gegen das Berliner Datum prüft)
  // den falschen Tag und bricht ab.
  if (today === berlinToday) {
    fs.writeFileSync(latestPath, jsonStr, 'utf-8');
    console.log(`✅ Written: impulses/latest.json\n`);
  } else {
    console.log(`↷ latest.json unverändert (${today} ist nicht der heutige Berliner Tag)\n`);
  }
}

main().catch((err) => {
  console.error('❌ Unexpected error:', err);
  process.exit(1);
});
