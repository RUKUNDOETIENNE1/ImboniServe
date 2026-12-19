import { test, expect } from '@playwright/test'
import { stabilize } from './utils'

const sizes = {
  mobile: { width: 375, height: 812 },
  md: { width: 768, height: 1024 },
  xl: { width: 1440, height: 900 },
}

test.describe('PublicLayout visual', () => {
  test('navbar: mobile, md, xl', async ({ page }) => {
    await page.setViewportSize(sizes.mobile)
    await page.goto('/')
    await stabilize(page)
    await expect(page.getByTestId('public-navbar')).toHaveScreenshot('public-navbar-mobile.png')

    await page.setViewportSize(sizes.md)
    await page.goto('/')
    await stabilize(page)
    await expect(page.getByTestId('public-navbar')).toHaveScreenshot('public-navbar-md.png')

    await page.setViewportSize(sizes.xl)
    await page.goto('/')
    await stabilize(page)
    await expect(page.getByTestId('public-navbar')).toHaveScreenshot('public-navbar-xl.png')
  })

  test('footer: mobile, md, xl', async ({ page }) => {
    await page.setViewportSize(sizes.mobile)
    await page.goto('/')
    await stabilize(page)
    await expect(page.getByTestId('public-footer')).toHaveScreenshot('public-footer-mobile.png')

    await page.setViewportSize(sizes.md)
    await page.goto('/')
    await stabilize(page)
    await expect(page.getByTestId('public-footer')).toHaveScreenshot('public-footer-md.png')

    await page.setViewportSize(sizes.xl)
    await page.goto('/')
    await stabilize(page)
    await expect(page.getByTestId('public-footer')).toHaveScreenshot('public-footer-xl.png')
  })
})
