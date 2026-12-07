import type { Metadata } from "next";
import StudioRoom from "@/components/studio/StudioRoom";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Recording room",
  robots: { index: false, follow: false },
};

export default async function RoomPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <StudioRoom slug={slug} />;
}
