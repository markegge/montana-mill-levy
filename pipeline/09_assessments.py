"""Step 9: estimated special assessments per property and parcel (TY2026, TY2025).

    uv run python 09_assessments.py --county gallatin|yellowstone      (after 05; before 06_tiles and 07_publish)

No bulk source exists (ORION has no assessments and neither county publishes a roll), so these are computed from
the adopted rates and each property's land area, then checked against the cached Treasurer statements.

Land area: ORION MarketLand square feet (else MarketLand acres, else Property.TotMarket_Acres, else the cadastral
parcel's GIS acres). A condo unit gets its master lot's area x Condo_GenPct.

Modeled:
  Bozeman (levy districts 06-0350*/06-1350*), $/sq ft, TY2026 resolution rates; TY2025 backed out of the statements
    (median TY2025/TY2026 ratio per line). Residential zones and NEHMU capped at 15,000 sq ft, PLI at 25% of area,
    undeveloped land (City land-use "UDV") at 15,000 sq ft. Zoning and land use from the City of Bozeman 2025Landuse
    layer (gisweb.bozeman.net, Public/Land_Use/MapServer/0), joined at the parcel's representative point.
  Gallatin County Water Quality District: flat fee per improved property (building value > 0).
  Billings Street Maintenance Districts (levy districts 03-0965*/03-0981*): SMD2 everywhere in the city
    (residential / commercial / vacant rates and caps); SMD1 in addition inside an area inferred from the parcels
    whose statements carry BS#1 (concave hull; no published SMD boundary layer was found). TY2025 backed out of the
    statements as above.
Not modeled: lighting districts, SIDs, RIDs, fire service fees, Billings park districts, Belgrade and Laurel street
  fees, business improvement districts, conservation and open-space overlay mills.
Outputs: data/derived/<county>/assessments.parquet (property lines), assessments_parcels.parquet (parcel totals),
  sa_lines.json (parcel line items for the browser), sa_validation.json; parcels.geojson gains sa/sa_25/bill/bill_25.
"""
from __future__ import annotations

import glob
import json
import re
import subprocess
from pathlib import Path

import geopandas as gpd
import numpy as np
import pandas as pd
import shapely

from county import county_from_argv

C = county_from_argv()
D = C.derived
SQFT_ACRE = 43560.0

# --- rates ---------------------------------------------------------------------------------------------------------
BZN_LINES = {  # bill line name -> (display name, TY2026 $/sq ft)
    "Bzn Street Mntc": ("Bozeman street maintenance", 0.04625),
    "Bzn Tree Mntc": ("Bozeman tree maintenance", 0.00518),
    "Bzn Art & Coll St Mntc": ("Bozeman arterial & collector streets", 0.00875),
    "Bzn Parks & Trails": ("Bozeman parks & trails", 0.03631),
}
WQ = {"2026": 10.70, "2025": 7.26}  # Gallatin County Water Quality District, per improved property
SMD1 = 0.064985
SMD2 = {"res": (0.023676, SQFT_ACRE), "com": (0.034010, 1_100_000), "vac_res": (0.021864, SQFT_ACRE), "vac_com": (0.021864, 115_000)}
RES_CATS = {1, 2, 3}

NOT_INCLUDED = {
    "gallatin": "lighting districts, SIDs, RIDs, fire service fees, Belgrade street and forestry fees, the Downtown BID, "
                "and conservation / open-space overlay mills",
    "yellowstone": "lighting districts, SIDs, park maintenance districts, Laurel street and sweeping fees, the Downtown BID, "
                   "irrigation, drainage and refuse districts, and the soil conservation levy",
}


def land_area() -> pd.DataFrame:
    """Per property and tax year: land area in square feet (condo units: master lot x general %)."""
    L = pd.read_csv(D / "land.csv", sep="|", header=None,
                    names=["property_id", "tax_year", "acode", "gen", "master", "sqft", "acres", "totacres"])
    a = L.sqft.where(L.sqft > 0)
    a = a.fillna((L.acres * SQFT_ACRE).where(L.acres > 0)).fillna((L.totacres * SQFT_ACRE).where(L.totacres > 0))
    L["area"] = a
    own = L.set_index(["property_id", "tax_year"]).area
    m = L.master.notna() & (L.gen > 0)
    L.loc[m, "area"] = [own.get((int(mp), y), np.nan) * g / 100 for mp, y, g in zip(L.master[m], L.tax_year[m], L.gen[m])]
    L["condo"] = L.master.notna()
    return L[["property_id", "tax_year", "area", "condo"]]


