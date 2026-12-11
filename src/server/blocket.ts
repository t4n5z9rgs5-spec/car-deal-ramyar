import type { CountResult, VariantNode } from "./slices.js";
import { normKey, parseSpec } from "./parseSpec.js";

const SEARCH = "https://www.blocket.se/mobility/search/api/search/SEARCH_ID_CAR_USED";

export class BlocketBlocked extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlocketBlocked";
  }
}

export type MappedListing = {
  id: string;
  regno: string | null;
  heading: string;
  make: string;
  model: string;
  makeKey: string;
  modelKey: string;
  spec: string | null;
  year: number | null;
  mileageMil: number | null;
  fuel: string | null;
  transmission: string | null;
  drive: string | null;
  engineLiters: number | null;
  engineToken: string | null;
  powerHp: number | null;
  price: number | null;
  priceExVat: number | null;
  segment: string | null;
  location: string | null;
  orgName: string | null;
  url: string;
  image: string | null;
  publishedAt: number | null;
  salesForm: number | null;
};

export type SearchPage = {
  docs: MappedListing[];
  matchCount: number;
  page: number;
  pagingCurrent: number;
  pagingLast: number;
  end: boolean;
  makes: VariantNode[];
  yearMin: number | null;
  yearMax: number | null;
  fuels: Array<{ value: string; hits: number }>;
  dealers: Array<{ value: string; hits: number }>;
};

export class BlocketClient {
  private nextAt = 0;
  private gapMs: number;
  private blockedUntil = 0;
  requests = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(gapMs = 380) {
    this.gapMs = gapMs;
  }

  blocked(): boolean {
    return Date.now() < this.blockedUntil;
  }

  async search(params: Record<string, string>): Promise<SearchPage> {
    if (this.blocked()) throw new BlocketBlocked("Blocket har sagt nej. Inga fler anrop förrän pausen är slut.");
    const url = new URL(SEARCH);
    const query = { sales_form: "1", ...params };
    for (const [key, value] of Object.entries(query)) {
      if (key === "sort") continue;
      url.searchParams.set(key, value);
    }
    const json = await this.getJson(url);
    return mapSearch(json);
  }

  async count(params: Record<string, string>): Promise<CountResult> {
    const page = await this.search({ ...params, page: "1" });
    return {
      hits: page.matchCount,
      yearMin: page.yearMin,
      yearMax: page.yearMax,
      fuels: page.fuels,
      dealers: page.dealers,
    };
  }

  private async getJson(url: URL, attempt = 0): Promise<unknown> {
    await this.schedule();
    this.requests += 1;
    let response: Response;
    try {
      response = await fetch(url, {
        // Ett svar som aldrig kommer får inte hänga avläsningen. Räknas som nätfel och görs om.
        signal: AbortSignal.timeout(25_000),
        headers: {
          accept: "application/json",
          "accept-language": "sv-SE,sv;q=0.9",
          "user-agent": "CarDeal/1.0 (enskild bilhandlare; ingen vidarepublicering; kontakt via agaren)",
        },
      });
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(1000 * 2 ** attempt);
      return this.getJson(url, attempt + 1);
    }
    if (response.status === 403 || response.status === 401) {
      this.blockedUntil = Date.now() + 15 * 60 * 1000;
      throw new BlocketBlocked(`Blocket svarade ${response.status}. Avläsningen är pausad, utan nya knep.`);
    }
    if (response.status === 429) {
      this.gapMs = Math.min(8000, this.gapMs * 2);
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 20_000 * (attempt + 1);
      if (attempt >= 3) throw new Error("Blocket svarade 429 upprepade gånger");
      await sleep(wait);
      return this.getJson(url, attempt + 1);
    }
    if (response.status >= 500) {
      if (attempt >= 3) throw new Error(`Blocket svarade ${response.status}`);
      await sleep(1500 * 2 ** attempt);
      return this.getJson(url, attempt + 1);
    }
    if (!response.ok) throw new Error(`Blocket svarade ${response.status}`);
    const text = await response.text();
    if (text.trim().startsWith("<")) {
      this.blockedUntil = Date.now() + 15 * 60 * 1000;
      throw new BlocketBlocked("Blocket lämnade en webbsida i stället för data. Avläsningen är pausad.");
    }
    this.gapMs = Math.max(380, Math.round(this.gapMs * 0.95));
    return JSON.parse(text) as unknown;
  }

