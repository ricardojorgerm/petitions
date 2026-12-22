# SPDX-License-Identifier: EUPL-1.2
# SPDX-FileCopyrightText: 2026 ricardojorgerm and contributors

"""Extract the versioned dropdown catalog from DGT's CAOP2025 areas ZIP."""
import csv
import io
import json
import re
import sys
from pathlib import Path
from zipfile import ZipFile

with ZipFile(sys.argv[1]) as download:
    csv_zip = download.read("Areas_Freg_Mun_Dist_Pais_CAOP2025_csv.zip")

catalog = {}
with ZipFile(io.BytesIO(csv_zip)) as files:
    for table, code, label, size in (
        ("Distrito", "dt", "distrito_ilha_dsg", 2),
        ("Municipio", "dtmn", "município_dsg", 4),
        ("Freguesia", "dtmnfr", "freguesia_dsg", 6),
    ):
        with files.open(f"Areas_{table}_CAOP2025.csv") as source:
            rows = csv.DictReader(io.TextIOWrapper(source, encoding="utf-8-sig"), delimiter=";")
            for row in rows:
                key, name = row[code], row[label]
                if (
                    not re.fullmatch(r"[0-9]{4}[0-9A-Z]{2}" if size == 6 else rf"[0-9]{{{size}}}", key)
                    or not name
                    or key in catalog
                    or (size > 2 and key[:-2] not in catalog)
                ):
                    raise ValueError((key, name))
                catalog[key] = name

if tuple(sum(len(code) == size for code in catalog) for size in (2, 4, 6)) != (29, 308, 3259):
    raise ValueError("unexpected CAOP2025 catalog counts")
target = Path(__file__).with_name("areas") / "pt-caop-2025.json"
target.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
