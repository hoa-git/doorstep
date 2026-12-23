"""Build Doorstep's static data from Overture Maps (places + addresses) for the City of Atlanta area.

    python scripts/download.sh      # once: pulls the Overture extracts into data/
    python scripts/build_data.py    # writes public/data/{needs.json, streets.json, addr/*.json}

Everything the app shows comes out of this script, so the cleaning rules live here, in one place, with the reason for each.
"""
import duckdb, json, math, os, re, zlib
from collections import defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA, OUT = os.path.join(ROOT, 'data'), os.path.join(ROOT, 'public', 'data')
MIN_CONF = 0.6   # Overture's own confidence score. Below ~0.6 the sample was mostly stale or misfiled listings.
BUCKETS = 256    # address shards: the browser loads one ~10 KB file per street lookup, not 360k addresses up front

c = duckdb.connect()
P = f"read_parquet('{DATA}/places.parquet')"
BASE = f"""select names.primary as name, taxonomy.primary as cat, confidence as conf,
                  ST_X(geometry) as lon, ST_Y(geometry) as lat
           from {P}
           where names.primary is not null and coalesce(operating_status, 'open') not in ('permanently_closed', 'temporarily_closed')"""

# Full-service supermarkets. A renter asking "can I walk to groceries" means a real store, not a gas station or a
# corner market selling chips and lottery tickets, so the main score only counts these. Corner markets are shown
# separately so the app can say "only corner stores nearby", which is the honest answer in a lot of Atlanta.
SUPERMARKET = re.compile(r"^(publix|kroger|aldi|lidl|whole foods|trader joe|sprouts|the fresh market|food depot|save[- ]a[- ]lot|"
                         r"walmart (supercenter|neighborhood market)|target$|target (store|grocery)|h ?mart|super h mart|"
                         r"your dekalb farmers market|buford highway farmers market|city farmers market|piggly wiggly|"
                         r"savi provisions|lucky.?s market|harry.?s farmers market|patel brothers|super ?giant|food lion)\b", re.I)
NOT_A_STORE = re.compile(r"\b(inc|llc|ltd|group|wholesale|distribut|logistics|pharmacy|bakery|coffee|bar|deli|catering|"
                         r"products|supply|company|corporate|office)\b|,", re.I)

