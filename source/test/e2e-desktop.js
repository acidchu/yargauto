// End-to-end test of the desktop page against the dev server (desktop/dist/yac-dev):
// load a song, check the chart, switch genre preset and beats per bar, split into parts with the fake
// Demucs, and save the song folder to disk.
//
// Usage:  YAC_DEMUCS=$PWD/test/fake/demucs desktop/dist/yac-dev   (prints URL= and TOKEN=)
//         TOK=<token> node test/e2e-desktop.js <URL> <audio file> <output folder>
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');

(async () => {
  const [url, file, out] = process.argv.slice(2);
  const b = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-proxy-server'] });
  const p = await (await b.newContext({ viewport: { width: 1300, height: 1000 } })).newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push('PAGEERR ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/ERR_TUNNEL|fonts\.g/.test(m.text())) errs.push('CONSOLE ' + m.text()); });
  await p.addInitScript((o) => { localStorage.setItem('yac.songsDir', o.out); window.__YAC__ = { desktop: true, token: o.tok }; }, { out, tok: process.env.TOK });
  await p.goto(url);
  await p.waitForFunction(() => document.getElementById('busy').hidden, null, { timeout: 60000 });
  await p.setInputFiles('#file', file);
  await p.waitForFunction(() => document.getElementById('busy').hidden && /Chart ready|couldn/i.test(document.getElementById('status').textContent), null, { timeout: 300000 });
  console.log('loaded:', await p.textContent('#status'));
  console.log('stats rows:', await p.$$eval('#stats tr', (r) => r.length));
  await p.fill('#f-genre', 'Electronic, Synthwave, Pop'); await p.dispatchEvent('#f-genre', 'change');
  console.log('preset:', await p.textContent('#presetHint'), '| lowerDiffs', await p.inputValue('#lowerDiffs'));
  await p.click('#bpb button[data-b="3"]'); await p.waitForTimeout(800);
  console.log('3 beats:', await p.textContent('#bpbHint'));
  await p.click('#bpb button[data-b="0"]'); await p.waitForTimeout(800);
  console.log('split button:', await p.isVisible('#splitBtn'));
  await p.click('#splitBtn');
  await p.waitForFunction(() => /Split into parts\.|Couldn't split/.test(document.getElementById('status').textContent), null, { timeout: 300000 });
  console.log('split:', await p.textContent('#status'), '|', await p.textContent('#stemInfo'));
  await p.click('#saveYarg');
  await p.waitForFunction(() => /Saved|Couldn/.test(document.getElementById('status').textContent), null, { timeout: 60000 });
  console.log('save:', await p.textContent('#status'));
  console.log('errors:', errs.join('; ') || 'none');
  await b.close();
  process.exit(errs.length ? 1 : 0);
})();
