/**
 * Ren specifikationsrad: annonsens fritext delas på / | och liknande, upprepningar och sådant som
 * redan visas (årsmodell, miltal, drivmedel) tas bort, och resten fogas med punkter.
 * "2026 · / M60i xDrive / 700mil / Sv-såld · Bensin · 700 mil" blir "2026 · M60i xDrive · Sv-såld · Bensin · 700 mil".
 */
export function specParts(spec: string | null | undefined, known: { year?: number | null; mileageMil?: number | null; fuel?: string | null; heading?: string | null } = {}): string[] {
  if (!spec) return [];
  const raw = spec
    .split(/\s*(?:\/|\||•|·|;|\s-\s|\s–\s)\s*/)
    .map((part) => part.replace(/\s+/g, " ").replace(/^[,.\s*!]+|[,.\s*!]+$/g, "").trim())
    .filter(Boolean);
  const out: string[] = [];
  const seen = new Set<string>();
  const fuel = (known.fuel ?? "").toLowerCase();
  for (const part of raw) {
    const lower = part.toLowerCase();
    // Miltal och årsmodell visas redan för sig.
    if (/^\d[\d\s.]*\s?mil$/.test(lower)) continue;
    if (known.year && lower === String(known.year)) continue;
    if (fuel && lower === fuel) continue;
    const key = lower.replace(/[^a-z0-9åäö]/g, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(part);
  }
  return out;
}

export function specLine(
  deal: { year?: number | null; spec?: string | null; fuel?: string | null; transmission?: string | null; mileageMil?: number | null; location?: string | null; regno?: string | null },
  options: { long?: boolean; num: (value: number) => string },
): string {
  const parts: string[] = [];
  if (deal.year) parts.push(String(deal.year));
  parts.push(...specParts(deal.spec, deal));
  if (deal.fuel) parts.push(deal.fuel);
  if (options.long && deal.transmission) parts.push(deal.transmission);
  if (deal.mileageMil != null) parts.push(`${options.num(deal.mileageMil)} mil`);
  if (options.long && deal.location) parts.push(deal.location);
  if (options.long && deal.regno) parts.push(deal.regno);
  return parts.join(" · ");
}
