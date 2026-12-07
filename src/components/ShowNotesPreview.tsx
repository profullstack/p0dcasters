"use client";

import { useEffect, useMemo, useState } from "react";
import { analyze } from "@/lib/show-notes";

const SAMPLE = `<p>We talk about recording remote guests without losing a take.</p>
<h2>Links</h2>
<ul><li><a href="https://p0dcasters.com/studio">p0dcasters Studio</a></li><li>Our site: https://example.com</li></ul>
<div style="color:red">Sponsored by nobody.</div>`;

type Loaded = {
  show: { slug: string; title: string };
  episodes: { index: number; title: string }[];
  source: { kind: string; title: string; field: string; html: string };
};

export default function ShowNotesPreview({ initialShow, initialEpisode }: { initialShow: string; initialEpisode: string }) {
  const [input, setInput] = useState("");
  const [show, setShow] = useState(initialShow);
  const [episode, setEpisode] = useState(initialEpisode);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [status, setStatus] = useState<string>("");

  const result = useMemo(() => analyze(input), [input]);

  const load = async (slug: string, ep: string) => {
    if (!slug.trim()) return;
    setStatus("Reading the feed...");
    try {
      const qs = new URLSearchParams({ show: slug.trim() });
      if (ep !== "") qs.set("episode", ep);
      const res = await fetch(`/api/v1/tools/show-notes-preview?${qs}`);
      const body = await res.json();
      if (!res.ok) {
        setStatus(body.error === "no such show" ? "No show with that address in the directory." : "That show could not be loaded.");
        return;
      }
      setLoaded(body);
      setInput(body.source.html || "");
      setStatus(body.source.html ? `Loaded ${body.source.kind === "episode" ? `"${body.source.title}"` : "the show description"} from ${body.source.field}.` : "That feed has no notes to preview.");
    } catch {
      setStatus("That show could not be loaded.");
    }
  };

  useEffect(() => {
    if (initialShow) load(initialShow, initialEpisode);
    // Only the address the page was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="sn-tool">
      <form
        className="sn-load"
        onSubmit={(e) => {
          e.preventDefault();
          load(show, episode);
        }}
      >
        <label>
          Load from the directory
          <input
            type="text"
            value={show}
            onChange={(e) => setShow(e.target.value)}
            placeholder="show slug or p0dcasters.com/podcast/... link"
          />
        </label>
        {loaded?.episodes.length ? (
          <label>
            Episode
            <select
              value={episode}
              onChange={(e) => {
                setEpisode(e.target.value);
                load(show, e.target.value);
              }}
            >
              <option value="">Show description</option>
              {loaded.episodes.map((ep) => (
                <option key={ep.index} value={String(ep.index)}>
                  {ep.title}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button className="btn" type="submit">
          Load
        </button>
      </form>
      {status ? <p className="muted sn-status" role="status">{status}</p> : null}

      <label className="sn-input">
        Show notes
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          rows={10}
          spellCheck={false}
          placeholder="Paste a description, HTML or plain text"
        />
      </label>
      <div className="actions">
        <button className="btn" type="button" onClick={() => setInput(SAMPLE)}>
          Try a sample
        </button>
        {input ? (
          <button className="btn" type="button" onClick={() => setInput("")}>
            Clear
          </button>
        ) : null}
        <span className="muted sn-count">{result.chars.toLocaleString("en-US")} characters</span>
      </div>

      {input.trim() ? (
        <>
          <section className="sn-warnings" aria-live="polite">
            <h2 className="sec">Checks</h2>
            {result.warnings.length ? (
              <ul>
                {result.warnings.map((w) => (
                  <li key={w.code} className={`sn-w sn-${w.level}`}>
                    <b>{w.level === "warn" ? "Fix" : "Note"}:</b> {w.message}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="sn-ok">No problems found.</p>
            )}
          </section>

          <div className="sn-previews">
            <section className="sn-pane sn-apple">
              <h2 className="sec">Apple Podcasts</h2>
              <div className="sn-label">List view</div>
              <div className="sn-list">{result.appleList}</div>
              <div className="sn-label">Episode page</div>
              {/* appleHtml is rebuilt from an allowlist with all text escaped: see lib/show-notes.ts. */}
              <div className="sn-render" dangerouslySetInnerHTML={{ __html: result.appleHtml }} />
            </section>
            <section className="sn-pane sn-spotify">
              <h2 className="sec">Spotify</h2>
              <div className="sn-label">List view</div>
              <div className="sn-list">{result.spotifyList}</div>
              <div className="sn-label">Episode page</div>
              <div className="sn-render sn-plain">{result.spotifyText}</div>
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}
