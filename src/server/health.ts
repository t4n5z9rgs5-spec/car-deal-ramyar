export type HealthInput = {
  now: number;
  processUpSince: number;
  lastPollOkAt: number | null;
  storedActive: number;
  blocketTotal: number | null;
  bestRatio: number | null;
  everCompletedSweep: boolean;
  incrementalCapSinceOverlap: boolean;
  openSliceGaps: number;
};

export type HealthAlert = { code: string; text: string };

export type HealthReport = {
  level: "ok" | "warn" | "bad";
  alerts: HealthAlert[];
};

const STALL_MS = 8 * 60 * 1000;
const GRACE_MS = 3 * 60 * 1000;

export function assessHealth(input: HealthInput): HealthReport {
  const alerts: HealthAlert[] = [];
  const upFor = input.now - input.processUpSince;
  if (upFor > GRACE_MS) {
    const age = input.lastPollOkAt == null ? upFor : input.now - input.lastPollOkAt;
    if (input.lastPollOkAt == null || age > STALL_MS) {
      alerts.push({
        code: "poll_stalled",
        text: "Avläsningen av nya annonser har stannat. Inga lyckade sidor på över åtta minuter.",
      });
    }
  }
  if (input.incrementalCapSinceOverlap) {
    alerts.push({
      code: "incremental_gap",
      text: "De nyaste annonserna rymdes inte i Blockets tak på 2 500. Någon ny bil kan ha missats tills nästa fulla svep.",
    });
  }
  if (input.blocketTotal && input.everCompletedSweep) {
    const ratio = input.storedActive / input.blocketTotal;
    if (ratio < 0.97) {
      alerts.push({
        code: "coverage_low",
        text: `Täckningen är ${Math.round(ratio * 1000) / 10} procent mot Blockets total. Under 97 procent efter ett fullt svep.`,
      });
    }
    if (input.bestRatio != null && input.bestRatio - ratio > 0.03) {
      alerts.push({
        code: "coverage_drop",
        text: "Antalet lagrade bilar har fallit mer än tre procentenheter mot Blockets total.",
      });
    }
  }
  if (input.openSliceGaps > 0) {
    alerts.push({
      code: "slice_gap",
      text: `${input.openSliceGaps} sökskivor stämmer inte med Blockets antal och köas om.`,
    });
  }
  const level = alerts.some((alert) => alert.code === "poll_stalled" || alert.code === "incremental_gap")
    ? "bad"
    : alerts.length
      ? "warn"
      : "ok";
  return { level, alerts };
}