  private async schedule() {
    const run = this.chain.then(async () => {
      const start = Math.max(Date.now(), this.nextAt);
      this.nextAt = start + this.gapMs;
      const wait = start - Date.now();
      if (wait > 0) await sleep(wait);
    });
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }
}

export function mapSearch(json: unknown): SearchPage {
  const root = json as {
    docs?: unknown[];
    filters?: Array<Record<string, unknown>>;
    metadata?: {
      result_size?: { match_count?: number };
      paging?: { current?: number; last?: number };
      is_end_of_paging?: boolean;
    };
  };
  const filters = root.filters ?? [];
  const variant = filters.find((filter) => filter.name === "variant");
  const year = filters.find((filter) => filter.name === "year");
  const fuel = filters.find((filter) => filter.name === "fuel");
  const dealer = filters.find((filter) => filter.name === "dealer_segment");
  return {
    docs: (root.docs ?? []).map(mapDoc).filter((doc) => doc.salesForm == null || doc.salesForm === 1),
    matchCount: root.metadata?.result_size?.match_count ?? 0,
    page: root.metadata?.paging?.current ?? 1,
    pagingCurrent: root.metadata?.paging?.current ?? 1,
    pagingLast: root.metadata?.paging?.last ?? 1,
    end: Boolean(root.metadata?.is_end_of_paging),
    makes: variant ? readVariants(variant.filter_items) : [],
    yearMin: numberOrNull(year?.min_value),
    yearMax: numberOrNull(year?.max_value),
    fuels: readFlat(fuel?.filter_items),
    dealers: readFlat(dealer?.filter_items),
  };
}

function readVariants(items: unknown): VariantNode[] {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const row = item as Record<string, unknown>;
    return {
      value: String(row.value ?? ""),
      display: String(row.display_name ?? ""),
      hits: Number(row.hits ?? 0),
      children: readVariants(row.filter_items),
    };
  });
}

function readFlat(items: unknown): Array<{ value: string; hits: number }> {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const row = item as Record<string, unknown>;
    return { value: String(row.value ?? ""), hits: Number(row.hits ?? 0) };
  });
}

export function mapDoc(raw: unknown): MappedListing {
  const doc = raw as Record<string, any>;
  const price = doc.price ?? {};
  const unit = String(doc.mileage_unit ?? "");
  const mileageRaw = doc.mileage == null ? null : Number(doc.mileage);
  const mileageMil =
    mileageRaw == null ? null : unit === "KM" ? Math.round(mileageRaw / 10) : Math.round(mileageRaw);
  const spec = doc.model_specification ? String(doc.model_specification) : null;
  const parsed = parseSpec(spec);
  const make = String(doc.make ?? "");
  const model = String(doc.model ?? "");
  const id = String(doc.id ?? doc.ad_id ?? "");
  const image = doc.image?.url || (Array.isArray(doc.image_urls) ? doc.image_urls[0] : null);
  return {
    id,
    regno: doc.regno ? String(doc.regno).toUpperCase().replace(/[^A-Z0-9]/g, "") : null,
    heading: String(doc.heading || `${make} ${model}`.trim() || id),
    make,
    model,
    makeKey: normKey(make),
    modelKey: normKey(model),
    spec,
    year: doc.year == null ? null : Number(doc.year),
    mileageMil,
    fuel: doc.fuel ? String(doc.fuel) : null,
    transmission: doc.transmission ? String(doc.transmission) : null,
    drive: parsed.drive,
    engineLiters: parsed.liters,
    engineToken: parsed.token,
    powerHp: parsed.hp,
    price: price.amount == null ? null : Number(price.amount),
    priceExVat: price.amount_ex_vat == null ? null : Number(price.amount_ex_vat),
    segment: doc.dealer_segment ? String(doc.dealer_segment) : null,
    location: doc.location ? String(doc.location) : null,
    orgName: doc.organisation_name ? String(doc.organisation_name) : null,
    url: String(doc.canonical_url || `https://www.blocket.se/mobility/item/${id}`),
    image: image ? String(image) : null,
    publishedAt: doc.timestamp == null ? null : Number(doc.timestamp),
    salesForm: doc.sales_form == null ? null : Number(doc.sales_form),
  };
}

function numberOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
