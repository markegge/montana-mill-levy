import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import type { Levies, Meta, PropIndex, Year } from '../data/types'
import { CAT_LABEL } from '../data/types'
import { fmtInt, fmtPct, fmtUSD, fmtUSD2, fmtUSDShort } from '../format'
import { YearToggle } from '../panel/PropertyPanel'
import { TYPE_LABEL, type DistrictGroup, type Preset } from './districts'
import type { AreaFeature, Selection } from './select'
import { addedTax, EXAMPLE_HOME_MARKET, EXAMPLE_HOME_TAXABLE, residentialDistribution, tifSummary, type BaseStats } from './stats'
import { parseUpload, type UploadedShape } from './upload'

const Histogram = lazy(() => import('./Histogram'))

const MILL_PRESETS = [1, 2, 5, 10, 15, 20]

const fmtLevy = (m: number) => m.toFixed(m % 1 ? 2 : 0)

const SPLIT_COLORS = {
  homestead: '#d25e3d',
  nonhomestead: '#eeb56a',
  residential: '#e48a4f',
  commercial: '#225f82',
  multifamily: '#5aabad',
  ag: '#8a9a5b',
  other: '#b9b4a8',
} as const
const SPLIT_LABEL: Record<keyof typeof SPLIT_COLORS, string> = {
  homestead: 'Homestead residential',
  nonhomestead: 'Non-homestead residential',
  residential: 'Residential',
  commercial: 'Commercial / industrial',
  multifamily: 'Multifamily',
  ag: 'Agricultural',
  other: 'Other / centrally assessed',
}

interface Props {
  idx: PropIndex | null
  progress: number
  /** Counties whose property index is still loading, e.g. "Yellowstone County" */
  loadingLabel: string
  levies: Levies
  meta: Meta
  year: Year
  onYear: (y: Year) => void
  groups: Map<string, DistrictGroup>
  presets: Preset[]
  selection: Selection | null
  onSelectDistrict: (id: string, label?: string) => void
  /** Back to the whole county (removes the district mask) */
  onClearArea: () => void
  onCustom: (features: AreaFeature[], label: string, append: boolean) => void
  rows: Int32Array | null
  base: BaseStats | null
  /** null = no levy entered yet */
  mills: number | null
  onMills: (m: number | null) => void
  drawing: 'polygon' | 'rectangle' | null
  onDraw: (kind: 'polygon' | 'rectangle' | null) => void
  showingAdded: boolean
  onShowAdded: (on: boolean) => void
  collapsed: boolean
  onCollapse: (c: boolean) => void
  /** County the area dropdown lists by default (the one on screen, else the selection's) */
  activeCounty: string
}

export default function Calculator(props: Props) {
  const { idx, progress, levies, year, base, mills, selection, collapsed } = props
  const revenue = base && mills != null ? addedTax(base.taxable, mills) : NaN

  return (
    <div className={`calc ${collapsed ? 'is-collapsed' : ''}`}>
      <button className="calc-head" onClick={() => props.onCollapse(!collapsed)} aria-expanded={!collapsed}>
        <div>
          <div className="kicker">Mill levy calculator</div>
          <div className="calc-head-line">
            <b>{selection?.label ?? 'Choose an area'}</b>
            <span className="mono">{mills == null ? 'no levy set' : `${fmtLevy(mills)} mills`}</span>
            {base && mills != null && <span className="mono accent">{fmtUSDShort(revenue)}/yr</span>}
          </div>
        </div>
        <span className="chev" aria-hidden>{collapsed ? '▴' : '▾'}</span>
      </button>

      {!collapsed && (
        <div className="calc-body">
          <DistrictPicker {...props} />
          <MillInput mills={mills} onMills={props.onMills} millValue={base?.millValue ?? 0} />
          {!idx && (
            <div className="loading-inline">
              <div className="bar"><div style={{ width: progress >= 0 ? `${Math.round(progress * 100)}%` : '40%' }} className={progress < 0 ? 'indeterminate' : ''} /></div>
              Loading {props.loadingLabel || 'property'} records…
            </div>
          )}
          {idx && base && selection && <Outputs {...props} base={base} idx={idx} levies={levies} year={year} />}
        </div>
      )}
    </div>
  )
}

