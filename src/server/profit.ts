import type { Costs, Settings, TaxModel } from "../shared/types.js";

export function costSum(costs: Costs): number {
  return (
    Math.max(0, costs.rekond) +
    Math.max(0, costs.reparationer) +
    Math.max(0, costs.transport) +
    Math.max(0, costs.garanti) +
    Math.max(0, costs.forsaljning) +
    Math.max(0, costs.ovrigt)
  );
}

/** Extra avdrag när annonsen inte förnyats på länge. Basavdraget är 0 om ägaren inte höjt det. */
export function haircutPct(input: {
  settings: Pick<Settings, "haircutPct" | "staleAfterDays" | "staleStepPct" | "staleMaxExtra">;
  publishedAt: number | null;
  now?: number;
  override?: number | null;
}): number {
  if (input.override != null && Number.isFinite(input.override)) {
    return clamp(input.override, 0, 40);
  }
  const base = clamp(input.settings.haircutPct, 0, 40);
  if (input.publishedAt == null) return base;
  const days = Math.max(0, ((input.now ?? Date.now()) - input.publishedAt) / 86_400_000);
  const after = input.settings.staleAfterDays;
  if (days <= after) return base;
  const steps = Math.floor((days - after) / 30);
  const extra = Math.min(input.settings.staleMaxExtra, steps * input.settings.staleStepPct);
  return clamp(base + extra, 0, 40);
}

export type ProfitInput = {
  asking: number | null;
  askingExVat?: number | null;
  market: number | null;
  costs: Costs;
  tax: TaxModel;
  haircut: number;
  suspicious?: boolean;
};

export type ProfitResult = {
  expectedSale: number | null;
  netProfit: number | null;
  marginPct: number | null;
  moms: number;
  costSum: number;
  haircut: number;
};

export function computeProfit(input: ProfitInput): ProfitResult {
  const costs = costSum(input.costs);
  const haircut = clamp(input.haircut, 0, 40);
  if (input.market == null || input.asking == null || input.asking < 2500 || input.suspicious) {
    return { expectedSale: null, netProfit: null, marginPct: null, moms: 0, costSum: costs, haircut };
  }
  const expectedSale = Math.round(input.market * (1 - haircut / 100));
  let moms = 0;
  let net = 0;
  if (input.tax === "vmb") {
    const gross = expectedSale - input.asking - costs;
    moms = gross > 0 ? Math.round(gross * 0.2) : 0;
    net = gross - moms;
  } else if (input.tax === "avdrag") {
    const saleEx = expectedSale / 1.25;
    const buyEx = input.askingExVat ?? input.asking / 1.25;
    moms = Math.round(expectedSale - saleEx - (input.asking - buyEx));
    net = saleEx - buyEx - costs;
  } else {
    net = expectedSale - input.asking - costs;
  }
  const netProfit = Math.round(net);
  const marginPct = input.asking > 0 ? (netProfit / input.asking) * 100 : null;
  return { expectedSale, netProfit, marginPct, moms, costSum: costs, haircut };
}

export function riskScore(input: {
  p25: number | null;
  p75: number | null;
  compCount: number;
  mileageMil: number | null;
  spreadPct: number | null;
  confidence: number | null;
}): number {
  let risk = 18;
  if (input.p25 != null && input.p75 != null && input.p25 > 0) {
    risk = Math.round((input.p75 / input.p25 - 1) * 80);
  }
  if (input.compCount < 8) risk += (8 - input.compCount) * 4;
  if ((input.mileageMil ?? 0) > 30_000) risk += 10;
  if ((input.spreadPct ?? 0) > 12) risk += 8;
  if ((input.confidence ?? 100) < 45) risk += 8;
  return clamp(Math.round(risk), 0, 99);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
