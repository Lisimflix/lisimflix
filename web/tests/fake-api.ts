import { readFileSync } from "node:fs";
import type { Page, Route } from "@playwright/test";

// Test-only stand-in for the M1 server. Bodies come from the shared CTR-1 fixtures.
const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../testdata/contracts/m1/${name}`, import.meta.url), "utf8"));

const catalogue = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../testdata/contracts/catalogue/${name}`, import.meta.url), "utf8"));

export const PASSWORD = "fixture-only-password";
const LETTERS = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];

// Item n (1-based) of the generated big library: "Generated 0300" is card #300.
export function generatedItem(n: number) {
  const base = catalogue("items-movies.json").items[0];
  const id = `gen-${String(n).padStart(4, "0")}`;
  return { ...base, id, title: `Generated ${String(n).padStart(4, "0")}`, sortTitle: `Generated ${String(n).padStart(4, "0")}`, primaryImageUrl: null, userState: null, available: true, matched: null };
}

// Season 1 of the fixture show, derived from its first episode (the catalogue fixtures have no season item).
export function season() {
  const ep = catalogue("items-episodes.json").items[0];
  return { ...ep, id: "sea-synthetic-0001", kind: "season", parentId: "shw-synthetic-0001", title: "Season 1", sortTitle: "Season 1", index: 1, childCount: 2, durationMs: null, seasonIndex: null, available: null, userState: null };
}

// 1x1 transparent PNG for artwork requests.
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

export interface Call {
  method: string;
  path: string;
  query: string;
  csrf: string | undefined;
  key: string | undefined;
  body: unknown;
}

type Override = (route: Route, call: Call) => Promise<boolean> | boolean;

export class FakeAPI {
  calls: Call[] = [];
  signedIn = false;
  overrides: Override[] = [];
  private sessionCount = 0;
  // The anonymous CSRF token rotates on every session fetch, as a fresh cookie would; stale tokens get 403.
  private anonToken = "";
  private anonSeq = 0;
  // items requests answered and not yet delivered (the test for overlapping page loads).
  inFlight = 0;
  maxInFlight = 0;
  // generate(): a big library of generated items, 50 per page, total on the first page only.
  // Positions are -head…total-1: addFirst() puts titles at negative positions, so cursors (positions) stay put like the server's keyset ones.
  private generated: { libraryId: string; total: number; delayMs: number; head: number } | null = null;
  private delays: { param: string; value: string; ms: number }[] = [];

  // Replaced bodies (or bare statuses) by pathname; see set().
  private fixed = new Map<string, unknown>();

  // catalogue: serve the CTR-2 catalogue; off, those routes are unregistered (404), as before LIB-2c.
  constructor(private readonly clip?: Buffer, private readonly catalogueOn = false) {}

  static async attach(page: Page, clip?: Buffer, opts: { catalogue?: boolean } = {}): Promise<FakeAPI> {
    const api = new FakeAPI(clip, opts.catalogue ?? false);
    await page.route("**/api/v1/**", (route) => api.handle(route));
    return api;
  }

  // A number answers that status with an error body; anything else is a 200 body.
  set(path: string, body: unknown) {
    this.fixed.set(path, body);
  }

  generate(total: number, libraryId = "lib-synthetic-movies", delayMs = 0) {
    this.generated = { libraryId, total, delayMs, head: 0 };
  }

  // Adds n titles before every generated one (a scan finding titles above the loaded window).
  addFirst(n: number) {
    this.generated!.head += n;
  }

  // Retires the first n titles (head goes negative: positions start at n).
  removeFirst(n: number) {
    this.generated!.head -= n;
  }

  // Holds generated items responses whose request has param=value, on top of delayMs.
  delayWhen(param: string, value: string, ms: number) {
    this.delays.push({ param, value, ms });
  }

  // A generated-listing cursor: kind (c down, b up), position, and the query it belongs to. Like the server's, it is bound to
  // the query minus from, cursor and limit, so a cursor sent with another filter or sort is a 400 (#188).
  static cursor(kind: "b" | "c", n: number, q: URLSearchParams): string {
    const canon = [...q].filter(([k]) => !["from", "cursor", "limit"].includes(k)).map(([k, v]) => `${k}=${v}`).sort().join("&");
    let h = 0;
    for (const ch of canon) h = (h * 31 + ch.charCodeAt(0)) | 0;
    return `${kind}${n}.${(h >>> 0).toString(36)}`;
  }

