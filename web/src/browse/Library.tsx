import { useEffect, useRef, useState } from "react";
import { ApiError, type Client, type ItemPage, type ItemQuery, type ItemSummary, type Library as LibraryInfo, type LibraryFacets } from "../api/client";
import { cached, saveView, view } from "../app/cache";
import { navigate, useSearch } from "../app/router";
import { Card } from "../ui/Card";
import { languageName } from "./format";
import { Chip, MenuChip, type Option } from "../ui/Chips";
import { Empty, ErrorState, OfflineBanner, OfflineLibrary, PartialBanner, Skeleton } from "../ui/States";
import { VirtualGrid } from "../ui/VirtualGrid";

const PAGE = 50;
const SORTS = [
  { value: "title", label: "Title A–Z" },
  { value: "added", label: "Recently added" },
  { value: "year", label: "Year, newest first" },
] as const;
const RESOLUTIONS = new Map([["sd", "SD"], ["720p", "720p"], ["1080p", "1080p"], ["4k", "4K"]]);
const LETTERS = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

// Everything the grid shows lives in one object, so it can be stored and restored whole (decision 12).
export interface GridState {
  key: string;
  items: ItemSummary[];
  start: number; // list index of items[0]: an A–Z jump loads a window from the middle of the list
  cursor: string | null;
  prevCursor: string | null;
  anchor: number | null; // list index the grid scrolls to once: the jumped-to letter's first title
  total: number | null;
  hasMore: boolean;
  loading: boolean;
  error: ApiError | null;
}
const fresh = (key: string): GridState => ({ key, items: [], start: 0, cursor: null, prevCursor: null, anchor: null, total: null, hasMore: true, loading: false, error: null });

