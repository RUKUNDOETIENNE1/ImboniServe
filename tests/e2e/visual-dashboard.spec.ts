import { test, expect } from '@playwright/test'
import { stabilize } from './utils'

const desktop = { width: 1440, height: 900 }
const mobile = { width: 375, height: 812 }

test.describe('DashboardLayout visual', () => {
  test('expanded and collapsed sidebar', async ({ page }) => {
    await page.setViewportSize(desktop)
    await page.goto('/dashboard')
    await stabilize(page)
    await expect(page.getByTestId('dashboard-sidebar-branding')).toHaveScreenshot('dashboard-sidebar-expanded.png')

    await page.getByLabel('Toggle sidebar').click()
    await stabilize(page)
    await expect(page.getByTestId('dashboard-sidebar-branding')).toHaveScreenshot('dashboard-sidebar-collapsed.png')
  })

  test('mobile drawer header', async ({ page }) => {
    await page.setViewportSize(mobile)
    await page.goto('/dashboard')
    await page.getByLabel('Open menu').click()
    await stabilize(page)
    await expect(page.getByTestId('dashboard-mobile-header')).toHaveScreenshot('dashboard-mobile-header.png')
  })
})
