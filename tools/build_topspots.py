"""Build data/topspots.json — the best-known sights per covered country, ranked by Wikipedia language editions.

Uses only Wikidata's ordinary API (search + entity data), which keeps working when the Wikidata query service
is overloaded:
  1. the country's item, from its ISO code (P297);
  2. up to 500 sights in that country (P17) of known kinds (P31: museum, castle, cathedral, tower, …),
     most linked-to first (search sorted by incoming links);
  3. their number of sitelinks (language editions) — the fame signal — then coordinates and kind for the best.
Output per country, best first: [name, lat, lng, sitelinks, kind]

Run:  python tools/build_topspots.py
"""
import json, os, re, sys, time, urllib.error, urllib.parse, urllib.request

UA = 'Wanderdrop-build/1.0 (static data build for a hobby web page; low volume)'
API = 'https://www.wikidata.org/w/api.php'
ROOT = __file__.rsplit('tools', 1)[0]

KINDS = {
    'Q570116': 'Tourist attraction', 'Q1440300': 'Observation tower', 'Q12518': 'Tower', 'Q33506': 'Museum',
    'Q207694': 'Art museum', 'Q23413': 'Castle', 'Q16560': 'Palace', 'Q2977': 'Cathedral', 'Q163687': 'Basilica',
    'Q32815': 'Mosque', 'Q5393308': 'Buddhist temple', 'Q842402': 'Hindu temple', 'Q845945': 'Shinto shrine',
    'Q46169': 'National park', 'Q194195': 'Amusement park', 'Q43501': 'Zoo', 'Q4989906': 'Monument',
    'Q5003624': 'Memorial', 'Q174782': 'Square', 'Q12280': 'Bridge', 'Q11303': 'Skyscraper', 'Q39715': 'Lighthouse',
    'Q34038': 'Waterfall', 'Q57821': 'Fort', 'Q839954': 'Archaeological site', 'Q641226': 'Triumphal arch',
    'Q179700': 'Statue', 'Q16970': 'Church', 'Q153562': 'Opera house', 'Q167346': 'Botanical garden',
    'Q22698': 'Park', 'Q40080': 'Beach', 'Q2319498': 'Landmark', 'Q1081138': 'Historic site',
    'Q44539': 'Temple', 'Q108325': 'Chapel', 'Q44613': 'Monastery', 'Q160742': 'Abbey', 'Q12323': 'Dam',
}


def get(params, tries=6):
    # One request at a time, a second apart, backing off when the API asks us to (HTTP 429 / maxlag).
    q = API + '?' + urllib.parse.urlencode({**params, 'format': 'json', 'maxlag': '5'})
    for i in range(tries):
        time.sleep(1.0)
        try:
            with urllib.request.urlopen(urllib.request.Request(q, headers={'User-Agent': UA}), timeout=40) as r:
                d = json.load(r)
            if d.get('error', {}).get('code') == 'maxlag':
                time.sleep(10)
                continue
            return d
        except urllib.error.HTTPError as e:
            wait = int(e.headers.get('Retry-After') or 0) or 30 * (i + 1)
            print(f'  HTTP {e.code}; waiting {wait}s', flush=True)
            time.sleep(wait)
        except Exception:  # noqa: BLE001
            time.sleep(5 * (i + 1))
    return {}


def search(srsearch, limit=500, sort='incoming_links_desc'):
    d = get({'action': 'query', 'list': 'search', 'srsearch': srsearch, 'srlimit': limit, 'srsort': sort, 'srnamespace': 0})
    return [x['title'] for x in (d.get('query') or {}).get('search', [])]


def entities(ids, props):
    out = {}
    for i in range(0, len(ids), 50):
        d = get({'action': 'wbgetentities', 'ids': '|'.join(ids[i:i + 50]), 'props': props, 'languages': 'en'})
        out.update(d.get('entities') or {})
    return out


def claim_values(ent, prop):
    vals = []
    for c in (ent.get('claims') or {}).get(prop, []):
        v = (c.get('mainsnak') or {}).get('datavalue', {}).get('value')
        if v is not None:
            vals.append(v)
    return vals


def build(iso):
    country = search(f'haswbstatement:P297={iso}', limit=5, sort='relevance')
    if not country:
        return iso, []
    kinds = '|'.join(f'P31={q}' for q in KINDS)
    ids = search(f'haswbstatement:P17={country[0]} haswbstatement:{kinds}', limit=250)
    if not ids:
        return iso, []
    links = {i: len(e.get('sitelinks') or {}) for i, e in entities(ids, 'sitelinks').items()}
    best = sorted(ids, key=lambda i: -links.get(i, 0))[:90]
    ents = entities(best, 'labels|claims')
    kept = []
    for i in best:
        e = ents.get(i) or {}
        name = (e.get('labels') or {}).get('en', {}).get('value')
        coords = claim_values(e, 'P625')
        types = [v.get('id') for v in claim_values(e, 'P31') if isinstance(v, dict)]
        if not name or not coords or claim_values(e, 'P576'):  # no English name, no location, or demolished
            continue
        lat, lng = coords[0]['latitude'], coords[0]['longitude']
        if any(k[0] == name or (abs(k[1] - lat) < 0.0015 and abs(k[2] - lng) < 0.0015) for k in kept):
            continue
        kind = next((KINDS[t] for t in types if t in KINDS), 'Landmark')
        kept.append([name, round(lat, 5), round(lng, 5), links.get(i, 0), kind])
        if len(kept) >= 40:
            break
    return iso, kept


isos = re.findall(r"iso2: '([A-Z]{2})'", open(ROOT + 'js/countries.js', encoding='utf-8').read())
# Progress is saved after every country, so an interrupted build resumes where it stopped.
PARTIAL = ROOT + 'data/topspots.partial.json'
out = json.load(open(PARTIAL, encoding='utf-8')) if os.path.exists(PARTIAL) else {}
t0 = time.time()
for n, iso in enumerate(isos, 1):
    if out.get(iso):
        continue
    _, kept = build(iso)
    if kept:
        out[iso] = kept
        json.dump(out, open(PARTIAL, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    print(f'{n}/{len(isos)} {iso}: {len(kept)} spots ({time.time() - t0:.0f}s)', flush=True)
# Routes and networks that cross borders (e.g. the Way of Saint James) show up in many countries: drop them.
from collections import Counter
spread = Counter(x[0] for v in out.values() for x in v)
out = {iso: [x for x in v if spread[x[0]] < 3] for iso, v in out.items()}
if os.path.exists(PARTIAL) and len(out) >= len(isos) - 5:
    os.remove(PARTIAL)
json.dump(out, open(ROOT + 'data/topspots.json', 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
print('countries:', len(out), 'spots:', sum(len(v) for v in out.values()))
for iso in ['FR', 'JP', 'US', 'IT', 'GB', 'KE', 'PE', 'IN']:
    print(iso, ', '.join(x[0] for x in out.get(iso, [])[:10]).encode('ascii', 'replace').decode())
