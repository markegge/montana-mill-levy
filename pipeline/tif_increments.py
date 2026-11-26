"""Per-TIF-district base vs increment for Yellowstone County -> data/reference/tif_increments_yellowstone.json.

Optional step (run after orion_attach.sh yellowstone; needs the ORION container and MSSQL_SA_PASSWORD). The output
is committed, so 07_publish.py does not need SQL Server.

Method (real property, per tax year, from ORION Assessment rows joined to Property on PropertyID + TaxYear):
  increment = sum(TaxableValue) - sum(TIFBaseVal).
  Rows with no TIFBaseVal count fully as increment (value added since the base year). Checked against DOR: summed
  with the East Billings estimate below, this gives 91% of the certified City of Billings TIF increment in both
  TY2025 and TY2026; certified also counts personal and centrally assessed property.
  Exception: South Billings Boulevard parcels first coded into the district in TY2026 (the 2025 expansion) carry
  no TIFBaseVal yet; their base is taken as their own TY2025 taxable value.
  East Billings: ORION has TIFBaseVal on only 2 of ~690 rows, so its share comes from the City of Billings FY2026
  Urban Renewal Funds budget (TY2024 taxable $3,420,077, base $1,939,797, all property types).
"""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "reference" / "tif_increments_yellowstone.json"
CITY_BUDGET = ("City of Billings, FY2026 Urban Renewal Funds budget presentation (2025-06-03): "
               "https://public.destinyhosted.com/bilmtdocs/2025/SPC/20250603_1940/11592_FY2026_Urban_Renewal_Funds_Wyeth.pdf")

DISTRICTS = {  # key -> (name, levy-code LIKE patterns)
    "n27": ("Expanded North 27th Street (Downtown) URD", ["03-09653A%"]),
    "east": ("East Billings URD", ["03-0965T4%"]),
    "sbburd": ("South Billings Boulevard URD", ["03-0965T5%", "03-0981T5%"]),
    "laurel": ("Laurel URD", ["03-0970TI%"]),
    "lockwood": ("Lockwood TEDD", ["03-1241TF%"]),
}


def sql(q: str) -> list[list[str]]:
    c = next(n for n in ("orion-test", "orion") if n in subprocess.run(
        ["docker", "ps", "--format", "{{.Names}}"], capture_output=True, text=True).stdout.split())
    r = subprocess.run(["docker", "exec", c, "/opt/mssql-tools18/bin/sqlcmd", "-C", "-S", "localhost", "-U", "sa",
                        "-P", os.environ["MSSQL_SA_PASSWORD"], "-h", "-1", "-W", "-s", "|", "-Q", "SET NOCOUNT ON; " + q],
                       capture_output=True, text=True, check=True)
    return [l.split("|") for l in r.stdout.strip().splitlines() if l.strip()]


def main():
    out = {"generated_from": "Montana DOR ORION (Yellowstone, 2026-11-06), Assessment.TaxableValue and TIFBaseVal",
           "method": __doc__.split("Method", 1)[1].strip(), "districts": {}}
    for key, (name, pats) in DISTRICTS.items():
        like = " OR ".join(f"p.LevyDistrict LIKE '{p}'" for p in pats)
        prev_in = " OR ".join(f"ISNULL(pr.LevyDistrict,'') LIKE '{p}'" for p in pats)
        new = f"p.base=0 AND pr.PropertyID IS NOT NULL AND NOT ({prev_in})"
        rows = sql(f"""WITH x AS (SELECT p.PropertyID, p.TaxYear, p.LevyDistrict,
              SUM(CAST(a.TaxableValue AS bigint)) tv, SUM(CAST(ISNULL(a.TIFBaseVal,0) AS bigint)) base
            FROM Yellowstone.dbo.Property p JOIN Yellowstone.dbo.Assessment a
              ON a.PropertyID=p.PropertyID AND a.TaxYear=p.TaxYear
            WHERE p.TaxYear IN (2024,2025,2026) GROUP BY p.PropertyID, p.TaxYear, p.LevyDistrict)
          SELECT p.TaxYear, COUNT(*), SUM(p.tv), SUM(p.base),
            SUM(CASE WHEN {new} THEN pr.tv ELSE 0 END), SUM(CASE WHEN {new} THEN 1 ELSE 0 END)
          FROM x p LEFT JOIN x pr ON pr.PropertyID=p.PropertyID AND pr.TaxYear=p.TaxYear-1
          WHERE ({like}) AND p.TaxYear IN (2025,2026) GROUP BY p.TaxYear ORDER BY 1""")
        d = {"name": name, "levy_codes": pats, "years": {}}
        for y, n, tv, base, newbase, nnew in rows:
            tv, base, newbase = int(float(tv)), int(float(base)), int(float(newbase))
            if key != "sbburd":
                newbase, nnew = 0, 0  # only the 2025 SBBURD expansion is new-to-district without a recorded base
            inc = tv - base - newbase
            d["years"][y] = {"properties": int(n), "taxable": tv, "base_orion": base,
                             "base_new_parcels_prior_year_tv": newbase, "new_parcels": int(nnew),
                             "increment": inc, "increment_share": round(inc / tv, 4) if tv else 0.0}
        out["districts"][key] = d
    # East Billings: ORION base is essentially empty -> city budget figures
    out["districts"]["east"]["override"] = {
        "source": CITY_BUDGET, "tax_year": 2024, "taxable": 3420077, "base": 1939797,
        "increment_share": round((3420077 - 1939797) / 3420077, 4),
        "reason": "ORION TIFBaseVal populated on 2 of ~690 rows"}
    out["districts"]["lockwood"]["note"] = ("Not used: ORION has no TIFBaseVal for Lockwood. 07_publish.py keeps the "
                                            "certified county increment minus the city increments (only TIF outside the cities).")
    out["districts"]["laurel"]["note"] = ("Not used: Laurel has one TIF, so 07_publish.py uses the City of Laurel certified "
                                          "TIF increment directly. Shown for comparison.")
    OUT.write_text(json.dumps(out, indent=1) + "\n")
    for k, d in out["districts"].items():
        print(k, {y: (v["taxable"], v["increment"], v["increment_share"]) for y, v in d["years"].items()},
              d.get("override", {}).get("increment_share", ""))


if __name__ == "__main__":
    main()
