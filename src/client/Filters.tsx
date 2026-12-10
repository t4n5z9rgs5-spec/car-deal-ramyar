import { useEffect, useMemo, useState } from "react";
import {
  activeChips, CONFIDENCE_QUICK, clearedFilter, driveLabel, filterToParams, MILEAGE_QUICK, parseFilter, PROFIT_QUICK,
  type DealFilter,
} from "../shared/filters";
import { api, type Facets, type SavedFilter } from "./api";

const sv = (value: number) => new Intl.NumberFormat("sv-SE").format(value);

/** Hämtar facetter (märken, modeller, bränslen ...) en gång. Servern cachar dem en timme. */
export function useFacets(): Facets | null {
  const [facets, setFacets] = useState<Facets | null>(null);
  useEffect(() => {
    let stop = false;
    api<Facets>("/api/facets").then((result) => { if (!stop) setFacets(result); }).catch(() => undefined);
    return () => { stop = true; };
  }, []);
  return facets;
}

export function useSavedFilters() {
  const [filters, setFilters] = useState<SavedFilter[]>([]);
  useEffect(() => {
    api<{ filters: SavedFilter[] }>("/api/saved-filters").then((result) => setFilters(result.filters)).catch(() => undefined);
  }, []);
  return {
    filters,
    async save(name: string, filter: DealFilter) {
      const result = await api<{ filter: SavedFilter }>("/api/saved-filters", {
        method: "POST",
        body: JSON.stringify({ name, query: filterToParams(filter).toString() }),
      });
      setFilters((list) => [...list.filter((item) => item.id !== result.filter.id && item.name !== result.filter.name), result.filter]);
      return result.filter;
    },
    async remove(id: number) {
      await api(`/api/saved-filters/${id}`, { method: "DELETE" });
      setFilters((list) => list.filter((item) => item.id !== id));
    },
  };
}

/** Talfält som tål mellanslag och tomt värde. Tomt betyder "inget filter". */
export function NumberField({ value, onChange, placeholder, label, suffix }: {
  value: number | null; onChange: (value: number | null) => void; placeholder?: string; label: string; suffix?: string;
}) {
  const [text, setText] = useState(value == null ? "" : sv(value));
  useEffect(() => {
    setText((current) => {
      const parsed = current.replace(/\D/g, "");
      return (parsed === "" ? null : Number(parsed)) === value ? current : value == null ? "" : sv(value);
    });
  }, [value]);
  return (
    <label className="numfield">
      <span>{label}</span>
      <div className="numfield-box">
        <input
          inputMode="numeric"
          placeholder={placeholder}
          value={text}
          onChange={(event) => {
            const digits = event.target.value.replace(/\D/g, "").slice(0, 9);
            setText(digits === "" ? "" : sv(Number(digits)));
            onChange(digits === "" ? null : Number(digits));
          }}
        />
        {suffix ? <i>{suffix}</i> : null}
      </div>
    </label>
  );
}

