import { test, expect } from '@playwright/test'
import { stabilize } from './utils'

const desktop = { width: 1440, height: 900 }
const mobile = { width: 375, height: 812 }

test.describe('PortalLayout visual', () => {
  test('expanded and collapsed sidebar', async ({ page }) => {
    await page.setViewportSize(desktop)
    await page.goto('/portal')
    await stabilize(page)
    await expect(page.getByTestId('portal-sidebar-branding')).toHaveScreenshot('portal-sidebar-expanded.png')

    await page.getByLabel('Toggle sidebar').click()
    await stabilize(page)
    await expect(page.getByTestId('portal-sidebar-branding')).toHaveScreenshot('portal-sidebar-collapsed.png')
  })

  test('mobile header', async ({ page }) => {
    await page.setViewportSize(mobile)
    await page.goto('/portal')
    await stabilize(page)
    await expect(page.getByTestId('portal-mobile-header')).toHaveScreenshot('portal-mobile-header.png')
  })
})
