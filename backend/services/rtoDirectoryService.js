/**
 * PATTRACK — PAN-INDIA DYNAMIC RTO DIRECTORY SERVICE & PROVIDER LAYER
 * ───────────────────────────────────────────────────────────────────
 * Supplies state-wise Indian Regional Transport Office (RTO) lookup
 * dynamically without bulk-importing all Indian RTOs into PostgreSQL.
 *
 * Provider Architecture (swappable via provider adapters):
 *  1. officialParivahanProvider (configurable via PARIVAHAN_RTO_API_URL when
 *     authorized API Setu / MoRTH credentials are provisioned; Parivahan's
 *     public Vahan4Dashboard web app uses JSF ViewState sessions rather than an
 *     unrestricted open REST JSON API, so we never scrape or bypass it).
 *  2. wikimediaRtoDirectoryProvider (Primary live public provider via Wikipedia's
 *     official MediaWiki Action API, fetching strictly on a per-state section basis
 *     with revision attribution + last-checked timestamp).
 *  3. vahanStatsDerivedProvider (Secondary live provider using the ODbL open
 *     dataset sourced from Parivahan Vahan Sewa for UTs absent from Wikipedia,
 *     such as Andaman & Nicobar Islands `AN`, and automatic failover).
 *
 * Caching & Failover:
 *  - Fresh state cache TTL defaults to 6 hours (in-memory + local file cache).
 *  - On upstream outage/timeout, returns previously cached state data with
 *    `isCachedFallback: true` and clear attribution, or already-verified DB rows
 *    for that state if cache is cold (never fabricates unverified mock RTOs).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { query } = require('../config/db');

const WIKIPEDIA_PAGE_TITLE = 'List_of_Regional_Transport_Office_districts_in_India';
const WIKIPEDIA_API_BASE = 'https://en.wikipedia.org/w/api.php';
const WIKIPEDIA_PUBLIC_URL = `https://en.wikipedia.org/wiki/${WIKIPEDIA_PAGE_TITLE}`;
const VAHAN_STATS_BASE_URL = 'https://india-vehicle-stats.pages.dev/data';

const REQUEST_TIMEOUT_MS = parseInt(process.env.RTO_DIRECTORY_TIMEOUT_MS || '8000', 10);
const CACHE_FRESH_TTL_MS = parseInt(process.env.RTO_DIRECTORY_CACHE_TTL_MS || String(6 * 60 * 60 * 1000), 10);
const SECTION_INDEX_TTL_MS = 24 * 60 * 60 * 1000;
const USER_AGENT = 'PattrackEmergencyDirectory/1.0 (https://pattrack.in; emergency-ambulance-routing)';

function resolveCacheDir() {
  return process.env.RTO_DIRECTORY_CACHE_DIR || path.join(os.tmpdir(), 'pattrack-rto-directory-cache');
}

/**
 * Authoritative 28 States + 8 Union Territories of India (36 total).
 * `acceptedPrefixes` covers official active and transitional registration prefixes
 * (e.g., Telangana TG + legacy TS; Odisha OD + legacy OR; Uttarakhand UK + legacy UA).
 */
