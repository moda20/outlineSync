// The difference between Outline's clock and this machine's, from the Date header of an answer.
// Positive: Outline is ahead. The header has a resolution of one second.
export const CLOCK_WARN_MS = 60_000;

export function clockSkewMs(dateHeader: string | null, receivedAt: number): number | undefined {
  if (dateHeader === null) return undefined;
  const server = Date.parse(dateHeader);
  return Number.isNaN(server) ? undefined : server - receivedAt;
}

export interface ClockVerdict {
  readonly verdict: "pass" | "warn" | "fail";
  readonly detail: string;
}

// Deliveries are signed with Outline's time, and the app refuses any older than its signature
// window. A clock that far off makes every webhook be refused.
export function judgeClock(skewMs: number | undefined, signatureMaxAgeMs: number): ClockVerdict {
  if (skewMs === undefined) return { verdict: "warn", detail: "Outline sent no Date header, so the clocks could not be compared" };
  const seconds = Math.round(Math.abs(skewMs) / 1000);
  const side = skewMs >= 0 ? "behind" : "ahead of";
  if (Math.abs(skewMs) >= signatureMaxAgeMs) {
    return {
      verdict: "fail",
      detail: `this machine is ${seconds} s ${side} Outline, more than the ${Math.round(signatureMaxAgeMs / 1000)} s signature window: every webhook would be refused. Correct the clock, or raise server.signatureMaxAgeMs`,
    };
  }
  if (Math.abs(skewMs) > CLOCK_WARN_MS) return { verdict: "warn", detail: `this machine is ${seconds} s ${side} Outline` };
  return { verdict: "pass", detail: `within ${Math.max(1, seconds)} s of Outline` };
}
