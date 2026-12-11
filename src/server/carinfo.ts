import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseSpec } from "./parseSpec.js";

export type PlateFacts = {
  make: string | null;
  model: string | null;
  year: number | null;
  fuelHint: string | null;
  gearbox: "Automatisk" | "Manuell" | null;
  drive: "awd" | "fwd" | "rwd" | null;
  liters: number | null;
  hp: number | null;
  color: string | null;
  body: string | null;
  owners: number | null;
};

export type ValuationRead = {
  blocked: boolean;
  limited: boolean;
  companyBuy: number | null;
  privateBuy: number | null;
  accuracy: string | null;
  similarCount: number | null;
  message: string | null;
};

const BLOCK_RE =
  /you need to log in|high amount of traffic|kaffepaus|coffee break|för många sökningar|for manga sokningar|captcha|recaptcha|hcaptcha/i;

export function parsePlateHtml(html: string): PlateFacts | null {
  if (BLOCK_RE.test(html) && !/"@type"\s*:\s*"Vehicle"/.test(html)) return null;
  const ld = extractVehicle(html);
  const lines = htmlLines(html);
  const motor = blockAfter(lines, "Motor", ["Växellåda", "Drivlina", "Färg", "Kaross"]);
  const gearboxText = blockAfter(lines, "Växellåda", ["Drivlina", "Motor", "Färg"]);
  const driveText = blockAfter(lines, "Drivlina", ["Blandad förbrukning", "CO₂, Blandad", "Växellåda"]);
  const description = ld?.description ?? metaDescription(html) ?? "";
  const name = ld?.name ?? "";
  const parsed = parseSpec(`${motor} ${description} ${name}`);
  const hp = parsed.hp ?? hpFrom(description) ?? hpFrom(name);
  const make = clean(ld?.manufacturer) ?? clean(ld?.brand);
  let model = modelFrom(make, name);
  if (!model) model = breadcrumbModel(html);
  const gearbox = /automat/i.test(gearboxText) ? "Automatisk" : /manuell/i.test(gearboxText) ? "Manuell" : gearboxFrom(description);
  const drive = driveFrom(`${driveText} ${motor}`) ?? parsed.drive;
  if (!make && !model && hp == null) return null;
  return {
    make,
    model,
    year: yearFrom(ld?.vehicleModelDate) ?? yearFrom(name),
    fuelHint: fuelHint(`${motor} ${description}`),
    gearbox,
    drive,
    liters: parsed.liters ?? litersFrom(motor),
    hp,
    color: clean(ld?.color),
    body: clean(ld?.bodyType),
    owners: numberFrom(ld?.numberOfPreviousOwners),
  };
}

export function parseValuationHtml(html: string): ValuationRead {
  const text = htmlLines(html).join("\n");
  const company = amountBefore(text, "Vid köp från företag");
  const privateBuy = amountBefore(text, "Vid köp från privatperson");
  if (company == null && privateBuy == null) {
    const blocked = BLOCK_RE.test(text) || /login \/ signup/i.test(text);
    const limited = /kaffepaus|för många sökningar|försök igen senare|daily/i.test(text);
    return {
      blocked,
      limited,
      companyBuy: null,
      privateBuy: null,
      accuracy: null,
      similarCount: null,
      message: blocked
        ? limited
          ? "Car.info har tillfälligt stoppat sökningar. Inget försök görs att gå runt det."
          : "Car.info kräver inloggning eller visade ingen värdering."
        : "Car.info-svaret saknade pris.",
    };
  }
  const accuracy =
    text.match(/Mycket bra träffsäkerhet på värderingen/i)?.[0] ??
    text.match(/Normal träffsäkerhet på värderingen/i)?.[0] ??
    text.match(/Mindre underlag för värdering/i)?.[0] ??
    null;
  const similar = text.match(/(\d[\d\s]*)\s+privatannonser/i);
  return {
    blocked: false,
    limited: false,
    companyBuy: company,
    privateBuy,
    accuracy,
    similarCount: similar ? Number(similar[1].replace(/\s/g, "")) : null,
    message: null,
  };
}

type Cookie = { name: string; value: string; domain: string; path: string };

export class CarinfoClient {
  private cookies: Cookie[] = [];
  private lastRequest = 0;
  private pausedUntil = 0;
  private loggedIn = false;

  constructor(
    private readonly dir: string,
    private readonly username: string,
    private readonly password: string,
  ) {
    this.load();
  }

  configured(): boolean {
    return Boolean(this.username && this.password);
  }

  paused(): boolean {
    return Date.now() < this.pausedUntil;
  }

  pause(ms: number) {
    this.pausedUntil = Date.now() + ms;
  }

  async plate(regno: string): Promise<PlateFacts | null> {
    const html = await this.get(`https://www.car.info/sv-se/license-plate/S/${encodeURIComponent(regno)}`, false);
    if (!html) return null;
    return parsePlateHtml(html);
  }