const INDIAN_STATES_AND_UTS = Object.freeze([
  { stateCode: 'AN', stateName: 'Andaman and Nicobar Islands', type: 'union_territory', acceptedPrefixes: ['AN'], aliases: ['andaman', 'nicobar', 'andaman and nicobar'] },
  { stateCode: 'AP', stateName: 'Andhra Pradesh', type: 'state', acceptedPrefixes: ['AP'], aliases: ['andhra'] },
  { stateCode: 'AR', stateName: 'Arunachal Pradesh', type: 'state', acceptedPrefixes: ['AR'], aliases: ['arunachal'] },
  { stateCode: 'AS', stateName: 'Assam', type: 'state', acceptedPrefixes: ['AS'], aliases: [] },
  { stateCode: 'BR', stateName: 'Bihar', type: 'state', acceptedPrefixes: ['BR'], aliases: [] },
  { stateCode: 'CH', stateName: 'Chandigarh', type: 'union_territory', acceptedPrefixes: ['CH'], aliases: [] },
  { stateCode: 'CG', stateName: 'Chhattisgarh', type: 'state', acceptedPrefixes: ['CG'], aliases: ['chattisgarh'] },
  { stateCode: 'DD', stateName: 'Dadra and Nagar Haveli and Daman and Diu', type: 'union_territory', acceptedPrefixes: ['DD', 'DN'], aliases: ['DN', 'daman', 'diu', 'dadra', 'nagar haveli', 'dnhdd'] },
  { stateCode: 'DL', stateName: 'Delhi', type: 'union_territory', acceptedPrefixes: ['DL'], aliases: ['new delhi', 'nct of delhi', 'delhi ncr'] },
  { stateCode: 'GA', stateName: 'Goa', type: 'state', acceptedPrefixes: ['GA'], aliases: [] },
  { stateCode: 'GJ', stateName: 'Gujarat', type: 'state', acceptedPrefixes: ['GJ'], aliases: [] },
  { stateCode: 'HR', stateName: 'Haryana', type: 'state', acceptedPrefixes: ['HR'], aliases: [] },
  { stateCode: 'HP', stateName: 'Himachal Pradesh', type: 'state', acceptedPrefixes: ['HP'], aliases: ['himachal'] },
  { stateCode: 'JK', stateName: 'Jammu and Kashmir', type: 'union_territory', acceptedPrefixes: ['JK'], aliases: ['jammu', 'kashmir', 'j&k'] },
  { stateCode: 'JH', stateName: 'Jharkhand', type: 'state', acceptedPrefixes: ['JH'], aliases: [] },
  { stateCode: 'KA', stateName: 'Karnataka', type: 'state', acceptedPrefixes: ['KA'], aliases: [] },
  { stateCode: 'KL', stateName: 'Kerala', type: 'state', acceptedPrefixes: ['KL'], aliases: [] },
  { stateCode: 'LA', stateName: 'Ladakh', type: 'union_territory', acceptedPrefixes: ['LA'], aliases: ['leh', 'kargil'] },
  { stateCode: 'LD', stateName: 'Lakshadweep', type: 'union_territory', acceptedPrefixes: ['LD'], aliases: [] },
  { stateCode: 'MP', stateName: 'Madhya Pradesh', type: 'state', acceptedPrefixes: ['MP'], aliases: [] },
  { stateCode: 'MH', stateName: 'Maharashtra', type: 'state', acceptedPrefixes: ['MH'], aliases: [] },
  { stateCode: 'MN', stateName: 'Manipur', type: 'state', acceptedPrefixes: ['MN'], aliases: [] },
  { stateCode: 'ML', stateName: 'Meghalaya', type: 'state', acceptedPrefixes: ['ML'], aliases: [] },
  { stateCode: 'MZ', stateName: 'Mizoram', type: 'state', acceptedPrefixes: ['MZ'], aliases: [] },
  { stateCode: 'NL', stateName: 'Nagaland', type: 'state', acceptedPrefixes: ['NL'], aliases: [] },
  { stateCode: 'OD', stateName: 'Odisha', type: 'state', acceptedPrefixes: ['OD', 'OR'], aliases: ['OR', 'orissa'] },
  { stateCode: 'PY', stateName: 'Puducherry', type: 'union_territory', acceptedPrefixes: ['PY'], aliases: ['pondicherry'] },
  { stateCode: 'PB', stateName: 'Punjab', type: 'state', acceptedPrefixes: ['PB'], aliases: [] },
  { stateCode: 'RJ', stateName: 'Rajasthan', type: 'state', acceptedPrefixes: ['RJ'], aliases: [] },
  { stateCode: 'SK', stateName: 'Sikkim', type: 'state', acceptedPrefixes: ['SK'], aliases: [] },
  { stateCode: 'TN', stateName: 'Tamil Nadu', type: 'state', acceptedPrefixes: ['TN'], aliases: ['tamilnadu'] },
  { stateCode: 'TG', stateName: 'Telangana', type: 'state', acceptedPrefixes: ['TG', 'TS'], aliases: ['TS'] },
  { stateCode: 'TR', stateName: 'Tripura', type: 'state', acceptedPrefixes: ['TR'], aliases: [] },
  { stateCode: 'UP', stateName: 'Uttar Pradesh', type: 'state', acceptedPrefixes: ['UP'], aliases: [] },
  { stateCode: 'UK', stateName: 'Uttarakhand', type: 'state', acceptedPrefixes: ['UK', 'UA'], aliases: ['UA', 'uttaranchal'] },
  { stateCode: 'WB', stateName: 'West Bengal', type: 'state', acceptedPrefixes: ['WB'], aliases: ['bengal'] }
]);

const STATE_BY_CODE = new Map(INDIAN_STATES_AND_UTS.map((s) => [s.stateCode, s]));

// In-memory state cache + section map
const memoryStateCache = new Map();
let wikiSectionIndexCache = null;

// Allows deterministic tests to inject a custom fetch implementation without global monkeypatching
let httpFetchImpl = (...args) => globalThis.fetch(...args);

function setHttpFetchImplementation(fn) {
  httpFetchImpl = typeof fn === 'function' ? fn : (...args) => globalThis.fetch(...args);
}

function clearDirectoryCache({ includeDisk = true } = {}) {
  memoryStateCache.clear();
  wikiSectionIndexCache = null;
  if (includeDisk) {
    try {
      const dir = resolveCacheDir();
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir)) {
          if (f.endsWith('.json')) {
            try {
              fs.unlinkSync(path.join(dir, f));
            } catch (_) {}
          }
        }
      }
    } catch (_) {}
  }
}

function getAllStatesAndUTs() {
  return INDIAN_STATES_AND_UTS.map((s) => ({
    stateCode: s.stateCode,
    stateName: s.stateName,
    type: s.type,
    acceptedPrefixes: [...s.acceptedPrefixes]
  }));
}

function normalizeStateCode(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (STATE_BY_CODE.has(upper)) return STATE_BY_CODE.get(upper);

  const lower = raw.toLowerCase().replace(/\s+/g, ' ');
  for (const s of INDIAN_STATES_AND_UTS) {
    if (s.stateName.toLowerCase() === lower) return s;
    if (s.acceptedPrefixes.includes(upper)) return s;
    if (s.aliases.some((a) => a.toLowerCase() === lower)) return s;
  }
  return null;
}

function normalizeRtoCode(input) {
  const clean = String(input || '').trim().toUpperCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  const m = clean.match(/^([A-Z]{2})-?(\d{1,3})([A-Z]?)$/);
  if (!m) return clean;
  const num = m[2].length === 1 ? m[2].padStart(2, '0') : m[2];
  return `${m[1]}-${num}${m[3] || ''}`;
}

