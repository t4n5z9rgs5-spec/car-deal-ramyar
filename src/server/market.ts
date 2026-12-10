/**
 * Egen marknadsvärdering, byggd som Car.info beskriver sin: en värdekurva per modell
 * (ålder och miltal) och aktuella priser på liknande bilar.
 *
 * Metod: robust hedonisk regression på log(pris) med hierarkisk krympning
 * märke -> modell -> modell+år -> motorvariant / kaross / utrustningsnivå,
 * plus en lokal korrigering från de mest lika bilarna (samma modell, nära år och miltal).
 * Allt är linjär algebra som tränas på några sekunder i Node och sparas som några tusen
 * små parametrar i databasen.
 */

import { valueAgainst, type CompCar } from "./valuation.js";

export type MarketInput = {
  id: string;
  regno?: string | null;
  makeKey: string | null;
  modelKey: string | null;
  year: number | null;
  mileageMil: number | null;
  fuel: string | null;
  transmission: string | null;
  drive: string | null;
  powerHp: number | null;
  engineLiters?: number | null;
  engineToken?: string | null;
  heading?: string | null;
  spec?: string | null;
  segment: string | null;
  location?: string | null;
  price: number | null;
  publishedAt?: number | null;
  firstSeenAt?: number | null;
  status?: string | null;
  goneAt?: number | null;
  priceDrops?: number | null;
};

export type Group = { n: number; a: number; age?: number; lm?: number; sigma?: number; hp?: number; ageMin?: number; ageMax?: number; milMax?: number };

export type MarketModel = {
  version: string;
  trainedAt: number;
  refTime: number;
  n: number;
  beta: number[];
  sigma: number;
  saleFactor: number;
  saleFactorN: number;
  zInterval: number;
  adAgeRefDays: number;
  groups: Map<string, Group>;
};

export type MarketComp = {
  id: string;
  price: number;
  adjusted: number;
  weight: number;
  year: number | null;
  mileageMil: number | null;
  segment: string | null;
  gone: boolean;
};

export type MarketValue = {
  value: number;
  lo: number;
  hi: number;
  dealerValue: number;
  confidence: number;
  sigma: number;
  level: string;
  compCount: number;
  comps: MarketComp[];
  flags: string[];
};

export const FEATURES = [
  "intercept", "age", "age2", "lm", "lmAge",
  "diesel", "el", "hybrid", "plugin", "otherFuel",
  "auto", "awd", "hpRel", "hpMissing", "dealer", "dealerAge", "dealerOld", "dealerLm",
  "adAge", "dropped", "sthlm", "gbg", "malmo",
  "drag", "pano", "luft", "kamera", "skinn", "navi", "varmare", "hud", "ljud", "acc", "vinter",
  "sportpkt", "toppniva", "enAgare", "svensksald", "service", "defekt", "leasing", "veteran",
] as const;

const F = Object.fromEntries(FEATURES.map((name, index) => [name, index])) as Record<(typeof FEATURES)[number], number>;
const DIM = FEATURES.length;

const STHLM = /^(stockholm|bromma|solna|sundbyberg|täby|taby|järfälla|jarfalla|huddinge|nacka|sollentuna|södertälje|sodertalje|haninge|botkyrka|tyresö|tyreso|lidingö|lidingo|upplands väsby|upplands vasby|vallentuna|kungsängen|kungsangen|spånga|spanga|hägersten|hagersten|skärholmen|skarholmen|kista|farsta|segeltorp|tumba|åkersberga|akersberga|norrtälje|norrtalje|danderyd|enskede|johanneskov|vällingby|vallingby|älvsjö|alvsjo|sigtuna|märsta|marsta|värmdö|varmdo|gustavsberg|upplands-bro|bro|kungens kurva|västerhaninge|vasterhaninge|rosersberg|arlandastad)$/i;
const GBG = /^(göteborg|goteborg|mölndal|molndal|hisings backa|hisings kärra|kungälv|kungalv|partille|kungsbacka|lerum|alingsås|alingsas|torslanda|västra frölunda|vastra frolunda|askim|angered|sävedalen|savedalen|stenungsund|ale|nödinge|surte|bohus)$/i;
const MALMO = /^(malmö|malmo|lund|burlöv|burlov|arlöv|arlov|staffanstorp|vellinge|trelleborg|lomma|svedala|eslöv|eslov|landskrona|höllviken|hollviken|bunkeflostrand|oxie|åkarp|akarp|bjärred|bjarred)$/i;

