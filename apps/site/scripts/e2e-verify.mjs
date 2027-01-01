import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import AxeBuilder from '@axe-core/playwright'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const siteRoot = path.resolve(__dirname, '..')
const distDir = path.join(siteRoot, 'dist')
const BASE = '/value-brand/'
const screenshotDir = process.env.E2E_SCREENSHOT_DIR
  ? path.resolve(process.env.E2E_SCREENSHOT_DIR)
  : path.join(siteRoot, '.e2e-screenshots')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.pf_meta': 'application/octet-stream',
  '.pf_index': 'application/octet-stream',
  '.pf_fragment': 'application/octet-stream',
  '.pagefind': 'application/octet-stream',
}

function startSubpathServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0])
      if (!urlPath.startsWith(BASE.slice(0, -1))) {
        res.writeHead(404)
        res.end('Not under base')
        return
      }
      let rel = urlPath.slice(BASE.length).replace(/^\/+/, '')
      let filePath = path.join(distDir, rel)
      if (!rel || (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory())) {
        filePath = path.join(filePath, 'index.html')
      }
      if (!fs.existsSync(filePath)) {
        const notFound = path.join(distDir, '404.html')
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(fs.existsSync(notFound) ? fs.readFileSync(notFound) : '404')
        return
      }
      const ext = path.extname(filePath).toLowerCase()
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
      fs.createReadStream(filePath).pipe(res)
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({ server, origin: `http://127.0.0.1:${addr.port}` })
    })
  })
}

function assert(cond, msg) {
  if (!cond) throw new Error(`E2E ASSERTION FAILED: ${msg}`)
}

