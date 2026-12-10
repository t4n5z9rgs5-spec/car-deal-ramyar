import type { DealCard } from "../shared/types";
import { kr, num, type DealDetail } from "./api";

const DAY = 86_400_000;

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function daysOnMarket(deal: DealCard): number | null {
  const start = deal.publishedAt ?? deal.firstSeenAt;
  return start ? Math.max(0, Math.floor((Date.now() - start) / DAY)) : null;
}

/** Hur mycket priset har sänkts sedan vi såg annonsen första gången. */
export function priceDrop(deal: DealCard): number {
  if (!deal.priceDrops || deal.firstPrice == null || deal.price == null) return 0;
  return Math.max(0, deal.firstPrice - deal.price);
}

/** "Varför är detta ett fynd?" Skälen i klartext, byggda av samma siffror som värderingen. */
export function WhyDeal({ data }: { data: DealDetail }) {
  const deal = data.deal;
  const market = data.comps?.market ?? null;
  const value = market?.value ?? deal.expectedSale;
  if (deal.price == null || value == null) return null;
  const comps = data.comps?.comps ?? [];
  const adjusted = comps.filter((comp) => comp.id !== deal.id).map((comp) => comp.adjusted).filter((v) => v > 0);
  const med = median(adjusted);
  const cheaperThan = adjusted.filter((v) => v > deal.price!).length;
  const gapPct = ((value - deal.price) / deal.price) * 100;
  const days = daysOnMarket(deal);
  const drop = priceDrop(deal);
  const reasons: Array<{ tone: "good" | "warn" | "info"; text: string }> = [];
  if (gapPct > 0) reasons.push({ tone: "good", text: `Annonspriset ${kr(deal.price)} ligger ${num(gapPct, 0)} % under vårt värde ${kr(value)}.` });
  else reasons.push({ tone: "info", text: `Annonspriset ligger ${num(Math.abs(gapPct), 0)} % över vårt värde ${kr(value)}. Det är inget fynd i dag.` });
  if (med != null && adjusted.length >= 3) {
    reasons.push({
      tone: cheaperThan / adjusted.length >= 0.75 ? "good" : "info",
      text: `Billigare än ${cheaperThan} av ${adjusted.length} liknande bilar (omräknade till samma år, miltal och utrustning). Deras median: ${kr(med)}.`,
    });
  } else {
    reasons.push({ tone: "warn", text: "Få riktigt lika bilar att jämföra med, så värdet vilar mest på modellens kurva." });
  }
  if (market) {
    if (deal.price < market.lo) reasons.push({ tone: "good", text: `Priset är under hela det troliga spannet ${kr(market.lo)}–${kr(market.hi)}.` });
    else reasons.push({ tone: "info", text: `Troligt spann ${kr(market.lo)}–${kr(market.hi)}; priset ligger inom det.` });
    if (deal.segment === "Företag") reasons.push({ tone: "info", text: `Handlare tar ungefär ${kr(market.dealerValue)} för en sådan bil. Vi räknar med att du säljer privat, aldrig dyrare än handlarna.` });
  }
  if (days != null) {
    if (days >= 45) reasons.push({ tone: "good", text: `Har legat ute i ${days} dagar. Säljaren är troligen mer förhandlingsbar.` });
    else if (days <= 1) reasons.push({ tone: "info", text: "Helt ny annons. Var snabb, bra pris försvinner fort." });
    else reasons.push({ tone: "info", text: `Ute i ${days} dagar.` });
  }
  if (drop > 0) reasons.push({ tone: "good", text: `Priset har sänkts ${deal.priceDrops} ${deal.priceDrops === 1 ? "gång" : "gånger"}, totalt ${kr(drop)}.` });
  for (const flag of deal.marketFlags) reasons.push({ tone: "warn", text: flag[0].toUpperCase() + flag.slice(1) + "." });
  return (
    <section className="why">
      <h3>Varför är detta {gapPct > 0 ? "ett fynd" : "inte ett fynd"}?</h3>
      <ul>
        {reasons.map((reason, index) => (
          <li key={index} className={reason.tone}><i aria-hidden="true" />{reason.text}</li>
        ))}
      </ul>
    </section>
  );
}