const EQUIP: Array<[keyof typeof F, RegExp]> = [
  ["drag", /\bdrag(krok|kula|anordning)?\b|\bdragkrok/],
  ["pano", /panorama|taklucka|glastak|soltak/],
  ["luft", /luftfj/],
  ["kamera", /360|kamera|\bkam\b|backkam/],
  ["skinn", /skinn|läder|lader|nappa|leather/],
  ["navi", /navi/],
  ["varmare", /värmare|varmare|webasto|motorvärm|motorvarm|kupévärm|d-värm|eberspächer|eberspacher/],
  ["hud", /\bhud\b|head.?up/],
  ["ljud", /harman|bose|b&o|bang|bowers|burmester|meridian|mark levinson|premium sound|sound system/],
  ["acc", /\bacc\b|adaptiv|farthållare|pilot assist|travel assist|distronic/],
  ["vinter", /vinterhjul|v-hjul|s\/v|s&v|s\+v|sommar.{0,12}vinter|dubb/],
  ["sportpkt", /m.?sport|amg|r.?design|s.?line|rs.?line|gt.?line|r.?line|st.?line|n.?line|m.?performance|black edition|polestar|competition|sport.?paket|f.?sport|gr.?sport/],
  ["toppniva", /inscription|ultimate|excellence|vignale|exclusive|platinum|prestige|individual|luxury|first edition|launch edition|premium plus/],
  ["enAgare", /\b(1|en|1:a)\s*ägare|\b1-ägare|enägare|en ägare/],
  ["svensksald", /svensksåld|svensksald|sv-såld|svsåld/],
  ["service", /fullservad|nyservad|servad|servicebok|serviceh|nybesiktig|ny besiktig|nykamrem|kamrem bytt/],
  ["defekt", /defekt|motorfel|motorhaveri|reparationsobjekt|renoveringsobjekt|renoveringsbil|krock|skadad|startar (ej|inte)|växellådsfel|vaxelladsfel|reservdel|delbil|\bexport\b|ej besiktigad|körförbud|korforbud|projektbil|rostig|brandskad|vattenskad|motorljud|går ej|gar ej/],
  ["leasing", /leasing|övertag|overtag|per månad|\/mån|kr\/m\b|privatleas/],
];

const TRIMS = [
  "m sport pro", "m sport", "amg line", "amg", "r design", "r-design", "inscription", "momentum", "core", "plus", "ultimate",
  "s line", "s-line", "competition", "gt line", "r line", "r-line", "highline", "comfortline", "trendline", "st line",
  "st-line", "titanium", "vignale", "n line", "excellence", "premium", "business", "advanced", "progressive", "avantgarde",
  "elegance", "sport", "luxury", "polestar", "black edition", "style", "limited", "platinum", "exclusive", "edition",
];

const BODIES: Array<[string, RegExp]> = [
  ["kombi", /\b(kombi|avant|touring|sportbrake|sports tourer|sportstourer|estate|wagon|variant|sw|tourer|shooting brake|allroad|cross country)\b/],
  ["cab", /\b(cab|cabriolet|cabrio|convertible|roadster|spider|spyder)\b/],
  ["coupe", /\b(coupé|coupe|gran coupe|gran coupé)\b/],
  ["sedan", /\b(sedan|limousine|saloon)\b/],
  ["halvkombi", /\b(halvkombi|sportback|hatchback|\d-d(ö|o)rrars|gran turismo)\b/],
  ["van", /\b(van|skåp|skap|transporter|kombi van|crew cab|double cab|pickup|pick-up|flak|chassi)\b/],
];

const DAY = 86_400_000;
export const SUSPICIOUS_FLAG = "orimligt lågt pris (månadspris, leasing eller fel?)";
export const NET_FLAG = "pris utan moms eller exportpris";
const HARD_FLAGS = new Set(["annonsen nämner fel eller skada", "köpes eller byte", SUSPICIOUS_FLAG, NET_FLAG]);

/** Inställda med backtest. */
const ENV: Record<string, string | undefined> = typeof process !== "undefined" && process.env ? process.env : {};
export const TUNE = { ky: Number(ENV.MK_KY ?? 1.2), kl: Number(ENV.MK_KL ?? 0.35), lk: Number(ENV.MK_LK ?? 2.5) };

