import { LEGACY_RESOURCE, json, protectedResourceMetadata, preflight } from "@/lib/mcp/open-oauth";

// RFC 9728, at both the root and the /mcp path-suffixed location.
export const GET = (req: Request) =>
  json(protectedResourceMetadata(new URL(req.url).pathname.endsWith("/api/mcp") ? LEGACY_RESOURCE : undefined));
export const OPTIONS = () => preflight();
