"use client";

import { useEffect } from "react";

import { useSession } from "@/components/Session";
import { rescanAds } from "@/lib/adScan";
import { AD_SLOT } from "@/lib/ads";

/**
 * One fixed-format ad position.
 *
 * The pages are cached and shared, so the server cannot know who is reading.
 * The unit is rendered without its slot id, which ad.js skips, and gets it in
 * the browser once /api/me has said whether this reader is on a paid plan:
 * visitors and free accounts see the ad, paying members never request one.
 *
 * No label here on purpose: ad.js prepends its own "Advertisement" caption to
 * every banner, and the text link ships with a "Sponsored" mark inside the
 * frame. Adding one would disclose the same unit twice.
 */
export default function Ad({ format, className = "" }: { format: string; className?: string }) {
  const { known, adFree } = useSession();
  const show = known && !adFree;

  useEffect(() => (show ? rescanAds() : undefined), [show]);

  if (known && adFree) return null;
  return (
    <div
      data-cp-ad=""
      data-slot={show ? AD_SLOT : undefined}
      data-format={format}
      className={`ad ad-${format}${className ? ` ${className}` : ""}`}
    />
  );
}
