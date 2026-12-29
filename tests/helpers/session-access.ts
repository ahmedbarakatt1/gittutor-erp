import type { APIResponse, Page } from '@playwright/test';

// Keep the real access response available after same-tab navigation discards
// Chromium's response body. Never substitute a link or follow a redirect.
export async function captureSessionAccess(page: Page, occurrenceId: string) {
  let captured: APIResponse | undefined;
  const matches = (url: URL) => url.pathname === `/api/v1/occurrences/${occurrenceId}/meeting/access`;
  await page.route(matches, async route => {
    captured = await route.fetch({ maxRedirects: 0 });
    await route.fulfill({ response: captured });
  }, { times: 1 });
  const received = page.waitForResponse(response => matches(new URL(response.url())));
  return async () => {
    await received;
    if (!captured) throw new Error('Session access request was not captured');
    return captured;
  };
}