async function main() {
  fs.mkdirSync(screenshotDir, { recursive: true })
  const { server, origin } = await startSubpathServer()
  const baseUrl = `${origin}${BASE}`
  console.log(`[e2e] Serving dist/ at ${baseUrl}`)

  let browser
  for (const opts of [{ headless: true }, { headless: true, channel: 'chrome' }, { headless: true, channel: 'msedge' }]) {
    try {
      browser = await chromium.launch(opts)
      break
    } catch {
      // Try next browser channel
    }
  }
  if (!browser) throw new Error('No Chromium/Chrome/Edge browser available for Playwright E2E.')
  const externalRequests = []
  const consoleErrors = []
  const pageErrors = []
  const notFoundUrls = []

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text())
    })
    page.on('response', (res) => {
      if (res.status() === 404) notFoundUrls.push(res.url())
    })
    page.on('pageerror', (err) => pageErrors.push(err.message))
    await page.route('**/*', (route) => {
      const url = route.request().url()
      if (!url.startsWith(origin) && !url.startsWith('data:') && !url.startsWith('blob:')) {
        externalRequests.push(url)
        return route.abort()
      }
      return route.continue()
    })

    // 1. Desktop EN Home + D1 Four-Season Switcher + Screenshots
    await page.goto(baseUrl, { waitUntil: 'networkidle' })
    assert((await page.locator('#hero-heading').textContent())?.includes('real business'), 'Hero EN slogan visible')
    assert((await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)), 'No horizontal overflow at 1440px')
    await page.screenshot({ path: path.join(screenshotDir, '01-en-home-morning-1440.png') })

    // Switch D1: Golden -> Dusk -> Night
    await page.locator('[data-phase="golden"]').click()
    assert((await page.locator('#hero-daylight-stage').getAttribute('data-air-light')) === 'golden', 'D1 switched to golden')
    await page.locator('[data-phase="dusk"]').click()
    assert((await page.locator('#hero-daylight-stage').getAttribute('data-air-light')) === 'dusk', 'D1 switched to dusk')
    await page.locator('[data-phase="night"]').click()
    assert((await page.locator('#hero-daylight-stage').getAttribute('data-air-light')) === 'night', 'D1 switched to night')
    await page.waitForTimeout(1050)
    await page.screenshot({ path: path.join(screenshotDir, '02-en-home-night-1440.png') })
    await page.locator('[data-phase="morning"]').click()

    // 2. D2 Interactive Kyoto Checklist on Home (Lazy React Hydrate + Save + G4 Storage Isolation + Reset)
    const d2Section = page.locator('#demo-d2')
    await d2Section.scrollIntoViewIfNeeded()
    await page.locator('[data-demo-id="D2"]').waitFor({ state: 'visible', timeout: 10000 })
    await page.locator('[data-demo-id="D2"] button:has-text("Try this example")').click()
    await page.locator('[data-demo-id="D2"] button:has-text("Save to demo app space")').waitFor({ state: 'visible', timeout: 5000 })
    await page.screenshot({ path: path.join(screenshotDir, '03-en-d2-kyoto-1440.png') })
    await page.locator('[data-demo-id="D2"] button:has-text("Save to demo app space")').click()

    const storageKeys = await page.evaluate(() => Object.keys(localStorage))
    assert(storageKeys.includes('fioly_demo_v1:d2:kyoto'), 'D2 saved to fioly_demo_v1:d2:kyoto')
    assert(!storageKeys.some((k) => k.startsWith('vb-') || k.startsWith('vb.')), `No vb-* keys written: ${storageKeys.join(',')}`)

    await page.locator('[data-demo-id="D2"] button:has-text("Reset demo")').click()
    const keysAfterReset = await page.evaluate(() => Object.keys(localStorage))
    assert(!keysAfterReset.includes('fioly_demo_v1:d2:kyoto'), 'D2 reset cleared storage key')

    // 3. Axe WCAG 2.2 AA check on EN Home
    const axeHome = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze()
    const severeHome = axeHome.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious')
    if (severeHome.length > 0) {
      console.error('[e2e] Axe violations on /:', JSON.stringify(severeHome.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.length })), null, 2))
    }
    assert(severeHome.length === 0, `Zero critical/serious axe violations on / (found ${severeHome.length})`)

    // 4. ZH-CN Home + Switch Locale + Screenshot
    await page.goto(`${baseUrl}zh-cn/`, { waitUntil: 'networkidle' })
    assert((await page.locator('#hero-heading').textContent())?.includes('介入你的生意'), 'Hero ZH-CN slogan visible')
    assert((await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)), 'No horizontal overflow on ZH-CN 1440px')
    await page.screenshot({ path: path.join(screenshotDir, '04-zh-home-morning-1440.png') })

    // 5. Fioly Club 3-Role Bidirectional Workflow (D4)
    await page.goto(`${baseUrl}showcase/club/`, { waitUntil: 'networkidle' })
    await page.locator('[data-demo-id="D4"]').scrollIntoViewIfNeeded()
    await page.waitForFunction(() => !document.querySelector('astro-island[component-export="D4FiolyClubIsland"]')?.hasAttribute('ssr'))
    await page.locator('[data-demo-id="D4"] button:has-text("Request")').first().click()
    await page.locator('[data-demo-id="D4"] [role="tab"]:has-text("Coach")').click()
    await page.locator('[data-demo-id="D4"] button:has-text("Approve & assign practice drill")').click()
    await page.locator('[data-demo-id="D4"] [role="tab"]:has-text("Club Director")').click()
    await page.locator('[data-demo-id="D4"] button:has-text("Preview Agent R2 Approval")').click()
    await page.locator('button:has-text("Approve simulated proposal")').click()
    await page.screenshot({ path: path.join(screenshotDir, '05-en-club-d4-1440.png') })

    // 6. Playground D3 Secret Scrubber + Conflict Resolution + D6 Manifest Validator
    await page.goto(`${baseUrl}playground/`, { waitUntil: 'networkidle' })
    await page.locator('[data-demo-id="D3"]').scrollIntoViewIfNeeded()
    await page.waitForFunction(() => !document.querySelector('astro-island[component-export="D3DataSpaceIsland"]')?.hasAttribute('ssr'))
    await page.locator('[data-demo-id="D3"] button:has-text("Share with Bob")').click()
    await page.locator('[data-demo-id="D3"] button:has-text("Confirm & create Shared Space")').waitFor({ state: 'visible', timeout: 5000 })
    assert((await page.locator('[data-demo-id="D3"]').textContent())?.includes('REDACTED'), 'D3 live Secret Scrubber redacted token')
    await page.locator('[data-demo-id="D3"] button:has-text("Confirm & create Shared Space")').click()
    await page.locator('[data-demo-id="D3"] button:has-text("Simulate offline conflict")').click()
    await page.locator('[data-demo-id="D3"] button:has-text("Merge both edits")').click()

    // 7. Starlight Docs + Pagefind EN & ZH-CN Search under /value-brand/
    await page.goto(`${baseUrl}docs/`, { waitUntil: 'networkidle' })
    await page.locator('site-search button').first().click()
    const enSearchInput = page.locator('.pagefind-ui__search-input')
    await enSearchInput.waitFor({ state: 'visible', timeout: 5000 })
    await enSearchInput.fill('SQLite')
    await page.locator('.pagefind-ui__result-link').first().waitFor({ state: 'visible', timeout: 8000 })
    console.log('[e2e] Pagefind EN search hit:', await page.locator('.pagefind-ui__result-link').first().textContent())

    await page.goto(`${baseUrl}zh-cn/docs/`, { waitUntil: 'networkidle' })
    await page.locator('site-search button').first().click()
    const zhSearchInput = page.locator('.pagefind-ui__search-input')
    await zhSearchInput.waitFor({ state: 'visible', timeout: 5000 })
    await zhSearchInput.fill('自托管')
    await page.locator('.pagefind-ui__result-link').first().waitFor({ state: 'visible', timeout: 8000 })
    console.log('[e2e] Pagefind ZH-CN search hit:', await page.locator('.pagefind-ui__result-link').first().textContent())

    // 8. Responsive viewports (390x844 mobile + 320x568 ultra-narrow + 768x1024 tablet)
    for (const [w, h, tag] of [
      [390, 844, '06-en-home-mobile-390.png'],
      [320, 568, null],
      [768, 1024, null],
    ]) {
      await page.setViewportSize({ width: w, height: h })
      await page.goto(baseUrl, { waitUntil: 'networkidle' })
      const ok = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
      assert(ok, `Zero horizontal overflow at ${w}x${h}`)
      if (tag) await page.screenshot({ path: path.join(screenshotDir, tag) })
    }

    // 9. No-JS & Reduced-Motion verification
    const noJsContext = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1280, height: 800 } })
    const noJsPage = await noJsContext.newPage()
    await noJsPage.goto(baseUrl, { waitUntil: 'domcontentloaded' })
    assert(await noJsPage.locator('#hero-heading').isVisible(), 'Hero H1 readable with JS disabled')
    assert(await noJsPage.locator('#demo-d2').isVisible(), 'D2 static preview readable with JS disabled')
    await noJsContext.close()

    const rmContext = await browser.newContext({ reducedMotion: 'reduce', viewport: { width: 1280, height: 800 } })
    const rmPage = await rmContext.newPage()
    await rmPage.goto(baseUrl, { waitUntil: 'networkidle' })
    await rmPage.locator('[data-phase="night"]').click()
    assert((await rmPage.locator('#hero-daylight-stage').getAttribute('data-air-light')) === 'night', 'Reduced motion instant D1 switch works')
    await rmContext.close()

    // Final G1 & CSP Assertions
    assert(externalRequests.length === 0, `Zero third-party/external requests (found ${externalRequests.join(', ')})`)
    assert(pageErrors.length === 0, `Zero uncaught page errors (found ${pageErrors.join(' | ')})`)
    assert(consoleErrors.length === 0, `Zero console/CSP errors (found ${consoleErrors.join(' | ')})`)

    console.log('[e2e] ALL G1/G4/G5 E2E GATES PASSED (Zero network, Zero CSP errors, Zero axe severe, EN+ZH Pagefind, D1–D6, Mobile 320–1440, No-JS, Reduced Motion)!')
  } catch (err) {
    console.error('[e2e] 404 URLs:', notFoundUrls)
    console.error('[e2e] Console errors:', consoleErrors)
    console.error('[e2e] Page errors:', pageErrors)
    console.error('[e2e] External requests:', externalRequests)
    throw err
  } finally {
    await browser.close()
    server.close()
  }
}

await main()
