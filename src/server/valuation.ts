export type CompCar = {
  id: string;
  regno: string | null;
  price: number;
  year: number | null;
  mileageMil: number | null;
  fuel: string | null;
  transmission: string | null;
  drive: string | null;
  engineLiters: number | null;
  engineToken: string | null;
  powerHp: number | null;
  segment: string | null;
  heading?: string | null;
  location?: string | null;
  url?: string | null;
  spec?: string | null;
  publishedAt?: number | null;
};

export type ScoredComp = CompCar & { adjusted: number; mileageGap: number | null };

export type ValueResult = {
  reason: string | null;
  blocketValue: number | null;
  privateMedian: number | null;
  dealerMedian: number | null;
  p25: number | null;
  p75: number | null;
  compCount: number;
  compPrivate: number;
  compDealer: number;
  mileageSlope: number | null;
  yearSlope: number | null;
  regressionUsed: boolean;
  confidence: number;
  comps: ScoredComp[];
  windowMil: number | null;
  engineNote: string;
};

const MILEAGE_WINDOWS = [1500, 2500, 4000, 6000];

export function valueAgainst(target: CompCar, pool: CompCar[]): ValueResult {
  const empty = (reason: string): ValueResult => ({
    reason,
    blocketValue: null,
    privateMedian: null,
    dealerMedian: null,
    p25: null,
    p75: null,
    compCount: 0,
    compPrivate: 0,
    compDealer: 0,
    mileageSlope: null,
    yearSlope: null,
    regressionUsed: false,
    confidence: 0,
    comps: [],
    windowMil: null,
    engineNote: "ingen grupp",
  });

  if (target.price == null || target.price < 2500) return empty("Ogiltigt eller saknat pris");
  if (!target.year) return empty("Saknar årsmodell");

  const base = pool.filter((car) => {
    if (car.id === target.id) return false;
    if (target.regno && car.regno && car.regno === target.regno) return false;
    if (car.price < 2500) return false;
    if (car.year == null || Math.abs(car.year - target.year!) > 1) return false;
    if (target.fuel && car.fuel && car.fuel !== target.fuel) return false;
    if (target.transmission && car.transmission && car.transmission !== target.transmission) return false;
    if (target.fuel && !car.fuel) return false;
    if (target.transmission && !car.transmission) return false;
    return true;
  });

  if (base.length < 3) {
    return empty(`För få jämförelser (${base.length} av minst 3)`);
  }

  const engine = pickEngineLevel(target, base);
  const windowed = pickMileageWindow(target, engine.cars);
  if (windowed.cars.length < 3) {
    return empty(`För få jämförelser (${windowed.cars.length} av minst 3)`);
  }

  const cleaned = removeOutliers(windowed.cars);
  const used = cleaned.length >= 3 ? cleaned : windowed.cars;
  const regression = used.length >= 8 ? fitAdjustment(used) : null;
  const scored = used.map((car) => ({
    ...car,
    adjusted: adjustPrice(car, target, regression),
    mileageGap:
      target.mileageMil != null && car.mileageMil != null ? car.mileageMil - target.mileageMil : null,
  }));
  scored.sort((a, b) => Math.abs(a.mileageGap ?? 99999) - Math.abs(b.mileageGap ?? 99999));

  const adjustedPrices = scored.map((car) => car.adjusted).sort((a, b) => a - b);
  const privatePrices = scored
    .filter((car) => car.segment === "Privat")
    .map((car) => car.adjusted)
    .sort((a, b) => a - b);
  const dealerPrices = scored
    .filter((car) => car.segment === "Företag")
    .map((car) => car.adjusted)
    .sort((a, b) => a - b);

  const overall = median(adjustedPrices);
  const privateMedian = privatePrices.length ? median(privatePrices) : null;
  const dealerMedian = dealerPrices.length ? median(dealerPrices) : null;
  // Ägaren säljer privat, så privatutrop väger tyngst när underlaget räcker.
  const blocketValue = privatePrices.length >= 5 ? privateMedian : overall;
  const p25 = percentile(adjustedPrices, 0.25);
  const p75 = percentile(adjustedPrices, 0.75);
  const suspicious = blocketValue != null && target.price < Math.min(blocketValue * 0.25, 15_000);

  let confidence = 0;
  if (scored.length >= 12) confidence += 36;
  else if (scored.length >= 8) confidence += 28;
  else if (scored.length >= 5) confidence += 18;
  else confidence += 8;
  if (blocketValue && p25 && p75) {
    const rel = (p75 - p25) / blocketValue;
    if (rel < 0.12) confidence += 24;
    else if (rel < 0.2) confidence += 16;
    else if (rel < 0.32) confidence += 8;
    else confidence += 3;
  }
  if (windowed.windowMil != null && windowed.windowMil <= 1500) confidence += 10;
  else if (windowed.windowMil != null && windowed.windowMil <= 2500) confidence += 6;
  if (regression) confidence += 8;
  if (engine.level <= 1) confidence += 8;
  if (privatePrices.length >= 5) confidence += 6;
  if (cleaned.length < used.length) confidence -= 4;
  confidence = Math.max(0, Math.min(82, confidence));

  return {
    reason: suspicious ? "Misstänkt lågt pris" : null,
    blocketValue,
    privateMedian,
    dealerMedian,
    p25,
    p75,
    compCount: scored.length,
    compPrivate: privatePrices.length,
    compDealer: dealerPrices.length,
    mileageSlope: regression?.mileageSlope ?? null,
    yearSlope: regression?.yearSlope ?? null,
    regressionUsed: regression != null,
    confidence,
    comps: scored.slice(0, 40),
    windowMil: windowed.windowMil,
    engineNote: engine.note,
  };
}