# Each daily need: which Overture categories count, plus a name filter where the category alone is too loose.
NEEDS = {
    'grocery':  dict(label='Supermarket', cats=None),  # by name, see SUPERMARKET
    'corner':   dict(label='Corner market', cats=['grocery_store', 'international_grocery_store', 'organic_grocery_store',
                                                  'convenience_store', 'asian_grocery_store', 'mexican_grocery_store']),
    'pharmacy': dict(label='Pharmacy', cats=['pharmacy', 'drugstore']),
    'transit':  dict(label='MARTA rail', cats=['train_station', 'public_transit_facility_or_service', 'metro_station']),
    'park':     dict(label='Park', cats=['park', 'dog_park', 'playground']),
    'coffee':   dict(label='Coffee', cats=['coffee_shop', 'cafe', 'coffee_roastery']),
    'gym':      dict(label='Gym', cats=['gym']),  # not sport_or_fitness_facility: it holds rooftop rides, golf and skate parks
    'doctor':   dict(label='Doctor or urgent care', cats=['primary_care_or_general_clinic', 'urgent_care_clinic',
                                                          'emergency_or_urgent_care_facility', 'public_health_clinic']),
    'laundry':  dict(label='Laundromat', cats=['laundromat']),
}
# MARTA rail stations inside the extract, matched by name to Overture records. Overture has most of them, but filed under
# train_station, metro_station, travel_service, rental_service, parking or luggage_storage, often 2 to 3 times, and its
# train_station category also holds freight yards, Amtrak and a Six Flags ride. A category filter got 31 rows with
# duplicates, junk ("Car 166") and gaps (Five Points, Lindbergh, Arts Center, Civic Center, Buckhead). So the station list
# is explicit: (display name, Overture name pattern, fallback lon/lat used only when Overture has no record, marked "hand").
MARTA_STATIONS = [
    ('Airport', r'^marta.{0,4}airport', None), ('College Park', r'college park.*(marta|station)', (-84.4489, 33.6509)),
    ('East Point', r'east point.*(marta|station)', None), ('Lakewood / Fort McPherson', r'lakewood', None),
    ('Oakland City', r'oakland city', None), ('West End', r'west end.*station', None), ('Garnett', r'^garnett station$', None),
    ('Five Points', r'five points.*(subway|marta) ?station', None), ('Peachtree Center', r'peachtree center.*station', None),
    ('Civic Center', r'civic center station', None), ('North Avenue', r'north ave(nue)? station', None),
    ('Midtown', r'midtown station', None), ('Arts Center', r'marta arts center', None), ('Lindbergh Center', r'^lindbergh buckhead$', None),
    ('Buckhead', r'buckhead marta', None), ('Lenox', r'marta.{0,4}lenox', None), ('Brookhaven / Oglethorpe', r'brookhaven marta', None),
    ('Chamblee', r'chamblee transit', None), ('H.E. Holmes', r'hamilton e\. holmes marta', None), ('West Lake', r'west lake station', None),
    ('Bankhead', r'bankhead marta', None), ('Ashby', r'ashby station', None), ('Vine City', r'vine city station', None),
    ('Dome / GWCC / State Farm Arena', r'dome-gwcc', None), ('Georgia State', r'^georgia state station$', None),
    ('King Memorial', r'king memorial', None), ('Inman Park / Reynoldstown', r'inman park / reynoldstown', None),
    ('Edgewood / Candler Park', r'edgewood / candler', None), ('East Lake', r'^east lake station$', None),
    ('Decatur', r'decatur transit station', None), ('Avondale', r'avondale.*(marta|transit)', (-84.2814, 33.7752)),
    ('Kensington', r'kensington station', None),
]

def meters(a, b):
    k = math.cos(math.radians((a[1] + b[1]) / 2))
    return math.hypot((a[0] - b[0]) * k, a[1] - b[1]) * 111_320

def dedupe(rows, radius):
    """Overture often has the same place 2 to 4 times from different sources. Keep the highest-confidence one per
    cluster: same need within `radius` meters and a shared first word, or the same MARTA stop under another name."""
    keep = []
    for r in sorted(rows, key=lambda r: -r['conf']):
        w = r['name'].split()[0].lower()
        if any(meters((r['lon'], r['lat']), (k['lon'], k['lat'])) < radius and (radius > 150 or k['name'].split()[0].lower() == w) for k in keep):
            continue
        keep.append(r)
    return keep

def build_needs():
    rows = [dict(zip(['name', 'cat', 'conf', 'lon', 'lat'], r)) for r in c.sql(BASE + f" and confidence >= {MIN_CONF}").fetchall()]
    out, counts = {}, {}
    for key, spec in NEEDS.items():
        if key == 'grocery':
            sel = [r for r in rows if SUPERMARKET.search(r['name']) and not re.search(r"pharmacy|bakery|coffee|bar\b|fuel|gas|liquor|cafe|warehouse|distribution|office|corporate|money|pickup|fuel|floral", r['name'], re.I)]
        else:
            sel = [r for r in rows if r['cat'] in spec['cats']]
        if key == 'doctor':  # Overture files therapists, dentists and med spas under general clinics; a renter means a GP or urgent care
            sel = [r for r in sel if not re.search(r"psycholog|psychiatr|counsel|therap|behavio|vein|vascular|injury|whiplash|allergy|cardio|orthop|dental|dentist|orthodon|chiropract|veterinar|animal|med ?spa|aesthetic|cosmetic|laser|weight|lab\b|imaging", r['name'], re.I)]
        if key == 'corner':
            sel = [r for r in sel if not SUPERMARKET.search(r['name']) and not NOT_A_STORE.search(r['name'])]
        if key == 'transit':  # explicit station table, see MARTA_STATIONS
            allrows = [dict(zip(['name', 'cat', 'conf', 'lon', 'lat'], r)) for r in c.sql(BASE).fetchall()]
            sel, hand = [], []
            for disp, pat, fallback in MARTA_STATIONS:
                hits = sorted([r for r in allrows if re.search(pat, r['name'], re.I)], key=lambda r: -r['conf'])
                if hits: sel.append(dict(hits[0], name=disp))
                elif fallback: sel.append(dict(name=disp, conf=1, lon=fallback[0], lat=fallback[1])); hand.append(disp)
                else: print('MISSING station:', disp)
            print('stations placed by hand:', hand)
        if key != 'transit': sel = dedupe(sel, 120)
        out[key] = [[r['name'].strip() + (' station' if key == 'transit' else ''), round(r['lon'], 5), round(r['lat'], 5)] for r in sel]
        counts[key] = len(out[key])
    return out, counts