function toggle(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

export function ChipGroup({ options, selected, onToggle, render }: {
  options: Array<{ value: string; n?: number }>; selected: string[]; onToggle: (value: string) => void; render?: (value: string) => string;
}) {
  if (!options.length) return <p className="note">Laddar val…</p>;
  return (
    <div className="chips">
      {options.map((option) => (
        <button key={option.value} type="button" className={`chip${selected.includes(option.value) ? " on" : ""}`} onClick={() => onToggle(option.value)}>
          {render ? render(option.value) : option.value}{option.n != null ? <small>{sv(option.n)}</small> : null}
        </button>
      ))}
    </div>
  );
}

function MakeModelPicker({ facets, filter, onChange }: { facets: Facets | null; filter: DealFilter; onChange: (next: DealFilter) => void }) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const needle = search.trim().toLowerCase();
  const rows = useMemo(() => {
    if (!facets) return [];
    return facets.makes
      .map((make) => {
        const modelHits = needle ? make.models.filter((model) => model.name.toLowerCase().includes(needle)) : [];
        const makeHit = !needle || make.name.toLowerCase().includes(needle);
        return makeHit || modelHits.length ? { make, modelHits } : null;
      })
      .filter((row): row is NonNullable<typeof row> => row != null);
  }, [facets, needle]);
  if (!facets) return <p className="note">Laddar märken… (första gången kan det ta några sekunder)</p>;
  return (
    <div className="picker">
      <input placeholder="Sök märke eller modell" value={search} onChange={(event) => setSearch(event.target.value)} />
      <div className="pick-list">
        {rows.length === 0 ? <p className="note">Inget märke eller modell matchar.</p> : null}
        {rows.map(({ make, modelHits }) => {
          const whole = filter.makes.includes(make.key);
          const expanded = open === make.key || (needle !== "" && modelHits.length > 0);
          const shown = needle && modelHits.length ? modelHits : make.models;
          const picked = filter.models.filter((model) => model.startsWith(`${make.key}~`)).length;
          return (
            <div key={make.key} className="pick-group">
              <div className="pick">
                <label>
                  <input type="checkbox" checked={whole} onChange={() => onChange({ ...filter, makes: toggle(filter.makes, make.key) })} />
                  <span>{make.name}</span>
                  <small>{sv(make.n)}</small>
                </label>
                <button type="button" className="ghost mini" onClick={() => setOpen(expanded && open === make.key ? null : make.key)}>
                  {picked ? `${picked} modeller` : "Modeller"} {expanded ? "▴" : "▾"}
                </button>
              </div>
              {expanded ? (
                <div className="pick-models">
                  {whole ? <p className="note">Alla modeller är med eftersom hela märket är valt.</p> : null}
                  {shown.slice(0, 60).map((model) => {
                    const id = `${make.key}~${model.key}`;
                    return (
                      <label key={id} className={whole ? "dim" : ""}>
                        <input
                          type="checkbox"
                          disabled={whole}
                          checked={whole || filter.models.includes(id)}
                          onChange={() => onChange({ ...filter, models: toggle(filter.models, id) })}
                        />
                        <span>{model.name}</span>
                        <small>{sv(model.n)}</small>
                      </label>
                    );
                  })}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function LocationPicker({ facets, filter, onChange }: { facets: Facets | null; filter: DealFilter; onChange: (next: DealFilter) => void }) {
  const [search, setSearch] = useState("");
  if (!facets) return <p className="note">Laddar orter…</p>;
  const needle = search.trim().toLowerCase();
  const rows = facets.locations.filter((place) => !needle || place.value.toLowerCase().includes(needle));
  return (
    <div className="picker">
      <input placeholder="Sök ort" value={search} onChange={(event) => setSearch(event.target.value)} />
      <div className="pick-list short">
        {rows.map((place) => (
          <label key={place.value} className="pick-row">
            <input type="checkbox" checked={filter.locations.includes(place.value)} onChange={() => onChange({ ...filter, locations: toggle(filter.locations, place.value) })} />
            <span>{place.value}</span>
            <small>{sv(place.n)}</small>
          </label>
        ))}
      </div>
    </div>
  );
}

export function FilterSheet({ filter, onChange, onClose, facets, total, totalCapped, threshold, saved }: {
  filter: DealFilter;
  onChange: (next: DealFilter) => void;
  onClose: () => void;
  facets: Facets | null;
  total: number | null;
  totalCapped: boolean;
  threshold: number;
  saved: ReturnType<typeof useSavedFilters>;
}) {
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const set = (patch: Partial<DealFilter>) => onChange({ ...filter, ...patch });
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const count = activeChips(filter).length;
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label="Filter" onClick={(event) => event.stopPropagation()}>
        <header className="sheet-head">
          <h2>Filter</h2>
          <div className="row" style={{ flex: "none" }}>
            <button className="ghost mini" type="button" disabled={count === 0} onClick={() => onChange(clearedFilter(filter))}>Rensa</button>
            <button className="ghost mini" type="button" onClick={onClose}>Stäng</button>
          </div>
        </header>
        <div className="sheet-body">
          <section className="fs">
            <h3>Minsta vinst</h3>
            <div className="chips">
              <button type="button" className={`chip${filter.minProfit == null ? " on" : ""}`} onClick={() => set({ minProfit: null })}>Din gräns {sv(threshold)}</button>
              {PROFIT_QUICK.map((value) => (
                <button key={value} type="button" className={`chip${filter.minProfit === value ? " on" : ""}`} onClick={() => set({ minProfit: value })}>{sv(value)}</button>
              ))}
            </div>
            <NumberField label="Egen gräns" suffix="kr" placeholder="till exempel 25 000" value={filter.minProfit} onChange={(value) => set({ minProfit: value })} />
            {filter.view === "fynd" ? <p className="note">Gäller fyndlistan. Gränsen för notiser ändras under Inställningar.</p> : null}
          </section>

          <section className="fs">
            <h3>Miltal</h3>
            <div className="two">
              <NumberField label="Från" suffix="mil" value={filter.mileMin} onChange={(value) => set({ mileMin: value })} />
              <NumberField label="Till" suffix="mil" value={filter.mileMax} onChange={(value) => set({ mileMax: value })} />
            </div>
            <div className="chips">
              {MILEAGE_QUICK.map((value) => (
                <button key={value} type="button" className={`chip${filter.mileMax === value ? " on" : ""}`} onClick={() => set({ mileMax: filter.mileMax === value ? null : value })}>Max {sv(value)}</button>
              ))}
            </div>
            <p className="note">1 mil är 10 km. Bilar utan angivet miltal döljs när du filtrerar på miltal.</p>
          </section>

          <section className="fs">
            <h3>Märke och modell</h3>
            <MakeModelPicker facets={facets} filter={filter} onChange={onChange} />
          </section>

          <section className="fs">
            <h3>Årsmodell</h3>
            <div className="two">
              <NumberField label="Från" placeholder="2015" value={filter.yearMin} onChange={(value) => set({ yearMin: value })} />
              <NumberField label="Till" placeholder="2024" value={filter.yearMax} onChange={(value) => set({ yearMax: value })} />
            </div>
          </section>

          <section className="fs">
            <h3>Pris</h3>
            <div className="two">
              <NumberField label="Från" suffix="kr" value={filter.priceMin} onChange={(value) => set({ priceMin: value })} />
              <NumberField label="Till" suffix="kr" value={filter.priceMax} onChange={(value) => set({ priceMax: value })} />
            </div>
          </section>

          <section className="fs">
            <h3>Bränsle</h3>
            <ChipGroup options={facets?.fuels ?? []} selected={filter.fuels} onToggle={(value) => set({ fuels: toggle(filter.fuels, value) })} />
          </section>
          <section className="fs">
            <h3>Växellåda</h3>
            <ChipGroup options={facets?.gearboxes ?? []} selected={filter.gearboxes} onToggle={(value) => set({ gearboxes: toggle(filter.gearboxes, value) })} />
          </section>
          <section className="fs">
            <h3>Drivning</h3>
            <ChipGroup options={facets?.drives ?? []} selected={filter.drives} onToggle={(value) => set({ drives: toggle(filter.drives, value) })} render={driveLabel} />
            <p className="note">Drivning finns bara på bilar där annonsen eller registret anger den.</p>
          </section>

          <section className="fs">
            <h3>Säljare</h3>
            <div className="segments">
              {([["", "Alla"], ["Privat", "Privat"], ["Företag", "Handlare"]] as const).map(([value, label]) => (
                <button key={value} type="button" className={filter.seller === value ? "active" : ""} onClick={() => set({ seller: value })}>{label}</button>
              ))}
            </div>
          </section>

          <section className="fs">
            <h3>Ort</h3>
            <LocationPicker facets={facets} filter={filter} onChange={onChange} />
          </section>

          <section className="fs">
            <h3>Säkerhet i värderingen</h3>
            <div className="chips">
              <button type="button" className={`chip${filter.minConf == null ? " on" : ""}`} onClick={() => set({ minConf: null })}>Alla</button>
              {CONFIDENCE_QUICK.map((value) => (
                <button key={value} type="button" className={`chip${filter.minConf === value ? " on" : ""}`} onClick={() => set({ minConf: value })}>Minst {value}</button>
              ))}
            </div>
            <label className="toggle"><input type="checkbox" checked={filter.sureOnly} onChange={(event) => set({ sureOnly: event.target.checked })} /><span>Bara säkra fynd <small>(samma regel som notiserna)</small></span></label>
            <label className="toggle"><input type="checkbox" checked={filter.hideLeasing} onChange={(event) => set({ hideLeasing: event.target.checked })} /><span>Dölj leasing och övertag</span></label>
            <label className="toggle"><input type="checkbox" checked={filter.hideDefect} onChange={(event) => set({ hideDefect: event.target.checked })} /><span>Dölj annonser som nämner fel eller skada</span></label>
          </section>

          <section className="fs">
            <h3>Sparade filter</h3>
            {saved.filters.length === 0 ? <p className="note">Inga sparade ännu. Ställ in filtren ovan, ge dem ett namn och spara.</p> : (
              <div className="saved-list">
                {saved.filters.map((item) => (
                  <div className="saved" key={item.id}>
                    <button type="button" className="chip" onClick={() => onChange(applySaved(item, filter))}>{item.name}</button>
                    <button type="button" className="ghost mini" aria-label={`Ta bort ${item.name}`} onClick={() => void saved.remove(item.id).catch(() => setMessage("Kunde inte ta bort"))}>Ta bort</button>
                  </div>
                ))}
              </div>
            )}
            <form
              className="save-row"
              onSubmit={async (event) => {
                event.preventDefault();
                setMessage("");
                try {
                  await saved.save(name, filter);
                  setName("");
                  setMessage("Sparat");
                } catch (reason) {
                  setMessage(reason instanceof Error ? reason.message : "Kunde inte spara");
                }
              }}
            >
              <input placeholder="Namn, till exempel Under 20 000 mil" value={name} maxLength={40} onChange={(event) => setName(event.target.value)} />
              <button className="ghost" type="submit" disabled={!name.trim()}>Spara filter</button>
            </form>
            {message ? <p className="note">{message}</p> : null}
          </section>
        </div>
        <footer className="sheet-foot">
          <button className="primary" type="button" onClick={onClose}>
            {total == null ? "Visa bilar" : `Visa ${sv(total)}${totalCapped ? "+" : ""} ${total === 1 ? "bil" : "bilar"}`}
          </button>
        </footer>
      </div>
    </div>
  );
}

/** Ett sparat filter byter alla filter men behåller den vy som är vald just nu, om filtret inte angav någon. */
export function applySaved(item: SavedFilter, current: DealFilter): DealFilter {
  const params = new URLSearchParams(item.query);
  const parsed = parseFilter(params);
  return { ...parsed, view: params.has("view") ? parsed.view : current.view };
}