def load_props() -> pd.DataFrame:
    pp = pd.read_parquet(D / "property_points.parquet",
                         columns=["property_id", "tax_year", "assessment_code", "levy_district", "cat", "market_bldg",
                                  "taxable_total", "pid", "rep_lon", "rep_lat"])
    pp["tax_year"] = pp.tax_year.astype(int)
    pp = pp.merge(land_area(), on=["property_id", "tax_year"], how="left")
    pa = pd.read_parquet(D / "parcels.parquet", columns=["pid", "acres", "n_props"])
    gis = pp.pid.map(pa.set_index("pid").acres) * SQFT_ACRE
    # Fall back to the GIS parcel area only for a property that is alone on its parcel (not a condo unit).
    solo = pp.pid.map(pa.set_index("pid").n_props) == 1
    pp["area"] = pp.area.where(pp.area > 0, np.where(solo & ~pp.condo.fillna(False), gis, np.nan))
    pp["ac"] = pp.assessment_code.astype(str).str.lstrip("0")
    pp["levy_district"] = pp.levy_district.astype(str)
    return pp


# --- cached statements (validation + TY2025 back-out) --------------------------------------------------------------
def gallatin_bills() -> dict[str, dict[str, tuple[float, float | None]]]:
    out = {}
    for f in glob.glob(str(C.raw / "itax" / "2026_*.pdf")):
        ac = Path(f).stem.split("_", 1)[1]
        t = subprocess.run(["pdftotext", "-layout", f, "-"], capture_output=True, text=True).stdout
        m = re.search(r"Special District\n(.*?)\n\s*Totals", t, re.S)
        lines = {}
        if m:
            for line in m.group(1).split("\n"):
                if "Removed" in line:
                    continue
                mm = re.match(r"\s*(.+?)\s{2,}(?:[\d.]+%\s+)?\$([\d,.]+)(?:\s+[-\d.]+%\s+\$([\d,.]+))?", line)
                if mm:
                    lines[mm.group(1).strip()] = (float(mm.group(2).replace(",", "")),
                                                  float(mm.group(3).replace(",", "")) if mm.group(3) else None)
        out[ac] = lines
    return out


def yellowstone_bills(year: str) -> dict[str, dict[str, float]]:
    from bs4 import BeautifulSoup
    out = {}
    for f in glob.glob(str(C.raw / "bills" / f"*_{year}.html")):
        tc = Path(f).stem.rsplit("_", 1)[0]
        b = BeautifulSoup(Path(f).read_text(errors="ignore"), "html.parser")
        lines = {}
        for tr in b.find_all("tr"):
            c = [td.get_text(" ", strip=True) for td in tr.find_all("td", recursive=False)]
            if len(c) >= 5 and c[0] in ("BS#1", "BS#2"):
                lines[c[0]] = lines.get(c[0], 0) + float(c[-1].replace(",", "") or 0)
        if any("(Levy District)" in td.get_text() for td in b.find_all("td")):
            out[tc] = lines
    return out


def ys_tc(ac: str) -> str:
    return ac[:-1] if ac.endswith("0") else ac


# --- models --------------------------------------------------------------------------------------------------------
def bozeman_zoning(pp: pd.DataFrame) -> pd.DataFrame:
    lu = gpd.read_file(C.raw / "bozeman_landuse.geojson")[["ZONING", "LANDUSE", "geometry"]]
    pts = pp[pp.rep_lon.notna()]
    g = gpd.GeoDataFrame(pts[["pid"]], geometry=gpd.points_from_xy(pts.rep_lon, pts.rep_lat), crs=4326)
    g = g.drop_duplicates("pid")
    j = gpd.sjoin(g, lu, predicate="within", how="left")
    j = j[~j.index.duplicated()]
    return j.set_index("pid")[["ZONING", "LANDUSE"]]