  of(method: string, suffix: string): Call[] {
    return this.calls.filter((c) => c.method === method && c.path.endsWith(suffix));
  }

  private async handle(route: Route) {
    const req = route.request();
    const url = new URL(req.url());
    const call: Call = {
      method: req.method(),
      path: url.pathname,
      query: url.search,
      csrf: req.headers()["x-csrf-token"],
      key: req.headers()["idempotency-key"],
      body: req.postData() ? JSON.parse(req.postData()!) : undefined,
    };
    this.calls.push(call);
    for (const override of this.overrides) if (await override(route, call)) return;

    const json = (status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    const auth = fixture("authenticated.json");
    const anon = fixture("anonymous.json");
    const error = (status: number, code: string) => json(status, { code, message: `fixture ${code}`, requestId: "req-fixture" });

    const isCatalogue = /^\/api\/v1\/(libraries|items|continue-watching|next-up)(\/|$)/.test(call.path);
    if (isCatalogue && !this.catalogueOn) return error(404, "not_found");

    if (call.method !== "GET" && call.method !== "HEAD") {
      const expected = this.signedIn ? auth.csrfToken : this.anonToken || anon.csrfToken;
      if (call.csrf !== expected) return error(403, "csrf_failed");
    }
    if (call.path === "/api/v1/auth/session") {
      if (this.signedIn) return json(200, auth);
      this.anonToken = this.anonSeq++ === 0 ? anon.csrfToken : `${anon.csrfToken}-${this.anonSeq}`;
      return json(200, { ...anon, csrfToken: this.anonToken });
    }
    if (call.path === "/api/v1/auth/login") {
      const { username, password } = call.body as { username: string; password: string };
      if (username !== auth.viewer.username || password !== PASSWORD) return error(401, "unauthenticated");
      this.signedIn = true;
      return json(200, auth);
    }
    if (!this.signedIn) return error(401, "unauthenticated");
    if (call.path === "/api/v1/auth/logout") {
      this.signedIn = false;
      return route.fulfill({ status: 204 });
    }
    if (isCatalogue) {
      if (this.fixed.has(call.path)) {
        const body = this.fixed.get(call.path);
        return typeof body === "number" ? error(body, body === 404 ? "not_found" : body === 400 ? "invalid_request" : "internal_error") : json(200, body);
      }
      const url = new URL(req.url());
      if (call.path === "/api/v1/libraries") return json(200, catalogue("libraries.json"));
      if (call.path === "/api/v1/continue-watching") return json(200, catalogue("continue-watching.json"));
      if (call.path === "/api/v1/next-up") return json(200, catalogue("next-up.json"));
      if (call.path.endsWith("/facets")) return json(200, catalogue("facets.json"));
      if (call.path.endsWith("/images/primary")) return route.fulfill({ status: 200, contentType: "image/png", body: PIXEL });
      if (call.path === "/api/v1/items") {
        const q = url.searchParams;
        const g = this.generated;
        if (g && q.get("libraryId") === g.libraryId) {
          this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight);
          try {
            const extra = this.delays.filter((d) => q.get(d.param) === d.value).reduce((a, d) => a + d.ms, 0);
            await new Promise((r) => setTimeout(r, g.delayMs + extra));
            // A letter starts at position total*idx/27 of the "#A…Z" rail; sort titles follow, so the list stays alphabetical.
            const letterAt = (k: number) => (k === 0 ? -g.head : Math.floor((g.total * k) / 27));
            const item = (p: number) => {
              if (p < 0) return { ...generatedItem(1), id: `new-${String(p + g.head + 1).padStart(4, "0")}`, title: `Added ${String(p + g.head + 1).padStart(4, "0")}`, sortTitle: `0 added ${String(p + g.head + 1).padStart(4, "0")}` };
              let k = 26;
              while (k > 0 && letterAt(k) > p) k--;
              return { ...generatedItem(p + 1), sortTitle: `${k ? LETTERS[k].toLowerCase() : "0"} generated ${String(p + 1).padStart(4, "0")}` };
            };
            const range = (lo: number, hi: number) => Array.from({ length: Math.max(hi - lo, 0) }, (_, i) => item(lo + i));
            const cursor = q.get("cursor");
            const at = (kind: "b" | "c", n: number) => FakeAPI.cursor(kind, n, q);
            if (cursor && cursor !== at(cursor[0] as "b" | "c", parseInt(cursor.slice(1)))) return await error(400, "invalid_request");
            if (cursor?.startsWith("b")) {
              const n = parseInt(cursor.slice(1));
              const lo = Math.max(-g.head, n - 50);
              return await json(200, { items: range(lo, n), nextCursor: at("c", n), prevCursor: lo > -g.head ? at("b", lo) : null, total: null, offset: null });
            }
            const from = q.get("from");
            const start = cursor ? parseInt(cursor.slice(1)) : from ? Math.min(letterAt(LETTERS.indexOf(from)), g.total) : -g.head;
            const end = Math.min(start + 50, g.total);
            return await json(200, {
              items: range(start, end),
              nextCursor: end < g.total ? at("c", end) : null,
              prevCursor: start > -g.head ? at("b", start) : null,
              total: cursor ? null : g.total + g.head,
              offset: from && !cursor ? start + g.head : null,
            });
          } finally {
            this.inFlight--;
          }
        }
        if (q.get("parentId") === "shw-synthetic-0001") return json(200, { items: [season()], nextCursor: null, prevCursor: null, total: null, offset: null });
        if (q.has("parentId")) return json(200, catalogue("items-episodes.json"));
        // Later pages of the fixture listing are empty, with total null as the contract says.
        if (q.has("cursor")) return json(200, { items: [], nextCursor: null, prevCursor: null, total: null, offset: null });
        return json(200, catalogue("items-movies.json"));
      }
      if (call.method === "PUT" && call.path.endsWith("/watched")) {
        const b = call.body as { watched: boolean; expectedRevision: number };
        const at = "2026-10-29T00:00:00Z";
        return json(200, { itemId: "x", revision: b.expectedRevision + 1, resume: null, watched: b.watched ? { value: true, origin: "manual", at } : null, playCount: 0, lastPlayedAt: null, hiddenFromContinueWatching: false });
      }
      const id = call.path.slice("/api/v1/items/".length);
      if (id === "sea-synthetic-0001") return json(200, { item: season(), originalTitle: null, overview: null, genres: [], communityRating: null, directors: [], studios: [], externalIds: [], versions: [] });
      for (const f of ["item-movie", "item-show", "item-episode-shared-file"]) {
        const detail = catalogue(`${f}.json`);
        if (detail.item.id === id) return json(200, detail);
      }
      return error(404, "not_found");
    }
    if (call.path === "/api/v1/movies") return json(200, fixture("movies.json"));
    if (call.path === "/api/v1/playback/sessions") {
      const b = call.body as { itemId?: unknown; versionId?: unknown } | undefined;
      const keys = b && typeof b === "object" ? Object.keys(b).sort().join() : "";
      if (keys !== "itemId,versionId" || typeof b!.itemId !== "string" || typeof b!.versionId !== "string") return error(400, "invalid_request");
      const id = `play-fixture-${++this.sessionCount}`;
      return json(201, { ...fixture("playback.json"), id, itemId: b!.itemId, versionId: b!.versionId, contentUrl: `/api/v1/playback/sessions/${id}/content?grant=g-${id}` });
    }
    if (call.path.endsWith("/heartbeat")) return route.fulfill({ status: 204 });
    if (call.path.endsWith("/progress")) {
      return json(200, { accepted: true, reason: null, state: { itemId: "x", revision: 1, resume: null, watched: null, playCount: 0, lastPlayedAt: null, hiddenFromContinueWatching: false } });
    }
    if (call.path.endsWith("/content")) {
      if (!this.clip) return error(503, "source_unavailable");
      // Byte ranges as the real server sends them; browsers need them to seek.
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers()["range"] ?? "");
      if (!range) return route.fulfill({ status: 200, contentType: "video/mp4", headers: { "Accept-Ranges": "bytes" }, body: this.clip });
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), this.clip.length - 1) : this.clip.length - 1;
      return route.fulfill({
        status: 206,
        contentType: "video/mp4",
        headers: { "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${this.clip.length}` },
        body: this.clip.subarray(start, end + 1),
      });
    }
    if (call.method === "DELETE") return route.fulfill({ status: 204 });
    return error(404, "not_found");
  }
}
