/** A gate may return a bare reason or a complete refusal. Both read the same at the next gate (#334). */
export function refusalText(reason: string): string {
  return reason.startsWith("Refused:") ? reason : `Refused: ${reason}`;
}