  async valuation(regno: string): Promise<ValuationRead> {
    if (!this.configured()) {
      return {
        blocked: true,
        limited: false,
        companyBuy: null,
        privateBuy: null,
        accuracy: null,
        similarCount: null,
        message: "Car.info-konto är inte ifyllt.",
      };
    }
    if (!(await this.ensureLogin())) {
      return {
        blocked: true,
        limited: false,
        companyBuy: null,
        privateBuy: null,
        accuracy: null,
        similarCount: null,
        message: "Inloggningen mot Car.info misslyckades. Kontot lämnas ifred.",
      };
    }
    const html = await this.get(`https://www.car.info/sv-se/valuation/S/${encodeURIComponent(regno)}`, true);
    if (!html) {
      return {
        blocked: true,
        limited: false,
        companyBuy: null,
        privateBuy: null,
        accuracy: null,
        similarCount: null,
        message: "Car.info svarade inte.",
      };
    }
    const parsed = parseValuationHtml(html);
    if (parsed.blocked && !parsed.limited) {
      this.loggedIn = false;
      if (await this.ensureLogin()) {
        const retry = await this.get(`https://www.car.info/sv-se/valuation/S/${encodeURIComponent(regno)}`, true);
        if (retry) {
          const again = parseValuationHtml(retry);
          if (!again.blocked) return again;
          if (again.limited) this.pause(6 * 60 * 60 * 1000);
          return again;
        }
      }
    }
    if (parsed.limited) this.pause(6 * 60 * 60 * 1000);
    return parsed;
  }

  private async ensureLogin(): Promise<boolean> {
    if (this.loggedIn) return true;
    if (!this.configured() || this.paused()) return false;
    await this.request("https://auth.car.info/sv-se", { method: "GET" });
    const body = new URLSearchParams({
      userIdentifier: this.username,
      password: this.password,
      realReferrer: "https://www.car.info/sv-se/",
    });
    const response = await this.request("https://auth.car.info/auth/manual", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!response) return false;
    const text = await response.text();
    const failed =
      response.status >= 400 ||
      /manualAuthMessage[\s\S]{0,200}(fel|wrong|invalid|stämmer inte|ogiltig)/i.test(text) ||
      (/id="manualAuthForm"/.test(text) && !/valuation/i.test(text));
    if (BLOCK_RE.test(text) && /captcha|recaptcha/i.test(text)) {
      this.pause(12 * 60 * 60 * 1000);
      return false;
    }
    if (failed && response.url.includes("auth.car.info") && /id="manualAuthForm"/.test(text)) {
      return false;
    }
    this.loggedIn = true;
    this.save();
    return true;
  }

  private async get(url: string, withSession: boolean): Promise<string | null> {
    const response = await this.request(url, {
      method: "GET",
      headers: withSession ? {} : { cookie: "" },
    });
    if (!response) return null;
    if (response.status === 429) {
      this.pause(30 * 60 * 1000);
      return null;
    }
    if (response.status >= 400) return null;
    return response.text();
  }

  private async request(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: URLSearchParams },
  ): Promise<Response | null> {
    const wait = this.lastRequest + 4000 - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastRequest = Date.now();
    const headers = new Headers(init.headers);
    headers.set("user-agent", "CarDeal/1.0 (enskild anvandare, gratis konto)");
    headers.set("accept", "text/html,application/xhtml+xml");
    headers.set("accept-language", "sv-SE,sv;q=0.9");
    if (init.headers?.cookie !== "") {
      const cookie = this.cookieHeader(url);
      if (cookie) headers.set("cookie", cookie);
    } else {
      headers.delete("cookie");
    }
    try {
      const response = await fetch(url, {
        method: init.method,
        headers,
        body: init.body,
        redirect: "manual",
        signal: AbortSignal.timeout(25_000),
      });
      this.absorb(url, response);
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) return response;
        const next = new URL(location, url).toString();
        if (next === url) return response;
        return this.request(next, { method: "GET" });
      }
      return response;
    } catch {
      return null;
    }
  }

  private cookieHeader(url: string): string {
    const host = new URL(url).hostname;
    return this.cookies
      .filter((cookie) => host === cookie.domain || host.endsWith(`.${cookie.domain.replace(/^\./, "")}`))
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  }

  private absorb(url: string, response: Response) {
    const host = new URL(url).hostname;
    const list = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    for (const raw of list) {
      const [pair] = raw.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const domain = /domain=([^;]+)/i.exec(raw)?.[1]?.trim() || host;
      const path = /path=([^;]+)/i.exec(raw)?.[1]?.trim() || "/";
      this.cookies = this.cookies.filter((cookie) => !(cookie.name === name && cookie.domain === domain));
      if (value && value !== "deleted") this.cookies.push({ name, value, domain, path });
    }
    this.save();
  }

  private load() {
    const file = join(this.dir, "carinfo-cookies.json");
    if (!existsSync(file)) return;
    try {
      this.cookies = JSON.parse(readFileSync(file, "utf8")) as Cookie[];
    } catch {
      this.cookies = [];
    }
  }

  private save() {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, "carinfo-cookies.json"), JSON.stringify(this.cookies), { mode: 0o600 });
  }
}