function extractRtoCodePrefix(rtoCode) {
  const norm = normalizeRtoCode(rtoCode);
  const m = norm.match(/^([A-Z]{2})-/);
  return m ? m[1] : null;
}

function rtoMatchesSearch(office, queryText) {
  const q = String(queryText || '').trim().toLowerCase();
  if (!q) return true;
  const qNoHyphen = q.replace(/[-\s]+/g, '');
  const code = String(office.rtoCode || '').toLowerCase();
  const codeNoHyphen = code.replace(/[-\s]+/g, '');
  const codeUnpadded = code.replace(/-0+(\d)/g, '-$1');
  const haystack = [
    code,
    codeNoHyphen,
    codeUnpadded,
    office.officeName,
    office.city,
    office.district,
    office.jurisdictionArea,
    office.stateName
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(q) || codeNoHyphen.includes(qNoHyphen);
}

function cleanHtml(s) {
  return String(s || '')
    .replace(/<sup[^>]*>[\s\S]*?<\/sup>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#160;|&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&ndash;|&#8211;/g, '–')
    .replace(/&mdash;|&#8212;/g, '—')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, ', ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/^[,:\s]+|[,:\s]+$/g, '')
    .trim();
}

async function fetchJsonWithRetry(url, { retries = 1, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await httpFetchImpl(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/json'
        },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!res.ok) {
        const err = new Error(`Upstream HTTP ${res.status} from ${url}`);
        err.status = res.status;
        if (res.status >= 500 || res.status === 429) {
          lastError = err;
          if (attempt < retries) {
            await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
            continue;
          }
        }
        throw err;
      }
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
        continue;
      }
      throw lastError;
    }
  }
  throw lastError || new Error('Directory upstream request failed.');
}

