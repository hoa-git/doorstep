# Doorstep

**Type an Atlanta address and see, in one card, which daily needs (supermarket, pharmacy, MARTA, park, doctor, laundromat) are within a 10, 15 or 20 minute walk, and compare two apartments side by side.**

Live: https://hoa-git.github.io/doorstep/

## Why this

Apartment listings say "walkable" about everything. Walk Score gives one number and doesn't tell you *what* is missing. A renter choosing between two leases has a concrete question: *if I live here, can I get groceries, a prescription and a train without a car?* In Atlanta that question has sharp answers. Inside the Beltline most needs are a short walk away; ten minutes further out you can be 45 minutes on foot from a real supermarket.

So Doorstep answers that question and nothing else:

- **One address → one card.** It shows a score (needs met out of needs counted), a plain verdict ("Car optional", "Plan on driving"), and for each need the nearest place and how many minutes away it is.
- **Two addresses → a comparison.** "A puts 3 more daily needs within a 15 min walk." This is the decision the renter is actually making.
- **Your needs, your walk.** You can uncheck needs that don't matter to you (no gym, no coffee) and switch between 10, 15 and 20 minutes.
- **Shareable link.** The URL carries both pins, the walk time and the needs, so you can text it to a partner or roommate.

## Choices worth calling out

| Decision | Why |
|---|---|
| A **supermarket** is not a **corner market** | This is the biggest way a naive count misleads. Overture's `grocery_store` mixes Publix with gas-station marts. Only recognised full-service grocers count toward the score. Corner markets are still reported ("No supermarket within 15 min, only 8 corner markets"), because that is the honest answer for a lot of the city. |
| An **explicit MARTA station table** | Overture files MARTA stations under six categories, often 2 or 3 times each, and its `train_station` category also contains freight yards, Amtrak and a Six Flags ride. A category filter produced duplicates, junk and missing stops (Five Points, Lindbergh, Arts Center). The 32 stations in the extract are listed by name and matched to Overture records. Two stations have no record (College Park, Avondale), so they are placed by hand, and the build log says so. |
| **Number-aware address search** | There are five streets named "Ponce De Leon Avenue" in the extract. Typing "675 Ponce De Leon Ave" now goes to the street where 675 exists. If a number isn't on record, the pin moves at most about one block (100 numbers); beyond that the app says "not found" instead of quietly dropping the pin 3 km away (an early version did exactly that). |
| **Works without the map** | If WebGL is missing or the tile server is down, search and the cards still work and the map area explains why it is blank. The card is the product; the map is support. |
| **Bounded on purpose** | The data covers the City of Atlanta plus a margin (the dashed box). Clicking outside it says so, instead of showing a confident "0/8". |

## Trade-offs and what I cut

- **Walk time is estimated, not routed.** Minutes = straight-line distance × 1.3 (detour for real streets) ÷ 80 m/min. On Atlanta's street grid this lands within a few minutes of a real route and leans long, but it ignores barriers such as the Downtown Connector, rail lines and parks without paths. Next step: precompute walking isochrones with OSRM or Valhalla on OSM data for the address grid. I cut it because it adds a routing server, or about 100 MB of precomputed data, for a modest gain in accuracy.
- **The data is as fresh as Overture.** Places come from Overture release `2026-12-16.0`. I filter on Overture's confidence (≥ 0.6) and drop closed places, but a listing can still be stale. The footer says to check before you sign.
- **Category noise remains.** I removed the obvious mis-filings: therapists, dentists and vein clinics under "doctor"; Kroger fuel and money counters under "supermarket"; rooftop rides under "gym". There is still a long tail, for example a gallery tagged as a café. A real product would need a feedback button ("this isn't a pharmacy") feeding an exclusion list.
- **No addresses means no search.** Search uses Overture's address theme (≈246k street numbers in the extract). Where a building isn't on record, you can click the map instead.
- **Cut:** a crime/safety layer (sensitive, easy to misuse, and not in Overture); rent data; bus stops (MARTA bus frequency matters more than stop location and isn't in Overture); accounts and saved searches (the shareable URL covers the real need).

## How it is built

```
Overture Maps (GeoParquet, bbox -84.56,33.64,-84.25,33.90)
   │  scripts/download.sh      overturemaps CLI: place + address themes, ~50 MB
   ▼
scripts/build_data.py           DuckDB: filter, classify, dedupe, clean names
   │   public/data/needs.json      9 need groups, ~2,600 places (49 KB gzipped)
   │   public/data/streets.json    7,988 street names for autocomplete (84 KB gzipped)
   │   public/data/addr/N.json     256 shards of street numbers; one ~10 KB file per lookup
   ▼
Static site (Vite + TypeScript + MapLibre GL, OpenFreeMap tiles) on GitHub Pages
```

There is no server. All the scoring runs in the browser over about 2,600 points, which takes under a millisecond per address. Static hosting keeps it free, fast and impossible to break at 2am.

- `scripts/build_data.py`: every data-cleaning rule, each with its reason, in one place.
- `src/core.ts`: all the logic (walk model, scoring, address parsing and matching, URL state), with no DOM, so it can be tested.
- `src/core.test.ts`: tests for the parts that must be right: a corner market is not a supermarket; the pin never moves more than a block; streets with the typed number rank first; share links round-trip; junk URLs don't crash.
- `src/main.ts`: UI and map.

## Run it

```sh
npm install
npm test            # logic tests
npm run dev         # http://localhost:5173/doorstep/

# Rebuild the data from Overture (optional; built data is committed)
python3 -m venv .venv && .venv/bin/pip install overturemaps duckdb
scripts/download.sh && .venv/bin/python scripts/build_data.py
```

## How the data is cleaned

See the comments in `scripts/build_data.py`. In short:

1. Drop places that are closed or have Overture confidence below 0.6.
2. Assign each place to a need by Overture category, then apply name rules where the category is too loose (supermarket chains, doctor exclusions, MARTA table).
3. Dedupe the same place reported by several sources: same need, within 120 m, same first word; keep the highest confidence.
4. Collapse addresses so each street number is one point (units merge into their building). Normalise casing and quadrants ("PONCE DE LEON Avenue Northeast" → "Ponce De Leon Avenue NE").

## AI use

Built with Claude Code (an AI coding agent), which wrote most of the code and the data pipeline. The bugs that testing caught (the 3 km silent pin move, the app failing without WebGL, the missing MARTA stations, the duplicated and mis-filed places) are listed above, because finding and fixing them was most of the work.
