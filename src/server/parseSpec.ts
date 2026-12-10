export type ParsedSpec = {
  liters: number | null;
  token: string | null;
  hp: number | null;
  drive: "awd" | "fwd" | "rwd" | null;
};

const TOKEN_RE =
  /\b(bluehdi|tfsi|tdi|tsi|cdi|dci|hdi|gdi|tgdi|tce|puretech|ecoboost|phev|mhev|d2|d3|d4|d5|d6|t3|t4|t5|t6|t8|b3|b4|b5|b6|b8)\b/i;

const AWD_RE =
  /\b(4wd|awd|4x4|4matic|xdrive|quattro|4motion|all4|allrad|fyrhjulsdrift)\b/i;
const RWD_RE = /\b(rwd|bakhjulsdrift)\b/i;
const FWD_RE = /\b(fwd|framhjulsdrift|2wd)\b/i;

export function parseSpec(spec: string | null | undefined): ParsedSpec {
  const text = spec ?? "";
  let liters: number | null = null;
  for (const match of text.matchAll(/\b(\d[.,]\d)\b/g)) {
    const value = Number(match[1].replace(",", "."));
    if (value >= 0.6 && value <= 6.5) {
      liters = value;
      break;
    }
  }
  const hpMatch = text.match(/\b(\d{2,3})\s*hk\b/i);
  const hp = hpMatch ? Number(hpMatch[1]) : null;
  const tokenMatch = text.match(TOKEN_RE);
  let drive: ParsedSpec["drive"] = null;
  if (AWD_RE.test(text)) drive = "awd";
  else if (RWD_RE.test(text)) drive = "rwd";
  else if (FWD_RE.test(text)) drive = "fwd";
  return {
    liters,
    token: tokenMatch ? tokenMatch[1].toLowerCase() : null,
    hp: hp != null && hp >= 40 && hp <= 900 ? hp : null,
    drive,
  };
}

export function normKey(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function driveLabel(drive: string | null | undefined): string | null {
  if (drive === "awd") return "Fyrhjulsdrift";
  if (drive === "fwd") return "Framhjulsdrift";
  if (drive === "rwd") return "Bakhjulsdrift";
  return null;
}
