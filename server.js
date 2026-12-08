// MADabolic Site Selector — Express server
// - Serves the static frontend from /public
// - GET  /api/locations           -> all benchmark locations
// - POST /api/score               -> score a prospective address (calls Anthropic API with web search)
// - POST /api/admin/locations     -> add or update a location (admin)
// - DEL  /api/admin/locations/:id -> delete a location (admin)

require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cors = require('cors');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const SCORING_MODEL = process.env.SCORING_MODEL || 'claude-opus-5-5';

// ============ DATA STORE (JSON file) ============
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const SEED_PATH = path.join(__dirname, 'data', 'locations.seed.json');
const STORE_PATH = path.join(DATA_DIR, 'locations.json');
const SCORE_CACHE_PATH = path.join(DATA_DIR, 'score-cache.json');

function ensureStore() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STORE_PATH)) {
    const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
    fs.writeFileSync(STORE_PATH, JSON.stringify(seed, null, 2));
    console.log('[store] Initialized from seed');
    return;
  }
  // Migration: sync store with seed file.
  // - Adds new seed locations
  // - Refreshes demographic_scores when schema changes
  // - Removes locations that were sourced from seed but no longer exist in seed file
  // - Preserves runtime-added data (typeform/manual entries with source != 'seed')
  try {
    const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
    const store = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    const seedIds = new Set((seed.locations || []).map(l => l.id));
    let changed = false;

    // Remove orphaned seed-sourced entries
    const beforeCount = store.locations.length;
    store.locations = store.locations.filter(l => {
      if (l.source === 'seed' && !seedIds.has(l.id)) {
        console.log('[store] Migration: removed orphaned seed location', l.id);
        return false;
      }
      return true;
    });
    if (store.locations.length !== beforeCount) changed = true;

    // Add or refresh seed locations
    for (const seedLoc of (seed.locations || [])) {
      const existing = store.locations.find(l => l.id === seedLoc.id);
      if (!existing) {
        store.locations.push(seedLoc);
        console.log('[store] Migration: added new seed location', seedLoc.id);
        changed = true;
      } else if (seedLoc.demographic_scores) {
        // Refresh demographic_scores from seed (the framework may have evolved)
        const oldScores = existing.demographic_scores || {};
        const newScores = seedLoc.demographic_scores;
        const oldKeys = Object.keys(oldScores).sort().join(',');
        const newKeys = Object.keys(newScores).sort().join(',');
        const oldValues = JSON.stringify(oldScores);
        const newValues = JSON.stringify(newScores);
        if (oldKeys !== newKeys || oldValues !== newValues) {
          existing.demographic_scores = newScores;
          existing.performance_tier = seedLoc.performance_tier || existing.performance_tier;
          existing.performance_label = seedLoc.performance_label || existing.performance_label;
          existing.notes = seedLoc.notes || existing.notes;
          console.log('[store] Migration: refreshed scores for', seedLoc.id);
          changed = true;
        }
      }
    }
    if (changed) {
      fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2));
      console.log('[store] Migration: changes saved');
    }
  } catch (e) {
    console.warn('[store] Migration check failed:', e.message);
  }
}
function loadStore() {
  ensureStore();
  return JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
}
function saveStore(data) {
  ensureStore();
  fs.writeFileSync(STORE_PATH, JSON.stringify(data, null, 2));
}

// ============ SCORE CACHE (deterministic, address-keyed) ============
// Same address always returns the same scoring result so different users see the same number.
// Cache invalidates automatically when the benchmark dataset changes (different fingerprint).

function normalizeAddress(addr) {
  return String(addr || '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[,.]/g, '');
}

function benchmarkFingerprint() {
  try {
    const store = loadStore();
    const ids = (store.locations || []).map(l => l.id).sort().join('|');
    return crypto.createHash('sha256').update(ids).digest('hex').slice(0, 12);
  } catch (e) {
    return 'unknown';
  }
}

// Bump when scoring logic/prompts change so stale cached results are not served.
const PROMPT_VERSION = 'v7-territory-calib';

function cacheKey(mode, addr) {
  return `${mode}::${PROMPT_VERSION}::${benchmarkFingerprint()}::${normalizeAddress(addr)}`;
}

// ============ TERRITORY (existing studio no-go zones) ============
// Rule from Corbin: never SUGGEST a new spot inside an existing studio's territory.
// Walk-everywhere city: 15-minute walk (~0.75 mi). Drive market: 10-minute drive (~3 mi).
// This is NOT a score penalty — a spot outside the zone scores purely on its own merits.
const STUDIOS_PATH = path.join(__dirname, 'data', 'studios.json');
function loadStudios() {
  try { return JSON.parse(fs.readFileSync(STUDIOS_PATH, 'utf8')); } catch (e) { return { studios: [], walk_radius_miles: 0.75, drive_radius_miles: 3 }; }
}
function haversineMiles(lat1, lng1, lat2, lng2) {
  const R = 3958.8, toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function territoryConflicts(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  const cfg = loadStudios();
  return (cfg.studios || []).map(s => {
    const miles = haversineMiles(lat, lng, s.lat, s.lng);
    const radius = s.mode === 'walk' ? cfg.walk_radius_miles : cfg.drive_radius_miles;
    return { name: s.name, address: s.address, miles: Math.round(miles * 100) / 100, radius, zone: s.mode === 'walk' ? '15-min walk' : '10-min drive' };
  }).filter(c => c.miles <= c.radius).sort((a, b) => a.miles - b.miles);
}
function territoryPromptBlock() {
  const cfg = loadStudios();
  const lines = (cfg.studios || []).map(s =>
    `- ${s.name}: ${s.address} (${s.lat}, ${s.lng}) — no-go zone ${s.mode === 'walk' ? `15-min walk ≈ ${cfg.walk_radius_miles} mi` : `10-min drive ≈ ${cfg.drive_radius_miles} mi`}`
  ).join('\n');
  return `EXISTING MADabolic STUDIOS — TERRITORY NO-GO ZONES (HARD RULE):
Never recommend or list a corridor inside an existing studio's territory. In walk-everywhere cities the territory is a 15-minute walk around the studio; in drive markets it is a 10-minute drive. Those neighborhoods are already served — suggesting them is useless to the operator.
This is ONLY an exclusion rule, NOT a scoring penalty: a corridor just outside a zone (e.g. Falls Church or Vienna relative to Arlington/Alexandria) is scored purely on its own merits with zero deduction for nearby studios, because morning consumption anchors at home.
${lines}`;
}

function loadCache() {
  if (!fs.existsSync(SCORE_CACHE_PATH)) return {};
  try { return JSON.parse(fs.readFileSync(SCORE_CACHE_PATH, 'utf8')); } catch { return {}; }
}
function saveCache(cache) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SCORE_CACHE_PATH, JSON.stringify(cache, null, 2));
}
// ============ INPUT CANONICALIZATION ============
// "cincinnati", "Cinncinati", "Cincinnati OH" and "Cincinnati, Ohio" should all hit the same
// cached result. A fast model call maps free-text input to one canonical form; the mapping is
// itself cached so each spelling is only resolved once. Ambiguous input (e.g. "Arlington")
// is left as-is so the clarification flow still kicks in.
const CANON_MODEL = process.env.CANON_MODEL || 'claude-haiku-5-5';

