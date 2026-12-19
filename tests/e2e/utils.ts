import { Page } from '@playwright/test'

export async function stabilize(page: Page) {
  await page.addStyleTag({
    content:
      '*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}'
  })
  await page.waitForLoadState('networkidle')
}
