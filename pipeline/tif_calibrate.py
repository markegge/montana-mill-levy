"""Calibrate each TIF district's real-property increment share from County Treasurer tax statements.

    uv run python tif_calibrate.py [--county yellowstone|gallatin|all] [--n 50]

Bills itemize the 6 university mills on the TIF increment separately (Yellowstone: line "TIDU"; Gallatin: line
"Univ 6 Mill %exmt Tif"), so a property's real increment = that amount / 0.006. Per district and tax year:
  * frame: properties coded to the district's levy codes with taxable value > 0 (ORION, that tax year);
  * stratified by levy code (taxable value-proportional allocation, at least 5 per code); within a code the largest
    properties are taken with certainty (taxable value >= code total / n), the rest by simple random sample;
  * estimate: certainty increments + (remaining taxable value) x (sample increment / sample taxable value);
    share = estimated increment / frame taxable value; 90% interval by bootstrap over the random part.
Gallatin statements carry both TY2026 and TY2025, so one sample serves both years; Yellowstone needs one per year.

Politeness: one request at a time, >= 3 s apart, everything cached under data/raw/<county>/ (gitignored, statements
name owners). Stops on HTTP 403/429/5xx or anything that looks like a CAPTCHA and writes what it has.
Output: data/reference/tif_calibration.json (aggregates only).
"""
from __future__ import annotations

import argparse
import json
import zlib
import re
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd
import requests

sys.path.insert(0, str(Path(__file__).parent))
from county import COUNTIES  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "reference" / "tif_calibration.json"
UA = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) mill-levy research"}
PAUSE = 3.0

DISTRICTS = {
    "yellowstone": {
        "n27": r"^03-09653A", "east": r"^03-0965T4", "sbburd": r"^03-09(?:65|81)T5",
        "laurel": r"^03-0970TI", "lockwood": r"^03-1241TF",
    },
    "gallatin": {
        "bzn-downtown": r"^06-0350T1", "bzn-northeast": r"^06-0350T2", "bzn-midtown": r"^06-0350T3",
        "bzn-northpark": r"^06-0350T4", "bzn-southtech": r"^06-0350T5", "bzn-poleyard": r"^06-0350T6",
        "belgrade": r"^06-0368T1",
    },
}


class Blocked(Exception):
    pass


_last = [0.0]
_fails = [0]
FAILED: list[str] = []


def polite_get(url: str, **kw) -> requests.Response:
    wait = PAUSE - (time.time() - _last[0])
    if wait > 0:
        time.sleep(wait)
    try:
        r = requests.get(url, headers=UA, timeout=60, **kw)
    finally:
        _last[0] = time.time()
    if r.status_code in (403, 429):
        raise Blocked(f"HTTP {r.status_code} from {url.split('?')[0]}")
    if r.status_code >= 500:
        # One record erroring is the record (the site answers normally right after); several in a row is the site.
        _fails[0] += 1
        FAILED.append(f"HTTP {r.status_code}")
        if _fails[0] >= 3:
            raise Blocked(f"{_fails[0]} consecutive HTTP {r.status_code} from {url.split('?')[0]}")
        return r
    _fails[0] = 0
    head = r.content[:4000].decode("latin-1", "ignore").lower()
    if "captcha" in head or "are you a robot" in head or "access denied" in head:
        raise Blocked(f"challenge page from {url.split('?')[0]}")
    return r


# --- Yellowstone: Treasurer statement detail page, one per tax year -------------------------------------------------
def ys_increment(C, ac: str, year: str) -> float | None:
    tc = ac[:-1] if ac.endswith("0") else ac
    cache = C.raw / "bills" / f"{tc}_{year}.html"
    cache.parent.mkdir(parents=True, exist_ok=True)
    if not cache.exists():
        r = polite_get("https://www.yellowstonecountymt.gov/treasurer/propertysearch/csatydet.asp",
                       params={"propid": tc, "lyear": year})
        if r.status_code != 200:
            return None
        cache.write_text(r.text)
    from bs4 import BeautifulSoup
    b = BeautifulSoup(cache.read_text(errors="ignore"), "html.parser")
    found, tidu = False, 0.0
    for tr in b.find_all("tr"):
        cells = [td.get_text(" ", strip=True) for td in tr.find_all("td", recursive=False)]
        if len(cells) < 3:
            continue
        if any("(Levy District)" in c for c in cells):
            found = True
        if cells[0].strip() == "TIDU":
            tidu += float(cells[-1].replace(",", "") or 0)
    return tidu / 0.006 if found else None


