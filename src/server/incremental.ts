export type PageDecision = "continue" | "overlap" | "empty" | "wrapped" | "cap";

/** Vid varje start: hämta ikapp nya annonser, och fortsätt ett sparat svep om det finns. */
export function bootPlan(hasRunningSweep: boolean): { catchUpPoll: true; resumeSweep: boolean } {
  return { catchUpPoll: true, resumeSweep: hasRunningSweep };
}

/**
 * Fortsätt tills en hel sida redan är känd. Inget fast sidantal.
 * Taket på 50 sidor är Blockets eget, och då är det ett glapp, inte en lyckad avläsning.
 */
export function decidePage(input: {
  docs: Array<{ id: string }>;
  known: Set<string>;
  page: number;
  pagingCurrent: number;
  pagingLast: number;
  end: boolean;
}): PageDecision {
  if (input.pagingCurrent !== input.page) return "wrapped";
  if (input.docs.length === 0) return "empty";
  if (input.docs.every((doc) => input.known.has(doc.id))) return "overlap";
  if (input.page >= 50 || (input.end && input.page >= input.pagingLast && input.pagingLast >= 50)) {
    return "cap";
  }
  if (input.end || input.page >= input.pagingLast) return "empty";
  return "continue";
}
