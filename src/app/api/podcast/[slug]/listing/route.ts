import { revalidatePath } from "next/cache";
import { currentUser } from "@/lib/auth/session";
import { answer, jsonBody, reply, showOr404 } from "@/lib/conversions/http";
import { saveListing } from "@/lib/conversions/listing";

export const dynamic = "force-dynamic";

/** PUT /api/podcast/{slug}/listing { description?, author?, category?, language? }: the verified owner only; null puts the feed's value back. */
export async function PUT(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  return answer(async () => {
    const user = await currentUser();
    const p = await showOr404(params);
    const edits = await saveListing(p, user, await jsonBody(req));
    revalidatePath(`/podcast/${p.slug}`);
    revalidatePath(`/api/podcast/${p.slug}`);
    return reply({ edits });
  });
}
