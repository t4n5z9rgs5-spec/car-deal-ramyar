import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  activeChips, clearedFilter, DEAL_SORTS, DEFAULT_FILTER, filterToParams, FILTER_PARAM_NAMES, hasFilterParams, MILEAGE_QUICK,
  parseFilter, PROFIT_QUICK, type DealFilter, type FilterView,
} from "../shared/filters";
import type { DealCard } from "../shared/types";
import { ago, api, AuthError, confidenceLabel, fetchDeals, kr, num, setFavorite } from "./api";
import { applySaved, FilterSheet, NumberField, useFacets, useSavedFilters } from "./Filters";
import { daysOnMarket, priceDrop } from "./Insights";
import { specLine } from "../shared/spec";

/**
 * Förra besöket: läses en gång per flik-session, så att "Ny sedan sist" står kvar medan du bläddrar,
 * och nästa besök räknar från nu.
 */
export const previousVisit: number | null = (() => {
  try {
    const kept = sessionStorage.getItem("cd_prev_visit");
    if (kept != null) return Number(kept) || null;
    const last = Number(localStorage.getItem("cd_last_visit") ?? 0) || null;
    sessionStorage.setItem("cd_prev_visit", String(last ?? 0));
    localStorage.setItem("cd_last_visit", String(Date.now()));
    return last;
  } catch {
    return null;
  }
})();

const STORAGE_KEY = "cd_filter_v1";

export function sureDeal(deal: DealCard): boolean {
  return (
    !deal.unvaluedReason && deal.netProfit != null && deal.netProfit > 0 && (deal.confidence ?? 0) >= 70 &&
    deal.price != null && deal.marketLo != null && deal.price <= deal.marketLo
  );
}

/** Filtret hämtas från adressen om den har filter, annars från det sparade, annars standard. */
function initialFilter(): DealFilter {
  try {
    const params = new URLSearchParams(location.search);
    if (hasFilterParams(params)) return parseFilter(params);
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) return parseFilter(new URLSearchParams(stored));
  } catch {
    // privat läge eller blockerad lagring: börja om
  }
  return DEFAULT_FILTER;
}