/** Budtips: ett öppningsbud och den högsta summan som ger din vinstgräns. */
export function Negotiation({ deal, threshold, value }: { deal: DealCard; threshold: number; value: number | null }) {
  if (deal.price == null || value == null || deal.unvaluedReason) return null;
  const days = daysOnMarket(deal) ?? 0;
  // Privatsäljare har oftast mer marginal i priset än handlare; långliggare och sänkta priser ger mer.
  let pct = deal.segment === "Företag" ? 0.04 : 0.07;
  if (days >= 30) pct += 0.02;
  if (days >= 60) pct += 0.02;
  if ((deal.priceDrops ?? 0) > 0) pct += 0.01;
  const round = (v: number) => Math.round(v / 1000) * 1000;
  const opening = round(deal.price * (1 - pct));
  const ceiling = round(value - threshold);
  const ok = ceiling >= deal.price;
  return (
    <section className="nego">
      <h3>Budtips</h3>
      <div className="nego-grid">
        <div><span className="muted">Öppningsbud</span><b>{kr(opening)}</b><span className="muted">{num(pct * 100, 0)} % under priset</span></div>
        <div className={ok ? "ok" : "stop"}><span className="muted">Betala högst</span><b>{kr(ceiling)}</b><span className="muted">för minst {kr(threshold)} i vinst</span></div>
      </div>
      <p className="note">
        {ok
          ? `Du har ${kr(ceiling - deal.price)} att gå på över annonspriset innan vinsten understiger din gräns.`
          : `Till annonspriset blir vinsten under din gräns. Du behöver få ned priset minst ${kr(deal.price - ceiling)}.`}
        {days >= 30 ? " Bilen har legat ute länge, nämn det." : ""}
      </p>
    </section>
  );
}

/** Prishistorik som linje. Visar en rad text när priset aldrig har ändrats. */
export function PriceHistory({ deal, history }: { deal: DealCard; history: Array<{ price: number; at: number }> }) {
  const points = [...history];
  if (deal.price != null && (!points.length || points[points.length - 1].price !== deal.price)) points.push({ price: deal.price, at: Date.now() });
  const start = deal.firstSeenAt ?? points[0]?.at ?? null;
  if (points.length < 2 || points.every((p) => p.price === points[0].price)) {
    return (
      <section className="history">
        <h3>Prishistorik</h3>
        <p className="note">Oförändrat pris {deal.price != null ? kr(deal.price) : ""} sedan vi såg annonsen första gången{start ? ` (${new Date(start).toLocaleDateString("sv-SE")})` : ""}.</p>
      </section>
    );
  }
  const now = Date.now();
  const t0 = points[0].at;
  const t1 = Math.max(now, points[points.length - 1].at);
  const lo = Math.min(...points.map((p) => p.price));
  const hi = Math.max(...points.map((p) => p.price));
  const W = 320, H = 110, P = 8;
  const x = (t: number) => P + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * P);
  const y = (v: number) => P + (1 - (v - lo) / Math.max(1, hi - lo)) * (H - 2 * P);
  let d = "";
  points.forEach((p, i) => {
    d += i === 0 ? `M${x(p.at)},${y(p.price)}` : `H${x(p.at)}V${y(p.price)}`;
  });
  d += `H${x(t1)}`;
  return (
    <section className="history">
      <h3>Prishistorik</h3>
      <svg viewBox={`0 0 ${W} ${H}`} className="spark" role="img" aria-label={`Pris från ${kr(points[0].price)} till ${kr(points[points.length - 1].price)}`}>
        <path d={d} fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinejoin="round" />
        {points.map((p, i) => <circle key={i} cx={x(p.at)} cy={y(p.price)} r="3.5" />)}
      </svg>
      <div className="between muted"><span>{new Date(t0).toLocaleDateString("sv-SE")} · {kr(points[0].price)}</span><span>nu · {kr(points[points.length - 1].price)}</span></div>
    </section>
  );
}
