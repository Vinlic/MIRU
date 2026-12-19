import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--ignore-gpu-blocklist', '--enable-webgl'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto('about:blank');
const blank = await page.evaluate(() => new Promise((r) => { let n = 0; const t0 = performance.now(); const loop = () => { n++; if (performance.now() - t0 < 1000) requestAnimationFrame(loop); else r(+(n / 1).toFixed(1)); }; requestAnimationFrame(loop); }));
console.log('blank rAF fps ~', blank);
await page.goto('http://127.0.0.1:8788/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(900);
const enter = page.locator('.intro__enter');
if (await enter.count()) { await enter.click(); await page.waitForTimeout(1400); }
for (let i = 0; i < 60; i++) { if (await page.evaluate(() => window.__MIRU_ENGINE__?.getClothInfo?.()?.active)) break; await page.waitForTimeout(250); }
await page.waitForTimeout(3000);
const timing = await page.evaluate(() => new Promise((resolve) => {
  const eng = window.__MIRU_ENGINE__; const sim = eng.clothSim;
  const orig = sim.update.bind(sim);
  let clothMs = 0, clothN = 0;
  sim.update = (...args) => { const t0 = performance.now(); orig(...args); clothMs += performance.now() - t0; clothN++; };
  // measure rAF & dt
  let frames = 0; const t0 = performance.now(); let last = t0; const dts = [];
  const loop = () => { const now = performance.now(); dts.push(now - last); last = now; frames++; if (now - t0 < 2000) requestAnimationFrame(loop); else { resolve({ fps: +(frames / ((now - t0) / 1000)).toFixed(1), avgClothMs: +(clothMs / Math.max(1, clothN)).toFixed(2), clothN, avgDt: +(dts.reduce((a,b)=>a+b,0)/dts.length).toFixed(1) }); } };
  requestAnimationFrame(loop);
}));
console.log('with cloth:', JSON.stringify(timing));
await browser.close();
