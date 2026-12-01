"""Merge views found by tools/build_topviews.html into data/topspots.json.

Each place in topspots.json is [name, lat, lng, sitelinks, kind]; a place with a view gets five more fields:
[..., pano, pano_lat, pano_lng, heading, pitch]. Places the build found no Street View for keep their five fields.

Views in tools/topview_overrides.json (keyed "ISO:place name") were picked by hand and win over the build's;
an override of null marks a place no Street View shows: it is saved with a pano of 0 and the app leaves it out.

Run:  python tools/merge_topviews.py path/to/topviews.json
"""
import json
import sys

ROOT = __file__.rsplit('tools', 1)[0]
views = json.load(open(sys.argv[1], encoding='utf-8'))
path = ROOT + 'data/topspots.json'
data = json.load(open(path, encoding='utf-8'))
overrides = json.load(open(ROOT + 'tools/topview_overrides.json', encoding='utf-8'))
found = missing = hidden = 0
for iso, spots in data.items():
    for i, spot in enumerate(spots):
        del spot[5:]  # drop an older view, if any
        key = f'{iso}:{spot[0]}'
        if key in overrides and overrides[key] is None:
            spot.append(0)  # checked by hand: no Street View shows it, so the app leaves it out
            hidden += 1
            continue
        v = overrides.get(key) or views.get(f'{iso}:{i}')
        if v:
            spot.extend(v)
            found += 1
        else:
            missing += 1
json.dump(data, open(path, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
print(f'{found} places have a view, {missing} have none, {hidden} are left out')