def model_gallatin(pp: pd.DataFrame, bills) -> tuple[pd.DataFrame, dict]:
    rows = []
    in_bzn = pp.levy_district.str.match(r"^06-(0350|1350)") & (pp.taxable_total > 0)
    z = bozeman_zoning(pp[in_bzn])
    # TY2025 Bozeman rates: TY2026 rate x median TY2025/TY2026 ratio on the statements
    rate25 = {}
    for k, (_, r26) in BZN_LINES.items():
        ratios = [v[k][1] / v[k][0] for v in bills.values() if k in v and v[k][1] and v[k][0] > 0]
        rate25[k] = r26 * float(np.median(ratios)) if ratios else None
    for y in ("2026", "2025"):
        s = pp[in_bzn & (pp.tax_year == int(y))].copy()
        zz = s.pid.map(z.ZONING).astype(str)
        lu = s.pid.map(z.LANDUSE).astype(str)
        a = s.area.fillna(0)
        cap = np.where(zz.str.startswith("R") | (zz == "NEHMU"), np.minimum(a, 15000),
                       np.where(zz == "PLI", a * 0.25, np.where(lu == "UDV", np.minimum(a, 15000), a)))
        for k, (name, r26) in BZN_LINES.items():
            rate = r26 if y == "2026" else rate25[k]
            if rate is None:
                continue
            rows.append(pd.DataFrame({"property_id": s.property_id, "tax_year": int(y), "pid": s.pid, "ac": s.ac,
                                      "line": name, "amount": np.round(cap * rate, 2)}))
        w = pp[(pp.tax_year == int(y)) & (pp.market_bldg > 0) & (pp.taxable_total > 0)]
        rows.append(pd.DataFrame({"property_id": w.property_id, "tax_year": int(y), "pid": w.pid, "ac": w.ac,
                                  "line": "Gallatin County water quality district", "amount": WQ[y]}))
    out = pd.concat(rows)
    out = out[out.amount > 0]
    # validation: per bill line, share within 2%
    bill_map = {"Gallatin County water quality district": "Gltn Co Wtr Quality (fee)", **{v[0]: k for k, v in BZN_LINES.items()}}
    val = []
    agg = out.groupby(["ac", "tax_year", "line"]).amount.sum()
    for ac, lines in bills.items():
        for y, col in (("2026", 0), ("2025", 1)):
            mod = agg.loc[(ac, int(y))] if (ac, int(y)) in agg.index.droplevel(2) else pd.Series(dtype=float)
            for disp, bn in bill_map.items():
                b = lines.get(bn, (None, None))[col]
                m = float(mod.get(disp, 0.0))
                if b is None and m == 0:
                    continue
                val.append({"year": y, "line": disp, "bill": b or 0.0, "model": m})
    return out, {"lines": val, "rates_2025": {BZN_LINES[k][0]: v for k, v in rate25.items()}}


def model_yellowstone(pp: pd.DataFrame, bills26, bills25) -> tuple[pd.DataFrame, dict]:
    in_city = pp.levy_district.str.match(r"^03-09(?:65|81)") & (pp.taxable_total > 0)
    # SMD1 area: concave hull of parcels whose cached statements carry BS#1
    pa = gpd.read_parquet(D / "parcels.parquet", columns=["pid", "ac", "geometry"])
    s1 = pa[pa.ac.isin([tc for tc, l in bills26.items() if "BS#1" in l])]
    smd1 = shapely.concave_hull(s1.geometry.union_all(), ratio=0.3).buffer(5) if len(s1) >= 3 else None
    rep = pa.set_index("pid").geometry.representative_point()
    in1 = pp.pid.map(lambda p: bool(smd1 is not None and p in rep.index and rep[p].within(smd1)))
    # TY2025 factor per district from statements with both years
    def factor(code):
        r = [bills25[tc][code] / bills26[tc][code] for tc in bills26 if tc in bills25 and bills26[tc].get(code) and bills25[tc].get(code)]
        return float(np.median(r)) if r else None
    f25 = {"BS#1": factor("BS#1"), "BS#2": factor("BS#2")}
    rows = []
    for y in ("2026", "2025"):
        s = pp[in_city & (pp.tax_year == int(y))].copy()
        a = s.area.fillna(0)
        res = s.cat.isin(RES_CATS)
        vac = s.market_bldg.fillna(0) <= 0
        rate = np.where(vac, SMD2["vac_res"][0], np.where(res, SMD2["res"][0], SMD2["com"][0]))
        capv = np.where(vac & res, SMD2["vac_res"][1], np.where(vac, SMD2["vac_com"][1], np.where(res, SMD2["res"][1], SMD2["com"][1])))
        k2 = 1.0 if y == "2026" else f25["BS#2"]
        k1 = 1.0 if y == "2026" else f25["BS#1"]
        if k2:
            rows.append(pd.DataFrame({"property_id": s.property_id, "tax_year": int(y), "pid": s.pid, "ac": s.ac,
                                      "line": "Billings street maintenance district 2",
                                      "amount": np.round(np.minimum(a, capv) * rate * k2, 2)}))
        m1 = in1[s.index]
        if k1:
            t = s[m1]
            rows.append(pd.DataFrame({"property_id": t.property_id, "tax_year": int(y), "pid": t.pid, "ac": t.ac,
                                      "line": "Billings street maintenance district 1",
                                      "amount": np.round(t.area.fillna(0) * SMD1 * k1, 2)}))
    out = pd.concat(rows)
    out = out[out.amount > 0]
    val = []
    agg = out.assign(tc=out.ac.map(ys_tc)).groupby(["tc", "tax_year", "line"]).amount.sum()
    keys = set(agg.index.droplevel(2))
    for y, bills in (("2026", bills26), ("2025", bills25)):
        for tc, lines in bills.items():
            mod = agg.loc[(tc, int(y))] if (tc, int(y)) in keys else pd.Series(dtype=float)
            if mod.empty and not lines:
                continue
            for disp, code in (("Billings street maintenance district 2", "BS#2"), ("Billings street maintenance district 1", "BS#1")):
                b, m = lines.get(code), float(mod.get(disp, 0.0))
                if b is None and m == 0:
                    continue
                val.append({"year": y, "line": disp, "bill": b or 0.0, "model": m})
    return out, {"lines": val, "factor_2025": f25, "smd1_area_km2": round(smd1.area / 1e6, 3) if smd1 is not None else None}