export function blendMarket(input: {
  blocket: number | null;
  carinfoPrivate: number | null;
  carinfoCompany: number | null;
  compCount: number;
  blocketConfidence: number;
  accuracy: string | null;
}): {
  blended: number | null;
  carinfo: number | null;
  spreadPct: number | null;
  confidence: number;
  weightBlocket: number | null;
} {
  const carinfo = input.carinfoPrivate ?? input.carinfoCompany ?? null;
  if (input.blocket == null && carinfo == null) {
    return { blended: null, carinfo: null, spreadPct: null, confidence: 0, weightBlocket: null };
  }
  if (input.blocket == null || carinfo == null) {
    const onlyCarinfo = input.blocket == null;
    let confidence = onlyCarinfo ? 36 : input.blocketConfidence;
    if (onlyCarinfo && /mycket bra/i.test(input.accuracy ?? "")) confidence += 8;
    return {
      blended: input.blocket ?? carinfo,
      carinfo,
      spreadPct: null,
      confidence: Math.min(onlyCarinfo ? 58 : 82, confidence),
      weightBlocket: input.blocket == null ? 0 : 1,
    };
  }
  const weightBlocket = input.compCount >= 12 ? 0.72 : input.compCount >= 8 ? 0.64 : 0.55;
  const blended = Math.round(weightBlocket * input.blocket + (1 - weightBlocket) * carinfo);
  const spreadPct = (Math.abs(input.blocket - carinfo) / ((input.blocket + carinfo) / 2)) * 100;
  let confidence = input.blocketConfidence;
  if (spreadPct < 8) confidence += 14;
  else if (spreadPct < 15) confidence += 8;
  else confidence += 2;
  if (/mycket bra/i.test(input.accuracy ?? "")) confidence += 6;
  else if (/mindre underlag/i.test(input.accuracy ?? "") && !/mycket bra/i.test(input.accuracy ?? "")) {
    confidence -= 4;
  }
  if (spreadPct > 20) confidence -= 8;
  return {
    blended,
    carinfo,
    spreadPct,
    confidence: Math.max(0, Math.min(96, confidence)),
    weightBlocket,
  };
}

function pickEngineLevel(target: CompCar, pool: CompCar[]): { cars: CompCar[]; level: number; note: string } {
  const filters: Array<{ level: number; note: string; ok: (car: CompCar) => boolean }> = [
    {
      level: 0,
      note: "samma motor, drivning och effekt",
      ok: (car) => litersMatch(target, car) && tokenMatch(target, car) && driveMatch(target, car) && hpMatch(target, car),
    },
    {
      level: 1,
      note: "samma motor och drivning",
      ok: (car) => litersMatch(target, car) && tokenMatch(target, car) && driveMatch(target, car),
    },
    {
      level: 2,
      note: "samma cylindervolym",
      ok: (car) => litersMatch(target, car) && tokenMatch(target, car),
    },
    {
      level: 3,
      note: "samma modell, bränsle och växellåda",
      ok: () => true,
    },
  ];
  let best: { cars: CompCar[]; level: number; note: string } | null = null;
  for (const filter of filters) {
    const cars = pool.filter(filter.ok);
    if (!best || cars.length > best.cars.length) best = { cars, level: filter.level, note: filter.note };
    if (cars.length >= 8) return { cars, level: filter.level, note: filter.note };
  }
  return best ?? { cars: pool, level: 3, note: "samma modell, bränsle och växellåda" };
}