export function fuelCat(fuel: string | null | undefined): "bensin" | "diesel" | "el" | "hybrid" | "plugin" | "annat" | null {
  const f = (fuel ?? "").toLowerCase();
  if (!f) return null;
  if (f.includes("plug")) return "plugin";
  if (f.includes("hybrid")) return "hybrid";
  if (f === "el" || f.startsWith("el ")) return "el";
  if (f.includes("diesel")) return "diesel";
  if (f.includes("bensin")) return "bensin";
  return "annat";
}

function text(row: MarketInput): string {
  return `${row.heading ?? ""} ${row.spec ?? ""}`.toLowerCase();
}

export function trimKey(row: MarketInput): string | null {
  const t = ` ${text(row).replace(/[^a-z0-9åäöé&+ -]/g, " ").replace(/\s+/g, " ")} `;
  for (const trim of TRIMS) {
    if (t.includes(` ${trim} `)) return trim.replace(/-/g, " ");
  }
  return null;
}

export function bodyKey(row: MarketInput): string | null {
  const t = text(row);
  for (const [key, re] of BODIES) if (re.test(t)) return key;
  return null;
}

export function engineKey(row: MarketInput): string {
  const fc = fuelCat(row.fuel) ?? "?";
  const gear = /automat|sekventiell/i.test(row.transmission ?? "") ? "a" : /manuell/i.test(row.transmission ?? "") ? "m" : "?";
  let power = "?";
  if (row.powerHp) power = `h${Math.round(row.powerHp / 15) * 15}`;
  else if (row.engineToken || row.engineLiters) power = `t${row.engineToken ?? ""}${row.engineLiters ?? ""}`;
  const awd = row.drive === "awd" ? "4" : "";
  return `${fc}|${gear}|${power}${awd}`;
}

export function groupKeys(row: MarketInput): { mk: string; md: string; my: string | null; ye: string | null; ev: string; bd: string | null; tr: string | null } {
  const make = row.makeKey ?? "?";
  const model = `${make}|${row.modelKey ?? "?"}`;
  const body = bodyKey(row);
  const trim = trimKey(row);
  return {
    mk: `mk:${make}`,
    md: `md:${model}`,
    my: row.year ? `my:${model}|${row.year}` : null,
    ye: row.year ? `ye:${model}|${row.year}|${engineKey(row)}` : null,
    ev: `ev:${model}|${engineKey(row)}`,
    bd: body ? `bd:${model}|${body}` : null,
    tr: trim ? `tr:${model}|${trim}` : null,
  };
}

export function ageOf(year: number, refTime: number): number {
  const d = new Date(refTime);
  const ref = d.getUTCFullYear() + d.getUTCMonth() / 12;
  return Math.max(-0.5, ref - year);
}

export function lmOf(mil: number): number {
  return Math.log(1 + Math.max(0, mil) / 1000);
}

/** Uppskattat miltal när annonsen saknar det: ungefär 1 400 mil per år. */
export function imputeMil(age: number): number {
  return Math.max(0, Math.round(Math.max(0.3, age) * 1400));
}

export type Overrides = { dealer?: boolean; adAgeDays?: number; dropped?: boolean };

export function featurize(row: MarketInput, refTime: number, hpMedian: number | undefined, over: Overrides = {}): { x: number[]; age: number; lm: number; milImputed: boolean } {
  const x = new Array<number>(DIM).fill(0);
  const age = ageOf(row.year ?? 2010, refTime);
  const milImputed = row.mileageMil == null;
  const lm = lmOf(milImputed ? imputeMil(age) : row.mileageMil!);
  x[F.intercept] = 1;
  x[F.age] = age;
  x[F.age2] = (age * age) / 10;
  x[F.lm] = lm;
  x[F.lmAge] = (lm * age) / 10;
  const fc = fuelCat(row.fuel);
  if (fc === "diesel") x[F.diesel] = 1;
  else if (fc === "el") x[F.el] = 1;
  else if (fc === "hybrid") x[F.hybrid] = 1;
  else if (fc === "plugin") x[F.plugin] = 1;
  else if (fc === "annat") x[F.otherFuel] = 1;
  if (/automat|sekventiell/i.test(row.transmission ?? "")) x[F.auto] = 1;
  if (row.drive === "awd") x[F.awd] = 1;
  if (row.powerHp && hpMedian) x[F.hpRel] = Math.max(-1, Math.min(1, Math.log(row.powerHp / hpMedian)));
  else x[F.hpMissing] = 1;
  const dealer = over.dealer ?? row.segment === "Företag";
  x[F.dealer] = dealer ? 1 : 0;
  if (dealer) {
    x[F.dealerAge] = age / 10;
    x[F.dealerOld] = age > 12 ? 1 : 0;
    x[F.dealerLm] = lm;
  }
  x[F.adAge] = Math.log1p(over.adAgeDays ?? adAgeDays(row, refTime));
  x[F.dropped] = (over.dropped ?? (row.priceDrops ?? 0) > 0) ? 1 : 0;
  const loc = (row.location ?? "").trim();
  if (STHLM.test(loc)) x[F.sthlm] = 1;
  else if (GBG.test(loc)) x[F.gbg] = 1;
  else if (MALMO.test(loc)) x[F.malmo] = 1;
  const t = text(row);
  for (const [name, re] of EQUIP) if (re.test(t)) x[F[name]] = 1;
  if (age >= 30) x[F.veteran] = 1;
  return { x, age, lm, milImputed };
}