function persistFilter(filter: DealFilter) {
  const query = filterToParams(filter).toString();
  try {
    localStorage.setItem(STORAGE_KEY, query);
    const params = new URLSearchParams(location.search);
    for (const name of FILTER_PARAM_NAMES) params.delete(name);
    for (const [key, value] of filterToParams(filter)) params.append(key, value);
    const qs = params.toString();
    history.replaceState(null, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
  } catch {
    // ingen lagring tillgänglig
  }
}

export function Heart({ on, onToggle, label }: { on: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button"
      className={`heart${on ? " on" : ""}`}
      aria-pressed={on}
      aria-label={on ? `Ta bort ${label} från favoriter` : `Spara ${label} som favorit`}
      onClick={(event) => { event.stopPropagation(); onToggle(); }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" /></svg>
    </button>
  );
}

export function Card({ deal, onOpen, onHeart }: { deal: DealCard; onOpen: (id: string) => void; onHeart: (deal: DealCard) => void }) {
  const profit = deal.netProfit;
  const fresh = Boolean(deal.publishedAt && Date.now() - deal.publishedAt < 30 * 60_000);
  const fav = deal.favorite;
  const bigGain = deal.price != null && deal.price > 0 && deal.netProfit != null && deal.netProfit / deal.price > 0.4;
  const newSince = !fresh && previousVisit != null && deal.firstSeenAt != null && deal.firstSeenAt > previousVisit;
  const drop = priceDrop(deal);
  const days = daysOnMarket(deal);
  return (
    <article className={`card${fresh ? " new" : ""}${fav?.gone ? " gone" : ""}`}>
      <Heart on={Boolean(deal.isFavorite)} onToggle={() => onHeart(deal)} label={deal.heading} />
      <button className="card-open" onClick={() => onOpen(deal.id)}>
        {deal.image ? <img className="photo" alt="" loading="lazy" src={deal.image} referrerPolicy="no-referrer" /> : null}
        {bigGain ? <div className="fav-badges"><span className="badge bad">Ovanligt stor vinst, kolla annonsen noga (fel pris, skada eller felvärdering?)</span></div> : null}
        {fav ? (
          <div className="fav-badges">
            {fav.gone ? <span className="badge dark">Såld eller borttagen</span> : null}
            {fav.priceDelta != null && fav.priceDelta !== 0 ? (
              <span className={`badge ${fav.priceDelta < 0 ? "good" : "bad"}`}>
                Pris {fav.priceDelta < 0 ? "ned" : "upp"} {kr(Math.abs(fav.priceDelta))} sedan du sparade
              </span>
            ) : null}
            <span className="badge">Sparad {ago(fav.addedAt)}</span>
          </div>
        ) : null}
        <div className="card-top">
          <span className="muted">{ago(deal.publishedAt)}</span>
          <span>{fresh ? <span className="ny">NY</span> : null} {deal.segment ?? "Okänd säljare"}{deal.location ? ` · ${deal.location}` : ""}</span>
        </div>
        <h2>{deal.heading}</h2>
        <p className="meta">{specLine(deal, { num })}</p>
        {newSince || drop > 0 || (days != null && days >= 45) ? (
          <div className="tags">
            {newSince ? <span className="tag new">Ny sedan sist</span> : null}
            {drop > 0 ? <span className="tag drop">Sänkt {kr(drop)}</span> : null}
            {days != null && days >= 45 ? <span className="tag slow">Ute {days} d</span> : null}
          </div>
        ) : null}
        <div className="money">
          <div>
            <span className="muted">{fav?.gone ? "Sista pris" : "Annons"}</span>
            <strong>{kr(deal.price)}</strong>
          </div>
          <div className={profit == null ? "" : profit >= 0 ? "plus" : "minus"}>
            <span className="muted">Vinst</span>
            <strong>{profit == null ? "–" : `${profit >= 0 ? "+" : ""}${kr(profit)}`}</strong>
          </div>
        </div>
        {deal.unvaluedReason ? <span className="reason">{deal.unvaluedReason}</span> : (
          <p className="range">
            {sureDeal(deal) ? <span className="sure">Säkert fynd</span> : null}
            {deal.compCount ?? 0} liknande · säkerhet {deal.confidence ?? "–"} ({confidenceLabel(deal.confidence)})
            {deal.p25 != null && deal.p75 != null ? ` · ${kr(deal.p25)}–${kr(deal.p75)}` : ""}
            {deal.carinfoValue != null ? " · Car.info inne" : ""}
          </p>
        )}
      </button>
    </article>
  );
}

const VIEW_LABELS: Array<[FilterView, string]> = [["fynd", "Fynd"], ["osakra", "Osäkra"], ["unvalued", "Ej värderade"], ["all", "Alla"]];

export function DealsList({ threshold, onOpen }: { threshold: number; onOpen: (id: string) => void }) {
  const [filter, setFilter] = useState<DealFilter>(initialFilter);
  const [items, setItems] = useState<DealCard[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const [capped, setCapped] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [sheet, setSheet] = useState(false);
  const facets = useFacets();
  const saved = useSavedFilters();
  const request = useRef(0);
  const key = filterToParams(filter).toString();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => { persistFilter(filter); }, [filter]);

  // Nytt filter: börja om från första sidan, med en kort paus så att tangenttryck inte ger ett anrop vardera.
  useEffect(() => {
    const id = ++request.current;
    setLoading(true);
    setError("");
    const timer = setTimeout(() => {
      fetchDeals(filter, 1)
        .then((result) => {
          if (id !== request.current) return;
          setItems(result.deals);
          setPage(1);
          setHasMore(result.hasMore);
          setTotal(result.total);
          setCapped(result.totalCapped);
          setLoading(false);
        })
        .catch((reason: unknown) => {
          if (id !== request.current || reason instanceof AuthError) return;
          setError(reason instanceof Error ? reason.message : "Kunde inte hämta listan");
          setLoading(false);
        });
    }, 220);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);

  const loadMore = useCallback(() => {
    // Efter ett fel laddar den automatiska rullningen inte om av sig själv (annars kan den fastna i en loop).
    if (loading || !hasMore) return;
    const id = request.current;
    setLoading(true);
    fetchDeals(filter, page + 1)
      .then((result) => {
        if (id !== request.current) return;
        setItems((current) => {
          const have = new Set(current.map((deal) => deal.id));
          return [...current, ...result.deals.filter((deal) => !have.has(deal.id))];
        });
        setPage(page + 1);
        setHasMore(result.hasMore);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (id !== request.current || reason instanceof AuthError) return;
        setError(reason instanceof Error ? reason.message : "Kunde inte hämta fler bilar");
        setLoading(false);
      });
  }, [filter, hasMore, loading, page]);

  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = sentinel.current;
    if (!node || !hasMore || error) return;
    const observer = new IntersectionObserver((entries) => { if (entries[0]?.isIntersecting) loadMore(); }, { rootMargin: "600px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loadMore, error]);

  const toggleHeart = useCallback((deal: DealCard) => {
    const next = !deal.isFavorite;
    const patch = (on: boolean) => setItems((current) => current.map((item) => (item.id === deal.id ? { ...item, isFavorite: on } : item)));
    patch(next);
    setFavorite(deal.id, next).catch(() => { patch(!next); setError("Kunde inte spara favoriten. Försök igen."); });
  }, []);

  const names = useMemo(() => {
    const makes: Record<string, string> = {};
    const models: Record<string, string> = {};
    for (const make of facets?.makes ?? []) {
      makes[make.key] = make.name;
      for (const model of make.models) models[`${make.key}~${model.key}`] = `${make.name} ${model.name}`;
    }
    return { makes, models };
  }, [facets]);
  const chips = activeChips(filter, names);
  const set = (patch: Partial<DealFilter>) => setFilter((current) => ({ ...current, ...patch }));
  const effectiveProfit = filter.minProfit ?? threshold;

  return (
    <section>
      <div className="segments">
        {VIEW_LABELS.map(([view, label]) => (
          <button key={view} className={filter.view === view ? "active" : ""} onClick={() => set({ view })}>{label}</button>
        ))}
      </div>
      <div className="searchbar">
        <input placeholder="Sök märke, modell eller regnr" value={filter.q} onChange={(event) => set({ q: event.target.value })} />
        <button className="filter-btn" onClick={() => setSheet(true)} aria-label="Öppna filter">
          Filter{chips.length ? <b>{chips.length}</b> : null}
        </button>
      </div>

      <div className="quick">
        <span className="quick-label">Min vinst</span>
        <button className={`chip${filter.minProfit == null ? " on" : ""}`} onClick={() => set({ minProfit: null })}>Din gräns {num(threshold)}</button>
        {PROFIT_QUICK.map((value) => (
          <button key={value} className={`chip${filter.minProfit === value ? " on" : ""}`} onClick={() => set({ minProfit: filter.minProfit === value ? null : value })}>{num(value)}</button>
        ))}
        <div className="quick-input"><NumberField label="Egen gräns" suffix="kr" placeholder="Annat belopp" value={PROFIT_QUICK.includes(filter.minProfit ?? -1) ? null : filter.minProfit} onChange={(value) => set({ minProfit: value })} /></div>
      </div>
      <div className="quick">
        <span className="quick-label">Miltal</span>
        <button className={`chip${filter.mileMax == null ? " on" : ""}`} onClick={() => set({ mileMin: null, mileMax: null })}>Alla</button>
        {MILEAGE_QUICK.map((value) => (
          <button key={value} className={`chip${filter.mileMax === value && filter.mileMin == null ? " on" : ""}`} onClick={() => set({ mileMin: null, mileMax: filter.mileMax === value ? null : value })}>Max {num(value)}</button>
        ))}
      </div>

      <div className="quick">
        <span className="quick-label">Visa</span>
        <button className={`chip${filter.since == null && !filter.dropped ? " on" : ""}`} onClick={() => set({ since: null, dropped: false })}>Alla</button>
        {previousVisit ? (
          <button className={`chip${filter.since != null ? " on" : ""}`} onClick={() => set({ since: filter.since != null ? null : previousVisit })}>Nya sedan sist</button>
        ) : null}
        <button className={`chip${filter.dropped ? " on" : ""}`} onClick={() => set({ dropped: !filter.dropped })}>Sänkt pris</button>
      </div>

      <div className="sorts" role="group" aria-label="Sortering">
        {DEAL_SORTS.map((item) => (
          <button key={item.id} className={filter.sort === item.id ? "active" : ""} onClick={() => set({ sort: item.id })}>{item.label}</button>
        ))}
      </div>

      {saved.filters.length ? (
        <div className="saved-bar">
          <select aria-label="Sparade filter" value="" onChange={(event) => {
            const item = saved.filters.find((entry) => String(entry.id) === event.target.value);
            if (item) setFilter((current) => applySaved(item, current));
          }}>
            <option value="">Sparade filter…</option>
            {saved.filters.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </div>
      ) : null}

      {chips.length ? (
        <div className="active-chips">
          {chips.map((chip) => (
            <button key={chip.key} className="chip on removable" onClick={() => setFilter((current) => chip.clear(current))} aria-label={`Ta bort filter ${chip.label}`}>
              {chip.label} <span aria-hidden="true">×</span>
            </button>
          ))}
          <button className="chip rensa" onClick={() => setFilter((current) => clearedFilter(current))}>Rensa</button>
        </div>
      ) : null}

      <p className="note count">
        {filter.view === "osakra"
          ? `Bilar som verkar ge minst ${kr(effectiveProfit)} men där värderingen inte är tillräckligt säker. Titta själv innan du litar på dem. `
          : filter.view === "fynd"
          ? `Säkra fynd med minst ${kr(effectiveProfit)} i vinst${filter.minProfit == null ? " (din gräns från Inställningar)" : ""}. `
          : filter.view === "unvalued" ? "Bilar som inte fått något pris, med orsaken kvar. " : "Alla begagnade annonser i lagret. "}
        {total != null ? <b>{num(total)}{capped ? "+" : ""} {total === 1 ? "bil" : "bilar"}</b> : null}
      </p>

      {error ? (
        <div className="empty">
          <p className="error">{error}</p>
          <button className="ghost" onClick={() => { if (items.length > 0) { setError(""); void loadMore(); } else setAttempt((n) => n + 1); }}>Försök igen</button>
        </div>
      ) : null}
      {loading && items.length === 0 ? <p>Hämtar bilar…</p> : null}
      {!loading && !error && items.length === 0 ? (
        <div className="empty">
          <p className="note">Inga bilar matchar just nu. Avläsningen fortsätter hela tiden.</p>
          {chips.length ? <button className="ghost" onClick={() => setFilter((current) => clearedFilter(current))}>Rensa filtren</button> : null}
        </div>
      ) : null}
      <div className="list">
        {items.map((deal) => <Card key={deal.id} deal={deal} onOpen={onOpen} onHeart={toggleHeart} />)}
      </div>
      <div ref={sentinel} aria-hidden="true" style={{ height: 1 }} />
      {hasMore ? (
        <div className="pager"><button className="ghost" disabled={loading} onClick={loadMore}>{loading ? "Hämtar…" : "Visa fler"}</button></div>
      ) : items.length > 0 && !loading ? <p className="note end">Det var alla {num(items.length)} bilar.</p> : null}

      {sheet ? (
        <FilterSheet
          filter={filter}
          onChange={setFilter}
          onClose={() => setSheet(false)}
          facets={facets}
          total={total}
          totalCapped={capped}
          threshold={threshold}
          saved={saved}
        />
      ) : null}
    </section>
  );
}

type FavFilter = "all" | "active" | "gone" | "price";
type FavSort = "saved" | "profit" | "price" | "change";

export function FavoritesView({ onOpen }: { onOpen: (id: string) => void }) {
  const [items, setItems] = useState<DealCard[] | null>(null);
  const [error, setError] = useState("");
  const [show, setShow] = useState<FavFilter>("all");
  const [sort, setSort] = useState<FavSort>("saved");

  useEffect(() => {
    api<{ deals: DealCard[] }>("/api/favorites")
      .then((result) => setItems(result.deals))
      .catch((reason: unknown) => { if (!(reason instanceof AuthError)) setError(reason instanceof Error ? reason.message : "Kunde inte hämta favoriterna"); });
  }, []);

  const toggleHeart = useCallback((deal: DealCard) => {
    // Ett hjärta som trycks av tar bort bilen direkt, men går att ångra tills sidan lämnas.
    const next = !deal.isFavorite;
    setItems((current) => (current ? current.map((item) => (item.id === deal.id ? { ...item, isFavorite: next } : item)) : current));
    setFavorite(deal.id, next).catch(() => {
      setItems((current) => (current ? current.map((item) => (item.id === deal.id ? { ...item, isFavorite: !next } : item)) : current));
      setError("Kunde inte ändra favoriten. Försök igen.");
    });
  }, []);

  const shown = useMemo(() => {
    const list = (items ?? []).filter((deal) =>
      show === "all" ? true : show === "gone" ? deal.favorite?.gone : show === "price" ? (deal.favorite?.priceDelta ?? 0) !== 0 : !deal.favorite?.gone);
    const by: Record<FavSort, (a: DealCard, b: DealCard) => number> = {
      saved: (a, b) => (b.favorite?.addedAt ?? 0) - (a.favorite?.addedAt ?? 0),
      profit: (a, b) => (b.netProfit ?? -Infinity) - (a.netProfit ?? -Infinity),
      price: (a, b) => (a.price ?? Infinity) - (b.price ?? Infinity),
      change: (a, b) => (a.favorite?.priceDelta ?? 0) - (b.favorite?.priceDelta ?? 0),
    };
    return [...list].sort(by[sort]);
  }, [items, show, sort]);

  const goneCount = (items ?? []).filter((deal) => deal.favorite?.gone).length;
  const changedCount = (items ?? []).filter((deal) => (deal.favorite?.priceDelta ?? 0) !== 0).length;
  return (
    <section>
      <p className="eyebrow">Sparade bilar</p>
      <h1>Favoriter</h1>
      <p className="note">Dina hjärtan följer med mellan telefon och dator. En favorit finns kvar även om annonsen säljs eller tas bort, och du ser om priset ändrats.</p>
      {error ? <p className="error">{error}</p> : null}
      {items == null && !error ? <p>Hämtar favoriter…</p> : null}
      {items && items.length === 0 ? <p className="note">Inga favoriter ännu. Tryck på hjärtat på en bil så hamnar den här.</p> : null}
      {items && items.length > 0 ? (
        <>
          <div className="segments">
            <button className={show === "all" ? "active" : ""} onClick={() => setShow("all")}>Alla {items.length}</button>
            <button className={show === "active" ? "active" : ""} onClick={() => setShow("active")}>Kvar på Blocket</button>
            <button className={show === "gone" ? "active" : ""} onClick={() => setShow("gone")}>Sålda eller borttagna {goneCount}</button>
            <button className={show === "price" ? "active" : ""} onClick={() => setShow("price")}>Prisändring {changedCount}</button>
          </div>
          <div className="sorts">
            {([["saved", "Senast sparad"], ["profit", "Högst vinst"], ["price", "Lägst pris"], ["change", "Största prissänkning"]] as Array<[FavSort, string]>).map(([id, label]) => (
              <button key={id} className={sort === id ? "active" : ""} onClick={() => setSort(id)}>{label}</button>
            ))}
          </div>
        </>
      ) : null}
      <div className="list">
        {shown.map((deal) => <Card key={deal.id} deal={deal} onOpen={onOpen} onHeart={toggleHeart} />)}
      </div>
    </section>
  );
}
