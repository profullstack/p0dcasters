import type { Metadata } from "next";
import Link from "next/link";
import ShowNotesPreview from "@/components/ShowNotesPreview";
import "./show-notes.css";

export const metadata: Metadata = {
  title: "Preview your show notes in Apple Podcasts and Spotify",
  description:
    "Free tool: paste your podcast show notes or pick a show and see how Apple Podcasts and Spotify are likely to render them, with warnings for unsupported HTML, bare links and long text.",
  alternates: { canonical: "https://p0dcasters.com/tools/show-notes-preview" },
};

export default async function Page({ searchParams }: { searchParams: Promise<{ show?: string; episode?: string }> }) {
  const sp = await searchParams;
  return (
    <div className="wrap sn-page">
      <h1>Preview your show notes</h1>
      <p className="sn-lede">
        Paste an episode description (HTML or plain text), or load one of your episodes from the directory, and see side
        by side how Apple Podcasts and Spotify are likely to show it, in the episode page and in the list view.
      </p>
      <p className="muted sn-approx">
        This is an approximation. Neither app publishes its renderer: Apple keeps a small set of tags ({"<p> <br> <a> <ul> <ol> <li> <b> <strong> <i> <em>"})
        and Spotify shows plain text. Nothing you paste is stored or sent anywhere until you load a show.
      </p>
      <ShowNotesPreview initialShow={sp.show ?? ""} initialEpisode={sp.episode ?? ""} />
      <section className="sn-cta squircle">
        <h2>Record the next episode in your browser</h2>
        <p>
          p0dcasters Studio gives every show one permanent recording link. Guests join from the browser and every voice
          arrives as its own track.
        </p>
        <Link className="btn primary" href="/studio">
          Try Studio free
        </Link>
      </section>
      <p className="muted">
        For developers: the same check is an API at <code>POST /api/v1/tools/show-notes-preview</code>, described in the{" "}
        <a href="/openapi.json">OpenAPI spec</a>.
      </p>
    </div>
  );
}
