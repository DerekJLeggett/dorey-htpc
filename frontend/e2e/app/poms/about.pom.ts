// Promoted from a live crawl of http://media-box:8780 (/about) — the STABLE subset
// only: a data-testid, or an accessible name that means the same thing on every
// build. Regenerate with `npm run explore:poms:promote`; `poms.spec.ts` proves
// every locator here still resolves against the running app.
import type { Locator, Page } from '@playwright/test';

export class AboutPage {
  readonly path = '/about';

  /** Every promoted locator, for the spec that keeps this file honest. */
  readonly all: Record<string, Locator>;

  constructor(private readonly page: Page) {
    this.all = {
      iPTV: this.iPTV,
      radio: this.radio,
      podcasts: this.podcasts,
      about: this.about,
      more: this.more,
    };
  }

  get iPTV(): Locator {
    return this.page.getByRole('link', { name: 'IP/OTA TV', exact: true });
  }

  get radio(): Locator {
    return this.page.getByRole('link', { name: 'Radio', exact: true });
  }

  get podcasts(): Locator {
    return this.page.getByRole('link', { name: 'Podcasts', exact: true });
  }

  get about(): Locator {
    return this.page.getByRole('link', { name: 'About', exact: true });
  }

  get more(): Locator {
    return this.page.getByRole('button', { name: 'More', exact: true });
  }
}
