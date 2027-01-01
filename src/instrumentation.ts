/**
 * Runs once per server process. Starts the Studio sweep: stopping sessions
 * past their allowance, assembling tracks whose browser went away, and
 * deleting sessions past their plan's retention (src/lib/studio/core.ts).
 * Then the claims and placements sweep (src/lib/conversions/sweep.ts).
 * Every 5 minutes, first pass a minute after boot so a deploy is not slowed.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env["STUDIO_SWEEP"] === "0" || process.env.NODE_ENV !== "production") return;
  const run = async () => {
    try {
      const { sweep } = await import("@/lib/studio/core");
      const out = await sweep();
      if (Object.values(out).some(Boolean)) console.log("studio sweep:", JSON.stringify(out));
    } catch (e) {
      console.error("studio sweep failed:", e);
    }
    const { sweepConversions } = await import("@/lib/conversions/sweep");
    await sweepConversions();
  };
  setTimeout(() => {
    void run();
    setInterval(() => void run(), 5 * 60 * 1000).unref?.();
  }, 60 * 1000).unref?.();
}
