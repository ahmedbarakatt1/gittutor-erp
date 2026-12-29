import { expect, test } from '@playwright/test';

test('GT-1601 keyboard navigation, tuition and guest access survive changes in language and viewport', async ({ page }) => {
  test.setTimeout(120_000);
  for (const direction of ['ltr', 'rtl']) {
    if (direction === 'rtl') {
      await page.goto('/');
      await page.getByRole('button', { name: 'العربية', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    }
    for (const width of [320, 768, 1440]) {
      await page.setViewportSize({ width, height: 840 });
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('dir', direction);
      await expect(page.locator('h1')).toBeVisible();
      await page.evaluate(() => document.fonts.ready.then(() => true));
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      for (const amount of [650, 575, 550, 500]) {
        const price = amount === 650 ? page.locator('.private-tuition strong') : page.getByTestId(`tuition-${amount}`);
        await expect(price).toBeVisible();
        const digits = (await price.innerText()).replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
        expect(digits.match(/\d+/)?.[0]).toBe(String(amount));
      }
      const request = page.locator('.hero-actions a[href="/learn/requests"]');
      for (let tab = 0; tab < 30 && !(await request.evaluate(el => el === document.activeElement)); tab++) {
        await page.keyboard.press('Tab');
      }
      await expect(request).toBeFocused();
      await expect(request).toBeInViewport();
      await page.keyboard.press('Enter');
      // The dev server compiles both routes on their first visit, which can exceed the 5 s default.
      await expect(page).toHaveURL(/\/login(?:\?|$)/, { timeout: 30_000 });
    }
  }
});