function readDiskCache(stateCode) {
  try {
    const file = path.join(resolveCacheDir(), `${stateCode}.json`);
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.offices)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function writeDiskCache(stateCode, entry) {
  try {
    const dir = resolveCacheDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${stateCode}.json`);
    fs.writeFileSync(file, JSON.stringify(entry), 'utf8');
  } catch (err) {
    console.warn(`[RTO Directory Cache] Disk write skipped for ${stateCode}:`, err.message);
  }
}

/**
 * 1. Official Parivahan / API Setu adapter slot.
 * Only activates when an authorized machine-readable endpoint is configured in env.
 */
async function fetchFromOfficialParivahanProvider(stateMeta) {
  const apiUrl = (process.env.PARIVAHAN_RTO_API_URL || '').trim();
  if (!apiUrl) return null;

  const targetUrl = apiUrl.includes('{stateCode}')
    ? apiUrl.replace('{stateCode}', encodeURIComponent(stateMeta.stateCode))
    : `${apiUrl.replace(/\/+$/, '')}?stateCode=${encodeURIComponent(stateMeta.stateCode)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json'
    };
    if (process.env.PARIVAHAN_API_KEY) {
      headers['X-API-Key'] = process.env.PARIVAHAN_API_KEY;
    }
    const res = await httpFetchImpl(targetUrl, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`Official provider returned HTTP ${res.status}`);
    const payload = await res.json();
    const list = Array.isArray(payload) ? payload : payload.offices || payload.data || [];
    const checkedAt = new Date().toISOString();
    const offices = list
      .map((item) => {
        const rtoCode = normalizeRtoCode(item.rtoCode || item.rto_code || item.code || '');
        const officeName = String(item.officeName || item.office_name || item.name || '').trim();
        if (!rtoCode || !officeName) return null;
        return {
          rtoCode,
          officeName,
          city: String(item.city || officeName.split(/[,(]/)[0]).trim(),
          district: item.district ? String(item.district).trim() : null,
          jurisdictionArea: item.jurisdictionArea || item.jurisdiction || null,
          stateCode: stateMeta.stateCode,
          stateName: stateMeta.stateName,
          sourceId: 'official_parivahan_api',
          sourceName: 'Parivahan / MoRTH Official API',
          sourceType: 'official_government_api',
          isOfficialSource: true,
          sourceUrl: targetUrl,
          lastCheckedAt: checkedAt
        };
      })
      .filter(Boolean);

    if (offices.length === 0) return null;
    return {
      offices,
      sourceId: 'official_parivahan_api',
      sourceName: 'Parivahan / MoRTH Official API',
      sourceType: 'official_government_api',
      isOfficialSource: true,
      sourceUrl: targetUrl,
      lastCheckedAt: checkedAt
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Derive clean city name from verbose directory office location strings.
 */
function inferCityFromOfficeName(officeName) {
  const clean = String(officeName || '').replace(/^Location:\s*/i, '').trim();
  if (!clean) return 'Unknown';
  const beforeParen = clean.split('(')[0].split(',')[0].split(':')[0].trim();
  return (beforeParen || clean).slice(0, 95);
}

/**
 * Parse Wikimedia wikitable HTML for a single state/UT section cleanly.
 */
function parseWikiHtmlSection(html, stateMeta, meta) {
  const results = [];
  const seenCodes = new Set();
  const tables = String(html || '').match(/<table[^>]*class="[^"]*wikitable[^"]*"[\s\S]*?<\/table>/gi) || [];

  for (const tbl of tables) {
    const trs = tbl.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    if (trs.length === 0) continue;

    // Identify column indexes from header row
    const headerRow = trs.find((tr) => /<th\b/i.test(tr)) || '';
    const headerCells = [...headerRow.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => cleanHtml(m[1]).toLowerCase());
    let locationCol = headerCells.findIndex((h) => /office\s*location|^location$|office\s*name|\bcity\b/i.test(h));
    let addressCol = headerCells.findIndex((h) => /office\s*address|\baddress\b/i.test(h));
    let districtCol = headerCells.findIndex((h) => /jurisdiction|\bdistrict\b/i.test(h));
    let notesCol = headerCells.findIndex((h) => /annotation|remark|\bnote/i.test(h));

    if (locationCol < 0) locationCol = 1;
    if (districtCol < 0) districtCol = headerCells.length >= 3 ? 2 : 1;
    if (notesCol < 0) notesCol = headerCells.length - 1;

    const prefixesPattern = stateMeta.acceptedPrefixes.join('|');
    const codeRegex = new RegExp(`\\b(${prefixesPattern})[-\\s]?(\\d{1,3})([A-Z]?)\\b`, 'gi');

    for (const tr of trs) {
      const cells = [...tr.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => cleanHtml(m[1]));
      if (cells.length < 2) continue;

      const rawCodeCell = cells[0];
      const rowJoined = cells.join(' ');
      if (!rawCodeCell || /\bto\b/i.test(rawCodeCell) || /\bdefunct\b/i.test(rowJoined)) continue;

      const matches = [...rawCodeCell.matchAll(codeRegex)];
      if (matches.length === 0) continue;

      const locRaw = cells[locationCol] || '';
      const addrRaw = addressCol >= 0 ? cells[addressCol] || '' : '';
      const distRaw = districtCol >= 0 && districtCol !== locationCol ? cells[districtCol] || '' : '';
      const noteRaw = notesCol >= 0 && notesCol !== locationCol ? cells[notesCol] || '' : '';

      let officeName = locRaw.replace(/^Location:\s*/i, '').trim();
      if (!officeName || /^N\/A$/i.test(officeName)) {
        officeName = (noteRaw || distRaw || '').replace(/^(Location|Jurisdiction):\s*/i, '').trim();
      }
      if (!officeName || /\bdefunct\b/i.test(officeName)) continue;

      const cleanDistrict = distRaw
        ? distRaw.replace(/^Jurisdiction:\s*/i, '').slice(0, 100)
        : addrRaw
        ? addrRaw.slice(0, 100)
        : null;

      for (const m of matches) {
        // In Delhi's table, suffix letters (DL-1C, DL-01Y) represent vehicle classes under the zonal RTO
        if (m[3] && stateMeta.stateCode === 'DL') continue;
        const rtoCode = normalizeRtoCode(`${m[1]}-${m[2]}${m[3] || ''}`);
        if (seenCodes.has(rtoCode)) continue;
        seenCodes.add(rtoCode);

        results.push({
          rtoCode,
          officeName: officeName.slice(0, 145),
          city: inferCityFromOfficeName(officeName),
          district: cleanDistrict,
          address: addrRaw ? addrRaw.slice(0, 240) : null,
          jurisdictionArea: distRaw ? distRaw.replace(/^Jurisdiction:\s*/i, '').slice(0, 240) : null,
          stateCode: stateMeta.stateCode,
          stateName: stateMeta.stateName,
          sourceId: meta.sourceId,
          sourceName: meta.sourceName,
          sourceType: meta.sourceType,
          isOfficialSource: false,
          sourceUrl: meta.sourceUrl,
          sourceRevisionId: meta.sourceRevisionId,
          lastCheckedAt: meta.lastCheckedAt
        });
      }
    }
  }

  return results;
}

async function getWikiSectionMap() {
  if (wikiSectionIndexCache && Date.now() - wikiSectionIndexCache.fetchedAt < SECTION_INDEX_TTL_MS) {
    return wikiSectionIndexCache;
  }

  const url = `${WIKIPEDIA_API_BASE}?action=parse&page=${encodeURIComponent(WIKIPEDIA_PAGE_TITLE)}&prop=sections|revid&format=json`;
  const data = await fetchJsonWithRetry(url, { retries: 1 });
  const sections = data?.parse?.sections || [];
  const map = new Map();
  for (const sec of sections) {
    const m = String(sec.line || '').match(/^([A-Z]{2})[—\-–]+(.+)$/);
    if (!m) continue;
    const rawPrefix = m[1].toUpperCase();
    const stateMeta = normalizeStateCode(rawPrefix);
    const canonicalCode = stateMeta ? stateMeta.stateCode : rawPrefix;
    map.set(canonicalCode, {
      index: sec.index,
      anchor: sec.anchor || sec.line,
      title: sec.line
    });
  }

  wikiSectionIndexCache = {
    fetchedAt: Date.now(),
    revid: data?.parse?.revid || null,
    map
  };
  return wikiSectionIndexCache;
}

/**
 * 2. Primary Live Public Provider: Wikimedia Action API (strictly per-state section fetch).
 */
async function fetchFromWikimediaProvider(stateMeta) {
  const idxInfo = await getWikiSectionMap();
  const sec = idxInfo.map.get(stateMeta.stateCode);
  if (!sec) return null;

  const url = `${WIKIPEDIA_API_BASE}?action=parse&page=${encodeURIComponent(WIKIPEDIA_PAGE_TITLE)}&prop=text|revid&section=${encodeURIComponent(sec.index)}&format=json`;
  const data = await fetchJsonWithRetry(url, { retries: 1 });
  const html = data?.parse?.text?.['*'] || '';
  if (!html) return null;

  const checkedAt = new Date().toISOString();
  const sourceUrl = `${WIKIPEDIA_PUBLIC_URL}#${encodeURIComponent(sec.anchor || stateMeta.stateCode)}`;
  const meta = {
    sourceId: 'wikimedia_rto_directory',
    sourceName: 'Wikipedia — List of Regional Transport Office districts in India (MediaWiki API)',
    sourceType: 'third_party_community_reference',
    sourceUrl,
    sourceRevisionId: data?.parse?.revid || idxInfo.revid || null,
    lastCheckedAt: checkedAt
  };

  const offices = parseWikiHtmlSection(html, stateMeta, meta);
  if (offices.length === 0) return null;

  return {
    offices,
    ...meta,
    isOfficialSource: false
  };
}

/**
 * 3. Secondary Live Public Provider: ODbL dataset sourced from Parivahan Vahan Sewa.
 * Covers UTs absent from Wikipedia's directory (e.g., `AN`) and serves as fallback if Wikimedia fails.
 */
async function fetchFromVahanDerivedOpenProvider(stateMeta) {
  const candidates = Array.from(new Set([stateMeta.stateCode, ...stateMeta.acceptedPrefixes]));
  for (const codeCandidate of candidates) {
    const url = `${VAHAN_STATS_BASE_URL}/state_${encodeURIComponent(codeCandidate)}.json`;
    try {
      const payload = await fetchJsonWithRetry(url, { retries: 0 });
      const rawRtos = Array.isArray(payload?.rtos) ? payload.rtos : [];
      if (rawRtos.length === 0) continue;

      const checkedAt = new Date().toISOString();
      const byCode = new Map();
      for (const r of rawRtos) {
        const num = parseInt(r?.RTO, 10);
        // Numeric plate district codes fall in 1..99; higher values (>99) are Vahan internal fitness/unit sub-IDs
        if (!Number.isFinite(num) || num <= 0 || num > 99) continue;
        const rtoCode = normalizeRtoCode(`${stateMeta.stateCode}-${String(num).padStart(2, '0')}`);
        const rawName = String(r?.['RTO Name'] || '').replace(/\s+/g, ' ').trim();
        if (!rawName || byCode.has(rtoCode)) continue;
        byCode.set(rtoCode, {
          rtoCode,
          officeName: rawName.slice(0, 145),
          city: inferCityFromOfficeName(rawName),
          district: null,
          address: null,
          jurisdictionArea: null,
          stateCode: stateMeta.stateCode,
          stateName: stateMeta.stateName,
          sourceId: 'vahan_open_stats_directory',
          sourceName: 'India Vehicle Stats (ODbL dataset sourced from Parivahan Vahan Sewa)',
          sourceType: 'third_party_vahan_derived',
          isOfficialSource: false,
          sourceUrl: url,
          sourceRevisionId: null,
          lastCheckedAt: checkedAt
        });
      }

      const offices = Array.from(byCode.values()).sort((a, b) => a.rtoCode.localeCompare(b.rtoCode));
      if (offices.length === 0) continue;
      return {
        offices,
        sourceId: 'vahan_open_stats_directory',
        sourceName: 'India Vehicle Stats (ODbL dataset sourced from Parivahan Vahan Sewa)',
        sourceType: 'third_party_vahan_derived',
        isOfficialSource: false,
        sourceUrl: url,
        sourceRevisionId: null,
        lastCheckedAt: checkedAt
      };
    } catch (_) {
      // Try next prefix alias
    }
  }
  return null;
}

/**
 * Execute provider chain in priority order for a single validated State / UT.
 */
async function fetchOfficesFromExternalProviders(stateMeta) {
  const errors = [];

  try {
    const official = await fetchFromOfficialParivahanProvider(stateMeta);
    if (official && official.offices.length > 0) return official;
  } catch (err) {
    errors.push(`officialParivahan: ${err.message}`);
  }

  try {
    const wiki = await fetchFromWikimediaProvider(stateMeta);
    if (wiki && wiki.offices.length > 0) return wiki;
  } catch (err) {
    errors.push(`wikimedia: ${err.message}`);
  }

  try {
    const vahanDerived = await fetchFromVahanDerivedOpenProvider(stateMeta);
    if (vahanDerived && vahanDerived.offices.length > 0) return vahanDerived;
  } catch (err) {
    errors.push(`vahanDerived: ${err.message}`);
  }

  const error = new Error(errors.join('; ') || `No external RTO directory data returned for ${stateMeta.stateCode}.`);
  error.providerErrors = errors;
  throw error;
}

/**
 * Fetch Pattrack PostgreSQL `rto_offices` rows for a state to overlay verification status.
 */
async function loadPattrackDbOfficesForState(stateMeta) {
  try {
    const rows = await query(
      `SELECT id, rto_code, office_name, city, district, state, state_code, address,
              is_verified, is_active, directory_source, directory_source_url,
              directory_verification_status, directory_last_checked_at
       FROM rto_offices
       WHERE is_active = TRUE
         AND (
           UPPER(COALESCE(state_code, '')) = $1
           OR LOWER(COALESCE(state, '')) = LOWER($2)
           OR SPLIT_PART(UPPER(rto_code), '-', 1) = ANY($3::text[])
         )
       ORDER BY rto_code ASC`,
      [stateMeta.stateCode, stateMeta.stateName, stateMeta.acceptedPrefixes]
    );
    return rows || [];
  } catch (err) {
    console.warn(`[RTO Directory] DB verification overlay warning for ${stateMeta.stateCode}:`, err.message);
    return [];
  }
}

function mergeExternalWithDbVerification(externalOffices, dbRows, stateMeta) {
  const dbByCode = new Map();
  for (const row of dbRows) {
    const normCode = normalizeRtoCode(row.rto_code);
    dbByCode.set(normCode, row);
  }

  const merged = [];
  const seen = new Set();

  for (const ext of externalOffices) {
    const normCode = normalizeRtoCode(ext.rtoCode);
    seen.add(normCode);
    const dbMatch = dbByCode.get(normCode);
    if (dbMatch) {
      merged.push({
        rtoCode: normCode,
        officeName: dbMatch.is_verified ? dbMatch.office_name : ext.officeName || dbMatch.office_name,
        city: dbMatch.city || ext.city,
        district: dbMatch.district || ext.district,
        address: dbMatch.address || ext.address,
        jurisdictionArea: ext.jurisdictionArea || null,
        stateCode: stateMeta.stateCode,
        stateName: stateMeta.stateName,
        pattrackOfficeId: dbMatch.id,
        isVerified: Boolean(dbMatch.is_verified),
        verificationStatus: dbMatch.is_verified ? 'verified_in_pattrack' : 'registered_pending_verification',
        sourceId: dbMatch.is_verified ? dbMatch.directory_source || 'pattrack_verified_registry' : ext.sourceId,
        sourceName: ext.sourceName,
        sourceType: ext.sourceType,
        isOfficialSource: Boolean(ext.isOfficialSource),
        sourceUrl: ext.sourceUrl,
        sourceRevisionId: ext.sourceRevisionId || null,
        lastCheckedAt: ext.lastCheckedAt
      });
    } else {
      merged.push({
        ...ext,
        rtoCode: normCode,
        pattrackOfficeId: null,
        isVerified: false,
        verificationStatus: 'directory_unverified'
      });
    }
  }

  // Include any verified/registered Pattrack DB office for this state not present in external results
  for (const dbRow of dbRows) {
    const normCode = normalizeRtoCode(dbRow.rto_code);
    if (seen.has(normCode)) continue;
    merged.push({
      rtoCode: normCode,
      officeName: dbRow.office_name,
      city: dbRow.city,
      district: dbRow.district || null,
      address: dbRow.address || null,
      jurisdictionArea: null,
      stateCode: stateMeta.stateCode,
      stateName: stateMeta.stateName,
      pattrackOfficeId: dbRow.id,
      isVerified: Boolean(dbRow.is_verified),
      verificationStatus: dbRow.is_verified ? 'verified_in_pattrack' : 'registered_pending_verification',
      sourceId: dbRow.directory_source || 'pattrack_verified_registry',
      sourceName: 'Pattrack Verified RTO Registry',
      sourceType: 'pattrack_registry',
      isOfficialSource: false,
      sourceUrl: dbRow.directory_source_url || null,
      sourceRevisionId: null,
      lastCheckedAt: dbRow.directory_last_checked_at || null
    });
  }

  return merged.sort((a, b) => a.rtoCode.localeCompare(b.rtoCode));
}

/**
 * Dynamic, cached state-wise RTO retrieval.
 */
async function getOfficesByState(stateInput, { search = '', forceRefresh = false } = {}) {
  const stateMeta = normalizeStateCode(stateInput);
  if (!stateMeta) {
    const err = new Error('Invalid Indian State or Union Territory code.');
    err.statusCode = 400;
    err.code = 'INVALID_STATE_CODE';
    throw err;
  }

  const now = Date.now();
  let cacheEntry = memoryStateCache.get(stateMeta.stateCode) || readDiskCache(stateMeta.stateCode);
  let cacheStatus = 'miss_refreshed';
  let isCachedFallback = false;
  let warning = null;

  if (!forceRefresh && cacheEntry && now - Number(cacheEntry.fetchedAt || 0) < CACHE_FRESH_TTL_MS) {
    memoryStateCache.set(stateMeta.stateCode, cacheEntry);
    cacheStatus = 'hit';
  } else {
    try {
      const fresh = await fetchOfficesFromExternalProviders(stateMeta);
      cacheEntry = {
        fetchedAt: now,
        ...fresh
      };
      memoryStateCache.set(stateMeta.stateCode, cacheEntry);
      writeDiskCache(stateMeta.stateCode, cacheEntry);
      cacheStatus = 'miss_refreshed';
    } catch (upstreamErr) {
      if (cacheEntry && Array.isArray(cacheEntry.offices) && cacheEntry.offices.length > 0) {
        memoryStateCache.set(stateMeta.stateCode, cacheEntry);
        cacheStatus = 'stale_fallback';
        isCachedFallback = true;
        warning =
          'External RTO directory provider is temporarily unavailable. Showing previously cached results.';
      } else {
        const dbOnlyRows = await loadPattrackDbOfficesForState(stateMeta);
        if (dbOnlyRows.length > 0) {
          cacheEntry = {
            fetchedAt: now,
            offices: [],
            sourceId: 'pattrack_verified_registry_fallback',
            sourceName: 'Pattrack Registered RTO Records (External Directory Offline)',
            sourceType: 'pattrack_registry_fallback',
            isOfficialSource: false,
            sourceUrl: null,
            sourceRevisionId: null,
            lastCheckedAt: null
          };
          cacheStatus = 'db_registry_fallback';
          isCachedFallback = true;
          warning =
            'External RTO directory provider is unavailable. Showing only RTO offices already registered in Pattrack for this state.';
        } else {
          const outErr = new Error(
            `Unable to fetch RTO directory for ${stateMeta.stateName} (${stateMeta.stateCode}) right now. Please try again shortly.`
          );
          outErr.statusCode = 503;
          outErr.code = 'RTO_DIRECTORY_UNAVAILABLE';
          outErr.details = upstreamErr.message;
          throw outErr;
        }
      }
    }
  }

  const dbRows = await loadPattrackDbOfficesForState(stateMeta);
  const allOffices = mergeExternalWithDbVerification(cacheEntry.offices || [], dbRows, stateMeta);
  const filteredOffices = search ? allOffices.filter((o) => rtoMatchesSearch(o, search)) : allOffices;

  const verifiedCount = allOffices.filter((o) => o.isVerified).length;
  return {
    state: {
      stateCode: stateMeta.stateCode,
      stateName: stateMeta.stateName,
      type: stateMeta.type,
      acceptedPrefixes: stateMeta.acceptedPrefixes
    },
    source: {
      sourceId: cacheEntry.sourceId,
      sourceName: cacheEntry.sourceName,
      sourceType: cacheEntry.sourceType,
      isOfficialSource: Boolean(cacheEntry.isOfficialSource),
      sourceUrl: cacheEntry.sourceUrl || null,
      sourceRevisionId: cacheEntry.sourceRevisionId || null,
      lastCheckedAt: cacheEntry.lastCheckedAt || null,
      cacheStatus,
      isCachedFallback,
      warning
    },
    summary: {
      totalCount: allOffices.length,
      filteredCount: filteredOffices.length,
      verifiedCount,
      unverifiedCount: Math.max(0, allOffices.length - verifiedCount)
    },
    offices: filteredOffices
  };
}

/**
 * Validates that a user-submitted { stateCode, rtoCode, rtoOfficeId } combination is
 * authentic and state-consistent, reusing an existing `rto_offices` row or lazily
 * provisioning ONLY that single selected office row inside the caller's DB transaction.
 * Never bulk-populates all Indian RTO offices.
 */
async function resolveOrProvisionSelectedRto(conn, { stateCode = null, rtoCode = null, rtoOfficeId = null } = {}) {
  const execFn = conn?.query ? conn.query.bind(conn) : query;

  const hasOfficeId = rtoOfficeId !== undefined && rtoOfficeId !== null && String(rtoOfficeId).trim() !== '';
  const numericOfficeId = hasOfficeId ? parseInt(rtoOfficeId, 10) : null;
  if (hasOfficeId && (!Number.isFinite(numericOfficeId) || numericOfficeId <= 0)) {
    return {
      errorStatus: 400,
      errorBody: { success: false, code: 'INVALID_RTO_OFFICE', message: 'Invalid RTO office identifier.' }
    };
  }

  let requestedState = null;
  if (stateCode !== undefined && stateCode !== null && String(stateCode).trim() !== '') {
    requestedState = normalizeStateCode(stateCode);
    if (!requestedState) {
      return {
        errorStatus: 400,
        errorBody: {
          success: false,
          code: 'INVALID_STATE_CODE',
          message: 'Please select a valid Indian State or Union Territory.'
        }
      };
    }
  }

  const normRtoCode = rtoCode ? normalizeRtoCode(rtoCode) : null;
  if (requestedState && normRtoCode) {
    const prefix = extractRtoCodePrefix(normRtoCode);
    if (!prefix || !requestedState.acceptedPrefixes.includes(prefix)) {
      return {
        errorStatus: 400,
        errorBody: {
          success: false,
          code: 'INVALID_STATE_RTO_COMBINATION',
          message: `RTO code "${normRtoCode}" does not belong to ${requestedState.stateName} (${requestedState.stateCode}).`
        }
      };
    }
  }

  // Case A: Explicit existing database ID supplied
  if (numericOfficeId) {
    const dbRows = await execFn('SELECT * FROM rto_offices WHERE id = $1 AND is_active = TRUE LIMIT 1', [numericOfficeId]);
    if (dbRows.length === 0) {
      return {
        errorStatus: 400,
        errorBody: {
          success: false,
          code: 'INVALID_RTO_OFFICE',
          message: 'Selected RTO office does not exist or is inactive.'
        }
      };
    }
    const existing = dbRows[0];
    const rowCode = normalizeRtoCode(existing.rto_code);
    const rowPrefix = extractRtoCodePrefix(rowCode);
    const inferredState = normalizeStateCode(existing.state_code || rowPrefix || existing.state);

    if (normRtoCode && normRtoCode !== rowCode) {
      return {
        errorStatus: 400,
        errorBody: {
          success: false,
          code: 'INVALID_STATE_RTO_COMBINATION',
          message: `Submitted RTO code "${normRtoCode}" does not match selected office record "${rowCode}".`
        }
      };
    }
    if (requestedState && (!rowPrefix || !requestedState.acceptedPrefixes.includes(rowPrefix))) {
      return {
        errorStatus: 400,
        errorBody: {
          success: false,
          code: 'INVALID_STATE_RTO_COMBINATION',
          message: `Selected RTO ${rowCode} (${existing.office_name}) does not belong to ${requestedState.stateName}.`
        }
      };
    }

    const effectiveState = requestedState || inferredState;
    if (!existing.state_code && effectiveState?.stateCode) {
      await execFn('UPDATE rto_offices SET state_code = $1 WHERE id = $2 AND state_code IS NULL', [
        effectiveState.stateCode,
        existing.id
      ]);
      existing.state_code = effectiveState.stateCode;
    }

    return {
      office: existing,
      stateCode: effectiveState?.stateCode || existing.state_code || rowPrefix,
      stateName: effectiveState?.stateName || existing.state,
      rtoCode: rowCode,
      rtoName: existing.office_name,
      directorySource: existing.directory_source || (existing.is_verified ? 'pattrack_seeded_verified' : 'directory_provisioned')
    };
  }

  // Case B: Selected by RTO code + State (dynamic Pan-India directory path)
  if (!normRtoCode) {
    return {
      errorStatus: 400,
      errorBody: { success: false, code: 'RTO_REQUIRED', message: 'Please select a valid State/UT and RTO office.' }
    };
  }

  const codePrefix = extractRtoCodePrefix(normRtoCode);
  const resolvedState = requestedState || normalizeStateCode(codePrefix);
  if (!resolvedState || !codePrefix || !resolvedState.acceptedPrefixes.includes(codePrefix)) {
    return {
      errorStatus: 400,
      errorBody: {
        success: false,
        code: 'INVALID_STATE_RTO_COMBINATION',
        message: `Invalid state and RTO combination for "${normRtoCode}".`
      }
    };
  }

  // First check if already provisioned in Pattrack `rto_offices`
  const existingRows = await execFn('SELECT * FROM rto_offices WHERE UPPER(rto_code) = $1 LIMIT 1', [normRtoCode]);
  if (existingRows.length > 0) {
    const existing = existingRows[0];
    if (!existing.is_active) {
      return {
        errorStatus: 400,
        errorBody: { success: false, code: 'INVALID_RTO_OFFICE', message: `RTO office ${normRtoCode} is inactive.` }
      };
    }
    if (!existing.state_code) {
      await execFn('UPDATE rto_offices SET state_code = $1 WHERE id = $2 AND state_code IS NULL', [
        resolvedState.stateCode,
        existing.id
      ]);
      existing.state_code = resolvedState.stateCode;
    }
    return {
      office: existing,
      stateCode: resolvedState.stateCode,
      stateName: resolvedState.stateName,
      rtoCode: normRtoCode,
      rtoName: existing.office_name,
      directorySource: existing.directory_source || 'pattrack_existing_office'
    };
  }

  // Validate against live/cached dynamic state directory before lazy-provisioning just this 1 office
  let directoryResult;
  try {
    directoryResult = await getOfficesByState(resolvedState.stateCode);
  } catch (err) {
    return {
      errorStatus: err.statusCode || 503,
      errorBody: {
        success: false,
        code: err.code || 'RTO_DIRECTORY_UNAVAILABLE',
        message: err.message
      }
    };
  }

  const matchedOffice = directoryResult.offices.find((o) => normalizeRtoCode(o.rtoCode) === normRtoCode);
  if (!matchedOffice) {
    return {
      errorStatus: 400,
      errorBody: {
        success: false,
        code: 'INVALID_STATE_RTO_COMBINATION',
        message: `RTO office "${normRtoCode}" was not found in the directory for ${resolvedState.stateName} (${resolvedState.stateCode}).`
      }
    };
  }

  const cleanAddress =
    matchedOffice.address ||
    matchedOffice.jurisdictionArea ||
    `${matchedOffice.officeName}, ${resolvedState.stateName}`;

  const inserted = await execFn(
    `INSERT INTO rto_offices
       (rto_code, office_name, city, district, state, state_code,
        directory_source, directory_source_url, directory_verification_status, directory_last_checked_at,
        address, is_verified, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, TRUE)
     ON CONFLICT (rto_code) DO UPDATE SET
       state_code = COALESCE(rto_offices.state_code, EXCLUDED.state_code),
       updated_at = NOW()
     RETURNING *`,
    [
      normRtoCode,
      String(matchedOffice.officeName).slice(0, 150),
      String(matchedOffice.city || inferCityFromOfficeName(matchedOffice.officeName)).slice(0, 100),
      matchedOffice.district ? String(matchedOffice.district).slice(0, 100) : null,
      resolvedState.stateName,
      resolvedState.stateCode,
      matchedOffice.sourceId || directoryResult.source.sourceId,
      matchedOffice.sourceUrl || directoryResult.source.sourceUrl || null,
      matchedOffice.isOfficialSource ? 'directory_official_source' : 'directory_unverified',
      matchedOffice.lastCheckedAt || directoryResult.source.lastCheckedAt || new Date().toISOString(),
      String(cleanAddress).slice(0, 255),
      Boolean(matchedOffice.isVerified)
    ]
  );

  const provisioned = inserted[0];
  return {
    office: provisioned,
    stateCode: resolvedState.stateCode,
    stateName: resolvedState.stateName,
    rtoCode: normRtoCode,
    rtoName: provisioned.office_name,
    directorySource: provisioned.directory_source || directoryResult.source.sourceId
  };
}

module.exports = {
  INDIAN_STATES_AND_UTS,
  getAllStatesAndUTs,
  normalizeStateCode,
  normalizeRtoCode,
  extractRtoCodePrefix,
  getOfficesByState,
  resolveOrProvisionSelectedRto,
  parseWikiHtmlSection,
  setHttpFetchImplementation,
  clearDirectoryCache
};
