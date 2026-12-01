import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";

export interface VirtualGridProps<T extends { id: string }> {
  items: T[];
  start?: number; // global index of items[0]: the loaded window may begin anywhere in the list
  total: number | null;
  hasMore: boolean;
  hasPrev?: boolean;
  loading: boolean;
  loadMore: () => void;
  loadPrev?: () => void;
  anchor?: number | null; // a global index to scroll to the top of the viewport, once per change
  shift?: number; // slots the window moved on a rebase; the scroll is corrected once
  renderCard: (item: T, index: number) => ReactNode;
  cardWidth?: number;
  gap?: number;
  cardAspect?: number;
  captionHeight?: number;
  overscanRows?: number;
}

interface Metrics { width: number; top: number; scrollY: number; vh: number }

// Window-scroll virtual grid: only the rows near the viewport are in the DOM, inside a spacer sized from `total`.
export function VirtualGrid<T extends { id: string }>({
  items, start = 0, total, hasMore, hasPrev = false, loading, loadMore, loadPrev, anchor = null, shift = 0, renderCard,
  cardWidth = 180, gap = 16, cardAspect = 1.5, captionHeight = 52, overscanRows = 2,
}: VirtualGridProps<T>) {
  const ref = useRef<HTMLDivElement>(null);
  const pending = useRef<number | null>(null);
  const active = useRef(0); // roving tabindex: the one card in the tab order
  const focused = useRef<number | null>(null); // index of the card holding focus; its row stays rendered outside the window
  const [m, setM] = useState<Metrics>({ width: 0, top: 0, scrollY: 0, vh: 0 });
  const anchored = useRef<number | null>(null);
  const shifted = useRef<T[] | null>(null);
  // Last render's window, and the card index at the viewport top (null while the viewport is above the grid).
  const prev = useRef<{ start: number; items: T[]; width: number; topIndex: number | null }>({ start, items, width: 0, topIndex: null });

  const measure = () => {
    const el = ref.current;
    if (!el) return;
    const next = { width: el.clientWidth, top: el.getBoundingClientRect().top + window.scrollY, scrollY: window.scrollY, vh: window.innerHeight };
    setM((p) => (p.width === next.width && p.top === next.top && p.scrollY === next.scrollY && p.vh === next.vh ? p : next));
  };
  useLayoutEffect(measure); // also catches layout shifts above the grid, e.g. a banner appearing
  useEffect(() => {
    window.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("scroll", measure);
      window.removeEventListener("resize", measure);
    };
  }, []);

  const cols = Math.max(1, Math.floor((m.width + gap) / (cardWidth + gap)));
  const cardW = (m.width - gap * (cols - 1)) / cols;
  const rowH = cardW * cardAspect + captionHeight + gap;
  // Once the last page is in, items is the whole list: a total that counted items since gone must not leave empty cells.
  const count = hasMore ? Math.max(total ?? 0, start + items.length) : start + items.length;
  const rows = Math.ceil(count / cols);
  const rel = m.scrollY - m.top;
  const clamp = (n: number) => Math.min(Math.max(n, 0), Math.max(rows - 1, 0));
  const first = m.width ? clamp(Math.floor(rel / rowH) - overscanRows) : 0;
  const last = m.width ? clamp(Math.floor((rel + m.vh) / rowH) + overscanRows) : 0;
  // A rebase moved the cards `shift` slots: so do the focused and tab-stop indexes, in this render, before the focused row
  // would stop rendering and drop focus. The ref makes it once per rebased window.
  if (shift && shifted.current !== items) {
    shifted.current = items;
    if (focused.current !== null) focused.current += shift;
    active.current = Math.max(active.current + shift, 0);
  }
  const loadedRows = Math.ceil((start + items.length) / cols);
  const startRow = Math.floor(start / cols);

  // Runs every render; loadMore and loadPrev themselves refuse while a load is pending.
  useEffect(() => {
    if (m.width && hasMore && !loading && last >= loadedRows - 3) loadMore();
    if (m.width && hasPrev && !loading && first <= startRow + 3) loadPrev?.();
  });

  // Scroll corrections, each once: a new anchor, a rebased window (its cards moved slots), a width change (keep the top card).
  useLayoutEffect(() => {
    const p = prev.current;
    const top = (ref.current?.getBoundingClientRect().top ?? 0) + window.scrollY; // m.top can predate this render's layout, e.g. a skeleton above
    if (anchor === null) anchored.current = null;
    if (m.width && anchor !== null && anchored.current !== anchor) {
      anchored.current = anchor;
      window.scrollTo(0, top + Math.floor(anchor / cols) * rowH);
    } else if (m.width && shift && items !== p.items) {
      window.scrollBy(0, (Math.floor((p.start + shift) / cols) - Math.floor(p.start / cols)) * rowH);
    } else if (m.width && p.width && m.width !== p.width && p.topIndex !== null) {
      window.scrollTo(0, top + Math.floor(p.topIndex / cols) * rowH);
    }
    const resized = p.width && m.width !== p.width;
    // The card to keep at the top on a resize: the jumped-to one while its row is at the top, else the top row's first.
    // m.scrollY is stale right after a resize correction, so the old one is kept until the next measure.
    const topRow = Math.round((m.scrollY - m.top) / rowH);
    const topIndex = m.scrollY <= m.top ? null : anchor !== null && Math.floor(anchor / cols) === topRow ? anchor : topRow * cols;
    prev.current = { start, items, width: m.width, topIndex: resized ? p.topIndex : topIndex };
  });

  // A focus target on a row that wasn't rendered yet: focus it once the scroll has rendered it.
  useEffect(() => {
    if (pending.current === null) return;
    const cell = ref.current?.querySelector<HTMLElement>(`[data-index="${pending.current}"]`);
    if (cell) {
      pending.current = null;
      cell.querySelector<HTMLElement>("a,button")?.focus();
    }
  });

  // One tab stop: the active card, or the first rendered one while the active card is outside the window.
  useLayoutEffect(() => {
    const links = Array.from(ref.current?.querySelectorAll<HTMLElement>(".cell:not(:has(.ph)) > a, .cell:not(:has(.ph)) > button") ?? []);
    const stop = links.find((a) => Number(a.closest<HTMLElement>("[data-index]")!.dataset.index) === active.current) ?? links[0];
    links.forEach((a) => { a.tabIndex = a === stop ? 0 : -1; });
  });

  function onFocus(e: FocusEvent<HTMLDivElement>) {
    const cell = (e.target as HTMLElement).closest<HTMLElement>("[data-index]");
    if (!cell) return;
    active.current = focused.current = Number(cell.dataset.index);
    ref.current?.querySelectorAll<HTMLElement>("[tabindex]").forEach((a) => { a.tabIndex = a === e.target ? 0 : -1; });
  }

  function onBlur() {
    focused.current = null;
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const from = (e.target as HTMLElement).closest<HTMLElement>("[data-index]");
    const delta = ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols } as Record<string, number>)[e.key];
    if (!from || delta === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const to = Math.min(Math.max(Number(from.dataset.index) + delta, start), start + items.length - 1); // loaded cards only
    pending.current = to;
    const cell = ref.current?.querySelector<HTMLElement>(`[data-index="${to}"]`);
    if (cell) {
      pending.current = null;
      cell.querySelector<HTMLElement>("a,button")?.focus();
    } else {
      window.scrollTo(0, m.top + Math.floor(to / cols) * rowH - 80);
    }
  }

  // The window's rows, plus the focused card's row when it has scrolled out, so focus never falls to body.
  const lo = first * cols;
  const end = Math.min((last + 1) * cols, count);
  const indices = Array.from({ length: Math.max(end - lo, 0) }, (_, k) => lo + k);
  if (focused.current !== null && focused.current < count && (focused.current < lo || focused.current >= end)) {
    const row = Math.floor(focused.current / cols) * cols;
    const extra = Array.from({ length: Math.min(cols, count - row) }, (_, k) => row + k);
    indices.splice(focused.current < lo ? 0 : indices.length, 0, ...extra);
  }
  const style = { "--caption": `${captionHeight}px`, "--aspect": `1 / ${cardAspect}` } as CSSProperties;
  return (
    <div ref={ref} className="vgrid" style={{ ...style, height: Math.max(rows * rowH - gap, 0) }} onKeyDown={onKeyDown} onFocus={onFocus} onBlur={onBlur}>
      {m.width > 0 && indices.map((i) => {
        const item = i >= start ? items[i - start] : undefined;
        // One flat, absolutely placed list, so a cell keeps its DOM node (and focus) as the window moves.
        return (
          <div key={item ? item.id : `ph-${i}`} data-index={i} className="cell" style={{ top: Math.floor(i / cols) * rowH, left: (i % cols) * (cardW + gap), width: cardW }}>
            {item ? renderCard(item, i) : <div className="card ph" aria-hidden="true"><span className="art" /><span className="cap" /></div>}
          </div>
        );
      })}
    </div>
  );
}
