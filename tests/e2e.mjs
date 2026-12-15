import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const ROOT = process.cwd();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function startStaticServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '/').split('?')[0];
      const safePath = reqPath === '/' ? '/index.html' : reqPath;
      const fullPath = path.join(ROOT, safePath);
      if (!fullPath.startsWith(ROOT) || !fs.existsSync(fullPath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(fullPath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function findBrowserExecutable() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chrome or Edge executable found for E2E tests.');
}

async function run() {
  const { server, url } = await startStaticServer();
  const executablePath = findBrowserExecutable();
  const browser = await chromium.launch({ executablePath, headless: true });

  const errors = [];
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    acceptDownloads: true,
  });
  const page = await context.newPage();

  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  try {
    await page.goto(url, { waitUntil: 'networkidle' });

    // 1. Verify IST clock, 5AM branding, and absence of US call inputs/blocks
    const clockText = await page.textContent('#liveClockIST');
    assert.match(clockText, /IST$/);
    assert.equal(await page.textContent('.brand-title'), '5AM Club');
    assert.equal(await page.locator('#callsMadeInput').count(), 0);
    assert.equal(await page.locator('#minCallsInput').count(), 0);
    assert.equal(await page.locator('[data-block-id="lead_calls"]').count(), 0);
    assert.equal(await page.textContent('#dailyScoreValue'), '0');

    // Verify mobile layout has zero horizontal overflow
    const mobileOverflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }));
    assert.ok(
      mobileOverflow.scrollW <= mobileOverflow.innerW,
      `Mobile horizontal overflow detected: ${JSON.stringify(mobileOverflow)}`
    );

    // 2. Verify initial empty charts start at zero (3 time slices: Workout, Studies, Build)
    const initialDayTime = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('dayTimeChart'));
    assert.deepEqual(initialDayTime.datasets[0].data, [0, 0, 0]);

    // Switch through Week, Month, Compare on empty state cleanly
    await page.click('#tabBtnWeek');
    const emptyWeekTime = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('weekTimeChart'));
    assert.deepEqual(emptyWeekTime.datasets[0].data, [0, 0, 0]);

    await page.click('#tabBtnMonth');
    const emptyMonthTime = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('monthTimeChart'));
    assert.deepEqual(emptyMonthTime.datasets[0].data, [0, 0, 0]);

    await page.click('#tabBtnCompare');
    const emptyCompareBar = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('compareBarChart'));
    assert.equal(emptyCompareBar.datasets[0].data.length, 6);
    assert.equal(emptyCompareBar.datasets[1].data.length, 6);

    await page.click('#tabBtnToday');

    // 3. Add real data on Today (5 AM wake-up) & verify charts update dynamically
    await page.click('[data-wake-preset="05:00"]');
    await page.click('[data-sleep-preset="21:30"]');
    assert.match(await page.textContent('#wakeTargetBadge'), /Hit 5 AM/);

    // Check 3 routine blocks: wake, workout, studies
    await page.click('[data-block-id="wake"]');
    await page.click('[data-block-id="workout"]');
    await page.click('[data-block-id="studies"]');

    // Verify timestamp badge rendered on checked block
    const stampCount = await page.locator('.routine-item.done .stamp-pill').count();
    assert.equal(stampCount, 3, 'Each checked block should record an IST timestamp');

    // Verify daily score updated
    const scoreAfter3 = Number(await page.textContent('#dailyScoreValue'));
    assert.ok(scoreAfter3 > 0, `Expected positive daily score, got ${scoreAfter3}`);

    // Verify dayTimeChart auto-filled [45, 60, 0] and updates when build minutes added
    const afterBlocksTime = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('dayTimeChart'));
    assert.deepEqual(afterBlocksTime.datasets[0].data, [45, 60, 0]);

    await page.fill('#minBuildInput', '45');
    await page.dispatchEvent('#minBuildInput', 'input');
    const afterBuildTime = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('dayTimeChart'));
    assert.deepEqual(afterBuildTime.datasets[0].data, [45, 60, 45]);

    await page.fill('#dailyNoteInput', 'Hit 5:00 AM wake-up, finished morning workout & built responsive layout.');
    await page.dispatchEvent('#dailyNoteInput', 'input');

    // 4. Switch to Week tab and verify Week charts & KPIs updated
    await page.click('#tabBtnWeek');
    const weekTime = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('weekTimeChart'));
    assert.deepEqual(weekTime.datasets[0].data, [45, 60, 45]);
    const weekBlocks = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('weekBlocksChart'));
    assert.equal(weekBlocks.datasets[0].data[0], 3);
    const weekKpisText = await page.textContent('#weekKpiGrid');
    assert.match(weekKpisText, /5:00 AM/);
    assert.match(weekKpisText, /2\.5h/); // 45 + 60 + 45 = 150m = 2.5h total focus

    // 5. Switch to Month tab and verify Month charts & 5 AM streak updated
    await page.click('#tabBtnMonth');
    assert.equal(await page.textContent('#streak5AMCurrent'), '1');
    const monthTime = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('monthTimeChart'));
    assert.deepEqual(monthTime.datasets[0].data, [45, 60, 45]);

    // 6. Switch to Compare tab and verify Improvement Donut + 6-Metric Bar Chart updated
    await page.click('#tabBtnCompare');
    const impText = await page.textContent('#improvementPctValue');
    assert.equal(impText, '+100%');
    const impDonut = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('improvementDonutChart'));
    assert.ok(impDonut.datasets[0].data[0] > 0, 'Improvement donut positive slice should be > 0');

    // Toggle to Raw Values and verify exact bar values match our newly entered data
    await page.click('#barScaleRawBtn');
    const rawCompareBar = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('compareBarChart'));
    // [hoursBuilt(0.8), hoursStudied(1), workouts(1), totalFocusHours(2.5), wakeConsistency(100), avgDailyScore]
    assert.equal(rawCompareBar.datasets[1].data[0], 0.8);
    assert.equal(rawCompareBar.datasets[1].data[1], 1);
    assert.equal(rawCompareBar.datasets[1].data[2], 1);
    assert.equal(rawCompareBar.datasets[1].data[3], 2.5);
    assert.equal(rawCompareBar.datasets[1].data[4], 100);

    // Check Compare Pace & Month toggles work cleanly
    await page.click('#cmpPaceFullBtn');
    await page.click('#cmpMonthBtn');
    await page.click('#cmpWeekBtn');
    await page.click('#cmpPaceSameBtn');

    // Add more build minutes on Today and verify Compare chart updates again!
    await page.click('#tabBtnToday');
    await page.click('[data-min-add="build"][data-val="30"]'); // 75 mins -> 1.3h built, 180m -> 3h focus
    await page.click('#tabBtnCompare');
    const updatedRawBar = await page.evaluate(() => window.Tracker.Charts.getChartSnapshot('compareBarChart'));
    assert.equal(updatedRawBar.datasets[1].data[0], 1.3);
    assert.equal(updatedRawBar.datasets[1].data[3], 3);

    // 7. Check Desktop viewport overflow & layout
    await page.setViewportSize({ width: 1280, height: 800 });
    const desktopOverflow = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
    }));
    assert.ok(
      desktopOverflow.scrollW <= desktopOverflow.innerW,
      `Desktop horizontal overflow detected: ${JSON.stringify(desktopOverflow)}`
    );

    // 8. Test Export -> Clear All -> Import -> Reload localStorage persistence
    await page.click('#openDataModalBtn');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#modalExportBtn'),
    ]);
    const tempBackupPath = path.join(ROOT, 'tests', '.tmp-backup.json');
    await download.saveAs(tempBackupPath);

    await page.click('#modalClearAllBtn');
    await page.click('#tabBtnToday');
    assert.equal(await page.textContent('#dailyScoreValue'), '0');

    await page.click('#openDataModalBtn');
    await page.setInputFiles('#importFileInput', tempBackupPath);
    await page.waitForSelector('#dataModal', { state: 'hidden' });

    // Reload page and confirm persistence
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal(await page.textContent('#dailyScoreValue'), String(scoreAfter3));
    assert.equal(await page.inputValue('#minBuildInput'), '75');
    assert.equal(await page.inputValue('#dailyNoteInput'), 'Hit 5:00 AM wake-up, finished morning workout & built responsive layout.');

    if (fs.existsSync(tempBackupPath)) fs.unlinkSync(tempBackupPath);

    // 9. Verify direct file:// open also works with zero CORS/runtime errors
    const fileUrl = pathToFileURL(path.join(ROOT, 'index.html')).href;
    const filePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const fileErrors = [];
    filePage.on('pageerror', (err) => fileErrors.push(err.message));
    filePage.on('console', (msg) => {
      if (msg.type() === 'error') fileErrors.push(msg.text());
    });
    await filePage.goto(fileUrl, { waitUntil: 'load' });
    await filePage.waitForSelector('#dailyScoreValue');
    const fileChart = await filePage.evaluate(() => window.Tracker.Charts.getChartSnapshot('dayTimeChart'));
    assert.ok(fileChart && fileChart.datasets[0].data.length === 3, 'file:// mode must load Chart.js cleanly');
    assert.deepEqual(fileErrors, [], `file:// mode errors: ${fileErrors.join('; ')}`);
    await filePage.close();

    assert.deepEqual(errors, [], `Console/page errors occurred: ${errors.join('; ')}`);
    console.log('ALL E2E CHECKS PASSED (mobile + desktop, 5 AM wake, no US calls, live chart updates, export/import, reload persistence, file:// mode).');
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
