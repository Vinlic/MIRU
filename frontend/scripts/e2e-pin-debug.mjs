import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--ignore-gpu-blocklist', '--enable-webgl'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto('http://127.0.0.1:8788/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(900);
const enter = page.locator('.intro__enter');
if (await enter.count()) { await enter.click(); await page.waitForTimeout(1400); }
for (let i = 0; i < 60; i++) { if (await page.evaluate(() => window.__MIRU_ENGINE__?.getClothInfo?.()?.active)) break; await page.waitForTimeout(250); }
await page.waitForTimeout(2500);
const out = await page.evaluate(() => {
  const sim = window.__MIRU_ENGINE__.clothSim; const N = sim.particleCount;
  const idx = sim.parts.findIndex((p) => p.role === 'skirt');
  const ys = { pinned: [], free: [] };
  for (let i = 0; i < N; i++) { if (sim.particlePart[i] !== idx) continue; (sim.pinned[i] ? ys.pinned : ys.free).push(+sim.rest[i*3+1].toFixed(3)); }
  ys.pinned.sort(); ys.free.sort();
  // count edges crossing pinned->free
  let cross = 0, freeFree = 0, pinnedPinned = 0, crossParts = 0;
  for (let k = 0; k < sim.edges.a.length; k++) {
    const a = sim.edges.a[k], b = sim.edges.b[k];
    if (sim.particlePart[a] !== idx || sim.particlePart[b] !== idx) { crossParts++; continue; }
    if (sim.pinned[a] && sim.pinned[b]) pinnedPinned++;
    else if (!sim.pinned[a] && !sim.pinned[b]) freeFree++;
    else cross++;
  }
  // group membership of skirt particles
  const groups = { arm0: 0, arm1: 0 };
  for (let i = 0; i < N; i++) if (sim.particlePart[i] === idx) groups[sim.pArmDriven[i] ? 'arm1' : 'arm0']++;
  return { pinnedCount: ys.pinned.length, freeCount: ys.free.length, pinnedY: [ys.pinned[0], ys.pinned[ys.pinned.length-1]], freeY: [ys.free[0], ys.free[ys.free.length-1]], edges: { cross, freeFree, pinnedPinned, crossParts }, groups };
});
console.log(JSON.stringify(out));
await browser.close();
