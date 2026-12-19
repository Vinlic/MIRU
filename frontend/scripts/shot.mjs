import { chromium } from 'playwright-core';
const APP_URL = process.env.MIRU_URL || "http://127.0.0.1:5180/";
const OUT = process.env.SHOT_DIR || '/tmp/shots';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
    '--ignore-gpu-blocklist',
    '--enable-webgl',
    '--disable-features=IsolateOrigins,site-per-process',
  ],
});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
await ctx.grantPermissions(['camera', 'microphone'], { origin: new URL(APP_URL).origin });
const page = await ctx.newPage();
page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) console.log('[console.' + m.type() + ']', m.text().slice(0, 300)); else if (m.text().startsWith('[miru]')) console.log(m.text()); });
page.on('pageerror', (e) => console.log('[pageerror]', e.message.slice(0, 400)));
await page.goto(APP_URL, { waitUntil: 'networkidle' });
await page.waitForTimeout(1500);
await page.screenshot({ path: `${OUT}/01-intro.png` });
console.log('intro shot done');
const enter = page.locator('.intro__enter');
if (await enter.count()) {
  await enter.click();
  await page.waitForTimeout(9000);
  await page.screenshot({ path: `${OUT}/02-main.png` });
  const info = await page.evaluate(() => ({
    loading: !!document.querySelector('.avatar-loading'),
    error: document.querySelector('.avatar-error__detail')?.textContent || null,
    msgs: Array.from(document.querySelectorAll('.chat-list .bubble__text')).map(e => e.textContent.slice(0, 80)),
    phaseTitle: document.querySelector('.voice-dock__title')?.textContent,
    bodyText: document.body.innerText.slice(0, 200),
  }));
  console.log(JSON.stringify(info, null, 1));
}
await browser.close();