def main():
    pp = load_props()
    if C.slug == "gallatin":
        out, val = model_gallatin(pp, gallatin_bills())
    else:
        out, val = model_yellowstone(pp, yellowstone_bills("2026"), yellowstone_bills("2025"))
    out.to_parquet(D / "assessments.parquet", index=False)
    # validation summary
    v = pd.DataFrame(val["lines"])
    if len(v):
        v["within2"] = (v.model - v.bill).abs() <= 0.02 * v.bill.abs().clip(lower=0.01)
        v["within10"] = (v.model - v.bill).abs() <= 0.10 * v.bill.abs().clip(lower=0.01)
        summ = {"overall": {"n": int(len(v)), "within_2pct": round(float(v.within2.mean()), 3), "within_10pct": round(float(v.within10.mean()), 3)},
                "by_line": {f"{ln} TY{y}": {"n": int(len(g)), "within_2pct": round(float(g.within2.mean()), 3),
                                            "within_10pct": round(float(g.within10.mean()), 3)}
                            for (ln, y), g in v.groupby(["line", "year"])}}
    else:
        summ = {}
    summ.update({k: v_ for k, v_ in val.items() if k != "lines"})
    (D / "sa_validation.json").write_text(json.dumps(summ, indent=1))
    print(json.dumps(summ, indent=1))
    # parcel totals and line items
    par = out.groupby(["pid", "tax_year", "line"]).amount.sum().round(2).reset_index()
    lines = sorted(par.line.unique())
    items = {}
    for (pid, y), g in par.groupby(["pid", "tax_year"]):
        items.setdefault(pid, {})[str(y)] = [[lines.index(l), a] for l, a in zip(g.line, g.amount)]
    (D / "sa_lines.json").write_text(json.dumps({"lines": lines, "not_included": NOT_INCLUDED[C.slug], "parcels": items},
                                                separators=(",", ":")))
    tot = par.groupby(["pid", "tax_year"]).amount.sum().unstack(fill_value=0.0)
    tot.columns = [str(c) for c in tot.columns]
    tot.to_parquet(D / "assessments_parcels.parquet")
    # patch the parcel GeoJSON (fed to 06_tiles) with assessments and the estimated total bill
    gj = json.loads((D / "parcels.geojson").read_text())
    s26, s25 = tot.get("2026", pd.Series(dtype=float)), tot.get("2025", pd.Series(dtype=float))
    for f in gj["features"]:
        p = f["properties"]
        pid = p.get("pid")
        a, b = round(float(s26.get(pid, 0.0)), 2), round(float(s25.get(pid, 0.0)), 2)
        p["sa"], p["sa_25"] = a, b
        p["bill"] = round((p.get("tax") or 0) + a, 2)
        p["bill_25"] = round((p.get("tax_25") or 0) + b, 2)
    (D / "parcels.geojson").write_text(json.dumps(gj, separators=(",", ":")))
    print("parcels with assessments TY2026:", int((s26 > 0).sum()), "total $", round(float(s26.sum()), 2))


if __name__ == "__main__":
    main()
