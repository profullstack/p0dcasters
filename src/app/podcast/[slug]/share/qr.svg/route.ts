import { showBySlug } from "@/lib/queries";
import { qrSvg, sharePageUrl } from "@/lib/share-kit";

export const revalidate = 86400;

/** The share page's QR code as a standalone SVG file, for print and design tools. */
export async function GET(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const p = await showBySlug(slug);
  if (!p) return new Response("not found", { status: 404 });
  const svg = await qrSvg(sharePageUrl(p.slug));
  return new Response(svg, {
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=86400",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