function DistrictPicker({ groups, presets, selection, onSelectDistrict, onClearArea, onCustom, drawing, onDraw, meta, activeCounty }: Props) {
  const [upload, setUpload] = useState<{ file: string; shapes: UploadedShape[]; on: boolean[] } | null>(null)
  const [uploadErr, setUploadErr] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  const onFile = async (file: File | undefined) => {
    if (!file) return
    setUploadErr(null)
    try {
      const shapes = await parseUpload(file)
      const on = shapes.map(() => true)
      setUpload({ file: file.name, shapes, on })
      setFilter('')
      onCustom(shapes.map((s) => s.feature), file.name, false)
    } catch (e) {
      setUploadErr((e as Error).message)
    }
    if (fileRef.current) fileRef.current.value = ''
  }

  const applyUpload = (on: boolean[]) => {
    if (!upload) return
    setUpload({ ...upload, on })
    const feats = upload.shapes.filter((_, i) => on[i]).map((s) => s.feature)
    const n = feats.length
    onCustom(feats, n === 1 ? upload.shapes[on.indexOf(true)].name : `${upload.file} (${n} shapes)`, false)
  }

  return (
    <section className="picker">
      <div className="picker-label">
        <div className="label">Area</div>
        {selection && !selection.all && (
          <button className="linkish small" onClick={onClearArea} title="Select the whole county again and show every parcel">
            Clear · show all parcels
          </button>
        )}
      </div>
      {Object.entries(meta.counties).map(([slug, c]) => {
        const ps = presets.filter((p) => p.county === slug)
        if (!ps.length) return null
        return (
          <div key={slug} className="preset-group">
            <div className="preset-county">{c.name}</div>
            <div className="chips">
              {ps.map((p) => (
                <button key={p.id} className={`chip ${selection?.key === p.id ? 'on' : ''}`} onClick={() => onSelectDistrict(p.id, p.label)}>
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        )
      })}
      <div className="picker-row">
        <AreaCombo groups={groups} meta={meta} selection={selection} activeCounty={activeCounty} onSelect={(id) => onSelectDistrict(id)} />
      </div>
      <div className="picker-row tools">
        <button className={`tool ${drawing === 'rectangle' ? 'on' : ''}`} onClick={() => onDraw(drawing === 'rectangle' ? null : 'rectangle')} title="Drag a rectangle on the map">
          <svg viewBox="0 0 16 16" aria-hidden><rect x="2.5" y="3.5" width="11" height="9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2 1.5" /></svg>
          Rectangle
        </button>
        <button className={`tool ${drawing === 'polygon' ? 'on' : ''}`} onClick={() => onDraw(drawing === 'polygon' ? null : 'polygon')} title="Click vertices; click the first point to finish">
          <svg viewBox="0 0 16 16" aria-hidden><path d="M3 12 L2.5 5 L8 2.5 L13.5 6 L11 13 Z" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
          Polygon
        </button>
        <button className="tool" onClick={() => fileRef.current?.click()} title="Zipped shapefile or GeoJSON">
          <svg viewBox="0 0 16 16" aria-hidden><path d="M8 11V3M4.5 6.5 8 3l3.5 3.5M3 13h10" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg>
          Upload
        </button>
        <input ref={fileRef} type="file" accept=".zip,.geojson,.json" hidden onChange={(e) => onFile(e.target.files?.[0])} />
      </div>
      {drawing && (
        <p className="hint">
          {drawing === 'rectangle' ? 'Click two opposite corners on the map.' : 'Click to add points; click the first point to close.'}
          {selection?.kind === 'custom' && ' New shapes are added to the current custom area.'}
          {' '}<button className="linkish" onClick={() => onDraw(null)}>Cancel</button>
        </p>
      )}
      {uploadErr && <p className="error">{uploadErr}</p>}
      {upload && selection?.kind === 'custom' && upload.shapes.length > 1 && (
        <details className="upload-list">
          <summary>{upload.on.filter(Boolean).length} of {upload.shapes.length} shapes from {upload.file}</summary>
          <div className="upload-tools">
            <input type="search" placeholder="Filter shapes…" value={filter} onChange={(e) => setFilter(e.target.value)} />
            <button className="linkish" onClick={() => applyUpload(upload.shapes.map((s, i) => (s.name.toLowerCase().includes(filter.toLowerCase()) ? true : upload.on[i])))}>all</button>
            <button className="linkish" onClick={() => applyUpload(upload.shapes.map((s, i) => (s.name.toLowerCase().includes(filter.toLowerCase()) ? false : upload.on[i])))}>none</button>
          </div>
          <ul>
            {upload.shapes.map((s, i) =>
              !filter || s.name.toLowerCase().includes(filter.toLowerCase()) ? (
                <li key={i}>
                  <label>
                    <input type="checkbox" checked={upload.on[i]} onChange={() => applyUpload(upload.on.map((v, j) => (j === i ? !v : v)))} />
                    {s.name}
                  </label>
                </li>
              ) : null,
            )}
          </ul>
        </details>
      )}
    </section>
  )
}

/** Sections of the area dropdown, in display order. Types not listed fall into "Other districts". */
const SECTIONS: { key: string; label: string; types: string[] }[] = [
  { key: 'county', label: 'County', types: ['county'] },
  { key: 'city', label: 'Cities & towns', types: ['city'] },
  { key: 'tifd', label: 'TIF / urban renewal districts', types: ['tifd'] },
  { key: 'school', label: 'School districts', types: ['elem_sd', 'hs_sd', 'k12_sd'] },
  { key: 'fire', label: 'Fire districts', types: ['fire'] },
  { key: 'other', label: 'Other districts', types: [] },
]
const sectionOf = (type: string) => SECTIONS.find((s) => s.types.includes(type))?.key ?? 'other'

function tifNote(g: DistrictGroup): string | null {
  if (g.type !== 'tifd') return null
  const p = g.features[0]?.properties
  const yrs = (p?.tif_years ?? '').replace('-', '–')
  if (p?.tif_status === 'ended') return `ended ${yrs.split('–')[1] ?? ''}`.trim()
  return yrs || null
}

/** Area dropdown: opens on click/focus, grouped by district type, scoped to one county, type to filter. */
function AreaCombo({ groups, meta, selection, activeCounty, onSelect }: {
  groups: Map<string, DistrictGroup>; meta: Meta; selection: Selection | null; activeCounty: string; onSelect: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [scope, setScope] = useState(activeCounty)
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  // Follow the county on screen while the dropdown is closed.
  useEffect(() => { if (!open) setScope(activeCounty) }, [activeCounty, open])

  const needle = q.trim().toLowerCase()
  const match = (g: DistrictGroup) => !needle || g.name.toLowerCase().includes(needle) || (TYPE_LABEL[g.type] ?? g.type).toLowerCase().includes(needle)
    || (needle.length >= 3 && 'tif urban renewal urd tedd'.includes(needle) && g.type === 'tifd')
  const all = useMemo(() => [...groups.values()], [groups])
  // Typing a name that only exists in the other county shows that county's matches (keyboard users can't reach the toggle).
  const shown = useMemo(() => {
    if (!needle || all.some((g) => g.county === scope && match(g))) return scope
    return all.find((g) => g.county !== scope && match(g))?.county ?? scope
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, scope, needle])
  const sections = useMemo(() => {
    const inScope = all.filter((g) => g.county === shown && match(g))
    return SECTIONS.map((s) => ({
      ...s,
      items: inScope.filter((g) => sectionOf(g.type) === s.key).sort((a, b) => {
        const ea = a.features[0]?.properties?.tif_status === 'ended', eb = b.features[0]?.properties?.tif_status === 'ended'
        return ea !== eb ? (ea ? 1 : -1) : a.name.localeCompare(b.name)
      }),
    })).filter((s) => s.items.length)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [all, shown, needle])
  const flat = useMemo(() => sections.flatMap((s) => s.items), [sections])
  const elsewhere = useMemo(() => (needle ? all.filter((g) => g.county !== shown && match(g)) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [all, shown, needle])
  const otherCounty = Object.keys(meta.counties).find((c) => c !== shown)

  useEffect(() => { setActive(0) }, [needle, shown])
  // Phones: the calculator is a bottom sheet, so lift the field to the top of it to give the list room.
  useEffect(() => {
    if (open && window.innerWidth < 768) inputRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [open])
  useEffect(() => {
    if (!open) return
    listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  const choose = (g: DistrictGroup | undefined) => {
    if (!g) return
    onSelect(g.id)
    setOpen(false)
    setQ('')
    inputRef.current?.blur()
  }
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) { setOpen(true); return }
      const n = flat.length
      if (n) setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
    } else if (e.key === 'Home' && open) { e.preventDefault(); setActive(0) }
    else if (e.key === 'End' && open) { e.preventDefault(); setActive(Math.max(0, flat.length - 1)) }
    else if (e.key === 'Enter') { if (open) { e.preventDefault(); choose(flat[active]) } else setOpen(true) }
    else if (e.key === 'Escape') { if (open) { e.preventDefault(); setOpen(false) } else if (q) setQ('') }
    else if (e.key === 'Tab') setOpen(false)
  }
  const keep = (e: React.PointerEvent | React.MouseEvent) => e.preventDefault() // keep focus in the input
  let i = -1
  const current = selection?.kind === 'district' ? selection.key : null
  return (
    <div className={`combo area-combo ${open ? 'is-open' : ''}`}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls="area-listbox"
        aria-autocomplete="list"
        aria-activedescendant={open && flat[active] ? `area-opt-${active}` : undefined}
        aria-label="Choose a district boundary"
        placeholder={`Choose a district (${meta.counties[scope]?.name ?? scope})…`}
        value={q}
        onChange={(e) => { setQ(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKey}
        autoComplete="off"
        spellCheck={false}
      />
      <button type="button" className="combo-toggle" tabIndex={-1} aria-label={open ? 'Close district list' : 'Open district list'}
        onPointerDown={keep} onClick={() => { if (open) { setOpen(false); inputRef.current?.blur() } else inputRef.current?.focus() }}>
        <svg viewBox="0 0 12 12" aria-hidden><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
      </button>
      {open && (
        <div className="combo-list area-list" ref={listRef} onPointerDown={keep} onMouseDown={keep}>
          {Object.keys(meta.counties).length > 1 && (
            <div className="seg small combo-scope" role="group" aria-label="County">
              {Object.entries(meta.counties).map(([slug, c]) => (
                <button key={slug} type="button" tabIndex={-1} className={shown === slug ? 'on' : ''} onClick={() => setScope(slug)}>{c.name.replace(/ County$/, '')}</button>
              ))}
            </div>
          )}
          <div id="area-listbox" role="listbox" aria-label="District boundaries">
            {sections.map((s) => (
              <div key={s.key} role="group" aria-labelledby={`area-sec-${s.key}`}>
                <div className="combo-sec" id={`area-sec-${s.key}`} role="presentation">{s.label} <span>{s.items.length}</span></div>
                {s.items.map((g) => {
                  i++
                  const k = i
                  const note = tifNote(g)
                  const ended = g.features[0]?.properties?.tif_status === 'ended'
                  return (
                    <div key={g.id} id={`area-opt-${k}`} data-i={k} role="option" aria-selected={current === g.id}
                      className={`combo-opt ${k === active ? 'active' : ''} ${current === g.id ? 'current' : ''} ${ended ? 'ended' : ''}`}
                      onMouseMove={() => setActive(k)} onClick={() => choose(g)}>
                      <span>{g.name}</span>
                      {(note || g.type !== 'tifd') && <small>{g.type === 'tifd' ? note : (TYPE_LABEL[g.type] ?? g.type)}</small>}
                    </div>
                  )
                })}
              </div>
            ))}
            {!flat.length && <div className="muted small pad">No matching districts</div>}
          </div>
          {elsewhere.length > 0 && otherCounty && (
            <button type="button" tabIndex={-1} className="linkish small combo-else" onClick={() => setScope(otherCounty)}>
              {elsewhere.length} match{elsewhere.length === 1 ? '' : 'es'} in {meta.counties[otherCounty]?.name} →
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function MillInput({ mills, onMills, millValue }: { mills: number | null; onMills: (m: number | null) => void; millValue: number }) {
  const [mode, setMode] = useState<'mills' | 'dollars'>('mills')
  const [dollars, setDollars] = useState('')
  const clamp = (v: number) => Math.max(0, Math.min(500, Math.round(v * 1000) / 1000))
  return (
    <section className="mills">
      <div className="mills-head">
        <div className="label">Levy {mills != null && <button className="linkish small" onClick={() => onMills(null)}>clear</button>}</div>
        <div className="seg small" role="group" aria-label="Input mode">
          <button className={mode === 'mills' ? 'on' : ''} onClick={() => setMode('mills')}>Mills</button>
          <button className={mode === 'dollars' ? 'on' : ''} onClick={() => setMode('dollars')}>Dollar target</button>
        </div>
      </div>
      {mode === 'mills' ? (
        <>
          <div className="mills-row">
            <input
              type="range" min={0} max={50} step={0.1} value={Math.min(50, mills ?? 0)}
              onChange={(e) => onMills(clamp(Number(e.target.value)))}
              aria-label="Mills"
              style={{ ['--pct' as string]: `${(Math.min(50, mills ?? 0) / 50) * 100}%` }}
            />
            <label className="num-field">
              <input
                type="number" min={0} step={0.1} placeholder="—" value={mills == null ? '' : Number(mills.toFixed(3))}
                onChange={(e) => onMills(e.target.value === '' ? null : clamp(Number(e.target.value) || 0))}
                aria-label="Mills (number)"
              />
              <span>mills</span>
            </label>
          </div>
          <div className="chips tight">
            {MILL_PRESETS.map((m) => (
              <button key={m} className={`chip ${mills === m ? 'on' : ''}`} onClick={() => onMills(m)}>{m}</button>
            ))}
          </div>
        </>
      ) : (
        <div className="dollar-mode">
          <label className="num-field wide">
            <span>$</span>
            <input
              type="number" min={0} step={10000} placeholder="e.g. 5000000" value={dollars}
              onChange={(e) => {
                setDollars(e.target.value)
                const d = Number(e.target.value)
                if (e.target.value === '') onMills(null)
                else if (millValue > 0 && d >= 0) onMills(clamp(d / millValue))
              }}
              aria-label="Annual dollar target"
            />
            <span>/ yr</span>
          </label>
          {mills != null && (
            <p className="small muted">
              = <b className="mono">{mills.toFixed(3)} mills</b> at {fmtUSD(millValue)} per mill.
            </p>
          )}
        </div>
      )}
    </section>
  )
}

function Outputs(p: Props & { base: BaseStats; idx: PropIndex }) {
  const { base, year, rows, idx, levies, selection } = p
  // With no levy entered, the area's base (value of a mill, counts, split) still shows; dollar outputs wait for mills.
  const has = p.mills != null
  const mills = p.mills ?? 0
  const scale = mills / 1000
  const dist = useMemo(() => residentialDistribution(base.resTaxable), [base])
  const revenue = addedTax(base.taxable, mills)
  const [copied, setCopied] = useState(false)

  const splitEntries = (Object.keys(SPLIT_COLORS) as (keyof typeof SPLIT_COLORS)[])
    .map((k) => ({ k, v: base.byCat[k] }))
    .filter((e) => e.v > 0)
  const resShare = base.taxable ? (base.byCat.homestead + base.byCat.nonhomestead + base.byCat.residential) / base.taxable : 0
  const commShare = base.taxable ? base.byCat.commercial / base.taxable : 0
  const cityShare = base.taxable ? base.cityTaxable / base.taxable : 0

  const summary = () =>
    [
      `${selection?.label}: ${mills} mills, TY${year} taxable values`,
      `Value of a mill (mapped real property): ${fmtUSD(base.millValue)}${base.tifIncrement > 0 ? `; net of est. TIF increment ${fmtUSD((base.taxable - base.tifIncrement) / 1000)}` : ''}`,
      `Revenue at ${mills} mills: ${fmtUSD(revenue)} per year`,
      `${fmtInt(base.nProps)} properties on ${fmtInt(base.nParcels)} parcels${base.condoUnits ? ` (${fmtInt(base.condoUnits)} condo units)` : ''}, ~${fmtInt(base.households)} households`,
      `Added cost per residential property: median ${fmtUSD2(dist.median * scale)}, P25 ${fmtUSD2(dist.p25 * scale)}, P75 ${fmtUSD2(dist.p75 * scale)}, P90 ${fmtUSD2(dist.p90 * scale)}, mean ${fmtUSD2(dist.mean * scale)}`,
      `A $378,000 homestead pays ${fmtUSD2(EXAMPLE_HOME_TAXABLE * scale)} per year`,
      `Revenue share: residential ${fmtPct(resShare)}, commercial ${fmtPct(commShare)}; incorporated cities ${fmtPct(cityShare)}`,
      'General property taxes only. Source: Montana DOR ORION; Gallatin and Yellowstone County Treasurers.',
    ].join('\n')

  const copy = () => navigator.clipboard?.writeText(summary()).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }, () => {})

  const downloadCsv = () => {
    if (!rows) return
    const tv = idx.tv[year]
    const tax = idx.tax[year]
    const cat = idx.cat[year]
    const lines = [`pid,levy_district,category,taxable_value_${year},current_tax_${year},added_tax_${mills}_mills`]
    for (let k = 0; k < rows.length; k++) {
      const i = rows[k]
      const L = idx.levy[i]
      lines.push([idx.pid[i] ?? '', L >= 0 ? levies.codes[L] : '', `"${CAT_LABEL[cat[i]] ?? ''}"`, tv[i], tax[i].toFixed(2), addedTax(tv[i], mills).toFixed(2)].join(','))
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `mill-levy-${(selection?.key ?? 'area').replace(/[^\w-]+/g, '_')}-${mills}mills-TY${year}.csv`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  if (!base.nProps) {
    return <p className="note">No properties fall inside this area. Try a larger shape, or check that it overlaps Gallatin or Yellowstone County.</p>
  }

  return (
    <div className="outputs">
      <div className="out-year">
        <span className="small muted">Using TY{year} certified taxable values</span>
        <YearToggle year={year} onYear={p.onYear} />
      </div>

      <section className="headline">
        {has ? (
          <div>
            <div className="label">Revenue at {mills} mills</div>
            <div className="hero-num">{fmtUSD(revenue)}<small>/yr</small></div>
          </div>
        ) : (
          <div>
            <div className="label">Revenue</div>
            <p className="small muted">Enter a levy above to see revenue and what it costs each property.</p>
          </div>
        )}
        <div>
          <div className="label">Value of a mill</div>
          <div className="mid-num mono">{fmtUSD(base.millValue)}</div>
          <div className="small muted">mapped real property · base {fmtUSDShort(base.taxable)}</div>
        </div>
      </section>

      <BaseAdjustments base={base} mills={p.mills} meta={p.meta} year={year} selection={selection} />

      {selection?.kind === 'district' && p.groups.get(selection.key)?.type === 'tifd' && rows && (
        <TifCapture group={p.groups.get(selection.key)!} idx={idx} levies={levies} rows={rows} year={year} />
      )}

      <section className="counts">
        <div><b>{fmtInt(base.nProps)}</b><span>properties</span></div>
        <div><b>{fmtInt(base.nParcels)}</b><span>parcels</span></div>
        <div><b>{base.condoUnits == null ? '…' : fmtInt(base.condoUnits)}</b><span>condo units</span></div>
        <div><b>{fmtInt(base.households)}</b><span>households (est.)</span></div>
      </section>
      {base.nUnmapped > 0 && (
        <p className="small muted">Includes {fmtInt(base.nUnmapped)} properties with no mapped parcel (counted only in the county-wide total).</p>
      )}

      {has && <section className="examples">
        <div className="ex">
          <div className="ex-amt mono">{fmtUSD2(EXAMPLE_HOME_TAXABLE * scale)}<small>/yr</small></div>
          <div className="ex-txt">A ${fmtInt(EXAMPLE_HOME_MARKET)} homestead (taxable {fmtUSD(EXAMPLE_HOME_TAXABLE)}, the statewide median home)</div>
        </div>
        {dist.n > 0 && (
          <div className="ex">
            <div className="ex-amt mono">{fmtUSD2(dist.median * scale)}<small>/yr</small></div>
            <div className="ex-txt">Median residential property in this area (taxable value {fmtUSD(dist.median)})</div>
          </div>
        )}
      </section>}

      {has && dist.n > 0 && (
        <section>
          <h3>Added cost per residential property</h3>
          <table className="stats-table">
            <tbody>
              <tr>
                <th>P25</th><th>Median</th><th>P75</th><th>P90</th><th>Mean</th><th>Max</th>
              </tr>
              <tr className="mono">
                <td>{fmtUSD(dist.p25 * scale)}</td>
                <td><b>{fmtUSD(dist.median * scale)}</b></td>
                <td>{fmtUSD(dist.p75 * scale)}</td>
                <td>{fmtUSD(dist.p90 * scale)}</td>
                <td>{fmtUSD(dist.mean * scale)}</td>
                <td>{fmtUSD(dist.max * scale)}</td>
              </tr>
            </tbody>
          </table>
          <Suspense fallback={<div className="chart" style={{ height: 150 }} />}>
            <Histogram bins={dist.bins} scale={scale} median={dist.median} />
          </Suspense>
          <p className="small muted">{fmtInt(dist.n)} residential properties with taxable value; histogram clipped at the 99th percentile; dark bar holds the median.</p>
        </section>
      )}

      <section>
        <h3>Taxable base by property type</h3>
        <div className="stack-bar">
          {splitEntries.map((e) => (
            <div key={e.k} style={{ width: `${(e.v / base.taxable) * 100}%`, background: SPLIT_COLORS[e.k] }} title={`${SPLIT_LABEL[e.k]} ${fmtPct(e.v / base.taxable)}`} />
          ))}
        </div>
        <table className="split-table">
          <tbody>
            {splitEntries.map((e) => (
              <tr key={e.k}>
                <td><i style={{ background: SPLIT_COLORS[e.k] }} />{SPLIT_LABEL[e.k]}</td>
                <td className="r mono">{fmtPct(e.v / base.taxable)}</td>
                {has && <td className="r mono">{fmtUSDShort(e.v * scale)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="kv-row">
          <span>Residential share of {has ? 'revenue' : 'the base'} <b className="mono">{fmtPct(resShare)}</b></span>
          <span>Commercial <b className="mono">{fmtPct(commShare)}</b></span>
        </div>
        <div className="kv-row">
          <span>Incorporated cities <b className="mono">{fmtPct(cityShare)}</b>{has && <> · {fmtUSDShort(base.cityTaxable * scale)}</>}</span>
          <span>Unincorporated <b className="mono">{fmtPct(1 - cityShare)}</b>{has && <> · {fmtUSDShort(base.ruralTaxable * scale)}</>}</span>
        </div>
      </section>

      {has && (
        <section className="actions">
          <button className={`btn ${p.showingAdded ? 'on' : 'primary'}`} onClick={() => p.onShowAdded(!p.showingAdded)}>
            {p.showingAdded ? 'Showing added tax on map' : 'Map the added tax'}
          </button>
          <button className="btn" onClick={downloadCsv}>Download CSV</button>
          <button className="btn" onClick={copy}>{copied ? 'Copied' : 'Copy summary'}</button>
        </section>
      )}

      <StatuteNote />
    </div>
  )
}

const YEARS: Year[] = ['2026', '2025']

/** Base, increment, mills and estimated dollars the selected TIF district captures, both tax years. */
function TifCapture({ group, idx, levies, rows, year }: { group: DistrictGroup; idx: PropIndex; levies: Levies; rows: Int32Array; year: Year }) {
  const props = group.features[0]?.properties
  const sums = useMemo(() => YEARS.map((y) => tifSummary(idx, levies, rows, y)), [idx, levies, rows])
  if (props?.tif_status === 'ended') {
    const end = (props.tif_years ?? '').split('-')[1]
    return (
      <section className="tif-capture">
        <div className="label">TIF capture</div>
        <p className="small"><b>This district has ended{end ? ` (${end})` : ''}</b> and no longer captures any increment. Parcels inside its old boundary
          that pay into a TIF today belong to a newer district (for example North Park).</p>
      </section>
    )
  }
  const blended = sums.some((s) => s.blended)
  return (
    <section className="tif-capture">
      <div className="label">TIF capture <span className="est">estimate</span>{props?.tif_years && <span className="muted small"> · {props.tif_years.replace('-', '–')}</span>}</div>
      <table className="adjust-table tif-table">
        <thead>
          <tr><th /> {YEARS.map((y) => <th key={y} className={`r ${y === year ? 'cur' : ''}`}>TY{y}</th>)}</tr>
        </thead>
        <tbody>
          <tr><td>Taxable value (mapped real property)</td>{sums.map((s) => <td key={s.year} className="r mono">{fmtUSDShort(s.taxable)}</td>)}</tr>
          <tr><td>Base (est.)</td>{sums.map((s) => <td key={s.year} className="r mono">{fmtUSDShort(s.taxable - s.increment)}</td>)}</tr>
          <tr><td>Increment (est.)</td>{sums.map((s) => <td key={s.year} className="r mono">{fmtUSDShort(s.increment)}</td>)}</tr>
          <tr><td className="muted">Increment share</td>{sums.map((s) => <td key={s.year} className="r mono muted">{s.taxable ? fmtPct(s.increment / s.taxable, 0) : '—'}</td>)}</tr>
          <tr><td>Mills levied (avg.)</td>{sums.map((s) => <td key={s.year} className="r mono">{s.mills ? s.mills.toFixed(1) : '—'}</td>)}</tr>
          <tr><td>Captured from real property</td>{sums.map((s) => <td key={s.year} className="r mono">{fmtUSDShort(s.captureReal)}</td>)}</tr>
          {sums.some((s) => s.incrementOther > 0) && (
            <tr><td className="muted">+ personal &amp; utility property</td>{sums.map((s) => <td key={s.year} className="r mono muted">{fmtUSDShort(s.capture - s.captureReal)}</td>)}</tr>
          )}
          <tr className="net"><td>Captured by the TIF (est.)</td>{sums.map((s) => <td key={s.year} className="r mono">{fmtUSDShort(s.capture)}/yr</td>)}</tr>
        </tbody>
      </table>
      <p className="small muted">
        Increment share from a sample of county tax statements, which list each property's TIF increment. Captured = tax on that
        increment, less the 6 university and 1.5 vo-tech mills (billed separately). The personal &amp; utility line is the rest of DOR's
        certified increment for the city (or county) not found on real property, split in proportion. The state entitlement share is not included.
        {blended
          ? ' Bozeman\'s six districts share one city-wide increment share (DOR certified), so the split between them is approximate.'
          : ''}{' '}See About for the method.
      </p>
    </section>
  )
}

const NON_REAL_KEY: Record<string, string> = {
  'city-bozeman': 'BOZEMAN',
  'city-belgrade': 'BELGRAD',
  'ys-city-billings': 'BLGS',
  'ys-city-laurel': 'LAUREL',
}
const JURIS_NAME: Record<string, string> = {
  CNTYWID: 'Gallatin County',
  BOZEMAN: 'City of Bozeman',
  BELGRAD: 'City of Belgrade',
  COWDLVY: 'Yellowstone County',
  BLGS: 'City of Billings',
  LAUREL: 'City of Laurel',
}

function BaseAdjustments({ base, mills, meta, year, selection }: { base: BaseStats; mills: number | null; meta: Meta; year: Year; selection: Selection | null }) {
  // City selections use the city's certified ratio; anything else uses its county's. A shape spanning two counties gets no estimate.
  const single = selection?.counties.length === 1 ? meta.counties[selection.counties[0]] : undefined
  const nrKey = (selection && NON_REAL_KEY[selection.key]) || single?.juris.county
  const nr = nrKey ? meta.non_real?.[year]?.[nrKey] : undefined
  const netTaxable = base.taxable - base.tifIncrement
  if (base.tifIncrement <= 0 && !nr) return null
  return (
    <section className="adjust">
      <div className="label">Levy base adjustments</div>
      <table className="adjust-table">
        <thead>
          <tr><th /><th className="r">per mill</th>{mills != null && <th className="r">at {mills} mills</th>}</tr>
        </thead>
        <tbody>
          <tr>
            <td>Mapped real property</td>
            <td className="r mono">{fmtUSD(base.millValue)}</td>
            {mills != null && <td className="r mono">{fmtUSDShort(base.millValue * mills)}</td>}
          </tr>
          {base.tifIncrement > 0 && (
            <>
              <tr className="minus">
                <td>Less est. TIF increment <span className="muted">({fmtUSDShort(base.tifIncrement)} taxable)</span></td>
                <td className="r mono">−{fmtUSD(base.tifIncrement / 1000)}</td>
                {mills != null && <td className="r mono">−{fmtUSDShort((base.tifIncrement / 1000) * mills)}</td>}
              </tr>
              <tr className="net">
                <td>Net to the levying district</td>
                <td className="r mono">{fmtUSD(netTaxable / 1000)}</td>
                {mills != null && <td className="r mono">{fmtUSDShort((netTaxable / 1000) * mills)}</td>}
              </tr>
            </>
          )}
        </tbody>
      </table>
      {base.tifIncrement > 0 && (
        <p className="small muted">Mills levied on a TIF district's increment go to the TIF (the urban renewal districts in Bozeman, Belgrade, Billings and Laurel), not to the levying district.</p>
      )}
      {nr && (
        <p className="small muted">
          Not mapped: personal property and centrally assessed utilities and railroads would add roughly <b>{fmtPct(nr.non_real_ratio)}</b> to the base
          ({JURIS_NAME[nrKey!] ?? nrKey} DOR certified TY{year}), about {fmtUSD(netTaxable / 1000 * nr.non_real_ratio)} per mill here.
        </p>
      )}
    </section>
  )
}

function StatuteNote() {
  return (
    <details className="statute">
      <summary>What limits the mills? (statute)</summary>
      <p>
        <b>Existing levies</b> are capped by{' '}
        <a href="https://mca.legmt.gov/bills/mca/title_0150/chapter_0100/part_0040/section_0200/0150-0100-0040-0200.html" target="_blank" rel="noreferrer">MCA 15-10-420</a>:
        a jurisdiction may levy enough mills to raise last year's property-tax revenue plus an inflation allowance (capped at 4%), computed without
        newly taxable property. Those mills then apply to all property. Unused authority can be carried forward. Judgment, emergency and some school
        levies are excluded.
      </p>
      <p>
        <b>New voted levies</b> must be stated in dollars, not mills, under HB 20 (2025), so the mill rate changes with taxable value. The calculator
        shows the arithmetic (revenue = value of a mill × mills) and does not compute 15-10-420 limits.
      </p>
    </details>
  )
}

