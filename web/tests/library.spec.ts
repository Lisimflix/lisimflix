import { expect, test, type Page } from "@playwright/test";
import { FakeAPI, PASSWORD } from "./fake-api";

const MOVIES = "/libraries/lib-synthetic-movies";

async function open(page: Page, path = MOVIES, setup?: (api: FakeAPI) => void) {
  const api = await FakeAPI.attach(page, undefined, { catalogue: true });
  setup?.(api);
  await page.goto(path);
  await page.getByLabel("Username").fill("viewer");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  return api;
}

const cards = (page: Page) => page.locator("a.card");
const itemRequests = (api: FakeAPI) => api.of("GET", "/api/v1/items");
const letter = (page: Page, l: string) => page.getByRole("navigation", { name: "A–Z" }).getByRole("button", { name: l, exact: true });
const cell = (page: Page, i: number) => page.locator(`.vgrid [data-index="${i}"]`);
// Viewport y of a cell's top edge; Infinity while it isn't rendered.
const cellTop = (page: Page, i: number) => page.evaluate((i) => document.querySelector(`.vgrid [data-index="${i}"]`)?.getBoundingClientRect().top ?? Infinity, i);
const M = Math.floor((5000 * 13) / 27); // where the fake starts M in a 5000-title library
// Waits until no generated items request is in flight and none starts over two frames, so a test can assert what didn't happen.
async function quiet(page: Page, api: FakeAPI) {
  await expect(async () => {
    const n = itemRequests(api).length;
    expect(api.inFlight).toBe(0);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(api.inFlight).toBe(0);
    expect(itemRequests(api).length).toBe(n);
  }).toPass();
}
const lastQuery = (api: FakeAPI) => new URLSearchParams(api.calls.filter((c) => c.path === "/api/v1/items").at(-1)!.query);

