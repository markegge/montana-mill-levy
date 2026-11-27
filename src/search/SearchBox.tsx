import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { isEnded, SECTIONS, sectionOf, tifNote, TYPE_LABEL, type DistrictGroup } from '../calc/districts'
import type { Meta } from '../data/types'
import {
  addressesLoaded, geocodeDigits, loadAddresses, photonSearch, searchAddresses, searchGeocodes,
  type PhotonResult, type SearchResult,
} from './addressIndex'

export type SearchPick =
  | { kind: 'parcel'; pid: string; lon: number; lat: number; unit?: string }
  | { kind: 'point'; lon: number; lat: number; label: string }

type Option =
  | { type: 'district'; g: DistrictGroup }
  | { type: 'browse'; key: string; label: string; n: number }
  | { type: 'back' }
  | { type: 'local'; r: SearchResult }
  | { type: 'photon'; r: PhotonResult }
  | { type: 'ask-photon' }

interface Section { key: string; label?: string; options: Option[] }

const MAX_DISTRICTS = 8

const byName = (a: DistrictGroup, b: DistrictGroup) =>
  isEnded(a) !== isEnded(b) ? (isEnded(a) ? 1 : -1) : a.name.localeCompare(b.name)

/**
 * One search for the whole site: districts in both counties (browsable by type when the box is empty) and
 * addresses / parcel IDs. Picking a district selects it for the calculator; picking an address opens the parcel.
 */