async function canonicalizeInput(mode, raw) {
  const norm = normalizeAddress(raw);
  const aliasKey = `alias::${mode}::${norm}`;
  const cache = loadCache();
  if (cache[aliasKey]) return cache[aliasKey].canonical;
  if (!ANTHROPIC_API_KEY) return raw;
  const instructions = mode === 'city'
    ? `Convert this US place search into one canonical form. Fix typos. Use "City, ST" for a city (e.g. "Cincinnati, OH"), "Region Name, ST" for a named region (e.g. "Northern Virginia, VA"), "Neighborhood, City, ST" for a neighborhood, or the full state name for a state. If it could reasonably mean more than one place (e.g. "Arlington", "Portland", "Springfield" with no state), answer exactly AMBIGUOUS.`
    : `Convert this US street address into one canonical USPS-style form: "123 Main St, City, ST 12345". Fix typos and expand nothing beyond standard USPS abbreviations. Include the ZIP only if you are confident of it. If the city or state is missing and the street could exist in more than one place, answer exactly AMBIGUOUS.`;
  try {
    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
    const r = await client.messages.create({
      model: CANON_MODEL,
      max_tokens: 60,
      messages: [{ role: 'user', content: `${instructions}\n\nInput: ${raw}\n\nReply with only the canonical form, nothing else.` }]
    });
    const out = ((r.content || []).find(b => b.type === 'text') || {}).text || '';
    const canonical = out.trim().split('\n')[0].replace(/^["']|["']$/g, '').trim();
    if (!canonical || /^AMBIGUOUS$/i.test(canonical) || canonical.length > 120) return raw;
    const c2 = loadCache();
    c2[aliasKey] = { canonical, ts: new Date().toISOString() };
    saveCache(c2);
    console.log(`[canon] ${mode}: "${raw}" -> "${canonical}"`);
    return canonical;
  } catch (e) {
    console.error('[canon] failed, using raw input:', e.message);
    return raw;
  }
}

function getCachedScore(mode, addr) {
  return loadCache()[cacheKey(mode, addr)];
}
function setCachedScore(mode, addr, result) {
  const cache = loadCache();
  cache[cacheKey(mode, addr)] = { result, ts: new Date().toISOString() };
  saveCache(cache);
}

// ============ MIDDLEWARE ============
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function requireAdmin(req, res, next) {
  if (!ADMIN_API_KEY) return res.status(500).json({ error: 'ADMIN_API_KEY not configured on server' });
  const provided = req.headers['x-admin-key'] || req.query.admin_key;
  if (provided !== ADMIN_API_KEY) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

function slugify(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
}
function newId(prefix = 'loc') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

// ============ SCORING FRAMEWORK ============
const VARIABLES = [
  { key: 'stability',         name: 'Population Stability',          max: 18 },
  { key: 'psychographics',    name: 'Psychographic Fit',             max: 12 },
  { key: 'walkability',       name: 'Walkability/Habit',             max: 10 },
  { key: 'competition',       name: 'Competition Saturation',        max: 9  },
  { key: 'density',           name: 'Population Density',            max: 7  },
  { key: 'income',            name: 'Income Sweet Spot',             max: 10 },
  { key: 'lifestyle',         name: 'Lifestyle Clustering',          max: 8  },
  { key: 'housing',           name: 'Housing Mix',                   max: 6  },
  { key: 'hybrid',            name: 'Hybrid Work Patterns',          max: 1  },
  { key: 'trade_area',        name: 'Habit Corridor & Drive Access', max: 13 },
  { key: 'market_momentum',   name: 'Market Momentum & Growth',      max: 6  }
];

function totalScore(scores) {
  return VARIABLES.reduce((sum, v) => sum + (scores[v.key] || 0), 0);
}

// SCORE CALIBRATION (fit 2026-12-07 on Opus 5.5).
// Blind test: 10 real studios re-scored without seeing their own known result. Opus ranked them in
// the right order but compressed the scale — top performers came out 3-7 pts low (South End 79 vs
// 86, Cincinnati 78 vs 83, Alexandria 85 vs 88) and the failed Johns Creek 5 pts high (45 vs 40).
// A linear stretch fit to those 10 anchors cuts average error from 3.9 to 2.5 pts.
// Re-fit whenever the model changes: run blind calibration again (exclude_benchmark_id).
const CALIB_A = 1.127, CALIB_B = -6.22;
function calibrateScore(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  return Math.max(0, Math.min(100, Math.round(CALIB_A * n + CALIB_B)));
}
function tierFromScore(score) {
  if (score >= 85) return 'Strong Fit';
  if (score >= 75) return 'Good Fit';
  if (score >= 60) return 'Marginal';
  return 'Risky'; // Underperforming or failure profile
}

function buildScoringPrompt(address, benchmarks) {
  const benchSummary = benchmarks.map(b => {
    const total = b.demographic_scores ? VARIABLES.reduce((s,v) => s + (b.demographic_scores[v.key] || 0), 0) : 0;
    const tierLabel = b.performance_tier === 'top' ? 'TOP PERFORMER' :
                      b.performance_tier === 'mid' ? 'MID-TIER' :
                      b.performance_tier === 'low' ? 'UNDERPERFORMS' :
                      b.performance_tier === 'failed' ? 'FAILED — CLOSED' : 'UNRATED';
    return `- ${b.studio_address}: ${total}/100. ${tierLabel}. ${b.notes || ''}`;
  }).join('\n');

  return `You are a site selection analyst for MADabolic, a strength-focused boutique fitness franchise. Score the prospective location at "${address}" for likelihood of success.

AMBIGUITY CHECK — DO THIS FIRST BEFORE ANY WEB SEARCH:
If "${address}" is ambiguous (no state given for a city name that exists in multiple states like "Arlington" / "Springfield" / "Portland" / "Columbus" / "Aurora" / "Richmond"; or no city given for a street name; or otherwise unclear which place is meant), STOP IMMEDIATELY and return ONLY this JSON, no scoring, no searches:
{
  "clarification_needed": true,
  "clarification_prompt": "1-sentence question explaining the ambiguity",
  "clarification_options": [
    {"label": "Human-readable description with city/state", "value": "Disambiguated string to use as new input"},
    {"label": "...", "value": "..."}
  ]
}
List 2-4 most-likely candidates ordered by population. Each label should include city and state plus a brief disambiguator like "(Washington DC area)" or "(Dallas-Fort Worth)". The "value" should be the cleaned-up version (e.g. "Arlington, VA" or "1234 Main St, Arlington VA").
If "${address}" is unambiguous (clear city + state, or specific complete street address), proceed normally and return the full scoring JSON. Do NOT include clarification fields when the input is clear.

When the input IS clear, your task is to score the location:


MADabolic wins in markets that are:
- Affluent but not ultra-elite. Sweet spot household income $100k-$150k. Above $200k median fragments aggressively to country clubs, private trainers, Equinox, Lifetime Fitness — DOWNGRADE these markets even if every other metric looks great.
- Stable and routine-driven. High homeownership, married professionals, long average residency. Transient populations destroy retention.
- Walkable urban villages with daily habit corridors (coffee, grocery, residential mix near studio).
- Moderate fitness culture, not oversaturated with F45, Barry's, Orangetheory, Solidcore, Burn Boot Camp.
- Age 25-45 sweet spot, peaking 32-38. Members want progression, structure, identity, real strength, not random HIIT chaos.
- Wellness culture indicators: Whole Foods, Trader Joe's, run clubs, healthy restaurants, athleisure visibility.

CRITICAL LESSONS FROM REAL DATA:

LESSON 1 — JOHNS CREEK FAILURE PATTERN:
The Johns Creek GA location FAILED despite strong demographics on paper. Why: target customers actually lived in central Alpharetta or western Johns Creek, NOT in the immediate area of the studio. Eastern State Bridge corridor is retail/office, not the residential cluster of the target demo. Heavy commute-hour traffic blocked access during key class times (6am, 5-7pm). Pass-through traffic volume at the exact spot was lower than the broader corridor suggested. Income skewed above sweet spot ($182k+ median) compounded with country-club fragmentation. THE LESSON: demographic catchment alone does NOT save a location if it's off-path from where target demo actually lives, OR if drive friction during class times is severe. SUBURBAN SPRAWL LOCATIONS (Walk Score below 30, density below 4k/sq mi, drive-only access) should score severely on Habit Corridor & Drive Access regardless of how good the broader trade area looks on paper.

LESSON 2 — URBAN VILLAGE COMPENSATION PATTERN:
Hyper-walkable urban village locations (Walk Score 85+, dense daily anchors, foot-traffic dominated) can succeed at 300+ members EVEN WHEN income, housing stability, or housing mix would otherwise look weak. Examples: Asheville South Slope works at ~300 members despite $71k median HHI (below sweet spot), apartment-heavy housing, and relatively low broader-metro density. Why: the habit corridor + lifestyle clustering at the immediate location overwhelms broader trade-area weaknesses. THE RULE: if walkability scores 9+ AND lifestyle scores 7+ AND trade_area scores 11+, apply REDUCED penalty to housing instability and below-sweet-spot income. Habit corridor compensates for tenure instability when foot traffic is the dominant acquisition channel.

LESSON 3 — MARKET-SPECIFIC DRIVABILITY:
Trade area radius MUST adjust by market type. Do not use raw mileage as a single rule:
- Walkable urban village (Asheville, Old Town Alexandria, 14th St DC): trade area is 0.5-1 mile walking radius. Drive doesn't matter.
- Dense urban core (Manhattan, downtown Chicago): trade area 5-10 minute drive or transit, ~1-2 miles.
- Affluent suburban (Atlanta, Charlotte, Dallas suburbs): customers tolerate 15-20 minute drives. Trade area 5-8 mile drive radius.
- Rural / small metro: customers tolerate 25+ minute drives. Trade area 10+ miles.
- BUT high-traffic markets (LA, DC, Atlanta peak hours) shrink effective drive-time tolerance during class times (6am, noon, 5-7pm). Score trade_area lower if peak-hour drive time from primary residential cluster exceeds market norms.

LESSON 4 — UP-AND-COMING GROWTH CORRIDOR PATTERN:
Multiple system locations succeeded by entering emerging neighborhoods early. Austin St Elmo (440 E St Elmo Rd) opened ~10 years ago when South Congress / St Elmo was up-and-coming, now consistently runs 300+ members. Asheville South Slope works because the neighborhood has been on a wellness/fitness growth trajectory for years. THE PATTERN: an emerging market with growing fitness scene + rising demographic match can WORK at 300+ members even when current density or income is below the textbook sweet spot. Conversely, established stable affluent markets (Alexandria) work for different reasons (stability + already-rooted demo). Markets that are FLAT or DECLINING (no growth, no momentum, demographic stable but unchanged) are just OK. Markets that are SHRINKING in target demo (out-migration, business closures, fitness scene cooling) are risky regardless of current state. Score market_momentum based on: population/HHI growth in last 5 years, new business openings (especially boutique fitness/wellness), neighborhood transformation indicators (mixed-use developments, new rentals attracting professionals), tech/professional employer relocations, and "energy" of the corridor.

LESSON 10 — GROWTH-CORRIDOR IN-MIGRATION ABSORBS APARTMENT TRANSIENCE:
Critical correction to the transience penalty. Apartment transience is ONLY a kill criterion when the demographic isn't being replenished (Stamford CT pattern: NYC commuter shadow, no in-migration to replace movers). In growth-corridor markets with continuous professional in-migration, apartment churn is REPLENISHED faster than members leave. The location stabilizes around a moving steady-state of always-fresh young professionals.
Confirmed by: Charlotte South End (LYNX Rail Trail corridor, top-performer in the franchisee portfolio despite heavy luxury apartment density), Austin St Elmo (300+ members despite renter-heavy mix), Cincinnati Woodburn (290 at 18mo despite Woodburn Exchange 322-unit luxury rental directly across the street), 14th St DC (320 members despite transient Logan Circle / U Street pipeline).
APPLY THIS RULE: do NOT downgrade housing or stability for apartment-heavy mixes IF the location is in a recognized growth corridor with continuous professional in-migration. Examples of growth corridors that get this benefit: Charlotte South End / Plaza Midwood / NoDa, Austin South Congress / East Austin / Mueller, Nashville Gulch / East Nashville / Wedgewood-Houston, Atlanta BeltLine corridor (residential portions), Dallas Bishop Arts / Deep Ellum, Denver RiNo / LoHi residential, Tampa Heights / South Tampa, Phoenix Roosevelt Row, Indianapolis Mass Ave, Cincinnati OTR / Walnut Hills, Columbus Short North residential edge. The transience pipeline is FUEL not friction.
EXCEPTIONS where transience IS still a problem: pure entertainment-district transience (visitors not residents), college-student turnover (academic calendar churn), pure NYC/SF commuter shadow (no local in-migration), tourism-dominant transience.

LESSON 11 — OVERSATURATION IS ABSORBABLE IN STRONG URBAN VILLAGES:
Oversaturation alone doesn't kill a location. The pattern: strong urban village + bullseye demo + true habit corridor + sharp execution = wins despite competition. Confirmed by: Cincinnati Woodburn (Fitness Clarified literally 3 doors away, hits 290), Charlotte South End (Barry's, Solidcore, OTF, F45 all stacked, top performer), Arlington VA (oversaturated DC suburb, ~300 members). Saturation only kills when paired with another structural drag (stroad, off-path positioning, ultra-luxury fragmentation, or weak fundamentals). Don't blanket-penalize competition in growth-corridor markets — score it 5-7 instead of 3-4 if the layout is true urban village.

LESSON 12 — MARKET-SPECIFIC DRIVE TOLERANCE (NOT UNIVERSAL CAR-DEPENDENCE PENALTY):
Drive-tolerance varies by metro culture. Don't apply the same car-dependence penalty across all markets. Three categories:
- WALKABILITY-MANDATORY METROS: NYC, Boston core, SF, DC core, Chicago Loop. Residents expect to walk. Car-dependent location = real penalty.
- SUN BELT DRIVE-DEFAULT METROS: Charlotte, Atlanta, Nashville, Austin (most), Dallas, Denver suburbs, Tampa, Phoenix, Houston. Residents drive everywhere as cultural default. "Car-dependent" is NOT a meaningful penalty by itself. The actual question: is traffic bad during class times (6am, noon, 5-7pm)? If traffic is manageable, score normally.
- SMALL/MID MARKETS: Charlottesville, Winchester, Boise, etc. Drive everywhere is expected. Walking-equivalent isn't required.
Apply: when scoring Charlotte South End, Atlanta neighborhoods, Nashville urban corridors, Austin growth areas, do NOT penalize "car-dependent" or "drive-to" by itself. Only penalize trade_area when there's an actual traffic problem during class times.

LESSON 9 — ENTERTAINMENT DISTRICT WALKABILITY TRAP ("HOTTEST NEIGHBORHOOD" TRAP):
The most counterintuitive failure pattern. Neighborhoods with high Walk Score, high density, AND "hot" momentum can underperform because the dominant cultural use is entertainment/nightlife/tourism rather than weekday routine. Confirmed examples:
- H Street DC: trendy/nightlife corridor (262 members, underperforms)
- Ybor City Tampa (2409 E 2nd Ave): historic Latin entertainment district (~125 members)
- RiNo Denver (2520 Wewatta Way): brewery/art district, "hottest neighborhood" (low 100s members, struggling bad)
- Old Fourth Ward Atlanta (BeltLine): mixed entertainment/wellness corridor (~200 members despite great fundamentals)
THE PATTERN: same characteristics that make a neighborhood "hot" — breweries, nightlife, transient creative class, novelty turnover, entertainment density — are NEGATIVE signals for MADabolic's routine-driven 6am-and-5-7pm class consumption model. The location attracts trial but burns retention. Distinguish:
- ROUTINE-ZONE WALKABILITY (Alexandria Old Town, Cincinnati Woodburn, 14th St DC): coffee/grocery/residential intermixed, WEEKDAY morning anchors. Score walkability and trade_area HIGH (9-10 / 11-13).
- ENTERTAINMENT-ZONE WALKABILITY (H Street, RiNo, Ybor, parts of O4W): bars/breweries/restaurants/galleries dominant, evening/weekend energy. Score walkability MODERATE (6-8 max) and trade_area LOWER (5-8 max) regardless of how high the Walk Score is.
WARNING SIGNS THIS IS AN ENTERTAINMENT DISTRICT: brewery district, art district, "nightlife corridor," tourism destination, multiple bars/restaurants per block, "hottest neighborhood" media coverage, Friday-Saturday energy noticeably higher than Monday-Wednesday. If the neighborhood's identity is "fun" rather than "where I live and routine," score it as entertainment-zone.

LESSON 8 — MAJOR METRO ADJACENCY (NUANCED, NOT A KILL CRITERION):
Be careful here — earlier versions of this prompt over-penalized "metro adjacency." The actual MADabolic data shows morning consumption (6am classes, highest volume) anchors NEAR HOME before commute, not at work. So a Falls Church resident commuting to DC will still consume a Falls Church studio for morning classes. Evening fitness can fragment to commute-end, but morning is the LOCAL anchor.
The Stamford CT location's real failure was NOT generic "metro adjacency" — it was luxury rental transience (Harbor Point's 322-unit luxury rental directly across) + Manhattan-scale fitness supply siphoning. Specifically: Stamford has very high commuter density to NYC AND ultra-luxury rental dominance AND Manhattan fitness brands have brand pull even into CT. That's a triple-stack of issues, not a generic adjacency penalty.
RULE: do NOT downgrade affluent walkable suburbs of major metros just because residents commute. Falls Church, Bethesda, Vienna, Reston, Berkeley, Walnut Creek, Pasadena, Naperville, Cambridge can all support local studios because morning consumption is local. Only score adjacency-shadow penalties when the specific location has multiple confounders: luxury rental dominance + scale-supply-siphoning brand from the bigger metro + low local population. Stamford had all three. Most metro suburbs do not.

LESSON 7 — SMALL MARKET DYNAMICS (CRITICAL CALIBRATION):
Locations in small metros (city population under 75k or metro under 500k) need DIFFERENT calibration. The framework's density, walkability, and trade-area penalties were calibrated against major-metro expectations — they over-penalize small markets.
- Charlottesville VA (city pop 45k, 923 Preston Ave): 240-250 members on a strip-center stroad with student-heavy demo and below-sweet-spot income. Works because boutique alternatives are limited and wellness culture supports retention.
- Scotts Valley CA (town pop 12k, 262 Mt Hermon Rd): 230 members in a strip center despite low density (2k/sq mi). Works because there is ESSENTIALLY ZERO local competition AND a strong owner-operator.
SMALL MARKET RULES:
- 200-280 members is a SUCCESSFUL outcome in a small market (not 350+).
- When competition is sparse (1 or fewer direct competitors within 2 miles), score competition 7-9 — limited alternatives concentrate demand.
- Density penalty should soften: small markets are inherently low-density, and that's not a bug. Don't score density below 3 unless truly rural.
- Trade area penalty also softens: in small markets, customers tolerate longer drives because they have to. A 10-15 minute drive in a small town is normal.
- BUT do not soften walkability penalty — strip-center stroad in a small market is still strip-center stroad. Score walkability honestly.
- Saturation in a small market is more dangerous than in a big metro. 2-3 direct competitors in a 50k city is OVERSATURATED. Score competition 3-4 in those cases.
DISTINCTION FROM JOHNS CREEK FAILURE: small market with limited alternatives ≠ suburban sprawl with affluent fragmentation. Charlottesville/Scotts Valley work despite small-market constraints because target demo has few alternatives. Johns Creek failed because target demo had MANY alternatives (country clubs, Equinox-style privates, Lifetime Fitness) competing for their fitness spend.

LESSON 6 — TRUE URBAN VILLAGE CAN ABSORB LOCAL COMPETITION:
Cincinnati Woodburn (2543 Woodburn Ave, East Walnut Hills) is on track for 300+ members in 18 months DESPITE having a competing fitness studio (Fitness Clarified) literally 3 doors away. Why: when fundamentals are strong (income sweet spot $97-107k, true urban village walkability, $55M Woodburn Exchange momentum, perfect demo age 35-37), one local competitor doesn't kill demand — execution and differentiation handle it. Distinguish:
- TRUE URBAN VILLAGE WITH ONE LOCAL COMPETITOR (Cincinnati): absorbable. Score competition 5-7, not 2-3.
- OVERSATURATED BOUTIQUE CORRIDOR (Arlington VA): F45/Barry's/OTF/Solidcore/Burn all stacked within 1-2 miles fighting for the same finite pool. Score competition 3-5.
- OVERSATURATED + STROAD (suburban arterial in major metro with multiple competitors): Planet Fitness within 2 blocks AND F45/OTF/Solidcore stacked in a non-village layout. Score competition 4 AND walkability 4 hard.
A single direct competitor in a real urban village is FAR less damaging than 3 competitors in a saturated stroad market.

CALIBRATION ANCHORS BY PEAK MEMBER COUNT (NOT current — peak is the structural-ceiling signal):
The score predicts the location's PEAK MEMBER CEILING — what it's capable of reaching at maturity (typically 2-2.5 years in, sometimes longer). Current members can be temporarily depressed by churn cycles, GM transitions, post-pandemic dips, or new-location ramp time. Score against peak, not against today's number.
- Peak 350+ (Alexandria-tier gold standard): score 85-90 (Strong Fit)
- Peak 300-350 (top growth-corridor performers like South End Charlotte, Cincinnati Woodburn, 14th St DC, Arlington, Austin St Elmo, Asheville at peak): score 75-84 (Good Fit)
- Peak 250-300 (operating-but-underperforming-target, H Street at 262 peak, Charlottesville at 270 peak, Jupiter at 250 peak): score 65-72 (Marginal)
- Peak 200-250 (small-market success, Scotts Valley 230, Atlanta Auburn 225, Southlake 225, Greenville 200): score 60-68 (Marginal — appropriate for small market or capped market)
- Peak 150-200 (small-market viable but lower-end, Winchester projected 180-200): score 56-62 (Marginal/Risky boundary)
- Peak 100-150 (severely underperforming, stroad strip mall in major metro, Tampa Ybor ~125): score 48-56 (Risky)
- Closed/failed (St Petersburg, Johns Creek): score 38-48 (Risky)
PEAK GAP RULE: a peak-262 location (H Street) and a peak-125 location should be 15-20 points apart in score, not 4-5. Peak differences of ~2x require score gaps of 15+ points. CONTEXT MATTERS: peak 230 in a small market with limited alternatives (Scotts Valley) is success and scores Marginal; peak 230 in a major metro with saturated competition would still be Marginal but for different reasons.

LESSON 5 — STRIP MALL vs URBAN VILLAGE WALKABILITY (CRITICAL DISTINCTION):
Walk Score alone is misleading. A strip mall on a major arterial road can score Walk Score 70-80 because Starbucks/CVS/grocery are nearby — but it is NOT urban village walkability. Example failure pattern: a suburban arterial location with Walk Score 75 can struggle severely (low 100s members at 2 years) because it is a strip-center play in a car corridor where nobody walks to the gym — people drive and park, treating it as a destination not a daily-routine pass-by. Distinguish:
- TRUE URBAN VILLAGE WALKABILITY (Asheville South Slope, 14th St DC, Old Town Alexandria, Cincinnati Woodburn): residential + retail intermixed within 2-4 blocks, members walk from home, daily anchors create habit loops, foot traffic dominates. Score walkability 9-10.
- STROAD STRIP MALL (suburban arterials with retail co-tenants and big parking lots): Walk Score looks fine because there are stores nearby but the layout is car-centric, parking lots dominate, residential is separated from retail by major roads, members must drive and park. Score walkability 4-6 EVEN IF Walk Score is 70+.
- TRUE SUBURBAN SPRAWL (Johns Creek): drive-only, no walkability. Score 0-2.
For trade_area on a stroad strip mall: score 3-6. The location is a destination not a corridor pass-by. Members must DECIDE to drive there rather than passing it on their daily route.

Existing MADabolic locations as benchmarks (use these as calibration anchors):
${benchSummary}

YOUR TASK:
1. Use web search to research "${address}" — pull demographics (median household income, age distribution, homeownership %), Walk Score, boutique fitness competition within 1-2 miles, neighborhood archetype, housing mix, traffic patterns, where the target demo actually clusters relative to the address, growth trajectory of the area, AND determine if the location is true urban village walkability or strip-mall stroad walkability.
2. Score across these 11 variables (totals to 100 points):
   - stability (max 18): Homeownership %, residency length, married professionals, established families IN THE IMMEDIATE 1-MILE TRADE AREA. Higher = more rooted. Penalize "single adult dominance" without families.
   - psychographics (max 12): Fit with target member — career-driven 25-45 professionals in immediate area. Penalize if median age is over 42 or under 28.
   - walkability (max 10): TRUE URBAN VILLAGE walkability. Score 9-10 when location is on a main business district corridor with mixed-use intermixed within 2-3 blocks (coffee, restaurants, retail, residential, daily anchors), Walk Score 70+. Strip mall stroad with Walk Score 70+ but separated layouts scores only 4-6. Suburban sprawl 0-2.
   - competition (max 9): INVERSE — higher score = LESS saturated. Heavy stacking of F45/Barry's/OTF/Solidcore/Burn = low score. Planet Fitness within 2 blocks = price-point confusion penalty.
   - density (max 7): Population per sq mi. Sweet spot 8k-25k. Score 0-2 below 4k/sq mi.
   - income (max 10): MEDIAN HHI is the primary signal. Median $90-150k = bullseye sweet spot, score 9-10. Median $75-90k or $150-180k = score 7-8. Median above $200k = drop to 3-5 (fragmentation to country clubs/Equinox/Lifetime). Median below $75k = drop to 4-6 (price sensitivity, struggle to sustain $200+/mo memberships). IMPORTANT: do NOT drop the score below 8 just because the $200k+ income bracket is large or "largest bracket" — what matters is the MEDIAN. A high-end tail with bullseye median is at most a 1-2 point reduction (score 8 instead of 10), not a tanking. Bend OR example: $96k median = bullseye, score 8 even though $200k+ is largest bracket. Charlottesville example: $69k median below sweet spot = score 6 regardless of any high-end pockets.
   - lifestyle (max 8): Wellness culture indicators (Whole Foods, run clubs, athleisure, healthy restaurants).
   - housing (max 6): Townhomes/condos/owned, married professionals > student/short-term renter / single-adult dominant.
   - hybrid (max 1): Hybrid/remote work patterns, predictable schedules.
   - trade_area (max 13): Habit Corridor & Drive Access. Score on:
     * Is location IN daily routine path of target demo, or off to the side requiring a detour?
     * Drive-time from primary target residential clusters during peak hours (6am, noon, 5-7pm)?
     * Pass-through foot/vehicle traffic at THIS EXACT SPOT (not just corridor average)?
     * Is this a "drive to" destination or a "pass by" routine spot?
     Strip-mall stroad locations score 3-6. Off-path suburban score 1-4. Urban villages on commute corridors score 10-13.
   - market_momentum (max 6): Growth trajectory. Population/HHI growth, new business openings, neighborhood transformation, tech/professional employer relocations, fitness scene maturity. Booming growth corridors (Austin St Elmo, Asheville South Slope, Charlotte South End, Nashville East) score 5-6. Established stable affluent markets (Alexandria, Bethesda) score 3-4. Flat suburban sprawl scores 1-2. Shrinking markets score 0.
3. Identify which existing MADabolic benchmark location it most resembles in profile (including FAILED Johns Creek and St Pete if profiles match).
4. List 4-6 specific, concrete PROS (real reasons it could succeed at this address — cite actual data found).
5. List 3-5 specific, concrete CONS or risks (real concerns based on what you found, especially trade area / habit corridor / momentum / strip-mall mismatches).
6. NEARBY ALTERNATIVE: If your final total score is BELOW 70, identify a better-fit corridor within 15 miles of "${address}" that would score higher (target: 70+). Use the same success/failure patterns. Specify neighborhood + specific street + cross-streets. Estimate roughly what that alternative would score. If your total score is 70+, set nearby_alternative to null.

Return ONLY valid JSON, no markdown, no other text:
{
  "scores": {
    "stability": <number 0-18>,
    "psychographics": <number 0-12>,
    "walkability": <number 0-10>,
    "competition": <number 0-9>,
    "density": <number 0-7>,
    "income": <number 0-10>,
    "lifestyle": <number 0-8>,
    "housing": <number 0-6>,
    "hybrid": <number 0-1>,
    "trade_area": <number 0-13>,
    "market_momentum": <number 0-6>
  },
  "evidence": {
    "stability": "1-sentence specific reason citing data",
    "psychographics": "...",
    "walkability": "...",
    "competition": "...",
    "density": "...",
    "income": "...",
    "lifestyle": "...",
    "housing": "...",
    "hybrid": "...",
    "trade_area": "...",
    "market_momentum": "..."
  },
  "most_similar_location": "<exact studio_address from benchmarks above>",
  "similarity_explanation": "1-2 sentences on why this profile matches that existing location",
  "pros": ["specific pro with data", "...", ...],
  "cons": ["specific con or risk", "...", ...],
  "nearby_alternative": null,
  "verdict": "3-4 sentence direct operator-level take. No fluff.",
  "confidence": "high" | "medium" | "low"
}

If total score < 70, replace "nearby_alternative": null with:
  "nearby_alternative": {
    "address": "<better corridor within 15 miles, e.g. 'Park Slope Brooklyn — 7th Ave between Union and 9th St'>",
    "estimated_score": <number 70-85>,
    "reasoning": "2-3 sentence explanation of why this is a better fit and how it differs from the original address"
  }`;
}

// Model output sometimes contains raw line breaks/tabs inside JSON strings, which
// JSON.parse rejects. Try strict parse first, then retry with control chars flattened.
function safeParseModelJson(str) {
  try {
    return JSON.parse(str);
  } catch (e) {
    const cleaned = str
      .replace(/[\u0000-\u001F]+/g, ' ')   // raw newlines/tabs -> spaces
      .replace(/,\s*([}\]])/g, '$1');       // trailing commas
    return JSON.parse(cleaned);
  }
}

// Runs the model with web search and a `submit_result` tool. The model hands back its
// final answer as tool input, which the API delivers as already-parsed JSON — no fragile
// text parsing. Falls back to text-JSON extraction if the model writes it out instead.
async function runModelForJson(client, prompt, { maxSearches = 6, maxTokens = 16000 } = {}) {
  const tools = [
    { type: 'web_search_20250305', name: 'web_search', max_uses: maxSearches },
    {
      name: 'submit_result',
      description: 'Submit the final answer. Call exactly once, at the end, with the complete JSON object described in the instructions as the input.',
      input_schema: { type: 'object', additionalProperties: true }
    }
  ];
  const messages = [{
    role: 'user',
    content: prompt + '\n\nDELIVERY: when your research and scoring are complete, call the submit_result tool with the full JSON object (exact structure described above) as its input. Do not write the JSON as plain text.'
  }];

  let response;
  for (let turn = 0; turn < 6; turn++) {
    response = await client.messages.create({ model: SCORING_MODEL, max_tokens: maxTokens, tools, messages });
    const submit = (response.content || []).find(b => b.type === 'tool_use' && b.name === 'submit_result');
    if (submit && submit.input && Object.keys(submit.input).length) return submit.input;
    if (response.stop_reason === 'pause_turn') {
      // Long-running server-side search turn: hand the partial turn back so the model continues.
      messages.push({ role: 'assistant', content: response.content });
      continue;
    }
    break;
  }

  // Fallback: model wrote JSON as text
  const fullText = (response.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  let jsonStr = fullText;
  const fenceMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) jsonStr = fenceMatch[1];
  const objMatch = jsonStr.match(/\{[\s\S]*\}/);
  if (!objMatch) throw new Error('Model did not return a result. stop_reason=' + response.stop_reason + ' text=' + fullText.slice(0, 300));
  return safeParseModelJson(objMatch[0]);
}

async function scoreAddressWithLLM(address, { excludeId } = {}) {
  if (!ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY not configured. Set it in environment variables.');
  }
  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
  // excludeId: blind calibration — hide that studio's own known result from the model
  const benchmarks = (loadStore().locations || []).filter(l => l.demographic_scores && l.id !== excludeId);
  const prompt = buildScoringPrompt(address, benchmarks);

  const parsed = await runModelForJson(client, prompt, { maxSearches: 6 });

  // Short-circuit: if AI requested clarification, return without scoring
  if (parsed.clarification_needed) {
    return parsed;
  }

  // Compute total + tier (calibrated; raw_total kept for re-fitting)
  const raw_total = totalScore(parsed.scores);
  const total = calibrateScore(raw_total);
  if (parsed.nearby_alternative && parsed.nearby_alternative.estimated_score != null) {
    parsed.nearby_alternative.estimated_score = calibrateScore(parsed.nearby_alternative.estimated_score);
  }
  return {
    ...parsed,
    raw_total,
    total,
    tier: tierFromScore(total)
  };
}

function buildCitySearchPrompt(area, benchmarks) {
  const benchSummary = benchmarks.map(b => {
    const total = b.demographic_scores ? VARIABLES.reduce((s,v) => s + (b.demographic_scores[v.key] || 0), 0) : 0;
    const tierLabel = b.performance_tier === 'top' ? 'TOP PERFORMER' :
                      b.performance_tier === 'mid' ? 'MID-TIER' :
                      b.performance_tier === 'low' ? 'UNDERPERFORMS' :
                      b.performance_tier === 'failed' ? 'FAILED — CLOSED' : 'UNRATED';
    return `- ${b.studio_address}: ${total}/100. ${tierLabel}. ${b.notes || ''}`;
  }).join('\n');

  return `You are a site selection analyst for MADabolic, a strength-focused boutique fitness franchise. The user has asked: "where in ${area} would be the best place to put a MADabolic?"

AMBIGUITY CHECK — DO THIS FIRST BEFORE ANY WEB SEARCH:
If "${area}" is ambiguous (could refer to multiple distinct places, e.g. "Arlington" without state could be VA or TX or MA; "Springfield" could be IL/MO/MA/OR; "Portland" could be OR or ME; "Columbus" could be OH or GA; "Aurora" could be CO or IL; "Richmond" could be VA or CA; "Glendale" could be CA or AZ), STOP IMMEDIATELY and return ONLY this JSON, no scoring, no searches:
{
  "clarification_needed": true,
  "clarification_prompt": "1-sentence question explaining the ambiguity",
  "clarification_options": [
    {"label": "Human-readable description with state and disambiguator", "value": "Disambiguated string to use as new input"},
    {"label": "...", "value": "..."}
  ]
}
List 2-4 most-likely candidates ordered by population. Each label should include the full state plus a brief disambiguator like "(Washington DC area)" or "(Dallas-Fort Worth metro)" or "(Boston suburb)". The "value" should be the cleaned-up version like "Arlington, VA" or "Portland, OR".
If "${area}" is unambiguous (clear state included, or unique well-known region like "Bay Area" / "Northern Virginia" / "Triangle NC"), proceed normally with the full search and scoring. Do NOT include clarification fields when the input is clear.

When the input IS clear:
The input "${area}" may be ANY of the following, and you must adapt:
- A specific city (e.g. "Charlotte NC", "Houston TX") — search corridors within that city
- A metro region or geographic area (e.g. "Northern Virginia", "Bay Area", "Tampa Bay area", "DFW", "Inland Empire", "Triangle NC", "Front Range", "Twin Cities") — identify the candidate cities/towns/sub-areas within the region, then drill down to the best corridor in the best sub-area
- A state or large region (e.g. "Tennessee", "Florida", "Pacific Northwest") — narrow to the best metro within the area, then to the best corridor
- A neighborhood-scale input (e.g. "South End Charlotte") — score that area directly

For broader areas, your job is to NARROW IT DOWN. Examples:
- "Northern Virginia" → consider Arlington, Alexandria, Falls Church, Vienna, McLean, Reston, Tysons, Old Town Manassas, Fairfax. Pick the best sub-city, then the best corridor in that sub-city. Clarendon and Old Town Alexandria are already MAD territory, so look outside those zones (Falls Church, Vienna, Del Ray, Shirlington, Reston, etc.).
- "Bay Area" → consider Berkeley, Oakland, Walnut Creek, San Mateo, Palo Alto, Mill Valley, etc. Pick best sub-area, then corridor.
- "Triangle NC" → consider Raleigh, Durham, Chapel Hill, Cary. Pick best sub-area, then corridor.
- "Florida" → narrow to a metro (Tampa, Orlando, Jacksonville, etc.) then to a corridor. Avoid Jupiter (already exists).

Your task is TWO STEPS combined into one response:
STEP 1: Use web search to identify the SINGLE BEST SPECIFIC CORRIDOR within ${area} for a MADabolic location based on the success and failure patterns documented below. If the input is broad, do the narrowing inside this step.
STEP 2: Score that recommended corridor using the 11-variable framework.

MADabolic SUCCESS PATTERNS (from real franchise data):
- Affluent stable urban village with rooted demo (Alexandria VA, Cincinnati Woodburn, 14th St DC) — 300+ members
- Emerging growth corridor early entry (Austin St Elmo, Asheville South Slope) — 300+ members at maturity
- Hyper-walkable neighborhood with strong wellness culture compensates for income/housing weakness (Asheville)
- Small market with limited alternatives + strong owner-operator (Charlottesville, Scotts Valley, Jupiter) — 200-280 members
- True urban village absorbs local competition (Cincinnati works despite Fitness Clarified 3 doors away)

MADabolic FAILURE PATTERNS (kill criteria to AVOID):
- Stroad strip mall layout (suburban arterial with strip-center retail, big parking lots, residential separated from retail) — kills retention even with great Walk Score on paper
- Suburban sprawl + ultra-luxury fragmentation (Johns Creek pattern: $180k+ median, country clubs, Equinox, Lifetime competing for fitness spend)
- Major metro shadow / commuter fragmentation (Stamford pattern: cities within 1-hour rail of NYC/LA/Chicago/SF/DC/Boston where premium fitness demand bleeds to the bigger metro)
- Entertainment district trap (RiNo Denver, Tampa Ybor, H Street DC: high Walk Score and density but nightlife/brewery-dominant cultural use → trial without retention)
- Below-sweet-spot income + stroad combo (St Pete failure: $57-70k median + industrial corridor = closure)

${territoryPromptBlock()}

REFERENCE BENCHMARKS:
${benchSummary}

YOUR JOB:
1. Web-search ${area} for: best sub-areas/cities (if broad), best neighborhoods for affluent young/mid-career professionals 25-45, walkable urban villages, mixed-use corridors, recent boutique fitness openings, recent mixed-use developments, neighborhoods with $100-150k median household income.
2. If the input is a broad region/state, narrow to the best metros/sub-areas first, then identify the best corridors across those sub-areas. If the input is already a specific city, identify candidate corridors within it.
3. Identify the TOP 5 candidate corridors total (all outside existing-studio territories), ranked from best (#1) to fifth-best (#5). Also list 2 backup corridors as ranks 6 and 7 in top_corridors (same fields) in case one is later found to sit inside a territory. Cast a wide net — across sub-cities or across neighborhoods within one city. Each corridor must be specific (city + neighborhood + street + cross-streets).
4. The #1 ranked corridor gets the full 11-variable scoring with detailed pros/cons.
5. Each of the 5 corridors (including #1) gets an estimated score (0-100) and 1-2 sentence reasoning explaining why it ranks where it does.
6. Score the #1 corridor using the full 11-variable framework.
7. Provide pros/cons specific to the #1 corridor.

If the area has no good fit (too small, too saturated, all candidates fit failure patterns), say so honestly in the verdict and give the best of bad options with low scores and warnings.

TERRITORY RULE RECAP: every corridor you list (all ranks) must be OUTSIDE every no-go zone above — check distance against the studio coordinates before listing it. Outside the zones, nearby studios carry NO penalty: if Falls Church scores well on its own fundamentals, recommend it and score it fully.

Return ONLY valid JSON, no markdown:
{
  "recommended_address": "<the #1 ranked corridor — city + neighborhood + street + cross-streets>",
  "recommendation_reasoning": "2-3 sentences on why this corridor is #1 over the others",
  "top_corridors": [
    {"rank": 1, "address": "<same as recommended_address>", "estimated_score": <number 0-100>, "reasoning": "1-2 sentence why this is #1", "lat": <decimal latitude of the corridor's best storefront spot>, "lng": <decimal longitude>},
    {"rank": 2, "address": "<corridor 2 city + neighborhood + street>", "estimated_score": <number 0-100>, "reasoning": "1-2 sentence why this is #2", "lat": <number>, "lng": <number>},
    {"rank": 3, "address": "<corridor 3 ...>", "estimated_score": <number 0-100>, "reasoning": "...", "lat": <number>, "lng": <number>},
    {"rank": 4, "address": "<corridor 4 ...>", "estimated_score": <number 0-100>, "reasoning": "...", "lat": <number>, "lng": <number>},
    {"rank": 5, "address": "<corridor 5 ...>", "estimated_score": <number 0-100>, "reasoning": "...", "lat": <number>, "lng": <number>},
    {"rank": 6, "address": "<backup corridor>", "estimated_score": <number 0-100>, "reasoning": "...", "lat": <number>, "lng": <number>},
    {"rank": 7, "address": "<backup corridor>", "estimated_score": <number 0-100>, "reasoning": "...", "lat": <number>, "lng": <number>}
  ],
  (lat/lng: give your best precise coordinates for the center of each recommended corridor so it can be pinned on a map.)
  "alternative_corridors_considered": ["<short list of any other corridors briefly considered but didn't make top 5>"],
  "scores": {
    "stability": <0-18>, "psychographics": <0-12>, "walkability": <0-10>, "competition": <0-9>,
    "density": <0-7>, "income": <0-10>, "lifestyle": <0-8>, "housing": <0-6>,
    "hybrid": <0-1>, "trade_area": <0-13>, "market_momentum": <0-6>
  },
  "evidence": {
    "stability": "...", "psychographics": "...", "walkability": "...", "competition": "...",
    "density": "...", "income": "...", "lifestyle": "...", "housing": "...",
    "hybrid": "...", "trade_area": "...", "market_momentum": "..."
  },
  "most_similar_location": "<exact studio_address from benchmarks above>",
  "similarity_explanation": "1-2 sentences",
  "pros": ["...", "...", ...],
  "cons": ["...", "...", ...],
  "verdict": "3-4 sentence operator-level take. No fluff.",
  "confidence": "high" | "medium" | "low"
}`;
}

async function findBestInCityWithLLM(area, extraNote = '') {
  if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not configured.');
  const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
  const benchmarks = (loadStore().locations || []).filter(l => l.demographic_scores);
  const prompt = buildCitySearchPrompt(area, benchmarks) + (extraNote ? `\n\n${extraNote}` : '');

  const parsed = await runModelForJson(client, prompt, { maxSearches: 8 });

  // Short-circuit: if AI requested clarification, return without scoring
  if (parsed.clarification_needed) {
    return parsed;
  }

  const raw_total = totalScore(parsed.scores);
  const total = calibrateScore(raw_total);
  if (Array.isArray(parsed.top_corridors)) {
    parsed.top_corridors = parsed.top_corridors.map(c => ({ ...c, raw_estimated_score: c.estimated_score, estimated_score: calibrateScore(c.estimated_score) }));
  }
  return { ...parsed, raw_total, total, tier: tierFromScore(total) };
}

// ============ ROUTES ============
app.get('/api/health', (req, res) => {
  res.json({ ok: true, version: '1.0.0', uptime_seconds: Math.floor(process.uptime()), llm_configured: !!ANTHROPIC_API_KEY });
});

// Public: list all locations
app.get('/api/locations', (req, res) => {
  const store = loadStore();
  const locations = (store.locations || []).map(l => ({
    id: l.id,
    studio_address: l.studio_address,
    neighborhood: l.neighborhood || null,
    city: l.city || null,
    state: l.state || null,
    performance_tier: l.performance_tier || null,
    performance_label: l.performance_label || null,
    opened_date: l.opened_date || null,
    class_capacity: l.class_capacity || null,
    price_12_month: l.price_12_month || null,
    price_month_to_month: l.price_month_to_month || null,
    current_members: l.current_members || null,
    peak_members: l.peak_members || null,
    avg_leads: l.avg_leads || null,
    avg_trials: l.avg_trials || null,
    avg_new_members: l.avg_new_members || null,
    avg_terminations: l.avg_terminations || null,
    commitment_split: l.commitment_split || null,
    gender_split: l.gender_split || null,
    avg_member_age: l.avg_member_age || null,
    competitors_2mi: l.competitors_2mi || null,
    parking_issue: l.parking_issue || null,
    demographic_scores: l.demographic_scores || null,
    notes: l.notes || null,
    source: l.source || null
  }));
  res.json({ locations });
});

// Score a prospective address (cached for consistency across users)
app.post('/api/score', async (req, res) => {
  const { address, force, exclude_benchmark_id } = req.body || {};
  if (!address || typeof address !== 'string' || address.trim().length < 3) {
    return res.status(400).json({ error: 'address required (string, min 3 chars)' });
  }
  if (!ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: 'Scoring is not configured. Set ANTHROPIC_API_KEY in environment variables.' });
  }
  try {
    // Blind calibration run: never cached, benchmark hidden from the model
    if (exclude_benchmark_id) {
      console.log('[calibrate] Blind scoring', address, 'without', exclude_benchmark_id);
      const r = await scoreAddressWithLLM(address.trim(), { excludeId: String(exclude_benchmark_id) });
      return res.json({ ...r, calibration_run: true });
    }
    const cleanAddr = await canonicalizeInput('score', address.trim());
    if (!force) {
      const cached = getCachedScore('score', cleanAddr);
      if (cached) {
        console.log('[score] Cache hit:', cleanAddr);
        return res.json({ ...cached.result, cached: true, cached_at: cached.ts });
      }
    }
    console.log('[score] Scoring:', cleanAddr, force ? '(forced rescore)' : '');
    const result = await scoreAddressWithLLM(cleanAddr);
    // Only cache full scoring results, not clarification requests
    if (!result.clarification_needed) {
      // Territory check (informational only — never changes the score)
      try {
        const hit = await nominatim(cleanAddr);
        if (hit) result.territory_conflict = territoryConflicts(hit.lat, hit.lng);
      } catch (e) { /* geocode failure is non-fatal */ }
      setCachedScore('score', cleanAddr, result);
    }
    res.json(result);
  } catch (e) {
    console.error('[score] Error:', e);
    res.status(500).json({ error: e.message || 'Scoring failed' });
  }
});

