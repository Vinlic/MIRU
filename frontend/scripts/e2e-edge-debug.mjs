import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--ignore-gpu-blocklist', '--enable-webgl'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto('http://127.0.0.1:8788/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(900);
const enter = page.locator('.intro__enter');
if (await enter.count()) { await enter.click(); await page.waitForTimeout(1400); }
for (let i = 0; i < 60; i++) { if (await page.evaluate(() => window.__MIRU_ENGINE__?.getClothInfo?.()?.active)) break; await page.waitForTimeout(250); }
await page.waitForTimeout(3000);
const out = await page.evaluate(() => {
  const sim = window.__MIRU_ENGINE__.clothSim; const N = sim.particleCount;
  const deg = new Int32Array(N); const adj = Array.from({ length: N }, () => []);
  for (let k = 0; k < sim.edges.a.length; k++) { deg[sim.edges.a[k]]++; deg[sim.edges.b[k]]++; adj[sim.edges.a[k]].push(sim.edges.b[k]); adj[sim.edges.b[k]].push(sim.edges.a[k]); }
  const parts = sim.parts.map((p, idx) => {
    let n = 0, pinned = 0, sumDeg = 0, zero = 0, sumRest = 0, free = 0, freeZero = 0, minNearest = 1e9, maxNearest = 0;
    for (let i = 0; i < N; i++) { if (sim.particlePart[i] !== idx) continue; const r = sim.rest[i*3+1]; sumRest += r; n++; if (sim.pinned[i]) pinned++; sumDeg += deg[i]; if (!sim.pinned[i]) { free++; if (deg[i] === 0) freeZero++; } if (deg[i] === 0) zero++; }
    return { idx, role: p.role, n, pinned, free, avgDeg: +(sumDeg / n).toFixed(2), zeroDeg: zero, freeZero };
  });
  // edge length stats
  let minL = 1e9, maxL = 0, sumL = 0;
  for (let k = 0; k < sim.edges.a.length; k++) { const a = sim.edges.a[k], b = sim.edges.b[k]; const d = Math.hypot(sim.rest[a*3]-sim.rest[b*3], sim.rest[a*3+1]-sim.rest[b*3+1], sim.rest[a*3+2]-sim.rest[b*3+2]); minL = Math.min(minL, d); maxL = Math.max(maxL, d); sumL += d; }
  // for free skirt particles: nearest neighbor distance (any same part)
  const skirtIdx = sim.parts.findIndex((p) => p.role === 'skirt');
  const dists = [];
  for (let i = 0; i < N; i++) {
    if (sim.particlePart[i] !== skirtIdx || sim.pinned[i]) continue;
    let best = 1e9, bestPinned = 1e9, bestSameGroup = 1e9;
    for (let j = 0; j < N; j++) {
      if (j === i || sim.particlePart[j] !== skirtIdx) continue;
      const d = Math.hypot(sim.rest[i*3]-sim.rest[j*3], sim.rest[i*3+1]-sim.rest[j*3+1], sim.rest[i*3+2]-sim.rest[j*3+2]);
      if (d < best) best = d;
      if (sim.pinned[j] && d < bestPinned) bestPinned = d;
      if (sim.pinned[j] !== sim.pinned[i] && sim.pArmDriven[j] === sim.pArmDriven[i] && d < bestSameGroup) bestSameGroup = d;
    }
    dists.push([+best.toFixed(3), +bestPinned.toFixed(3)]);
  }
  dists.sort((a,b)=>a[0]-b[0]);
  return { parts, edges: sim.edges.a.length, avgLen: +(sumL / Math.max(1, sim.edges.a.length)).toFixed(3), minL: +minL.toFixed(3), maxL: +maxL.toFixed(3), nearestSample: dists.slice(0, 5), nearestFar: dists.slice(-5) };
});
console.log(JSON.stringify(out));
await browser.close();