export default function SearchBox({ meta, groups, onPick, onDistrict }: {
  meta: Meta
  groups: Map<string, DistrictGroup>
  onPick: (p: SearchPick) => void
  onDistrict: (id: string) => void
}) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const [browse, setBrowse] = useState<string | null>(null)
  const [ready, setReady] = useState(addressesLoaded())
  const [loadErr, setLoadErr] = useState(false)
  const [active, setActive] = useState(0)
  const [photon, setPhoton] = useState<{ q: string; results: PhotonResult[] | null; error?: string } | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const listId = useId()

  const onFocus = () => {
    setOpen(true)
    if (!ready) loadAddresses(meta).then(() => setReady(true), () => setLoadErr(true))
  }

  const all = useMemo(() => [...groups.values()], [groups])
  const countyName = (slug: string) => (meta.counties[slug]?.name ?? slug).replace(/ County$/, '')
  const trimmed = q.trim()
  const needle = trimmed.toLowerCase()

  const local = useMemo<SearchResult[]>(() => {
    if (!ready || !trimmed) return []
    const digits = geocodeDigits(q)
    const hits = digits ? searchGeocodes(digits, meta) : searchAddresses(q, meta)
    const seen = new Set<string>()
    return hits.filter((r) => { const k = `${r.pid}|${r.label}|${r.unit ?? ''}`; if (seen.has(k)) return false; seen.add(k); return true })
  }, [q, trimmed, ready, meta])

  const photonForQ = photon && photon.q === trimmed ? photon : null

  const sections = useMemo<Section[]>(() => {
    if (!trimmed) {
      if (browse) {
        const items = all.filter((g) => sectionOf(g.type) === browse)
        const counties = Object.keys(meta.counties)
        return [
          { key: 'back', options: [{ type: 'back' }] },
          ...counties.map((c) => ({
            key: `b-${c}`, label: `${SECTIONS.find((s) => s.key === browse)?.label} · ${countyName(c)} County`,
            options: items.filter((g) => g.county === c).sort(byName).map((g) => ({ type: 'district' as const, g })),
          })).filter((s) => s.options.length),
        ]
      }
      const counties = all.filter((g) => g.type === 'county').sort((a, b) => a.name.localeCompare(b.name))
      const tifs = all.filter((g) => g.type === 'tifd').sort((a, b) => (a.county === b.county ? byName(a, b) : a.county.localeCompare(b.county)))
      const types = SECTIONS.filter((s) => s.key !== 'county' && s.key !== 'tifd')
        .map((s) => ({ type: 'browse' as const, key: s.key, label: s.label, n: all.filter((g) => sectionOf(g.type) === s.key).length }))
        .filter((o) => o.n)
      return [
        { key: 'counties', label: 'Counties', options: counties.map((g) => ({ type: 'district' as const, g })) },
        { key: 'types', label: 'Browse districts by type', options: types },
        { key: 'tifs', label: 'TIF / urban renewal districts', options: tifs.map((g) => ({ type: 'district' as const, g })) },
      ]
    }
    const words = needle.split(/\s+/)
    const hay = (g: DistrictGroup) => `${g.name} ${TYPE_LABEL[g.type] ?? g.type} ${g.type === 'tifd' ? 'tif urban renewal urd tedd' : ''} ${countyName(g.county)}`.toLowerCase()
    const hits = all.filter((g) => words.every((w) => hay(g).includes(w)))
      .sort((a, b) => {
        const sa = a.name.toLowerCase().startsWith(needle) ? 0 : 1, sb = b.name.toLowerCase().startsWith(needle) ? 0 : 1
        return sa - sb || byName(a, b)
      })
    const out: Section[] = []
    if (hits.length) out.push({ key: 'districts', label: 'Districts', options: hits.slice(0, MAX_DISTRICTS).map((g) => ({ type: 'district' as const, g })) })
    const places: Option[] = [
      ...local.map((r) => ({ type: 'local' as const, r })),
      ...(photonForQ?.results ?? []).map((r) => ({ type: 'photon' as const, r })),
      ...(trimmed.length >= 3 && !photonForQ && !geocodeDigits(q) ? [{ type: 'ask-photon' as const }] : []),
    ]
    if (places.length) out.push({ key: 'places', label: 'Addresses & parcels', options: places })
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmed, needle, browse, all, local, photonForQ, meta.counties])

  const flat = useMemo(() => sections.flatMap((s) => s.options), [sections])
  useEffect(() => { setActive(0) }, [trimmed, browse])
  useEffect(() => {
    if (open) popRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  const askPhoton = () => {
    const query = trimmed
    if (query.length < 3) return
    setPhoton({ q: query, results: null })
    photonSearch(query, meta).then(
      (results) => setPhoton((p) => (p && p.q === query ? { q: query, results } : p)),
      (e: Error) => setPhoton((p) => (p && p.q === query ? { q: query, results: [], error: e.message } : p)),
    )
  }

  const close = () => {
    setOpen(false)
    setBrowse(null)
    setQ('')
    // Keyboard users keep their place in the search; on touch screens drop the on-screen keyboard.
    if (window.matchMedia?.('(pointer: coarse)').matches) inputRef.current?.blur()
  }

  const choose = (o: Option | undefined) => {
    if (!o) return
    switch (o.type) {
      case 'ask-photon': askPhoton(); return
      case 'browse': setBrowse(o.key); return
      case 'back': setBrowse(null); return
      case 'district': onDistrict(o.g.id); close(); return
      case 'local': onPick({ kind: 'parcel', pid: o.r.pid, lon: o.r.lon, lat: o.r.lat, unit: o.r.unit }); close(); return
      case 'photon': onPick({ kind: 'point', lon: o.r.lon, lat: o.r.lat, label: o.r.label }); close(); return
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const n = flat.length
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) { setOpen(true); return }
      if (n) setActive((a) => (a + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
    } else if (e.key === 'Home' && open && !trimmed) { e.preventDefault(); setActive(0) }
    else if (e.key === 'End' && open && !trimmed) { e.preventDefault(); setActive(Math.max(0, n - 1)) }
    else if (e.key === 'Enter') {
      e.preventDefault()
      if (!open) setOpen(true)
      else choose(flat[active])
    } else if (e.key === 'Escape') {
      if (browse) setBrowse(null)
      else if (open) setOpen(false)
      else setQ('')
    } else if (e.key === 'Backspace' && !q && browse) setBrowse(null)
    else if (e.key === 'Tab') setOpen(false)
  }

  const optId = (i: number) => `${listId}-opt-${i}`
  const keep = (e: React.MouseEvent | React.PointerEvent) => e.preventDefault() // keep focus in the input
  let i = -1

  const label = (o: Option) => {
    switch (o.type) {
      case 'district': {
        const g = o.g
        const sub = g.type === 'tifd' ? [tifNote(g), `${countyName(g.county)} County`].filter(Boolean).join(' · ')
          : g.type === 'county' ? 'Whole county' : `${TYPE_LABEL[g.type] ?? g.type} · ${countyName(g.county)} County`
        return <><span className="so-main">{g.name}</span><span className="so-sub">{sub}</span></>
      }
      case 'browse': return <><span className="so-main">{o.label}</span><span className="so-sub">{o.n} districts ›</span></>
      case 'back': return <span className="so-main so-ask">‹ All districts</span>
      case 'local': return <><span className="so-main">{o.r.label}</span><span className="so-sub">{o.r.sub}</span></>
      case 'photon': return <><span className="so-main">{o.r.label}</span><span className="so-sub">{o.r.sub || 'Map location'}</span></>
      case 'ask-photon': return <span className="so-main so-ask">Search the map for "{trimmed}"</span>
    }
  }

  return (
    <div className="search">
      <svg className="search-icon" viewBox="0 0 16 16" aria-hidden>
        <circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
        <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <input
        ref={inputRef}
        type="search"
        role="combobox"
        aria-label="Search an address or district"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && flat[active] ? optId(active) : undefined}
        placeholder="Search an address or district"
        autoComplete="off"
        spellCheck={false}
        value={q}
        onChange={(e) => { setQ(e.target.value); setBrowse(null); setOpen(true) }}
        onFocus={onFocus}
        onClick={() => setOpen(true)}
        onBlur={() => { setOpen(false); setBrowse(null) }}
        onKeyDown={onKeyDown}
      />
      {open && (
        <div className="search-pop" ref={popRef} onMouseDown={keep} onPointerDown={keep}>
          <div id={listId} role="listbox" aria-label="Search results">
            {sections.map((s) => (
              <div key={s.key} role="group" aria-label={s.label}>
                {s.label && <div className="search-sec" role="presentation">{s.label}</div>}
                {s.options.map((o) => {
                  i++
                  const k = i
                  return (
                    <div
                      key={k}
                      id={optId(k)}
                      data-i={k}
                      role="option"
                      aria-selected={k === active}
                      className={`search-opt ${k === active ? 'active' : ''} ${o.type} ${o.type === 'district' && isEnded(o.g) ? 'ended' : ''}`}
                      onMouseMove={() => setActive(k)}
                      onClick={() => choose(o)}
                    >
                      {label(o)}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
          {trimmed && !ready && !loadErr && <div className="search-note">Loading addresses…</div>}
          {trimmed && loadErr && <div className="search-note">Couldn't load the address list.</div>}
          {trimmed && !flat.length && ready && <div className="search-note">No matching district, address or parcel ID.</div>}
          {photonForQ && photonForQ.results == null && <div className="search-note">Searching the map…</div>}
          {photonForQ?.results && !photonForQ.results.length && (
            <div className="search-note">{photonForQ.error ? 'Map search is unavailable right now.' : 'No map results.'}</div>
          )}
          {photonForQ && <div className="search-attr">Search fallback: Photon by Komoot, © OpenStreetMap contributors</div>}
        </div>
      )}
    </div>
  )
}