// Filter and sort state is the URL query, so back, forward and reload keep it.
function queryFrom(libraryId: string, p: URLSearchParams, noWatched: boolean): ItemQuery {
  const sortParam = p.get("sort");
  const sort = SORTS.find((s) => s.value === sortParam)?.value ?? "title";
  const from = p.get("from");
  const num = (k: string) => (/^\d{1,4}$/.test(p.get(k) ?? "") ? Number(p.get(k)) : undefined);
  const res = p.get("resolution");
  const q: ItemQuery = { libraryId, sort };
  if (sort === "title" && from && /^[A-Z#]$/.test(from)) q.from = from as ItemQuery["from"];
  if (p.get("genre")) q.genre = p.get("genre")!;
  if (num("yearFrom") !== undefined) q.yearFrom = num("yearFrom");
  if (num("yearTo") !== undefined) q.yearTo = num("yearTo");
  if (res && RESOLUTIONS.has(res)) q.resolution = res as ItemQuery["resolution"];
  if (p.get("hdr") === "true") q.hdr = true;
  if (p.get("audioLanguage")) q.audioLanguage = p.get("audioLanguage")!;
  if (p.get("watched") === "false" && !noWatched) q.watched = false;
  return q;
}

// What a refetch can't rebuild (decision 12): the loaded pages, where the page was scrolled and which card had focus.
interface GridView { state: GridState; scrollY: number; focusId: string }

export function Library({ client, library: initial }: { client: Client; library: LibraryInfo }) {
  const [library, setLibrary] = useState(initial); // Empty's scan polls update it
  const search = useSearch();
  const params = new URLSearchParams(search);
  const [noWatched, setNoWatched] = useState(false); // LIB-2c answers `watched` with 400 until DATA-1 is live
  const query = queryFrom(library.id, params, noWatched);
  const key = JSON.stringify(query);
  const [facets, setFacets] = useState<LibraryFacets | null>(null);
  const [facetsFailed, setFacetsFailed] = useState(false); // a failed facets load: chips say so and retry
  const [facetTries, setFacetTries] = useState(0);
  const [refreshing, setRefreshing] = useState(false); // a scan tick refetches the first page; Empty stays up meanwhile
  const entry: string | undefined = history.state?.key;
  const saved = view<GridView>(entry, "grid");
  const [state, setState] = useState<GridState>(() => (saved?.state?.key === key ? saved.state : fresh(key)));
  const cur = state.key === key ? state : saved?.state?.key === key ? saved.state : fresh(key);
  // A refetch for a new query that can't connect keeps the last good page on screen, under the offline banner.
  const lastGood = useRef<GridState | null>(null);
  if (cur.items.length > 0) lastGood.current = cur;
  const offline = cur.error?.status === 0;
  const s = cur.items.length === 0 && offline && lastGood.current ? { ...lastGood.current, error: cur.error } : cur;
  const live = useRef({ key, busy: false, gen: 0 }); // gen: bumped when a same-letter tap resets the grid, dropping replies in flight
  const rebase = useRef<{ items: ItemSummary[]; by: number } | null>(null);
  live.current.key = key;

  useEffect(() => {
    let on = true;
    setFacets(null);
    setFacetsFailed(false);
    cached(`facets:${library.id}`, () => client.facets(library.id)).then((f) => on && setFacets(f), () => on && setFacetsFailed(true));
    return () => { on = false; };
  }, [client, library.id, facetTries]);
  // The refetch is over once titles arrive or the first page ends empty.
  useEffect(() => {
    if (refreshing && (cur.items.length > 0 || (!cur.hasMore && !cur.loading) || cur.error)) setRefreshing(false);
  });

  // Save while on this entry; `entry` is captured per render, and a route change unmounts before the next entry's key can be read.
  const entryRef = useRef(entry);
  entryRef.current = entry;
  useEffect(() => {
    // No anchor: Back restores the saved scroll position, not the letter.
    if (state.key === key && state.items.length > 0) saveView<GridView>(entry, "grid", { state: { ...state, anchor: null, loading: false, error: null } });
  }, [state, key, entry]);
  useEffect(() => {
    // After a push the page shrinks and fires a scroll that belongs to the next entry; only record our own.
    const onScroll = () => history.state?.key === entryRef.current && saveView<GridView>(entryRef.current, "grid", { scrollY: window.scrollY });
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // A new query starts at the top; Back to an entry (same mount or fresh) puts the saved offset and focus back.
  // The target card may be outside the virtual window, so scroll first and focus once it renders.
  const firstKey = useRef<string | null>(null);
  useEffect(() => {
    const rec = view<GridView>(entry, "grid");
    const mounting = firstKey.current === null;
    firstKey.current = key;
    if (!rec?.state || rec.state.key !== key) {
      if (!mounting) window.scrollTo(0, 0);
      return;
    }
    const y = rec.scrollY ?? 0;
    const at = rec.state.items.findIndex((i) => i.id === rec.focusId);
    let frames = 0;
    let raf = 0;
    const tick = () => {
      window.scrollTo(0, y);
      const card = at >= 0 ? document.querySelector<HTMLElement>(`.vgrid [data-index="${rec.state!.start + at}"] a`) : null;
      if (Math.abs(window.scrollY - y) < 2 && (at < 0 || card)) return card?.focus({ preventScroll: true });
      if (frames++ < 120) raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [key, entry]);

  // One page load at a time, either way; `next` builds the state from the page.
  function load(cursor: string | null, next: (base: GridState, page: ItemPage) => GridState) {
    const base = cur;
    const gen = live.current.gen;
    live.current.busy = true;
    setState({ ...base, loading: true });
    client
      .items({ ...query, limit: PAGE, ...(cursor ? { cursor } : {}) })
      .then(
        (page) => {
          if (live.current.key !== key || live.current.gen !== gen) return;
          setState({ ...next(base, page), loading: false, error: null });
        },
        (err: unknown) => {
          if (live.current.key !== key || live.current.gen !== gen) return;
          if (err instanceof ApiError && err.status === 400 && query.watched !== undefined) {
            setNoWatched(true);
            return;
          }
          setState({ ...base, loading: false, error: err instanceof ApiError ? err : new ApiError(0, "network_error", "Something went wrong.") });
        },
      )
      .finally(() => {
        live.current.busy = false;
        setState((p) => ({ ...p })); // wake the grid in case the key changed while this was in flight
      });
  }

  function loadMore() {
    if (live.current.busy || cur.loading || !cur.hasMore || cur.error) return;
    load(cur.cursor, (base, page) => ({
      ...base,
      items: [...base.items, ...page.items],
      cursor: page.nextCursor,
      total: page.total ?? base.total,
      hasMore: page.nextCursor !== null,
      // The first page places the window: a `from` page starts at its letter.
      ...(base.cursor === null && { start: page.offset ?? 0, anchor: page.offset ?? null, prevCursor: page.prevCursor }),
    }));
  }

  function loadPrev() {
    if (live.current.busy || cur.loading || !cur.prevCursor || cur.error) return;
    load(cur.prevCursor, (base, page) => {
      const items = [...page.items, ...base.items];
      const start = base.start - page.items.length;
      // A scan added or retired titles above the window, so `start` drifted: pin the top to 0 and tell the grid how far its cards moved.
      // The anchor's index is stale too; it has done its scroll, so it goes.
      if (start < 0 || (page.prevCursor === null && start > 0)) {
        rebase.current = { items, by: -start };
        return { ...base, items, start: 0, prevCursor: page.prevCursor, anchor: null };
      }
      return { ...base, items, start, prevCursor: page.prevCursor };
    });
  }

  // Progress or the end of the scan means titles may have been added.
  function onPoll(next: LibraryInfo) {
    setLibrary(next);
    if (next.scan.filesSeen === library.scan.filesSeen && next.scan.state === library.scan.state) return;
    if (cur.items.length === 0) {
      // Drop the empty first page so the grid refetches it; Empty stays up meanwhile.
      setRefreshing(true);
      setState(fresh(key));
      return;
    }
    // Titles are showing: refetch the first page quietly. A list loaded to its end takes the new page (the grid loads on from
    // there); a longer one only updates the count, so the pages and scroll position hold.
    // A window holding the whole list (a jump scrolled to the top) refetches the list's top, not the letter.
    const whole = cur.start === 0 && !cur.hasMore;
    client.items({ ...query, ...(whole && { from: undefined }), limit: PAGE }).then((page) => {
      if (live.current.key !== key || live.current.busy) return;
      // Only when the window still starts where this page does.
      setState((p) => p.key !== key ? p : p.hasMore || (whole ? 0 : page.offset ?? 0) !== p.start
        ? { ...p, total: page.total ?? p.total }
        : { ...p, items: page.items, cursor: page.nextCursor, prevCursor: page.prevCursor, anchor: null, total: page.total ?? p.total, hasMore: page.nextCursor !== null, loading: false, error: null });
    }, () => undefined); // the next poll tries again
  }
  // While a scan runs, poll its progress every 5 s, whether or not titles are showing yet (#145).
  const scanning = library.scan.state === "scanning";
  const poll = useRef(onPoll);
  poll.current = onPoll;
  useEffect(() => {
    if (!scanning) return;
    const abort = new AbortController();
    const id = setInterval(() => {
      client.libraries(abort.signal).then(
        (l) => { const next = l.items.find((x) => x.id === library.id); if (next) poll.current(next); },
        () => undefined, // next tick tries again
      );
    }, 5000);
    return () => { clearInterval(id); abort.abort(); };
  }, [client, library.id, scanning]);

  function setParams(patch: Record<string, string | null>) {
    const p = new URLSearchParams(location.search);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) p.delete(k);
      else p.set(k, v);
    }
    if ((p.get("sort") ?? "title") !== "title") p.delete("from");
    const qs = p.toString();
    navigate(location.pathname + (qs ? `?${qs}` : ""));
  }

  const sort = query.sort ?? "title";
  const year = query.yearFrom !== undefined && query.yearFrom === query.yearTo ? String(query.yearFrom) : null;
  const filtered = query.genre || query.yearFrom !== undefined || query.yearTo !== undefined || query.resolution || query.hdr || query.audioLanguage || query.watched !== undefined;
  const years: Option[] = facets?.years
    ? Array.from({ length: facets.years.max - facets.years.min + 1 }, (_, i) => String(facets.years!.max - i)).map((y) => ({ value: y, label: y }))
    : [];

  return (
    <>
      <h1>{library.name}</h1>
      {s.total !== null && <p className="count">{s.total === 1 ? "1 title" : `${s.total} titles`}</p>}
      {library.availability === "partial" && <PartialBanner />}
      {offline && s.items.length > 0 && <OfflineBanner onRetry={() => setState({ ...cur, error: null })} />}
      <div className={sort === "title" ? "filters withrail" : "filters"} role="group" aria-label="Filters">
        <Chip label="All" pressed={!filtered} onClick={() => setParams({ genre: null, yearFrom: null, yearTo: null, resolution: null, hdr: null, audioLanguage: null, watched: null })} />
        {!noWatched && <Chip label="Unwatched" pressed={query.watched === false} onClick={() => setParams({ watched: query.watched === false ? null : "false" })} />}
        {facets && facets.genres.length > 0 && (
          <MenuChip label="Genre" value={query.genre ?? null} options={facets.genres.map((g) => ({ value: g, label: g }))} onChange={(v) => setParams({ genre: v })} />
        )}
        {years.length > 0 && (
          <MenuChip label="Year" value={year} options={years} onChange={(v) => setParams({ yearFrom: v, yearTo: v })} />
        )}
        {facets && facets.resolutions.length > 0 && (
          <MenuChip label="Resolution" value={query.resolution ?? null} options={facets.resolutions.map((r) => ({ value: r, label: RESOLUTIONS.get(r) ?? r }))} onChange={(v) => setParams({ resolution: v })} />
        )}
        {facets?.hdr && <Chip label="HDR" pressed={query.hdr === true} onClick={() => setParams({ hdr: query.hdr ? null : "true" })} />}
        {facets && facets.audioLanguages.length > 0 && (
          <MenuChip label="Audio language" value={query.audioLanguage ?? null} options={facets.audioLanguages.map((l) => ({ value: l, label: languageName(l) }))} onChange={(v) => setParams({ audioLanguage: v })} />
        )}
        <label className="sort">
          <span className="sr">Sort</span>
          <select aria-label="Sort" value={sort} onChange={(e) => setParams({ sort: e.target.value, from: null })}>
            {SORTS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
        {facetsFailed && (
          <span role="alert" className="facetfail">Couldn't load filters. <button type="button" className="chip" onClick={() => setFacetTries(facetTries + 1)}>Try again</button></span>
        )}
      </div>
      {s.error && !(offline && s.items.length > 0) && <ErrorState error={s.error} thing="library" level={2} onRetry={() => setState({ ...cur, error: null })} />}
      {/* A jump past the end answers an empty page with a prevCursor: that is the grid loading upward, not an empty list. */}
      {s.items.length === 0 && !s.error && !s.prevCursor && (s.hasMore || s.loading) && !refreshing && <Skeleton kind="grid" />}
      {s.items.length === 0 && !s.error && !s.prevCursor && ((!s.hasMore && !s.loading) || refreshing) && (
        library.availability === "offline" ? <OfflineLibrary /> : filtered ? <p>No titles match these filters.</p> : <Empty library={library} />
      )}
      <div className={sort === "title" ? "withrail" : undefined} onFocus={(e) => {
        const idx = (e.target as HTMLElement).closest<HTMLElement>("[data-index]")?.dataset.index;
        const item = idx === undefined ? undefined : s.items[Number(idx) - s.start];
        if (item) saveView<GridView>(entryRef.current, "grid", { focusId: item.id });
      }}>
      <VirtualGrid
        items={s.items}
        start={s.start}
        total={s.total}
        hasMore={cur.hasMore && !cur.error}
        hasPrev={cur.prevCursor !== null && !cur.error}
        loading={cur.loading}
        loadMore={loadMore}
        loadPrev={loadPrev}
        anchor={s.anchor}
        shift={rebase.current?.items === s.items ? rebase.current.by : 0}
        renderCard={(item) => <Card item={item} href={`/items/${encodeURIComponent(item.id)}`} size="poster" />}
      />
      </div>
      {sort === "title" && (
        <nav className="azrail" aria-label="A–Z">
          {/* `from` is part of the query key, so a new letter loads that letter's page; the letter already chosen keeps the key, so reset to load it again */}
          {LETTERS.map((l) => (
            <button key={l} type="button" aria-current={query.from === l ? "true" : undefined} onClick={() => {
              if (query.from !== l) return setParams({ from: l });
              live.current.gen++;
              setState(fresh(key));
            }}>{l}</button>
          ))}
        </nav>
      )}
    </>
  );
}
