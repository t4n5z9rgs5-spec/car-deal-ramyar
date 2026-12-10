export const SLICE_CAP = 2300;

export type VariantNode = {
  value: string;
  display: string;
  hits: number;
  children: VariantNode[];
};

export type Slice = {
  key: string;
  label: string;
  params: Record<string, string>;
  reported: number;
};

export function leavesFromTree(makes: VariantNode[]): { slices: Slice[]; partitionedHits: number } {
  const slices: Slice[] = [];
  const walk = (node: VariantNode, label: string) => {
    const covered = node.children.reduce((sum, child) => sum + child.hits, 0);
    if (node.children.length && covered >= node.hits - 1) {
      for (const child of node.children) walk(child, `${label} ${child.display}`.trim());
      return;
    }
    slices.push({
      key: node.value,
      label: label || node.display,
      params: { sales_form: "1", variant: node.value },
      reported: node.hits,
    });
  };
  for (const make of makes) walk(make, make.display);
  const partitionedHits = slices.reduce((sum, slice) => sum + slice.reported, 0);
  return { slices, partitionedHits };
}

export function sliceMismatch(reported: number, fetched: number): boolean {
  if (reported <= 0) return false;
  return reported - fetched > Math.max(5, Math.round(reported * 0.02));
}

export type CountResult = {
  hits: number;
  yearMin: number | null;
  yearMax: number | null;
  fuels: Array<{ value: string; hits: number }>;
  dealers: Array<{ value: string; hits: number }>;
};

/**
 * Delar en skiva som är större än Blockets tak. Räknar via countFn,
 * som själv måste vara artig mot Blocket.
 */
export async function splitOversized(
  slice: Slice,
  countFn: (params: Record<string, string>) => Promise<CountResult>,
): Promise<Slice[]> {
  if (slice.reported <= SLICE_CAP) return [slice];
  const probe = await countFn(slice.params);
  const yearMin = probe.yearMin ?? 1990;
  const yearMax = probe.yearMax ?? new Date().getFullYear();
  const yearly = await splitYears(slice.params, slice.label, yearMin, yearMax, countFn, 0);
  if (yearly.length) return yearly;
  return [{ ...slice, reported: probe.hits || slice.reported }];
}

async function splitYears(
  params: Record<string, string>,
  label: string,
  lo: number,
  hi: number,
  countFn: (params: Record<string, string>) => Promise<CountResult>,
  depth: number,
): Promise<Slice[]> {
  if (depth > 12 || lo > hi) return [];
  const counted = await countFn({ ...params, year_from: String(lo), year_to: String(hi) });
  const hits = counted.hits;
  const next: Slice = {
    key: `${params.variant ?? "all"}:${lo}-${hi}`,
    label: `${label} ${lo}–${hi}`,
    params: { ...params, year_from: String(lo), year_to: String(hi) },
    reported: hits,
  };
  if (hits <= 0) return [];
  if (hits <= SLICE_CAP) return [next];
  if (lo === hi) return splitPrices(next, countFn, counted);
  const mid = Math.floor((lo + hi) / 2);
  const left = await splitYears(params, label, lo, mid, countFn, depth + 1);
  const right = await splitYears(params, label, mid + 1, hi, countFn, depth + 1);
  return [...left, ...right];
}

const PRICE_BANDS: Array<[number, number]> = [
  [0, 49_999],
  [50_000, 99_999],
  [100_000, 149_999],
  [150_000, 199_999],
  [200_000, 299_999],
  [300_000, 499_999],
  [500_000, 799_999],
  [800_000, 5_000_000],
];

async function splitPrices(
  slice: Slice,
  countFn: (params: Record<string, string>) => Promise<CountResult>,
  probe: CountResult,
): Promise<Slice[]> {
  const out: Slice[] = [];
  for (const [from, to] of PRICE_BANDS) {
    const params = { ...slice.params, price_from: String(from), price_to: String(to) };
    const counted = await countFn(params);
    if (counted.hits <= 0) continue;
    const child: Slice = {
      key: `${slice.key}:p${from}`,
      label: `${slice.label} ${from}–${to} kr`,
      params,
      reported: counted.hits,
    };
    if (counted.hits <= SLICE_CAP) out.push(child);
    else out.push(...(await splitMileage(child, countFn, probe)));
  }
  return out.length ? out : [slice];
}

const MILEAGE_BANDS: Array<[number, number]> = [
  [0, 4999],
  [5000, 9999],
  [10_000, 14_999],
  [15_000, 24_999],
  [25_000, 80_000],
];

async function splitMileage(
  slice: Slice,
  countFn: (params: Record<string, string>) => Promise<CountResult>,
  probe: CountResult,
): Promise<Slice[]> {
  const out: Slice[] = [];
  for (const [from, to] of MILEAGE_BANDS) {
    const params = { ...slice.params, mileage_from: String(from), mileage_to: String(to) };
    const counted = await countFn(params);
    if (counted.hits <= 0) continue;
    const child: Slice = {
      key: `${slice.key}:m${from}`,
      label: `${slice.label} ${from}–${to} mil`,
      params,
      reported: counted.hits,
    };
    if (counted.hits <= SLICE_CAP) out.push(child);
    else out.push(...splitCategory(child, probe));
  }
  return out.length ? out : [slice];
}

function splitCategory(slice: Slice, probe: CountResult): Slice[] {
  const fuels = probe.fuels.filter((fuel) => fuel.hits > 0);
  if (fuels.length > 1) {
    return fuels.map((fuel) => ({
      key: `${slice.key}:f${fuel.value}`,
      label: `${slice.label} bränsle ${fuel.value}`,
      params: { ...slice.params, fuel: fuel.value },
      reported: fuel.hits,
    }));
  }
  const dealers = probe.dealers.filter((dealer) => dealer.hits > 0);
  if (dealers.length > 1) {
    return dealers.map((dealer) => ({
      key: `${slice.key}:d${dealer.value}`,
      label: `${slice.label} säljare ${dealer.value}`,
      params: { ...slice.params, dealer_segment: dealer.value },
      reported: dealer.hits,
    }));
  }
  return [slice];
}
