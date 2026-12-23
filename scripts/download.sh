#!/bin/sh
# Pull the Overture extracts Doorstep is built from (City of Atlanta plus a margin). About 50 MB, under a minute.
# Requires: python -m venv .venv && .venv/bin/pip install overturemaps duckdb
set -e; cd "$(dirname "$0")/.."; mkdir -p data
BBOX=-84.56,33.64,-84.25,33.90
.venv/bin/overturemaps download --bbox=$BBOX -f geoparquet -t place   -o data/places.parquet
.venv/bin/overturemaps download --bbox=$BBOX -f geoparquet -t address -o data/addresses.parquet
python3 -c "import json;print(json.load(open('data/places.parquet.state'))['last_release'])" > data/RELEASE
