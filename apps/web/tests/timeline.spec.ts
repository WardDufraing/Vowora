import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

for (const width of [360, 1280]) {
  test(`timeline at ${width}px supports keyboard filters and localized dates`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/app-shell?destination=timeline&timeline=true&locale=nl");
    const timeline = page.getByRole("main");
    await expect(
      timeline.getByRole("heading", { name: "Tijdlijn" }),
    ).toBeVisible();
    const filters = timeline.locator("summary").filter({ hasText: "Filters" });
    await filters.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    const search = timeline.getByRole("searchbox", { name: "Zoek op titel" });
    await expect(search).toBeFocused();
    await search.fill("milestone");
    await expect(
      timeline.getByText("Synthetic milestone", { exact: true }),
    ).toBeVisible();
    await expect(
      timeline.getByText("Synthetic planning task", { exact: true }),
    ).toHaveCount(0);
    await expect(timeline.locator("time")).toHaveText("12 juni 2027");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  });
}
