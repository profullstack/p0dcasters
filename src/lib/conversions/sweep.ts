import { reapplyListings } from "./listing";
import { flushOutbox } from "./outbox";
import { sweepPlacements } from "./placements";

/** Every five minutes (src/instrumentation.ts). One part failing does not stop the others. */
export async function sweepConversions(): Promise<Record<string, unknown>> {
  const part = async <T>(name: string, fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (e) {
      console.error(`[conversions] ${name}:`, e instanceof Error ? e.message : e);
      return null;
    }
  };
  return {
    placements: await part("placements", () => sweepPlacements()),
    listings: await part("listings", reapplyListings),
    outbox: await part("outbox", () => flushOutbox()),
  };
}
