import { test, expect } from '@playwright/test'
import { stabilize } from './utils'

const desktop = { width: 1440, height: 900 }
const mobile = { width: 375, height: 812 }

test.describe('AdminLayout visual', () => {
  test('expanded and collapsed sidebar', async ({ page }) => {
    await page.setViewportSize(desktop)
    await page.goto('/admin')
    await stabilize(page)
    await expect(page.getByTestId('admin-sidebar-branding')).toHaveScreenshot('admin-sidebar-expanded.png')

    await page.getByLabel('Toggle sidebar').click()
    await stabilize(page)
    await expect(page.getByTestId('admin-sidebar-branding')).toHaveScreenshot('admin-sidebar-collapsed.png')
  })

  test('mobile drawer header', async ({ page }) => {
    await page.setViewportSize(mobile)
    await page.goto('/admin')
    await stabilize(page)
    await expect(page.getByTestId('admin-mobile-header')).toHaveScreenshot('admin-mobile-header.png')
  })
})