function extractVehicle(html: string): {
  name?: string;
  description?: string;
  manufacturer?: string;
  brand?: string;
  vehicleModelDate?: string;
  color?: string;
  bodyType?: string;
  numberOfPreviousOwners?: string;
} | null {
  const match = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/i);
  if (!match) return null;
  try {
    const json = JSON.parse(match[1]);
    const entity = json.mainEntity ?? json;
    if (entity?.brand && typeof entity.brand === "object") entity.brand = entity.brand.name;
    return entity;
  } catch {
    return null;
  }
}

function htmlLines(html: string): string[] {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "\n")
    .replace(/<[^>]+>/g, "\n")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#\d+;/g, " ")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function blockAfter(lines: string[], label: string, stops: string[]): string {
  const index = lines.findIndex((line) => line.toLowerCase() === label.toLowerCase());
  if (index < 0) return "";
  const stop = new Set(stops.map((item) => item.toLowerCase()));
  const parts: string[] = [];
  for (let i = index + 1; i < Math.min(lines.length, index + 8); i++) {
    if (stop.has(lines[i].toLowerCase())) break;
    if (lines[i] === "|" || lines[i] === "Logga in" || lines[i] === "PRO") continue;
    parts.push(lines[i]);
  }
  return parts.join(" ");
}

function metaDescription(html: string): string | null {
  return html.match(/name="description"[^>]*content="([^"]+)"/i)?.[1] ?? null;
}

function clean(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  return text || null;
}

function modelFrom(make: string | null, name: string): string | null {
  if (!name) return null;
  let text = name;
  if (make) text = text.replace(new RegExp(`^${escapeReg(make)}\\s+`, "i"), "");
  text = text.split(",")[0] ?? text;
  text = text.replace(/\b(automatisk|automat|manuell|geartronic|dsg|cvt)\b.*$/i, "");
  text = text.replace(/\b\d{2,3}\s*hk\b/gi, "");
  text = text.replace(/\b(phev|mhev|hev|hybrid|plug-in|laddhybrid)\b/gi, "");
  text = text.replace(/\s+/g, " ").trim();
  return text || null;
}

function breadcrumbModel(html: string): string | null {
  const names = [...html.matchAll(/"name"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
  if (names.length >= 3) return names[2] ?? null;
  return null;
}

function yearFrom(value: unknown): number | null {
  const match = String(value ?? "").match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : null;
}

function numberFrom(value: unknown): number | null {
  const n = Number(String(value ?? "").replace(/\s/g, ""));
  return Number.isFinite(n) ? n : null;
}

function hpFrom(text: string): number | null {
  const match = text.match(/(\d{2,3})\s*hk/i);
  return match ? Number(match[1]) : null;
}

function litersFrom(text: string): number | null {
  const match = text.match(/\b(\d[.,]\d)\b/);
  if (!match) return null;
  const value = Number(match[1].replace(",", "."));
  return value >= 0.6 && value <= 6.5 ? value : null;
}

function gearboxFrom(text: string): "Automatisk" | "Manuell" | null {
  if (/automat/i.test(text)) return "Automatisk";
  if (/manuell/i.test(text)) return "Manuell";
  return null;
}

function driveFrom(text: string): PlateFacts["drive"] {
  if (/\b(4wd|awd|4x4|fyrhjulsdrift)\b/i.test(text)) return "awd";
  if (/\b(rwd|bakhjulsdrift)\b/i.test(text)) return "rwd";
  if (/\b(fwd|framhjulsdrift)\b/i.test(text)) return "fwd";
  return null;
}

function fuelHint(text: string): string | null {
  if (/laddhybrid|plug-in|phev/i.test(text)) return "plug-in";
  if (/hybrid/i.test(text)) return "hybrid";
  if (/diesel/i.test(text)) return "diesel";
  if (/bensin/i.test(text)) return "bensin";
  if (/\bel\b|elmotor/i.test(text)) return "el";
  return null;
}

function amountBefore(text: string, label: string): number | null {
  const index = text.toLowerCase().indexOf(label.toLowerCase());
  if (index < 0) return null;
  const before = text.slice(Math.max(0, index - 80), index);
  const matches = [...before.matchAll(/(\d{1,3}(?:[ \u00a0]\d{3})+|\d{4,7})/g)];
  if (!matches.length) return null;
  const raw = matches[matches.length - 1][1].replace(/[ \u00a0]/g, "");
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 5000 || value > 5_000_000) return null;
  return value;
}

function escapeReg(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