export function adAgeDays(row: MarketInput, refTime: number): number {
  const start = row.publishedAt ?? row.firstSeenAt ?? refTime;
  const end = row.status === "gone" && row.goneAt ? row.goneAt : refTime;
  return Math.max(0, Math.min(365, (end - start) / DAY));
}

/** Annonser som försvunnit efter minst ett dygn räknas som troligen sålda och väger dubbelt. */
export function isLikelySold(row: MarketInput): boolean {
  if (row.status !== "gone" || !row.goneAt) return false;
  const start = row.publishedAt ?? row.firstSeenAt ?? row.goneAt;
  return row.goneAt - start >= DAY;
}

export function usable(row: MarketInput): boolean {
  return Boolean(
    row.makeKey && row.modelKey && row.year && row.year >= 1950 && row.price && row.price >= 5000 && row.price <= 6_000_000,
  );
}

// ---------- linjär algebra ----------

function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    [M[col], M[pivot]] = [M[pivot], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      if (!f) continue;
      for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

function weightedMedian(values: number[], weights: number[]): number {
  const idx = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
  const total = weights.reduce((s, w) => s + w, 0);
  let acc = 0;
  for (const i of idx) {
    acc += weights[i];
    if (acc >= total / 2) return values[i];
  }
  return values[idx[idx.length - 1]] ?? 0;
}

function mad(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const med = s[Math.floor(s.length / 2)];
  const dev = s.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  return 1.4826 * dev[Math.floor(dev.length / 2)];
}

// ---------- träning ----------

export type TrainOptions = { refTime?: number; passes?: number };

type Prepared = {
  row: MarketInput;
  x: number[];
  y: number;
  w: number;
  keys: ReturnType<typeof groupKeys>;
  age: number;
  lm: number;
};

const SLOPE_PENALTY = { mk: [10, 60, 8], md: [6, 40, 6] } as const;
const INTERCEPT_K: Record<string, number> = { my: 5, ev: 6, ye: 4, bd: 8, tr: 8 };
const AGE_C = 6;
const LM_C = 2.3;

export function trainMarket(rows: MarketInput[], options: TrainOptions = {}): MarketModel {
  const refTime = options.refTime ?? Date.now();
  const passes = options.passes ?? 3;
  const data0 = rows.filter(usable);
  // Median-hk per modell, så att motorstyrka mäts inom modellen.
  const hpLists = new Map<string, number[]>();
  for (const row of data0) {
    if (!row.powerHp) continue;
    const key = groupKeys(row).md;
    const list = hpLists.get(key) ?? [];
    list.push(row.powerHp);
    hpLists.set(key, list);
  }
  const hpMedian = new Map<string, number>();
  for (const [key, list] of hpLists) {
    list.sort((a, b) => a - b);
    hpMedian.set(key, list[Math.floor(list.length / 2)]);
  }
  let data: Prepared[] = data0.map((row) => {
    const keys = groupKeys(row);
    const f = featurize(row, refTime, hpMedian.get(keys.md));
    let w = 1;
    if (isLikelySold(row)) w = 2;
    if (f.milImputed) w *= 0.5;
    if (adAgeDays(row, refTime) > 120) w *= 0.6;
    return { row, x: f.x, y: Math.log(row.price!), w, keys, age: f.age, lm: f.lm };
  });

  const groups = new Map<string, Group>();
  let beta = new Array<number>(DIM).fill(0);
  let robust = data.map(() => 1);
  const effect = (p: Prepared): number => {
    let s = 0;
    const mk = groups.get(p.keys.mk);
    if (mk) s += mk.a + (mk.age ?? 0) * (p.age - AGE_C) + (mk.lm ?? 0) * (p.lm - LM_C);
    const md = groups.get(p.keys.md);
    if (md) s += md.a + (md.age ?? 0) * (p.age - AGE_C) + (md.lm ?? 0) * (p.lm - LM_C);
    for (const key of [p.keys.my, p.keys.ev, p.keys.ye, p.keys.bd, p.keys.tr]) {
      if (!key) continue;
      const g = groups.get(key);
      if (g) s += g.a;
    }
    return s;
  };
  const dot = (x: number[], b: number[]) => {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * b[i];
    return s;
  };

  for (let pass = 0; pass < passes; pass++) {
    // 1) Globala koefficienter på det som grupperna inte förklarar.
    const A = Array.from({ length: DIM }, () => new Array<number>(DIM).fill(0));
    const b = new Array<number>(DIM).fill(0);
    data.forEach((p, i) => {
      const w = p.w * robust[i];
      const target = p.y - effect(p);
      for (let r = 0; r < DIM; r++) {
        const xr = p.x[r];
        if (!xr) continue;
        b[r] += w * xr * target;
        for (let c = 0; c < DIM; c++) if (p.x[c]) A[r][c] += w * xr * p.x[c];
      }
    });
    for (let r = 1; r < DIM; r++) A[r][r] += 2;
    beta = solve(A, b) ?? beta;

    // 2) Märke och modell: egen nivå, ålderskurva och miltalskurva, krympta mot noll.
    for (const level of ["mk", "md"] as const) {
      const acc = new Map<string, { A: number[][]; b: number[]; n: number; ages: number[]; mils: number[] }>();
      data.forEach((p, i) => {
        const key = p.keys[level];
        const g = groups.get(key);
        const own = g ? g.a + (g.age ?? 0) * (p.age - AGE_C) + (g.lm ?? 0) * (p.lm - LM_C) : 0;
        const r = p.y - dot(p.x, beta) - effect(p) + own;
        const w = p.w * robust[i];
        const z = [1, p.age - AGE_C, p.lm - LM_C];
        let a = acc.get(key);
        if (!a) {
          a = { A: [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b: [0, 0, 0], n: 0, ages: [], mils: [] };
          acc.set(key, a);
        }
        for (let u = 0; u < 3; u++) {
          a.b[u] += w * z[u] * r;
          for (let v = 0; v < 3; v++) a.A[u][v] += w * z[u] * z[v];
        }
        a.n += 1;
        a.ages.push(p.age);
        if (p.row.mileageMil != null) a.mils.push(p.row.mileageMil);
      });
      for (const [key, a] of acc) {
        const pen = SLOPE_PENALTY[level];
        for (let u = 0; u < 3; u++) a.A[u][u] += pen[u];
        const sol = solve(a.A, a.b) ?? [0, 0, 0];
        const prev = groups.get(key);
        groups.set(key, {
          ...prev,
          n: a.n,
          a: sol[0],
          age: sol[1],
          lm: sol[2],
          ageMin: Math.min(...a.ages),
          ageMax: Math.max(...a.ages),
          milMax: a.mils.length ? Math.max(...a.mils) : undefined,
        });
      }
    }

    // 3) Modell+år, motorvariant, kaross, utrustningsnivå: krympta nivåskift.
    for (const level of ["my", "ev", "ye", "bd", "tr"] as const) {
      const acc = new Map<string, { s: number; w: number; n: number }>();
      data.forEach((p, i) => {
        const key = p.keys[level];
        if (!key) return;
        const own = groups.get(key)?.a ?? 0;
        const r = p.y - dot(p.x, beta) - effect(p) + own;
        const w = p.w * robust[i];
        const a = acc.get(key) ?? { s: 0, w: 0, n: 0 };
        a.s += w * r;
        a.w += w;
        a.n += 1;
        acc.set(key, a);
      });
      for (const [key, a] of acc) {
        groups.set(key, { n: a.n, a: a.s / (a.w + INTERCEPT_K[level]) });
      }
    }

    // 4) Robusta vikter (Huber) och bort med uppenbara felpriser.
    const resid = data.map((p) => p.y - dot(p.x, beta) - effect(p));
    const s = Math.max(0.05, mad(resid));
    robust = resid.map((r) => {
      const z = Math.abs(r) / s;
      if (z > 4.5) return 0;
      return z <= 1.345 ? 1 : 1.345 / z;
    });
  }

  // Spridning per modell och märke, krympt mot märket och helheten.
  const resid = data.map((p) => p.y - dot(p.x, beta) - effect(p));
  const kept = resid.filter((_, i) => robust[i] > 0);
  const sigma = Math.max(0.05, mad(kept));
  for (const level of ["mk", "md"] as const) {
    const lists = new Map<string, number[]>();
    data.forEach((p, i) => {
      if (robust[i] === 0) return;
      const list = lists.get(p.keys[level]) ?? [];
      list.push(resid[i]);
      lists.set(p.keys[level], list);
    });
    for (const [key, list] of lists) {
      const g = groups.get(key)!;
      const parent = level === "md" ? (groups.get(`mk:${key.slice(3).split("|")[0]}`)?.sigma ?? sigma) : sigma;
      const own = list.length >= 4 ? mad(list) : parent;
      g.sigma = Math.sqrt((list.length * own * own + 10 * parent * parent) / (list.length + 10));
      if (level === "md") g.hp = hpMedian.get(key);
    }
  }

  return {
    version: `${refTime.toString(36)}-${data.length}`,
    trainedAt: Date.now(),
    refTime,
    n: data.length,
    beta,
    sigma,
    saleFactor: 1,
    saleFactorN: 0,
    zInterval: 1.28,
    adAgeRefDays: 14,
    groups,
  };
}

// ---------- prediktion ----------

export function predictLog(model: MarketModel, row: MarketInput, over: Overrides = {}): {
  logPrice: number;
  sigma: number;
  level: string;
  nModel: number;
  nDeep: number;
  age: number;
  lm: number;
  milImputed: boolean;
  extrapolated: boolean;
} {
  const keys = groupKeys(row);
  const md = model.groups.get(keys.md);
  const mk = model.groups.get(keys.mk);
  const f = featurize(row, model.refTime, md?.hp, over);
  let s = 0;
  for (let i = 0; i < f.x.length; i++) s += f.x[i] * model.beta[i];
  if (mk) s += mk.a + (mk.age ?? 0) * (f.age - AGE_C) + (mk.lm ?? 0) * (f.lm - LM_C);
  if (md) s += md.a + (md.age ?? 0) * (f.age - AGE_C) + (md.lm ?? 0) * (f.lm - LM_C);
  let nDeep = 0;
  let level = md ? "modell" : mk ? "märke" : "alla bilar";
  for (const [name, key] of [["år", keys.my], ["motor", keys.ev], ["årsmotor", keys.ye], ["kaross", keys.bd], ["utrustning", keys.tr]] as const) {
    if (!key) continue;
    const g = model.groups.get(key);
    if (!g) continue;
    s += g.a;
    if (name === "motor" || name === "år") nDeep = Math.max(nDeep, g.n);
    if (name === "motor" && g.n >= 3) level = "modell, år och motor";
  }
  const extrapolated = Boolean(
    md && ((md.ageMin != null && f.age < md.ageMin - 1.5) || (md.ageMax != null && f.age > md.ageMax + 1.5) ||
      (md.milMax != null && row.mileageMil != null && row.mileageMil > md.milMax * 1.15)),
  );
  return {
    logPrice: s,
    sigma: md?.sigma ?? mk?.sigma ?? model.sigma,
    level,
    nModel: md?.n ?? 0,
    nDeep,
    age: f.age,
    lm: f.lm,
    milImputed: f.milImputed,
    extrapolated,
  };
}

type Info = { version: string; asIs: number; priv: number; sigma: number; age: number; engine: string; trim: string | null; sold: boolean };
const memo = new WeakMap<MarketInput, Info>();

/** Prediktion per bil, sparad så att en modell med tusentals bilar inte räknas om för varje målbil. */
function info(model: MarketModel, car: MarketInput): Info {
  const hit = memo.get(car);
  if (hit && hit.version === model.version) return hit;
  const asIs = predictLog(model, car);
  const value: Info = {
    version: model.version,
    asIs: asIs.logPrice,
    priv: predictLog(model, car, { dealer: false, adAgeDays: model.adAgeRefDays, dropped: false }).logPrice,
    sigma: asIs.sigma,
    age: asIs.age,
    engine: engineKey(car),
    trim: trimKey(car),
    sold: isLikelySold(car),
  };
  memo.set(car, value);
  return value;
}

/**
 * Värderar en bil som privatsåld, med intervall och säkerhet.
 * pool: andra bilar av samma modell (utan bilen själv). De blir "liknande bilar" och ger en lokal korrigering.
 */
export function valueCar(model: MarketModel, target: MarketInput, pool: MarketInput[]): MarketValue {
  const base = predictLog(model, target, { dealer: false, adAgeDays: model.adAgeRefDays, dropped: false });
  const dealerLog = predictLog(model, target, { dealer: true, adAgeDays: model.adAgeRefDays, dropped: false }).logPrice;
  const flags: string[] = [];
  const comps: MarketComp[] = [];
  const resid: number[] = [];
  const weights: number[] = [];
  const tEngine = engineKey(target);
  const tTrim = trimKey(target);
  for (const car of pool) {
    if (car.id === target.id || !usable(car)) continue;
    if (target.regno && car.regno && car.regno === target.regno) continue;
    const dy = Math.abs((car.year ?? 0) - (target.year ?? 0));
    if (dy > 2) continue;
    const own = info(model, car);
    const r = Math.log(car.price!) - own.asIs;
    if (Math.abs(r) > 4 * own.sigma) continue;
    const tMil = target.mileageMil ?? imputeMil(base.age);
    const cMil = car.mileageMil ?? imputeMil(own.age);
    const dl = lmOf(cMil) - lmOf(tMil);
    let w = Math.exp(-((dy / TUNE.ky) ** 2) - (dl / TUNE.kl) ** 2);
    if (own.engine === tEngine) w *= 1.8;
    if (tTrim && own.trim === tTrim) w *= 1.3;
    if (own.sold) w *= 2;
    if (car.mileageMil == null) w *= 0.5;
    if (w < 0.02) continue;
    resid.push(r);
    weights.push(w);
    comps.push({
      id: car.id,
      price: car.price!,
      // Bilens pris omräknat till målbilens år, miltal, utrustning och privat försäljning.
      adjusted: Math.round(Math.exp(Math.log(car.price!) - own.asIs + base.logPrice) * model.saleFactor),
      weight: Math.round(w * 100) / 100,
      year: car.year,
      mileageMil: car.mileageMil,
      segment: car.segment,
      gone: car.status === "gone",
    });
  }
  const W = weights.reduce((s, w) => s + w, 0);
  let local = 0;
  let localSpread = base.sigma;
  if (resid.length >= 2) {
    const wm = weightedMedian(resid, weights);
    local = (wm * W) / (W + TUNE.lk);
    localSpread = Math.max(0.03, mad(resid));
  }
  const modelLog = base.logPrice + local;
  // Andra benet: den klassiska jämförelsen (samma motor, närmaste miltal, lokal lutning),
  // men med varje jämförelsebils pris omräknat till privat nivå och färsk annons.
  const near: CompCar[] = [];
  for (const car of pool) {
    if (car.id === target.id || !usable(car) || car.year == null || Math.abs(car.year - (target.year ?? 0)) > 1) continue;
    if (target.regno && car.regno && car.regno === target.regno) continue;
    const own = info(model, car);
    const shift = own.priv - own.asIs;
    near.push(toCompCar(car, Math.round(car.price! * Math.exp(shift))));
  }
  const classic = near.length >= 3 ? valueAgainst(toCompCar(target, target.price ?? 0), near) : null;
  const classicValue = classic && (!classic.reason || classic.reason === "Misstänkt lågt pris") && classic.blocketValue && Number.isFinite(classic.blocketValue) && classic.blocketValue > 0 ? classic.blocketValue : null;
  const wClassic = classicValue == null ? 0 : classic!.compCount >= 8 ? 0.5 : classic!.compCount >= 5 ? 0.35 : 0.2;
  const logValue = classicValue == null ? modelLog : (1 - wClassic) * modelLog + wClassic * Math.log(classicValue);
  const disagreement = classicValue == null ? 0 : Math.abs(modelLog - Math.log(classicValue));
  const value = Math.exp(logValue) * model.saleFactor;
  // Osäkerhet: modellens spridning, mindre när många mycket lika bilar finns och stämmer överens.
  const sigmaModel = base.sigma;
  const nEff = Math.max(base.nDeep, W);
  let sigmaPred =
    resid.length >= 3 ? Math.sqrt((sigmaModel * sigmaModel + localSpread * localSpread) / 2) : sigmaModel * 1.15;
  sigmaPred = Math.sqrt(sigmaPred * sigmaPred + (sigmaModel * sigmaModel) / Math.max(1, nEff + 1));
  if (classicValue != null) sigmaPred = Math.sqrt(0.85 * sigmaPred * sigmaPred + (disagreement / 2) ** 2);
  if (base.milImputed) {
    sigmaPred *= 1.35;
    flags.push("miltal saknas");
  }
  if (base.extrapolated) {
    sigmaPred *= 1.3;
    flags.push("utanför modellens vanliga år eller miltal");
  }
  if (base.nModel < 5) {
    sigmaPred = Math.max(sigmaPred, 0.2);
    flags.push("få bilar av modellen");
  }
  const t = text(target);
  if (EQUIP.find(([n]) => n === "defekt")![1].test(t)) flags.push("annonsen nämner fel eller skada");
  if (EQUIP.find(([n]) => n === "leasing")![1].test(t)) flags.push("leasing eller övertagande");
  if (base.age >= 30) flags.push("veteranbil");
  if (/k\s?ö\s?p\s?e\s?s|\bkopes\b|byte mot/i.test(t)) flags.push("köpes eller byte");
  if (/exportnetto|exportpris|\bnetto\b|exkl\.?\s?moms|\bex\.?\s?moms|utan moms|export price/i.test(t)) flags.push(NET_FLAG);
  if (target.price != null && target.price < 0.4 * Math.exp(logValue) * model.saleFactor) flags.push(SUSPICIOUS_FLAG);
  const z = model.zInterval;
  let confidence = Math.round(100 * (1 - sigmaPred / 0.3));
  if (flags.some((f) => HARD_FLAGS.has(f))) confidence = Math.min(confidence, 20);
  if (base.age >= 30) confidence = Math.min(confidence, 35);
  if (resid.length < 3) confidence -= 10;
  confidence = Math.max(0, Math.min(97, confidence));
  comps.sort((a, b) => b.weight - a.weight);
  return {
    value: Math.round(value),
    lo: Math.round(value * Math.exp(-z * sigmaPred)),
    hi: Math.round(value * Math.exp(z * sigmaPred)),
    dealerValue: Math.round(Math.exp(dealerLog - base.logPrice + logValue) * model.saleFactor),
    confidence,
    sigma: sigmaPred,
    level: base.level,
    compCount: comps.length,
    comps: comps.slice(0, 40),
    flags,
  };
}

// ---------- lagring ----------

export function serializeModel(model: MarketModel): { meta: string; groups: string } {
  const { groups, ...rest } = model;
  const out: Record<string, Group> = {};
  for (const [key, g] of groups) out[key] = roundGroup(g);
  return { meta: JSON.stringify(rest), groups: JSON.stringify(out) };
}

function roundGroup(g: Group): Group {
  const out: Group = { n: g.n, a: r6(g.a) };
  if (g.age != null) out.age = r6(g.age);
  if (g.lm != null) out.lm = r6(g.lm);
  if (g.sigma != null) out.sigma = r6(g.sigma);
  if (g.hp != null) out.hp = g.hp;
  if (g.ageMin != null) out.ageMin = r6(g.ageMin);
  if (g.ageMax != null) out.ageMax = r6(g.ageMax);
  if (g.milMax != null) out.milMax = g.milMax;
  return out;
}

function r6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

export function deserializeModel(meta: string, groups: string): MarketModel {
  const rest = JSON.parse(meta) as Omit<MarketModel, "groups">;
  const parsed = groups ? (JSON.parse(groups) as Record<string, Group>) : {};
  return { ...rest, groups: new Map(Object.entries(parsed)) };
}

export function keysFor(rows: MarketInput[]): string[] {
  const set = new Set<string>();
  for (const row of rows) {
    const k = groupKeys(row);
    for (const key of [k.mk, k.md, k.my, k.ye, k.ev, k.bd, k.tr]) if (key) set.add(key);
  }
  return [...set];
}

function toCompCar(row: MarketInput, price: number): CompCar {
  return {
    id: row.id,
    regno: row.regno ?? null,
    price,
    year: row.year,
    mileageMil: row.mileageMil,
    fuel: row.fuel,
    transmission: row.transmission,
    drive: row.drive,
    engineLiters: row.engineLiters ?? null,
    engineToken: row.engineToken ?? null,
    powerHp: row.powerHp,
    segment: "Privat",
  };
}