test.describe("library page", () => {
  test("showsTotalAndCards", async ({ page }) => {
    await open(page);
    await expect(page.getByText("412 titles")).toBeVisible();
    await expect(page.getByRole("link", { name: /^Synthetic Test Movie/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /^Synthetic Unmatched Movie/ })).toBeVisible();
  });

  test("noPlaceholdersOnceListEnds", async ({ page }) => {
    // The fixture says 412 but its listing ends after 2 items (items dropped out during a scan).
    const api = await open(page);
    await expect.poll(() => itemRequests(api).length).toBe(2);
    await expect(cards(page)).toHaveCount(2);
    await expect(page.locator(".card.ph")).toHaveCount(0);
  });

  test("unmatchedCardHasBadgeNoFilename", async ({ page }) => {
    await open(page);
    const unmatched = page.getByRole("link", { name: /^Synthetic Unmatched Movie/ });
    await expect(unmatched.getByText("Unmatched", { exact: true })).toBeVisible();
    await expect(unmatched).toHaveAccessibleName(/unmatched/);
    await expect(unmatched).not.toContainText(".mkv");
    // matched: null shows no badge
    await expect(page.getByRole("link", { name: /^Synthetic Test Movie/ }).getByText("Unmatched", { exact: true })).toHaveCount(0);
  });

  test("offlineCardBadgeAndPartialBanner", async ({ page }) => {
    await open(page);
    await expect(page.getByRole("status")).toHaveText("Some titles are offline");
    await expect(page.getByRole("link", { name: /^Synthetic Unmatched Movie/ }).getByText("File offline")).toBeVisible();
    await expect(page.getByText("File offline")).toHaveCount(1);
  });

  test("cardShowsProgressAndMinutesLeft", async ({ page }) => {
    await open(page);
    const card = page.getByRole("link", { name: /^Synthetic Test Movie/ });
    await expect(card).toHaveAccessibleName("Synthetic Test Movie, 2026, 60 min left");
    await expect(card.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "34");
  });

  test("azRailStartsWithHash", async ({ page }) => {
    const api = await open(page);
    const rail = page.getByRole("navigation", { name: "A–Z" });
    await expect(rail.getByRole("button").first()).toHaveText("#");
    const labels = await rail.getByRole("button").allTextContents();
    expect(labels).toEqual(["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")]);
    await rail.getByRole("button", { name: "#" }).click();
    await expect(page).toHaveURL(/from=%23/);
    await expect.poll(() => api.calls.some((c) => c.path === "/api/v1/items" && c.query?.includes("from=%23"))).toBe(true);
  });

  test("totalKeptAcrossPages", async ({ page }) => {
    const api = await open(page);
    await expect(page.getByText("412 titles")).toBeVisible();
    // The fixture says there is a next page; the grid loads it (total: null) and the header stays.
    await expect.poll(() => itemRequests(api).length).toBeGreaterThanOrEqual(2);
    await expect(page.getByText("412 titles")).toBeVisible();
  });

  test("virtualGridBoundsDom", async ({ page }) => {
    await open(page, MOVIES, (api) => api.generate(5000));
    await expect(page.getByText("5000 titles")).toBeVisible();
    let max = 0;
    // every rendered cell: real cards and placeholders
    const sample = async () => { max = Math.max(max, await page.locator(".vgrid .cell").count()); };
    await expect(cards(page).first()).toBeVisible();
    await expect(async () => {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await sample();
      await expect(page.getByRole("link", { name: /^Generated 5000/ })).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 60_000 });
    await sample();
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThanOrEqual(200);
  });

  test("noOverlappingPageLoads", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => a.generate(2000, "lib-synthetic-movies", 40));
    await expect(cards(page).first()).toBeVisible();
    for (let i = 0; i < 20; i++) {
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(30);
    }
    expect(itemRequests(api).length).toBeGreaterThan(2);
    expect(api.maxInFlight).toBe(1);
  });

  test("sortAndFilterGoToServer", async ({ page }) => {
    const api = await open(page);
    await expect(cards(page).first()).toBeVisible();
    await page.getByRole("combobox", { name: "Sort" }).selectOption({ label: "Recently added" });
    await page.getByRole("button", { name: /^Genre/ }).click();
    await page.getByRole("option", { name: "Animation" }).click();
    await expect.poll(() => lastQuery(api).toString()).toContain("genre=Animation");
    const q = lastQuery(api);
    expect(q.get("sort")).toBe("added");
    expect(q.get("libraryId")).toBe("lib-synthetic-movies");
    await expect(page).toHaveURL(/sort=added/);
    await expect(page).toHaveURL(/genre=Animation/);
    await page.reload();
    await expect(page.getByRole("combobox", { name: "Sort" })).toHaveValue("added");
    await expect(page.getByRole("button", { name: "Genre: Animation" })).toBeVisible();
    await expect.poll(() => lastQuery(api).get("genre")).toBe("Animation");
  });

  test("filterMenusComeFromFacets", async ({ page }) => {
    await open(page);
    await page.getByRole("button", { name: /^Genre/ }).click();
    await expect(page.getByRole("listbox").getByRole("option")).toHaveText(["Animation", "Drama"]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Genre/ })).toBeFocused();
    await page.getByRole("button", { name: /^Resolution/ }).click();
    await expect(page.getByRole("listbox").getByRole("option")).toHaveText(["1080p", "4K"]);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^Audio language/ }).click();
    await expect(page.getByRole("listbox").getByRole("option")).toHaveText(["English", "Japanese"]);
  });

  test("azJumpScrollsWithinFullList", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => a.generate(5000));
    await expect(page.getByText("5000 titles")).toBeVisible();
    await expect(cards(page).first()).toBeVisible();
    const before = itemRequests(api).length;
    await letter(page, "M").click();
    await expect(cell(page, M).getByRole("link", { name: /^Generated 2408/ })).toBeVisible();
    await expect.poll(() => cellTop(page, M)).toBeLessThan(2); // M's row is at the top of the viewport
    expect(await cellTop(page, M)).toBeGreaterThan(-2);
    await expect(page.getByText("5000 titles")).toBeVisible();
    const since = () => itemRequests(api).slice(before).map((c) => new URLSearchParams(c.query));
    const firstPages = (l: string) => since().filter((q) => q.get("from") === l && !q.has("cursor"));
    expect(firstPages("M")).toHaveLength(1);
    await quiet(page, api);
    expect(since().filter((q) => q.get("cursor")?.startsWith("c")).length).toBeLessThanOrEqual(1); // no paging forward to the end
    await page.evaluate(() => scrollBy(0, -innerHeight));
    await expect.poll(() => since().some((q) => q.get("cursor")?.startsWith("b"))).toBe(true);
    await expect(cell(page, M - 1).getByRole("link", { name: /^Generated 2407/ })).toBeVisible();
    const forward = since().filter((q) => q.get("cursor")?.startsWith("c")).length;
    await expect(async () => {
      await page.evaluate(() => scrollBy(0, innerHeight));
      expect(since().filter((q) => q.get("cursor")?.startsWith("c")).length).toBeGreaterThan(forward);
    }).toPass({ timeout: 10_000 });
    await expect(page.getByText("5000 titles")).toBeVisible();
    await expect(page.getByRole("button", { name: "Back to top" })).toHaveCount(0);
  });

  test("azSameLetterTapReturnsToLetter", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => a.generate(5000));
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "M").click();
    await expect(cell(page, M).getByRole("link", { name: /^Generated 2408/ })).toBeInViewport();
    await page.evaluate(() => scrollBy(0, -2 * innerHeight)); // into L
    await expect(cell(page, M).getByRole("link")).not.toBeInViewport();
    const fromM = () => itemRequests(api).filter((c) => c.query.includes("from=M") && !c.query.includes("cursor=")).length;
    const n = fromM();
    await letter(page, "M").click();
    await expect.poll(fromM).toBe(n + 1);
    await expect.poll(() => cellTop(page, M)).toBeLessThan(2);
    expect(await cellTop(page, M)).toBeGreaterThan(-2);
  });

  test("azJumpPastTheEnd", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => {
      a.generate(5000);
      a.overrides.push(async (route, call) => {
        const q = new URLSearchParams(call.query);
        if (call.path !== "/api/v1/items" || q.get("from") !== "Z" || q.has("cursor")) return false; // the first page only
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: [], nextCursor: null, prevCursor: FakeAPI.cursor("b", 5000, q), total: 5000, offset: 5000 }) });
        return true;
      });
    });
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "Z").click();
    await expect(page.getByRole("link", { name: /^Generated 5000/ })).toBeVisible();
    expect(itemRequests(api).some((c) => new URLSearchParams(c.query).get("cursor")?.startsWith("b5000."))).toBe(true);
    await expect(page.getByText("No titles match these filters.")).toHaveCount(0);
    await expect(page.getByText("No movies yet")).toHaveCount(0);
    await expect(page.getByText("5000 titles")).toBeVisible();
  });

  test("azJumpRestoresAfterBack", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => a.generate(5000));
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "M").click();
    await expect(cell(page, M).getByRole("link")).toBeInViewport();
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => scrollBy(0, innerHeight));
      await page.waitForTimeout(100);
    }
    await expect(page.locator(".vgrid .card.ph").filter({ visible: true })).toHaveCount(0, { timeout: 10_000 }); // loads settled
    const target = cards(page).filter({ visible: true }).nth(2);
    const href = (await target.getAttribute("href"))!;
    const y = await page.evaluate(() => scrollY);
    const fromCount = () => itemRequests(api).filter((c) => c.query.includes("from=") && !c.query.includes("cursor=")).length;
    const n = fromCount();
    await target.click();
    await expect(page).toHaveURL(/\/items\//);
    await page.goBack();
    await expect(page.getByText("5000 titles")).toBeVisible();
    await expect.poll(() => page.evaluate(() => scrollY)).toBeCloseTo(y, -1);
    await expect(page.locator(`a.card[href="${href}"]`)).toBeFocused();
    expect(fromCount()).toBe(n);
  });

  test("azJumpSurvivesScanPoll", async ({ page }) => {
    await page.clock.install();
    const scanning = (seen: number) => ({ items: [{ id: "lib-synthetic-movies", name: "Movies", type: "movies", scan: { state: "scanning", filesSeen: seen, filesTotal: null }, availability: "available" }], nextCursor: null });
    const api = await open(page, MOVIES, (a) => {
      a.generate(5000);
      a.set("/api/v1/libraries", scanning(100));
    });
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "M").click();
    await expect(cell(page, M).getByRole("link", { name: /^Generated 2408/ })).toBeInViewport();
    api.addFirst(100); // the scan finds 100 titles above the window
    api.set("/api/v1/libraries", scanning(200));
    await page.clock.runFor(5100);
    await expect(page.getByText("5100 titles")).toBeVisible();
    await expect(cell(page, M).getByRole("link", { name: /^Generated 2408/ })).toBeVisible(); // window and start unchanged
    const held = page.getByRole("link", { name: /^Generated 2408/ });
    await held.focus(); // keeps focus through the rebases (its index moves by 100)
    await expect(async () => {
      await page.evaluate(() => scrollTo(0, 0));
      await expect(cell(page, 0).getByRole("link", { name: /^Added 0001/ })).toBeInViewport({ timeout: 500 });
    }).toPass({ timeout: 60_000 });
    await expect(page.locator('.vgrid [data-index^="-"]')).toHaveCount(0);
    await expect(page.locator(".vgrid .card.ph")).toHaveCount(0);
    await expect(held).toBeFocused();
    await expect(held.locator("xpath=..")).toHaveAttribute("data-index", String(M + 100));
  });

  test("azRebaseWhenTitlesRetiredAboveWindow", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => a.generate(5000));
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "A").click();
    const A = Math.floor(5000 / 27); // 185
    await expect(cell(page, A).getByRole("link", { name: /^Generated 0186/ })).toBeInViewport();
    api.removeFirst(100); // a scan retires the first 100 titles: the list now starts at Generated 0101
    await expect(async () => {
      await page.evaluate(() => scrollTo(0, 0));
      await expect(cell(page, 0).getByRole("link", { name: /^Generated 0101/ })).toBeInViewport({ timeout: 500 });
    }).toPass({ timeout: 20_000 });
    expect(itemRequests(api).some((c) => c.query.includes("cursor=b135."))).toBe(true); // the page that ended with prevCursor null
    await expect(page.locator(".vgrid .card.ph")).toHaveCount(0);
  });

  test("azPollAfterScrollingToTopKeepsAll", async ({ page }) => {
    await page.clock.install();
    const scanning = (seen: number) => ({ items: [{ id: "lib-synthetic-movies", name: "Movies", type: "movies", scan: { state: "scanning", filesSeen: seen, filesTotal: null }, availability: "available" }], nextCursor: null });
    const api = await open(page, MOVIES, (a) => {
      a.generate(300);
      a.set("/api/v1/libraries", scanning(100));
    });
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "M").click();
    await expect(page.getByRole("link", { name: /^Generated 0145/ })).toBeInViewport();
    await expect(async () => {
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      await expect(page.getByRole("link", { name: /^Generated 0300/ })).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 20_000 });
    await expect(async () => {
      await page.evaluate(() => scrollTo(0, 0));
      await expect(cell(page, 0).getByRole("link", { name: /^Generated 0001/ })).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 20_000 });
    api.addFirst(1); // the scan finds a title at the top of the list
    api.set("/api/v1/libraries", scanning(200));
    await page.clock.runFor(5100);
    await expect(page.getByText("301 titles")).toBeVisible();
    await expect(cell(page, 0).getByRole("link", { name: /^Added 0001/ })).toBeVisible(); // the top of the list, not M's page
    await expect(cell(page, 1).getByRole("link", { name: /^Generated 0001/ })).toBeVisible();
    await expect(page.locator(".vgrid .card.ph")).toHaveCount(0);
    // The polled page's cursor (fetched without `from`) carries on with the letter's query: the rest of the list loads.
    await expect(async () => {
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      await page.clock.runFor(100);
      await expect(page.getByRole("link", { name: /^Generated 0300/ })).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
    expect(itemRequests(api).some((c) => c.query.includes("from=M") && c.query.includes("cursor=c"))).toBe(true);
  });

  test("azScrollUpLoadsOnePageAtATime", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => a.generate(5000, "lib-synthetic-movies", 300));
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "M").click();
    await expect(cell(page, M).getByRole("link")).toBeInViewport();
    for (let i = 0; i < 10; i++) {
      await page.evaluate(() => scrollTo(0, 0));
      await page.waitForTimeout(50);
    }
    await expect.poll(() => itemRequests(api).filter((c) => c.query.includes("cursor=b")).length).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(400);
    expect(api.maxInFlight).toBe(1);
    // each upward request uses the cursor the one before it returned
    const ups = itemRequests(api).map((c) => new URLSearchParams(c.query).get("cursor")).filter((c) => c?.startsWith("b")).map((c) => parseInt(c!.slice(1)));
    ups.forEach((n, i) => i > 0 && expect(n).toBe(Math.max(0, ups[i - 1] - 50)));
    const hrefs = await cards(page).evaluateAll((as) => as.map((a) => a.getAttribute("href")));
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  test("azLateReplyForOldLetterIsDropped", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => {
      a.generate(5000);
      a.delayWhen("from", "C", 1000);
    });
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "C").click();
    await letter(page, "M").click();
    await expect(cell(page, M).getByRole("link", { name: /^Generated 2408/ })).toBeInViewport();
    await quiet(page, api); // C's reply has arrived and been handled
    await expect(cell(page, M).getByRole("link", { name: /^Generated 2408/ })).toBeInViewport();
    await expect(cards(page).filter({ hasText: "Generated 0556" })).toHaveCount(0); // C's first title (index 555) never shows
  });

  test("azJumpKeepsCardOnResize", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await open(page, MOVIES, (a) => a.generate(5000));
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "M").click();
    const jumped = cell(page, M).getByRole("link", { name: /^Generated 2408/ });
    await expect(jumped).toBeInViewport();
    await page.setViewportSize({ width: 700, height: 720 });
    await expect(jumped).toBeInViewport();
  });

  test("azArrowKeysSkipPlaceholders", async ({ page }) => {
    const api = await open(page, MOVIES, (a) => a.generate(5000, "lib-synthetic-movies", 200));
    await expect(cards(page).first()).toBeVisible();
    await letter(page, "M").click();
    const jumped = cell(page, M).getByRole("link");
    await expect(jumped).toBeInViewport();
    const ups = () => itemRequests(api).filter((c) => c.query.includes("cursor=b")).length;
    await quiet(page, api); // the prefetch above the jump, if any, has settled
    const n = ups();
    await jumped.focus(); // already in view: focusing it doesn't scroll
    // Every press lands on a loaded card (a placeholder has nothing to focus, so focus would fall to body).
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press("ArrowUp");
      expect(await page.evaluate(() => document.activeElement?.matches(".vgrid .cell > a.card") ?? false)).toBe(true);
    }
    await expect.poll(ups).toBeGreaterThan(n); // the presses walked up into the next page above
    await expect(page.locator("a.card:focus")).toBeInViewport();
  });

  test("unwatchedChipHidesOnItemsInvalidRequest", async ({ page }) => {
    const api = await open(page, `${MOVIES}?watched=false`, (a) => {
      a.overrides.push(async (route, call) => {
        if (call.path !== "/api/v1/items" || !call.query?.includes("watched=false")) return false;
        await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ code: "invalid_request", message: "watched is not available yet", requestId: "req-fixture" }) });
        return true;
      });
    });
    await expect(page.getByRole("button", { name: "Genre", exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Unwatched" })).toHaveCount(0);
    expect(api.calls.some((c) => c.path === "/api/v1/items" && c.query?.includes("watched=false"))).toBe(true);
    await expect(cards(page).first()).toBeVisible(); // retried without the filter
  });

  test("azHiddenWhenNotTitleSort", async ({ page }) => {
    await open(page, `${MOVIES}?sort=added`);
    await expect(cards(page).first()).toBeVisible();
    await expect(page.getByRole("navigation", { name: "A–Z" })).toHaveCount(0);
  });

  test("keyboardMovesBetweenCards", async ({ page }) => {
    await open(page);
    await expect(cards(page).first()).toBeVisible();
    await cards(page).first().focus();
    await page.keyboard.press("ArrowRight");
    await expect(cards(page).nth(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/items\/mov-synthetic-0002$/);
  });

  test("arrowDownKeepsFocusOnARenderedCardInBigLibrary", async ({ page }) => {
    await open(page, MOVIES, (api) => api.generate(5000));
    await expect(cards(page).first()).toBeVisible();
    await cards(page).first().focus();
    for (let i = 0; i < 60; i++) await page.keyboard.press("ArrowDown");
    const focused = page.locator("a.card:focus");
    await expect(focused).toBeInViewport();
    expect(await cards(page).count()).toBeLessThanOrEqual(200);
  });

  test("firstPageVisibleUnder1sOnFixture", async ({ page }) => {
    await open(page, "/");
    await expect(page.getByRole("navigation").getByRole("link", { name: "Movies" })).toBeVisible();
    // Timed inside the page, from the click to the first card, so test-runner overhead on a busy machine doesn't count (#145).
    const ms = await page.evaluate(() => new Promise<number>((resolve) => {
      const link = [...document.querySelectorAll<HTMLAnchorElement>("nav a")].find((a) => a.textContent === "Movies")!;
      const t0 = performance.now();
      const seen = new MutationObserver(() => {
        if (document.querySelector("a.card")) { seen.disconnect(); resolve(performance.now() - t0); }
      });
      seen.observe(document.body, { childList: true, subtree: true });
      link.click();
    }));
    expect(ms).toBeLessThan(1000);
  });
});