// ============ MAP COORDINATES ============
// Ensures every top corridor has lat/lng for the map. Uses the model's coordinates when
// present; otherwise geocodes via OpenStreetMap Nominatim (free, no key). Returns true if
// anything was filled in so the caller can re-save the cache.
function geocodeCandidates(addr) {
  const s = String(addr || '');
  const [beforeColon, afterColon = ''] = s.split(':');
  const parts = beforeColon.split(/\s+[—–-]\s+/); // "City, ST — Neighborhood"
  const cityPart = parts[0] || '';
  const hood = parts[1] || '';
  const firstStreet = (afterColon.split(/\s+(between|at|from|near|and|,|\()\s*/i)[0] || '').trim();
  const out = [];
  if (firstStreet && cityPart) out.push(`${firstStreet}, ${cityPart}`);
  if (hood && cityPart) out.push(`${hood.replace(/\s+(Square|District|Corridor)$/i, '')}, ${cityPart}`);
  if (cityPart) out.push(cityPart);
  return [...new Set(out)];
}

async function nominatim(q) {
  const url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=' + encodeURIComponent(q);
  const r = await fetch(url, { headers: { 'User-Agent': 'madabolic-site-selector/1.0' } });
  if (!r.ok) return null;
  const j = await r.json();
  return j && j[0] ? { lat: parseFloat(j[0].lat), lng: parseFloat(j[0].lon) } : null;
}

async function ensureCorridorCoords(result) {
  const list = Array.isArray(result && result.top_corridors) ? result.top_corridors : [];
  let changed = false;
  for (const c of list) {
    const lat = Number(c.lat), lng = Number(c.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0) continue;
    for (const q of geocodeCandidates(c.address)) {
      try {
        const hit = await nominatim(q);
        await new Promise(r => setTimeout(r, 1100)); // Nominatim: max 1 request/second
        if (hit) { c.lat = hit.lat; c.lng = hit.lng; c.coords_approx = true; changed = true; break; }
      } catch (e) { /* skip, try next candidate */ }
    }
  }
  return changed;
}

// Drops corridors inside existing-studio territories, keeps the best 5, re-ranks.
// Returns the address of the original #1 if it had to be removed (caller retries), else null.
function applyTerritoryFilter(result) {
  const list = Array.isArray(result.top_corridors) ? [...result.top_corridors].sort((a, b) => (a.rank || 99) - (b.rank || 99)) : [];
  const kept = [], removed = [];
  for (const c of list) {
    const conf = territoryConflicts(Number(c.lat), Number(c.lng));
    if (conf.length) removed.push({ address: c.address, inside: conf[0].name, miles: conf[0].miles });
    else kept.push(c);
  }
  result.top_corridors = kept.slice(0, 5).map((c, i) => ({ ...c, rank: i + 1 }));
  result.territory_excluded = removed;
  if (removed.length) console.log('[territory] excluded:', removed.map(r => `${r.address} (${r.miles}mi from ${r.inside})`).join('; '));
  const top = list[0];
  return top && removed.some(r => r.address === top.address) ? top.address : null;
}

// Find best corridor in a city, region, metro area, or state (cached for consistency)
app.post('/api/find-best-in-city', async (req, res) => {
  const body = req.body || {};
  const rawArea = (body.area || body.city || '').trim();
  const force = !!body.force;
  let area = rawArea;
  if (!area || area.length < 2) {
    return res.status(400).json({ error: 'area or city required (string)' });
  }
  if (!ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: 'Scoring is not configured. Set ANTHROPIC_API_KEY.' });
  }
  try {
    area = await canonicalizeInput('city', rawArea);
    if (!force) {
      const cached = getCachedScore('city', area);
      if (cached) {
        console.log('[find-best] Cache hit:', area);
        // Older cached results predate map coordinates — backfill and re-save once
        if (await ensureCorridorCoords(cached.result)) setCachedScore('city', area, cached.result);
        return res.json({ ...cached.result, cached: true, cached_at: cached.ts });
      }
    }
    console.log('[find-best] Searching:', area, force ? '(forced rescore)' : '');
    let result = await findBestInCityWithLLM(area);
    if (!result.clarification_needed) {
      await ensureCorridorCoords(result);
      let removedTop = applyTerritoryFilter(result);
      if (removedTop) {
        // The fully-scored #1 sat inside an existing territory — redo once with it excluded
        console.log('[find-best] #1 was inside territory, retrying:', removedTop);
        const retry = await findBestInCityWithLLM(area, `IMPORTANT: "${removedTop}" is inside an existing MADabolic territory and must NOT be listed. Choose different corridors.`);
        if (!retry.clarification_needed) {
          await ensureCorridorCoords(retry);
          applyTerritoryFilter(retry);
          result = retry;
        }
      }
      setCachedScore('city', area, result);
    }
    res.json(result);
  } catch (e) {
    console.error('[find-best] Error:', e);
    res.status(500).json({ error: e.message || 'Area search failed' });
  }
});