function pickMileageWindow(target: CompCar, pool: CompCar[]): { cars: CompCar[]; windowMil: number | null } {
  if (target.mileageMil == null) return { cars: pool, windowMil: null };
  let best = pool;
  let bestWindow = MILEAGE_WINDOWS[MILEAGE_WINDOWS.length - 1];
  for (const windowMil of MILEAGE_WINDOWS) {
    const cars = pool.filter(
      (car) => car.mileageMil != null && Math.abs(car.mileageMil - target.mileageMil!) <= windowMil,
    );
    best = cars;
    bestWindow = windowMil;
    if (cars.length >= 8) return { cars, windowMil };
  }
  if (best.length >= 3) return { cars: best, windowMil: bestWindow };
  return { cars: pool, windowMil: null };
}

function litersMatch(target: CompCar, car: CompCar): boolean {
  if (target.engineLiters == null || car.engineLiters == null) return true;
  return Math.abs(target.engineLiters - car.engineLiters) < 0.16;
}

function tokenMatch(target: CompCar, car: CompCar): boolean {
  if (!target.engineToken || !car.engineToken) return true;
  return target.engineToken === car.engineToken;
}

function driveMatch(target: CompCar, car: CompCar): boolean {
  if (!target.drive || !car.drive) return true;
  return target.drive === car.drive;
}

function hpMatch(target: CompCar, car: CompCar): boolean {
  if (target.powerHp == null || car.powerHp == null) return true;
  const gap = Math.abs(target.powerHp - car.powerHp);
  return gap <= 15 || gap / target.powerHp <= 0.12;
}

function removeOutliers(cars: CompCar[]): CompCar[] {
  const prices = cars.map((car) => car.price).sort((a, b) => a - b);
  const q1 = percentile(prices, 0.25);
  const q3 = percentile(prices, 0.75);
  const iqr = q3 - q1;
  const lo = q1 - 1.5 * iqr;
  const hi = q3 + 1.5 * iqr;
  return cars.filter((car) => car.price >= lo && car.price <= hi);
}

type Fit = { mileageSlope: number; yearSlope: number };

function fitAdjustment(cars: CompCar[]): Fit | null {
  const rows = cars.filter((car) => car.mileageMil != null && car.year != null) as Array<
    CompCar & { mileageMil: number; year: number }
  >;
  if (rows.length < 8) return null;
  const meanM = avg(rows.map((car) => car.mileageMil));
  const meanY = avg(rows.map((car) => car.year));
  const meanP = avg(rows.map((car) => car.price));
  let sMM = 0;
  let sYY = 0;
  let sMY = 0;
  let sMP = 0;
  let sYP = 0;
  for (const car of rows) {
    const m = car.mileageMil - meanM;
    const y = car.year - meanY;
    const p = car.price - meanP;
    sMM += m * m;
    sYY += y * y;
    sMY += m * y;
    sMP += m * p;
    sYP += y * p;
  }
  const det = sMM * sYY - sMY * sMY;
  if (Math.abs(det) < 1e-6) return null;
  let mileageSlope = (sYP * -sMY + sMP * sYY) / det;
  let yearSlope = (sMP * -sMY + sYP * sMM) / det;
  // Fler mil ska inte höja priset. Orimliga lutningar ignoreras.
  if (mileageSlope > 0) mileageSlope = 0;
  mileageSlope = Math.max(-4000, mileageSlope);
  if (yearSlope < 0) yearSlope = 0;
  yearSlope = Math.min(50_000, yearSlope);
  return { mileageSlope, yearSlope };
}

function adjustPrice(car: CompCar, target: CompCar, fit: Fit | null): number {
  if (!fit || car.mileageMil == null || target.mileageMil == null || car.year == null || target.year == null) {
    return car.price;
  }
  const adjusted =
    car.price - fit.mileageSlope * (car.mileageMil - target.mileageMil) - fit.yearSlope * (car.year - target.year);
  return Math.round(adjusted);
}

export function median(sorted: number[]): number {
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const index = (sorted.length - 1) * p;
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (hi - index) + sorted[hi] * (index - lo);
}

function avg(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
