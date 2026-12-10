/** Starta nästa körning bara när den här tog slut på tid och ingen redan står i kö. */
export function shouldChainCrawl(input: { ranLongEnough: boolean; queued: number }): boolean {
  return input.ranLongEnough && input.queued === 0;
}
