"use client";
import { useEffect, useState } from "react";
import { idbGet, idbPrune, idbSet } from "@/lib/client/idb";
import type { Thumbs } from "@/lib/client/thumbs";
import type { Album } from "@/lib/types";

function Cover({ album, thumbs }: { album: Album; thumbs: Thumbs }) {
  const [url, setUrl] = useState<string>();
  const { u, ck } = album.cover ?? {};
  useEffect(() => {
    if (!u || !ck) return;
    let live = true;
    let made: string | undefined;
    void thumbs.cover(album.space, { u, ck }).then((b) => {
      if (b && live) setUrl((made = URL.createObjectURL(b)));
    });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [album.space, u, ck, thumbs]);
  return <span className="cover">{url && <img src={url} alt="" />}</span>;
}

/** An album that's gone takes its saved timeline and photo details with it. */
function forgetMissing(albums: Album[]) {
  const have = new Set<string>(albums.map((a) => a.space));
  return idbPrune((k) => {
    const space = /^(?:tl|it):((?:album|share):[\w-]+)/.exec(k)?.[1];
    return !!space && !have.has(space);
  });
}

function Group({ title, albums, thumbs, onOpen }: { title: string; albums: Album[]; thumbs: Thumbs; onOpen: (a: Album) => void }) {
  if (!albums.length) return null;
  return (
    <section>
      <h2>{title}</h2>
      <ul>
        {albums.map((a) => (
          <li key={a.space}>
            <button onClick={() => onOpen(a)}>
              <Cover album={a} thumbs={thumbs} />
              <strong>{a.name}</strong>
              <small>
                {a.count.toLocaleString()} {a.count === 1 ? "item" : "items"}
                {a.owner && `, from ${a.owner}`}
              </small>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Albums({ thumbs, onOpen, onAuth }: { thumbs: Thumbs; onOpen: (a: Album) => void; onAuth: () => void }) {
  const [albums, setAlbums] = useState<Album[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // Last known list at once, then the current one.
  useEffect(() => {
    let live = true;
    let fresh = false;
    setFailed(false);
    void idbGet<Album[]>("albums").then((c) => c && live && !fresh && setAlbums(c));
    void (async () => {
      try {
        const r = await fetch("/api/albums");
        if (r.status === 401) return live && onAuth();
        if (!r.ok) throw new Error();
        const { albums: list } = (await r.json()) as { albums: Album[] };
        fresh = true;
        if (live) setAlbums(list);
        void idbSet("albums", list);
        thumbs.keepCovers(list.flatMap((a) => a.cover ?? []));
        void forgetMissing(list);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [attempt, onAuth, thumbs]);

  return (
    <main className="albums">
      <Group title="Shared with You" thumbs={thumbs} albums={albums?.filter((a) => !a.mine) ?? []} onOpen={onOpen} />
      <Group title="My Albums" thumbs={thumbs} albums={albums?.filter((a) => a.mine) ?? []} onOpen={onOpen} />
      {albums?.length === 0 && !failed && (
        <div className="state">
          <h2>No Albums</h2>
          <p>Albums you create, or that others share with you, will appear here.</p>
        </div>
      )}
      {failed && !albums?.length && (
        <div className="state" role="alert">
          <h2>Can't load your albums</h2>
          <p>Check that the NAS is on and you're on the same network.</p>
          <button onClick={() => setAttempt((n) => n + 1)}>Try Again</button>
        </div>
      )}
    </main>
  );
}