ABBR = {'Northeast': 'NE', 'Northwest': 'NW', 'Southeast': 'SE', 'Southwest': 'SW'}
def street_name(s):
    # Overture mixes "SANDCREEK Drive Southwest" and "Peachtree Street Northeast": title-case the words, keep the
    # quadrant short (NE, SW) the way Atlantans write it.
    # Only quadrants stay upper case: "PONCE DE LEON" must become "Ponce De Leon", not "Ponce DE Leon".
    words = [w.upper() if w.upper() in ('NE', 'NW', 'SE', 'SW') else w.capitalize() for w in re.sub(r"\s+", " ", s.strip()).split(" ")]
    return " ".join(ABBR.get(w, w) for w in words)

def build_addresses():
    A = f"read_parquet('{DATA}/addresses.parquet')"
    rows = c.sql(f"""select street, number, min(ST_X(geometry)), min(ST_Y(geometry)), any_value(postcode)
                     from {A} where street is not null and number is not null and number <> ''
                     group by street, number""").fetchall()  # one point per street number: units collapse into the building
    by_street = defaultdict(list); zips = defaultdict(set)
    for street, number, lon, lat, pc in rows:
        s = street_name(street); by_street[s].append([number, round(lon, 5), round(lat, 5)])
        if pc: zips[s].add(pc[:5])
    buckets = defaultdict(dict); streets = []
    for s, addrs in by_street.items():
        b = zlib.crc32(s.lower().encode()) % BUCKETS
        addrs.sort(key=lambda a: (int(re.match(r"\d*", a[0]).group() or 0), a[0]))
        buckets[b][s] = addrs
        streets.append([s, b, len(addrs), sorted(zips[s])[:3]])
    streets.sort(key=lambda x: -x[2])
    os.makedirs(os.path.join(OUT, 'addr'), exist_ok=True)
    for b, d in buckets.items():
        with open(os.path.join(OUT, 'addr', f'{b}.json'), 'w') as f: json.dump(d, f, separators=(',', ':'))
    return streets, len(rows)

if __name__ == '__main__':
    c.execute("install spatial; load spatial;")
    os.makedirs(OUT, exist_ok=True)
    needs, counts = build_needs()
    meta = {k: v['label'] for k, v in NEEDS.items()}
    release = open(os.path.join(DATA, 'RELEASE')).read().strip() if os.path.exists(os.path.join(DATA, 'RELEASE')) else 'unknown'
    with open(os.path.join(OUT, 'needs.json'), 'w') as f: json.dump({'release': release, 'labels': meta, 'places': needs}, f, separators=(',', ':'))
    streets, n = build_addresses()
    with open(os.path.join(OUT, 'streets.json'), 'w') as f: json.dump(streets, f, separators=(',', ':'))
    print('needs:', counts); print('streets:', len(streets), 'addresses:', n)
