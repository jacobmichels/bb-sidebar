import { expect } from "@playwright/test";
import { fixture, cli, link, menu, open, reset, shelf } from "./helpers.mjs";
import { seededTest as test } from "./seeds.mjs";

// The sidebar often runs against a server on another, slower machine. None of
// these moves may wait for it before the screen follows the click.
const HOLD_MS = 2000;

/** Holds the sidebar's calls to `method`, and tells when the first one was let go. */
async function hold(page, method, answer = (route) => route.continue()) {
  const held = { released: false };
  await page.route(`**/plugins/bb-sidebar/rpc/${method}`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
    held.released = true;
    await answer(route);
  });
  return held;
}

/** Records each time a thread's row changes between Active and Pinned from now on. */
const watchShelves = (page, id) =>
  page.evaluateHandle((id) => {
    const seen = [];
    const sample = () => {
      const row = [...document.querySelectorAll(`[data-sidebar-thread-id="${id}"]`)].find(
        (node) => !node.closest("[data-settle-overlay]"),
      );
      const name = row?.closest('[aria-label="Active"], [aria-label="Pinned"]')?.getAttribute("aria-label");
      if (name && seen.at(-1) !== name) seen.push(name);
      requestAnimationFrame(sample);
    };
    sample();
    return seen;
  }, id);

for (const [action, message] of [
  ["Settle", "Thread settled"],
  ["Park thread", "Thread parked"],
]) {
  test(`${action} leaves the open thread and offers Undo while its machine is still cleaning up`, async ({
    page,
    request,
  }) => {
    await reset(request);
    await open(page);
    const thread = fixture.threads[1];
    await link(page, thread.title).click();
    await expect(page).toHaveURL(new RegExp(thread.id));
    const cleanUp = await hold(page, "getReclaimResult", (route) =>
      route.fulfill({
        json: { ok: true, result: { reclaim: { closedTerminals: 0, keptTerminals: 2, stoppedRuntime: true } } },
      }),
    );
    await (await menu(page, thread.title)).getByRole("menuitem", { name: action, exact: true }).click();
    const toast = page.locator("[data-sonner-toast].bb-sidebar-toast").filter({ hasText: message });
    await expect(toast.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
    await expect(page).not.toHaveURL(new RegExp(thread.id));
    expect(cleanUp.released, "the screen moved on before the clean-up was done").toBe(false);
    // The reminder joins the toast that is already up instead of adding one.
    await expect(toast).toContainText("2 terminals left running");
    await expect(toast).toHaveCount(1);
    await toast.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(link(page, thread.title)).toBeVisible();
  });
}

test("Pin moves the row on click and it never jumps back", async ({ page, request }) => {
  await reset(request);
  const [older, thread] = fixture.threads;
  await cli(["thread", "pin", older.id]);
  await open(page);
  await expect(link(page, older.title, "Pinned")).toBeVisible();
  const pin = await hold(page, "pin");
  const seen = await watchShelves(page, thread.id);
  await (await menu(page, thread.title)).getByRole("menuitem", { name: "Pin", exact: true }).click();
  await expect(link(page, thread.title, "Pinned")).toBeVisible();
  expect(pin.released, "the row moved before the server answered").toBe(false);
  const order = () =>
    shelf(page, "Pinned")
      .locator("[data-sidebar-thread-id]")
      .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-sidebar-thread-id")));
  expect(await order()).toEqual([thread.id, older.id]);
  await expect.poll(async () => (await cli(["thread", "get", thread.id])).thread.pinnedAt).not.toBeNull();
  // Long enough for bb's own update to take over from the preview.
  await page.waitForTimeout(1000);
  expect(await order()).toEqual([thread.id, older.id]);
  expect(await seen.jsonValue()).toEqual(["Active", "Pinned"]);
});

test("choosing a parent nests the row on click, and None takes it out again", async ({ page, request, family }) => {
  await reset(request);
  const { parent } = family;
  const child = family.children[0];
  await open(page);
  const choose = async (row, name) => {
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Parent", exact: true }).press("ArrowRight");
    await page.getByRole("menuitemradio", { name, exact: true }).click();
  };
  const chip = shelf(page, "Active")
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: parent.title, exact: true }) })
    .getByRole("button", { name: /^1 child thread/ });
  const nesting = await hold(page, "setThreadParent");
  await choose(link(page, child.title), parent.title);
  await expect(chip).toBeVisible();
  await expect(link(page, child.title)).toHaveCount(0);
  expect(nesting.released, "the row nested before the server answered").toBe(false);
  await expect.poll(async () => (await cli(["thread", "get", child.id])).thread.parentThreadId).toBe(parent.id);

  await page.unroute("**/plugins/bb-sidebar/rpc/setThreadParent");
  await chip.click();
  const nested = shelf(page, "Active").getByRole("link", { name: new RegExp(`Open child thread: ${child.title}`) });
  await expect(nested).toBeVisible();
  const leaving = await hold(page, "setThreadParent");
  await choose(nested, "None");
  await expect(nested).toHaveCount(0);
  await expect(link(page, child.title)).toBeVisible();
  expect(leaving.released, "the row came out before the server answered").toBe(false);
  await expect.poll(async () => (await cli(["thread", "get", child.id])).thread.parentThreadId).toBeNull();
  await expect(link(page, child.title)).toBeVisible();
});