# --- Gallatin: iTax tax-comparison PDF (TY2026 statement, with TY2025 alongside) ------------------------------------
def gal_increments(C, ac: str) -> dict[str, float] | None:
    cache = C.raw / "itax" / f"2026_{ac}.pdf"
    if not cache.exists():
        r = polite_get(f"{C.itax_host}/PDF/2026/RE/{ac}.pdf")
        if r.status_code != 200 or not r.content.startswith(b"%PDF"):
            return None
        cache.write_bytes(r.content)
    txt = subprocess.run(["pdftotext", "-layout", str(cache), "-"], capture_output=True, text=True).stdout
    if "MILL LEVIES" not in txt:
        return None
    out = {"2026": 0.0, "2025": 0.0}
    for line in txt.splitlines():
        if re.search(r"Univ 6 Mill %exmt Tif", line, re.I):
            amts = [float(a.replace(",", "")) for a in re.findall(r"\$([\d,]+\.\d\d)", line)]
            if amts:
                out["2026"] = amts[0] / 0.006
                out["2025"] = (amts[1] if len(amts) > 1 else 0.0) / 0.006
    return out


def draw(frame: pd.DataFrame, n_total: int, seed: int) -> pd.DataFrame:
    """Stratified (levy code) sample with a certainty stratum of large properties. Adds columns stratum, cert."""
    rng = np.random.default_rng(seed)
    tv_code = frame.groupby("code").tv.sum()
    n_code = (tv_code / tv_code.sum() * n_total).round().astype(int)
    sizes = frame.groupby("code").size()
    n_code = np.minimum(np.maximum(n_code, np.minimum(5, sizes)), sizes)
    parts = []
    for code, g in frame.groupby("code"):
        n = int(n_code[code])
        g = g.sort_values("tv", ascending=False)
        cert = g[g.tv >= g.tv.sum() / max(n, 1)].head(n // 2)
        rest = g.drop(cert.index)
        k = min(n - len(cert), len(rest))
        pick = rest.iloc[rng.choice(len(rest), size=k, replace=False)] if k > 0 else rest.iloc[:0]
        parts += [cert.assign(cert=True), pick.assign(cert=False)]
    return pd.concat(parts)


def estimate(frame: pd.DataFrame, s: pd.DataFrame, inc_col: str, tv_col: str, boot: int = 500, seed: int = 1):
    """Stratified ratio estimate of the increment share, with a bootstrap 90% interval."""
    rng = np.random.default_rng(seed)
    tv_all = frame[tv_col].sum()

    def est(sample: pd.DataFrame) -> float:
        tot = 0.0
        for code, g in frame.groupby("code"):
            sc = sample[sample.code == code]
            cert = sc[sc.cert]
            rnd = sc[~sc.cert]
            tot += cert[inc_col].sum()
            tv_rest = g[~g.ac.isin(cert.ac)][tv_col].sum()
            if len(rnd) and rnd[tv_col].sum() > 0:
                tot += tv_rest * rnd[inc_col].sum() / rnd[tv_col].sum()
        return tot / tv_all if tv_all else 0.0

    point = est(s)
    reps = []
    cert, rnd = s[s.cert], s[~s.cert]
    for _ in range(boot):
        rb = [g.sample(len(g), replace=True, random_state=int(rng.integers(1e9))) for _, g in rnd.groupby("code")]
        reps.append(est(pd.concat([cert, *rb])))
    lo, hi = np.percentile(reps, [5, 95]) if reps else (point, point)
    return point, float(lo), float(hi)


def run_county(slug: str, n: int, out: dict):
    C = COUNTIES[slug]
    pp = pd.read_parquet(C.derived / "property_points.parquet",
                         columns=["assessment_code", "levy_district", "tax_year", "taxable_total"])
    pp = pp.rename(columns={"assessment_code": "ac", "levy_district": "code", "taxable_total": "tv"})
    pp["ac"] = pp.ac.astype(str).str.lstrip("0")
    pp["code"] = pp.code.astype(str)
    pp["tax_year"] = pp.tax_year.astype(str)
    res = out.setdefault(slug, {})
    for key, pat in DISTRICTS[slug].items():
        rec = res.setdefault(key, {"levy_pattern": pat})
        years = ["2026"] if slug == "gallatin" else ["2026", "2025"]
        for y in years:
            frame = pp[(pp.tax_year == y) & pp.code.str.match(pat) & (pp.tv > 0)].drop_duplicates("ac")
            if frame.empty:
                continue
            s = draw(frame, min(n, len(frame)), seed=zlib.crc32(f"{slug}|{key}|{y}".encode()))
            incs = {}
            for ac in s.ac:
                v = gal_increments(C, ac) if slug == "gallatin" else ys_increment(C, ac, y)
                incs[ac] = v
            s = s[s.ac.map(lambda a: incs.get(a) is not None)].copy()
            if slug == "gallatin":
                s["inc26"] = s.ac.map(lambda a: incs[a]["2026"])
                s["inc25"] = s.ac.map(lambda a: incs[a]["2025"])
                tv25 = pp[pp.tax_year == "2025"].drop_duplicates("ac").set_index("ac").tv
                f25 = frame.assign(tv25=frame.ac.map(tv25).fillna(0))
                s["tv25"] = s.ac.map(tv25).fillna(0)
                for yy, inc_col, tv_col, fr in (("2026", "inc26", "tv", frame), ("2025", "inc25", "tv25", f25)):
                    p, lo, hi = estimate(fr, s, inc_col, tv_col)
                    rec[yy] = {"share": round(p, 4), "ci90": [round(lo, 4), round(hi, 4)], "n": int(len(s)),
                               "n_certainty": int(s.cert.sum()), "frame_properties": int(len(fr)),
                               "frame_taxable": int(fr[tv_col].sum()), "source": "Gallatin County iTax TY2026 statements"}
            else:
                s["inc"] = s.ac.map(incs)
                p, lo, hi = estimate(frame, s, "inc", "tv")
                rec[y] = {"share": round(p, 4), "ci90": [round(lo, 4), round(hi, 4)], "n": int(len(s)),
                          "n_certainty": int(s.cert.sum()), "frame_properties": int(len(frame)),
                          "frame_taxable": int(frame.tv.sum()), "source": f"Yellowstone County Treasurer TY{y} statements",
                          "skipped_errors": int(len(incs) - len(s))}
            print(slug, key, {yy: (rec[yy]["share"], rec[yy]["ci90"])  for yy in ("2026", "2025") if yy in rec}, "n", len(s), flush=True)
            OUT.write_text(json.dumps(out, indent=1) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--county", default="all")
    ap.add_argument("--n", type=int, default=50)
    a = ap.parse_args()
    out = json.loads(OUT.read_text()) if OUT.exists() else {}
    out["_method"] = __doc__.split("Bills", 1)[1].split("Politeness")[0].strip()
    for slug in (["yellowstone", "gallatin"] if a.county == "all" else [a.county]):
        try:
            run_county(slug, a.n, out)
        except Blocked as e:
            OUT.write_text(json.dumps(out, indent=1) + "\n")
            print("STOPPED:", e, flush=True)
            sys.exit(2)
    OUT.write_text(json.dumps(out, indent=1) + "\n")


if __name__ == "__main__":
    main()
