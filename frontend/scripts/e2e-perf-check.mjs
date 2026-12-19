import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--ignore-gpu-blocklist', '--enable-webgl'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', e.message.slice(0, 400)));
await page.goto('http://127.0.0.1:8788/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(900);
const enter = page.locator('.intro__enter');
if (await enter.count()) { await enter.click(); await page.waitForTimeout(1400); }
const fps = () => page.evaluate(() => new Promise((r) => { let n = 0; const t0 = performance.now(); const loop = () => { n++; if (performance.now() - t0 < 1300) requestAnimationFrame(loop); else r(+(n / 1.3).toFixed(1)); }; requestAnimationFrame(loop); }));
const info = () => page.evaluate(() => { const e = window.__MIRU_ENGINE__; const s = e.clothSim; return { cloth: e.getClothInfo(), edges: s?.edges?.a?.length }; });
for (let i = 0; i < 60; i++) { if (await page.evaluate(() => window.__MIRU_ENGINE__?.getClothInfo?.()?.active)) break; await page.waitForTimeout(250); }
await page.waitForTimeout(5000);
console.log('shino:', JSON.stringify(await info()), 'fps', await fps());
for (const [name, label] of [['大肥鱼', 'dafeiyu'], ['薇薇', 'vivi']]) {
  await page.locator('.character-pill[title="切换角色"]').click(); await page.waitForTimeout(300);
  await page.locator('.char-card', { hasText: name }).locator('.char-card__hit').click();
  for (let i = 0; i < 80; i++) { await page.waitForTimeout(300); if (await page.evaluate(() => window.__MIRU_ENGINE__?.getClothInfo?.()?.active)) break; }
  await page.evaluate(() => window.__MIRU_ENGINE__.setControls({ gesture: 'relaxed', emotion: 'neutral' }, 701));
  await page.waitForTimeout(3000);
  const clip = await page.evaluate(() => { const r = document.querySelector('.avatar-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.22, y: r.top + r.height * 0.28, width: r.width * 0.56, height: r.height * 0.55 }; });
  await page.screenshot({ path: `/tmp/cloth-test/F-${label}.png`, clip });
  console.log(label + ':', JSON.stringify(await info()), 'fps', await fps());
}
await browser.close();