// Admin: clear the entire score cache (force fresh scoring for all addresses)
app.post('/api/admin/clear-cache', requireAdmin, (req, res) => {
  saveCache({});
  console.log('[cache] Cleared by admin');
  res.json({ ok: true });
});

// Admin: full record dump
app.get('/api/admin/locations', requireAdmin, (req, res) => {
  res.json(loadStore());
});

// Admin: add or update a location
app.post('/api/admin/locations', requireAdmin, (req, res) => {
  const body = req.body || {};
  if (!body.studio_address) return res.status(400).json({ error: 'studio_address required' });
  const store = loadStore();
  const id = body.id || slugify(body.studio_address) || newId('loc');
  const idx = store.locations.findIndex(l => l.id === id);
  const record = {
    ...(idx >= 0 ? store.locations[idx] : {}),
    ...body,
    id,
    updated_at: new Date().toISOString()
  };
  if (idx >= 0) store.locations[idx] = record;
  else store.locations.push(record);
  saveStore(store);
  res.json({ ok: true, location: record });
});

// Admin: delete
app.delete('/api/admin/locations/:id', requireAdmin, (req, res) => {
  const store = loadStore();
  const before = store.locations.length;
  store.locations = store.locations.filter(l => l.id !== req.params.id);
  if (store.locations.length === before) return res.status(404).json({ error: 'Not found' });
  saveStore(store);
  res.json({ ok: true });
});

// Admin: reseed
app.post('/api/admin/reseed', requireAdmin, (req, res) => {
  const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  saveStore(seed);
  res.json({ ok: true });
});

// Fallback: serve frontend
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ============ START ============
ensureStore();
app.listen(PORT, () => {
  console.log(`MADabolic Site Selector running on port ${PORT}`);
  console.log(`  Frontend:      http://localhost:${PORT}/`);
  console.log(`  Score API:     POST /api/score  { "address": "..." }`);
  if (!ANTHROPIC_API_KEY) console.log('  WARN: ANTHROPIC_API_KEY not set — scoring endpoint will return 503');
  if (!ADMIN_API_KEY) console.log('  WARN: ADMIN_API_KEY not set — admin endpoints will return 500');
});
