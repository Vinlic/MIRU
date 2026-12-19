import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--ignore-gpu-blocklist', '--enable-webgl'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto('http://127.0.0.1:8788/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(900);
const enter = page.locator('.intro__enter');
if (await enter.count()) { await enter.click(); await page.waitForTimeout(1400); }
for (let i = 0; i < 60; i++) { if (await page.evaluate(() => window.__MIRU_ENGINE__?.getClothInfo?.()?.active)) break; await page.waitForTimeout(250); }
await page.evaluate(() => window.__MIRU_ENGINE__.setControls({ gesture: 'relaxed', emotion: 'neutral' }, 503));
await page.waitForTimeout(1200);
await page.evaluate(() => window.__MIRU_ENGINE__.setOrbit(180, 0));
await page.waitForTimeout(1200);
const clip = await page.evaluate(() => { const r = document.querySelector('.avatar-canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.22, y: r.top + r.height * 0.35, width: r.width * 0.56, height: r.height * 0.5 }; });
await page.screenshot({ path: '/tmp/cloth-test/BACK-on.png', clip });
await page.evaluate(() => {
  const sim = window.__MIRU_ENGINE__.clothSim; sim.update = () => {};
  for (const part of sim.parts) { part.offsetAttr.array.fill(0); part.offsetAttr.needsUpdate = true; }
});
await page.waitForTimeout(400);
await page.screenshot({ path: '/tmp/cloth-test/BACK-off.png', clip });
// stats on particles near back skirt
const stats = await page.evaluate(() => {
  const sim = window.__MIRU_ENGINE__.clothSim; const c = sim.colliders; const axisX = c.ax[0], axisZ = c.az[0];
  // NOTE sim.update stopped -> skinned/pos from last frame remain
  const vals = [];
  for (let i = 0; i < sim.particleCount; i++) {
    if (sim.pinned[i] || sim.dead[i]) continue;
    const part = sim.parts[sim.particlePart[i]]; if (part.role !== 'skirt') continue;
    const skz = sim.skinned[i*3+2] - axisZ;
    if (skz > -0.02) continue; // back side only (assuming character faces +z)
    const dx = sim.pos[i*3]-sim.skinned[i*3], dy = sim.pos[i*3+1]-sim.skinned[i*3+1], dz = sim.pos[i*3+2]-sim.skinned[i*3+2];
    const ax = sim.skinned[i*3]-axisX, az = sim.skinned[i*3+2]-axisZ; const r = Math.hypot(ax,az)||1;
    const rel = (dx*ax + dz*az)/r;
    vals.push({ i, rel: +rel.toFixed(3), d: +Math.hypot(dx,dy,dz).toFixed(3), dy: +dy.toFixed(3), y: +sim.skinned[i*3+1].toFixed(2) });
  }
  vals.sort((a,b)=>a.rel-b.rel);
  return { count: vals.length, worst: vals.slice(0, 8) };
});
console.log(JSON.stringify(stats));
await browser.close();
