import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--ignore-gpu-blocklist', '--enable-webgl'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message.slice(0, 400)));
await page.goto('http://127.0.0.1:8788/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(900);
const enter = page.locator('.intro__enter');
if (await enter.count()) { await enter.click(); await page.waitForTimeout(1400); }
for (let i = 0; i < 60; i++) { if (await page.evaluate(() => window.__MIRU_ENGINE__?.getClothInfo?.()?.active)) break; await page.waitForTimeout(250); }
await page.evaluate(() => window.__MIRU_ENGINE__.setControls({ gesture: 'relaxed', emotion: 'neutral' }, 502));
await page.waitForTimeout(1500);
await page.evaluate(() => window.__MIRU_ENGINE__.setOrbit(180, 0));
await page.waitForTimeout(1200);
const clip = await page.evaluate(() => { const r = document.querySelector('.avatar-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.22, y: r.top + r.height * 0.35, width: r.width * 0.56, height: r.height * 0.5 }; });
await page.screenshot({ path: process.env.OUT_FILE || '/tmp/cloth-test/BACK.png', clip });
// wiggle skirt: grab behind? simulate drop/time
await page.waitForTimeout(1200);
await page.screenshot({ path: (process.env.OUT_FILE || '/tmp/cloth-test/BACK.png').replace('.png', '-2.png'), clip });
await page.evaluate(() => window.__MIRU_ENGINE__.resetOrbit());
await browser.close();
