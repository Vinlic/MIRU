import { chromium } from 'playwright-core';
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--ignore-gpu-blocklist', '--enable-webgl'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
await page.goto('http://127.0.0.1:8788/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(900);
const enter = page.locator('.intro__enter');
if (await enter.count()) { await enter.click(); await page.waitForTimeout(1400); }
for (let i = 0; i < 60; i++) { if (await page.evaluate(() => window.__MIRU_ENGINE__?.getClothInfo?.()?.active)) break; await page.waitForTimeout(250); }
await page.waitForTimeout(4000);
const out = await page.evaluate(() => {
  const eng = window.__MIRU_ENGINE__; const sim = eng.clothSim; const N = sim.particleCount;
  const adj = Array.from({ length: N }, () => []);
  for (let k = 0; k < sim.edges.a.length; k++) { adj[sim.edges.a[k]].push(sim.edges.b[k]); adj[sim.edges.b[k]].push(sim.edges.a[k]); }
  // BFS from pinned particles
  const seen = new Uint8Array(N); const q = [];
  for (let i = 0; i < N; i++) if (sim.pinned[i]) { seen[i] = 1; q.push(i); }
  while (q.length) { const u = q.pop(); for (const v of adj[u]) if (!seen[v]) { seen[v] = 1; q.push(v); } }
  const byPart = sim.parts.map((p, idx) => ({ idx, role: p.role, free: 0, reachable: 0, freeArm: 0, reachableArm: 0 }));
  for (let i = 0; i < N; i++) {
    if (sim.pinned[i] || sim.dead[i]) continue;
    const p = byPart[sim.particlePart[i]]; p.free++; if (seen[i]) p.reachable++;
    if (sim.pArmDriven[i]) { p.freeArm++; if (seen[i]) p.reachableArm++; }
  }
  // stats of max dy
  const info = eng.getClothInfo();
  // sample worst dy in skirt
  let worst = null;
  for (let i = 0; i < N; i++) { if (sim.pinned[i] || sim.dead[i]) continue; const p = sim.parts[sim.particlePart[i]]; if (p.role !== 'skirt') continue; const dy = sim.pos[i*3+1]-sim.skinned[i*3+1]; if (!worst || dy < worst.dy) worst = { i, dy: +dy.toFixed(3), deg: adj[i].length, seen: seen[i] }; }
  return { info, edges: sim.edges.a.length, byPart, worst, pinnedTotal: Array.from(sim.pinned).reduce((a,b)=>a+b,0) };
});
console.log(JSON.stringify(out));
await browser.close();
