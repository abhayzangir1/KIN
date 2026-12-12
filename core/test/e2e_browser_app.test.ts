// ============================================================================
// KIN END-TO-END BROWSER APPLICATION SMOKE TEST
// Launches the CoreServer, boots a headless Chromium browser instance via Puppeteer,
// navigates to the compiled UI, and verifies real DOM rendering, state hydration,
// and chat interaction.
// ============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import puppeteer, { Browser, BrowserContext, Page } from 'puppeteer-core';
import { CoreServer } from '../src/server/core_server.js';
import { SecretVault } from '../src/security/secret_vault.js';
import { CredentialScanner } from '../src/security/credential_scanner.js';
import { closeOwnedBrowser } from '../src/browser/close_browser.js';

const { releaseFixture } = vi.hoisted(() => ({ releaseFixture: {
  options: undefined as Partial<Parameters<typeof import('../src/security/release_update.js').checkSignedRelease>[0]> | undefined,
} }));
vi.mock('../src/security/release_update.js', async importOriginal => {
  const release = await importOriginal<typeof import('../src/security/release_update.js')>();
  return {
    ...release,
    checkSignedRelease: (options: Parameters<typeof release.checkSignedRelease>[0]) =>
      release.checkSignedRelease({ ...options, ...releaseFixture.options }),
    withVerifiedReleaseInstaller: (...[options, selection, deliver]: Parameters<typeof release.withVerifiedReleaseInstaller>) =>
      release.withVerifiedReleaseInstaller({ ...options, ...releaseFixture.options }, selection, deliver),
  };
});

describe('KIN End-to-End Browser Application Smoke Test', () => {
  const tempRoot = fs.realpathSync(process.env.KIN_BROWSER_FIXTURE_ROOT || os.tmpdir());
  let tempDir: string;
  let testDbPath: string;
  let server: CoreServer;
  let serverPort: number;
  let baseUrl: string;
  let ipcToken: string;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let downloadDir: string;
  let previewProbe: ReturnType<typeof createServer> | undefined;

  function findBrowserExecutable(): string {
    const configuredBrowser = process.env.KIN_BROWSER_PATH;
    if (configuredBrowser) {
      if (fs.existsSync(configuredBrowser)) return configuredBrowser;
      throw new Error(`KIN_BROWSER_PATH does not exist: ${configuredBrowser}`);
    }

    const candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) {
        return c;
      }
    }
    throw new Error('Chromium is required for the browser suite. Install Chrome or set KIN_BROWSER_PATH.');
  }

  beforeAll(async () => {
    const executablePath = findBrowserExecutable();
    const startup = new AbortController();
    const deadline = setTimeout(() => startup.abort(new Error('Chromium did not complete its startup handshake.')), 25_000);
    try {
      browser = await puppeteer.launch({
        executablePath,
        headless: true,
        pipe: true,
        waitForInitialPage: false,
        signal: startup.signal,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
      });
    } catch (cause) {
      throw new Error(`Could not launch the required Chromium browser at ${executablePath}.`, { cause });
    } finally {
      clearTimeout(deadline);
    }
  });

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(tempRoot, 'kin-e2e-browser-'));
    testDbPath = path.join(tempDir, 'kin_browser_test.sqlite');
    const fixtureRepo = path.join(tempDir, 'workspace');
    downloadDir = path.join(tempDir, 'downloads');
    fs.mkdirSync(fixtureRepo);
    fs.mkdirSync(downloadDir);
    vi.stubEnv('KIN_DATA_DIR', path.join(tempDir, 'data'));

    // Cold boot: instantiate CoreServer with IPC authentication enabled
    server = new CoreServer({
      port: 0,
      dbPath: testDbPath,
      requireIpcAuth: true,
      defaultRepoPath: fixtureRepo,
    });

    serverPort = await server.start();
    baseUrl = `http://127.0.0.1:${serverPort}`;
    ipcToken = server.getIpcAuthToken();

    context = await browser.createBrowserContext({ downloadBehavior: { policy: 'allow', downloadPath: downloadDir } });
    page = await context.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    page.setDefaultTimeout(10_000);
  });

  afterEach(async () => {
    try {
      if (context) await context.close();
    } finally {
      try {
        if (server) await server.stop();
      } finally {
        if (previewProbe) {
          const probe = previewProbe;
          previewProbe = undefined;
          await new Promise<void>(resolve => probe.close(() => resolve()));
        }
        releaseFixture.options = undefined;
        vi.unstubAllEnvs();
        const cleanup = fs.realpathSync(tempDir);
        expect(path.dirname(cleanup)).toBe(tempRoot);
        expect(path.basename(cleanup)).toMatch(/^kin-e2e-browser-/);
        await fs.promises.rm(cleanup, { recursive: true, force: true, maxRetries: 8 });
      }
    }
  });

  afterAll(async () => {
    if (browser) await closeOwnedBrowser(browser);
  });

  it('renders compiled production UI in real browser and hydrates initial state', async () => {
    // Capture console errors and failed responses from the page
    const consoleErrors: string[] = [];
    const failedUrls: Array<{ url: string; status: number }> = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        failedUrls.push({ url: res.url(), status: res.status() });
      }
    });

    // This fixture has no installed model. Skip the model setup overlay before exercising the workbench.
    await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
    // Pair with the launcher fragment and require the browser to open a real event stream.
    const targetUrl = `${baseUrl}/#token=${ipcToken}`;
    const [response, ticketResponse, eventResponse] = await Promise.all([
      page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }),
      page.waitForResponse((res) => new URL(res.url()).pathname === '/api/events/ticket'),
      page.waitForResponse((res) => new URL(res.url()).pathname === '/api/events'),
    ]);
    expect(response?.status()).toBe(200);
    expect(ticketResponse.status()).toBe(201);
    expect(eventResponse.status()).toBe(200);
    expect(eventResponse.headers()['content-type']).toContain('text/event-stream');
    const eventUrl = new URL(eventResponse.url());
    expect(eventUrl.searchParams.get('ticket')).toMatch(/^[\w-]{43}$/);
    expect(eventUrl.searchParams.has('token')).toBe(false);

    // 1. Verify root container rendered
    await page.waitForSelector('#root', { timeout: 10000 });
    const rootHtml = await page.$eval('#root', (el) => el.innerHTML);
    expect(rootHtml.length).toBeGreaterThan(50);

    // 2. Wait for state hydration and UI layout to mount
    // HeaderBar contains "KIN" brand title
    await page.waitForFunction(
      () => document.body.innerText.includes('KIN'),
      { timeout: 10000 }
    );

    const bodyText = await page.evaluate(() => document.body.innerText);
    expect(bodyText).toContain('KIN');

    // 3. Verify channel #general and default orchestrator @Boss message exist in the DOM
    await page.waitForFunction(
      () => document.body.innerText.includes('general') || document.body.innerText.includes('Boss'),
      { timeout: 10000 }
    );

    const finalBodyText = await page.evaluate(() => document.body.innerText);
    expect(finalBodyText).toMatch(/Boss|general/i);

    // 4. Verify message input box exists and is enabled
    const inputSelector = 'textarea, input[type="text"]';
    const inputElement = await page.$(inputSelector);
    expect(inputElement).not.toBeNull();

    // 5. Test typing into message box
    await inputElement?.type('Test prompt from automated browser harness');
    const inputValue = await page.evaluate((el: any) => el.value, inputElement);
    expect(inputValue).toBe('Test prompt from automated browser harness');

    const swarmButton = 'button[title="Open Swarm Map Hierarchy & Workforce Topology"]';
    await page.click(swarmButton);
    await page.waitForSelector('.agent-node-card', { visible: true });
    const zoomIn = 'button[title="Zoom In"]';
    const zoomValue = `${zoomIn} + button + div + span`;
    await page.click('button[title="Auto-fit all nodes to the canvas viewport"]');
    const initialZoom = await page.$eval(zoomValue, (element) => Number.parseInt(element.textContent || '', 10));
    await page.click(zoomIn);
    await page.waitForFunction((selector, previous) =>
      Number.parseInt(document.querySelector(selector)?.textContent || '', 10) === previous + 15, {}, zoomValue, initialZoom);
    await page.click('button[title^="Reset canvas zoom"]');
    await page.waitForFunction((selector, previous) =>
      Number.parseInt(document.querySelector(selector)?.textContent || '', 10) === previous, {}, zoomValue, initialZoom);
    await page.click('button[title="Close Swarm Map"]');
    await page.waitForSelector('.agent-node-card', { hidden: true });

    // 6. Verify zero fatal uncaught runtime script errors
    console.log('[BROWSER CONSOLE ERRORS]', consoleErrors);
    console.log('[BROWSER FAILED URLS]', failedUrls);
    const fatalErrors = consoleErrors.filter((e) => !e.includes('favicon.ico') && !e.includes('Ollama'));
    expect(fatalErrors.length).toBe(0);
  });

  it.each([1080, 1440])('keeps diagnostics and artifact controls independently clickable at %spx', async width => {
    await page.setViewport({ width, height: 900 });
    await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
    await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);
    if (width < 1100) {
      const inspector = 'button[title="Collapse Inspector Panel"]';
      await page.waitForSelector(inspector, { visible: true });
      await page.waitForFunction(selector => {
        const element = document.querySelector(selector);
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return element.contains(target);
      }, { timeout: 3000 }, inspector);
      await page.locator(inspector).click();
      await page.waitForSelector(inspector, { hidden: true });
    }
    await page.evaluate(() => (window as any).kinStore.setState({ systemHealth: {
      status: 'degraded', timestamp: Date.now(), checks: { storage: { status: 'warning' } },
      activeAlerts: ['Synthetic health warning'],
    } }));
    const dismiss = 'button[title="Dismiss alert"]';
    const artifacts = 'button[title="Open Artifacts & Review Pane"]';
    const close = 'button[title="Close artifacts pane"]';
    await page.waitForSelector(dismiss, { visible: true });
    await page.waitForSelector(artifacts, { visible: true });

    for (const selector of [dismiss, artifacts]) {
      expect(await page.$eval(selector, element => {
        const rect = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      }), `Pointer hit target for ${selector}`).toBe(true);
    }
    await page.locator(dismiss).click();
    await page.waitForSelector(dismiss, { hidden: true });
    expect(await page.$(close)).toBeNull();
    await page.locator(artifacts).click();
    await page.waitForSelector(close, { visible: true });
  });

  it('renders local attachments while keeping preview network requests on the KIN file API', async () => {
    await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
    await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });

    const htmlFilename = 'static-preview-fixture.html';
    const nonPdfFilename = 'wrong-file-type.pdf';
    const markdownFilename = 'markdown-preview-fixture.md';
    const receivedProbeRequests: string[] = [];
    const probe = createServer((request, response) => {
      receivedProbeRequests.push(request.url || '');
      response.writeHead(204).end();
    });
    previewProbe = probe;
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    const probeAddress = probe.address();
    if (!probeAddress || typeof probeAddress === 'string') throw new Error('The preview network fixture did not start');
    const htmlProbeUrl = `http://127.0.0.1:${probeAddress.port}/html`;
    const markdownProbeUrl = `http://127.0.0.1:${probeAddress.port}/markdown`;
    const remoteFilename = 'remote-reference.txt';
    const remoteUrl = 'https://attachments.example.invalid/remote-reference.txt';
    const embeddedFilename = 'embedded-wrong-file-type.pdf';
    const embeddedBase64 = Buffer.from('Plain text in an inline PDF attachment').toString('base64');
    const validPdfFilename = 'embedded-valid.pdf';
    const pdfObjects = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
    ];
    let pdf = '%PDF-1.4\n';
    const offsets = pdfObjects.map((body, index) => {
      const offset = pdf.length;
      pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
      return `${String(offset).padStart(10, '0')} 00000 n \n`;
    });
    const xrefOffset = pdf.length;
    pdf += `xref\n0 4\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    const probeRequests: string[] = [];
    page.on('request', (request) => {
      if ([markdownProbeUrl, remoteUrl].includes(request.url())) probeRequests.push(request.url());
    });
    const raster = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    const htmlPath = path.join(tempDir, htmlFilename);
    const nonPdfPath = path.join(tempDir, nonPdfFilename);
    const markdownPath = path.join(tempDir, markdownFilename);
    fs.writeFileSync(htmlPath, `<!doctype html>
      <style>#preview-heading { color: rgb(12, 34, 56); background-image: url('${htmlProbeUrl}'); }</style>
      <h1 id="preview-heading">Static preview fixture</h1>
      <img id="embedded-image" alt="Embedded image" src="${raster}">
      <img id="external-image" alt="Remote image" src="${htmlProbeUrl}">
      <a id="external-link" href="${htmlProbeUrl}">External link</a>
      <script>document.querySelector('h1').textContent = 'Script executed';</script>`);
    fs.writeFileSync(nonPdfPath, 'A plain text attachment without a PDF header.');
    fs.writeFileSync(markdownPath, `# Markdown fixture\n\n![Local raster](${raster})\n![Network reference](${markdownProbeUrl})\n[Manual reference](${markdownProbeUrl})`);

    await page.waitForFunction(() => Boolean((window as any).kinStore?.getState().activeProjectId));
    const input = await page.waitForSelector('input[type="file"]:has(+ button[title="Attach File to Chat & Project Uploads"])');
    if (!input) throw new Error('The chat attachment input did not render');
    const uploadNames = [htmlFilename, nonPdfFilename, markdownFilename];
    const uploads = uploadNames.map((filename) => page.waitForResponse((response) => {
      const request = response.request();
      return request.method() === 'POST'
        && response.url().endsWith('/uploads')
        && request.postData()?.includes(`"filename":"${filename}"`) === true;
    }));
    await input.uploadFile(htmlPath, nonPdfPath, markdownPath);
    for (const response of await Promise.all(uploads)) {
      expect(response.status(), await response.text()).toBe(201);
    }
    for (const filename of uploadNames) await page.waitForSelector(`[title="${filename}"]`);
    const sendResponse = page.waitForResponse((response) =>
      response.request().method() === 'POST' && response.url().endsWith('/messages')
    );
    const composer = await page.waitForSelector('textarea[placeholder^="Message #"]');
    if (!composer) throw new Error('The channel composer did not render');
    await composer.press('Enter');
    const posted = await sendResponse;
    expect(posted.status(), await posted.text()).toBe(201);
    const previewButton = `[title="Click to preview ${htmlFilename}"]`;
    await page.waitForSelector(previewButton, { visible: true });
    const modelNotice = await page.$('button[title="Dismiss notification"]');
    if (modelNotice) await modelNotice.click();
    const previewResponse = page.waitForResponse((response) =>
      response.request().method() === 'GET' && /\/uploads\/[^/]+\/download$/.test(response.url())
    );
    const previewTrigger = `${previewButton} + div button[title="Preview file"]`;
    await page.focus(previewTrigger);
    await page.keyboard.press('Enter');

    const dialog = `[role="dialog"][aria-label="File Preview: ${htmlFilename}"]`;
    await page.waitForSelector(dialog);
    expect((await previewResponse).status()).toBe(200);
    const selector = `${dialog} iframe[title="${htmlFilename}"][srcdoc]`;
    const iframe = await page.waitForSelector(selector);
    if (!iframe) throw new Error('The HTML preview iframe did not render');
    expect(await iframe.evaluate((element) => element.getAttribute('sandbox'))).toBe('');
    const frame = await iframe.contentFrame();
    if (!frame) throw new Error('The HTML preview iframe did not load');
    await frame.waitForSelector('#preview-heading');
    await frame.waitForFunction(() => document.readyState === 'complete');
    expect(await frame.$eval('#preview-heading', (element) => element.textContent)).toBe('Static preview fixture');
    expect(await frame.$eval('#preview-heading', (element) => getComputedStyle(element).color)).toBe('rgb(12, 34, 56)');
    expect(await frame.$eval('#embedded-image', (element) => (element as HTMLImageElement).naturalWidth)).toBe(1);
    expect(await frame.$eval('#external-image', (element) => element.getAttribute('src'))).toBeNull();
    expect(await frame.$eval('#external-link', (element) => element.getAttribute('href'))).toBeNull();
    expect(receivedProbeRequests).toEqual([]);

    const closePreviewButton = 'button[title="Close Preview (Esc)"]';
    expect(await page.$eval(closePreviewButton, (element) => element === document.activeElement)).toBe(true);
    await page.keyboard.press('Tab');
    expect(await page.$eval(`${dialog} button`, (element) => element === document.activeElement)).toBe(true);
    await page.keyboard.down('Shift');
    await page.keyboard.press('Tab');
    await page.keyboard.up('Shift');
    expect(await page.$eval(closePreviewButton, (element) => element === document.activeElement)).toBe(true);
    await page.keyboard.press('Escape');
    await page.waitForSelector(dialog, { hidden: true });
    expect(await page.$eval(previewTrigger, (element) => element === document.activeElement)).toBe(true);

    const pdfTrigger = await page.waitForSelector(
      `button[aria-label="Preview ${nonPdfFilename}"]`,
      { visible: true },
    );
    if (!pdfTrigger) throw new Error('The invalid PDF attachment did not render');
    await pdfTrigger.evaluate(element => element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }));
    await page.waitForFunction(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }, {}, pdfTrigger).catch(async cause => {
      const hit = await pdfTrigger.evaluate(element => {
        const { x, y, width, height } = element.getBoundingClientRect();
        const covering = document.elementFromPoint(x + width / 2, y + height / 2);
        return { x, y, width, height, tag: covering?.tagName, role: covering?.getAttribute('role'), className: covering?.getAttribute('class') };
      });
      throw new Error(`The invalid PDF preview button did not receive pointer input. Hit test: ${JSON.stringify(hit)}`, { cause });
    });
    await pdfTrigger.click();
    const pdfDialog = `[role="dialog"][aria-label="File Preview: ${nonPdfFilename}"]`;
    await page.waitForFunction(selector =>
      document.querySelector(selector)?.textContent?.includes('File does not contain a PDF header'), {}, pdfDialog);
    expect(await page.$(`${pdfDialog} iframe[title="${nonPdfFilename}"]`)).toBeNull();

    await page.keyboard.press('Escape');
    await page.waitForSelector(pdfDialog, { hidden: true });
    await page.focus(`button[aria-label="Preview ${markdownFilename}"]`);
    await page.keyboard.press('Enter');
    const markdownDialog = `[role="dialog"][aria-label="File Preview: ${markdownFilename}"]`;
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes('image requires embedded raster data: Network reference'), {}, markdownDialog);
    await page.waitForFunction(selector => {
      const image = document.querySelector<HTMLImageElement>(`${selector} img[alt="Local raster"]`);
      return image?.complete && image.naturalWidth === 1;
    }, {}, markdownDialog);
    expect(await page.$(`${markdownDialog} img[alt="Network reference"]`)).toBeNull();
    expect(await page.$eval(`${markdownDialog} a[href="${markdownProbeUrl}"]`, anchor => anchor.textContent)).toContain('Manual reference');

    await page.keyboard.press('Escape');
    await page.waitForSelector(markdownDialog, { hidden: true });
    const postedReference = await page.evaluate(async (attachments) => {
      const { activeChannelId } = (window as any).kinStore.getState();
      return (await fetch(`/api/channels/${encodeURIComponent(activeChannelId)}/messages`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'File reference fixtures', metadata: { attachments } }),
      })).status;
    }, [
      { id: 'remote-reference', filename: remoteFilename, url: remoteUrl, mimeType: 'text/plain' },
      { id: 'embedded-pdf-fixture', filename: embeddedFilename, contentBase64: embeddedBase64, mimeType: 'application/pdf' },
      { id: 'valid-embedded-pdf', filename: validPdfFilename, contentBase64: Buffer.from(pdf).toString('base64'), mimeType: 'application/pdf' },
    ]);
    expect(postedReference).toBe(201);
    const remoteControl = `button[aria-label="Preview ${remoteFilename}"]`;
    await page.waitForSelector(remoteControl, { visible: true });
    await page.focus(remoteControl);
    await page.keyboard.press('Enter');
    const remoteDialog = `[role="dialog"][aria-label="File Preview: ${remoteFilename}"]`;
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes('Blocked Unsafe Preview URL'), {}, remoteDialog);
    expect(probeRequests).toEqual([]);

    await page.keyboard.press('Escape');
    await page.waitForSelector(remoteDialog, { hidden: true });
    await page.focus(`button[aria-label="Preview ${embeddedFilename}"]`);
    await page.keyboard.press('Enter');
    const embeddedDialog = `[role="dialog"][aria-label="File Preview: ${embeddedFilename}"]`;
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes('File does not contain a PDF header'), {}, embeddedDialog);
    expect(await page.$(`${embeddedDialog} iframe`)).toBeNull();

    await page.keyboard.press('Escape');
    await page.waitForSelector(embeddedDialog, { hidden: true });
    await page.focus(`button[aria-label="Preview ${validPdfFilename}"]`);
    await page.keyboard.press('Enter');
    const pdfViewer = `iframe[title="${validPdfFilename}"][src^="blob:"]`;
    await page.waitForSelector(pdfViewer);
    expect(await page.$eval(pdfViewer, async frame => (await fetch((frame as HTMLIFrameElement).src)).text())).toBe(pdf);
    expect(receivedProbeRequests).toEqual([]);
  });

  it('pairs a new browser and runs a command with the keyboard', async () => {
    await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    const pairing = '[role="dialog"][aria-labelledby="kin-pairing-title"]';
    const input = `${pairing} input[aria-label="IPC pairing token"]`;
    const pair = async (token: string) => {
      await page.locator(input).fill(token);
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/system/health'
          && response.request().headers().authorization === `Bearer ${token}`),
        page.locator(`${pairing} button[type="submit"]`).click(),
      ]);
      return response.status();
    };
    expect(await pair('incorrect-pairing-fixture')).toBe(401);
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes('Token rejected'), {}, pairing);
    expect(await pair(ipcToken)).toBe(200);
    await page.waitForSelector(pairing, { hidden: true });
    expect(new URL(page.url()).hash).toBe('');
    await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);
    const palette = '[role="dialog"][aria-label="Command Palette"]';
    const search = `${palette} input[aria-label="Search commands"]`;
    const openPalette = async () => {
      await page.keyboard.down(process.platform === 'darwin' ? 'Meta' : 'Control');
      try {
        await page.keyboard.press('k');
      } finally {
        await page.keyboard.up(process.platform === 'darwin' ? 'Meta' : 'Control');
      }
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, search);
    };

    await openPalette();
    await page.keyboard.type('no-matching-command-fixture');
    await page.waitForFunction(selector => document.querySelector(selector)?.textContent?.includes('No matching commands'), {}, palette);
    await page.keyboard.press('Enter');
    expect(await page.$(palette)).not.toBeNull();
    await page.keyboard.press('Escape');
    await page.waitForSelector(palette, { hidden: true });

    await openPalette();
    await page.hover(`${palette} [data-cmd-index="5"]`);
    await page.keyboard.type('Open Settings');
    expect(await page.$eval(search, element => (element as HTMLInputElement).value)).toBe('Open Settings');
    await page.waitForFunction(selector => document.querySelector(`${selector} [data-cmd-index="0"]`)?.textContent?.includes('Open Settings'), {}, palette);
    await page.keyboard.press('Enter');
    const settings = '[role="dialog"][aria-label="System Settings & Preferences"]';
    await page.waitForSelector(settings, { visible: true });
    await page.waitForSelector(palette, { hidden: true });
    await page.keyboard.press('Escape');
    await page.waitForSelector(settings, { hidden: true });

    expect(await page.evaluate(() => [localStorage, sessionStorage].some(storage =>
      ['kin_ipc_token', 'ipc_token'].some(key => storage.getItem(key) !== null),
    ))).toBe(false);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector(pairing, { visible: true });
    expect(await pair(ipcToken)).toBe(200);
    await page.waitForSelector(pairing, { hidden: true });
  });

  it('refreshes the displayed agent model status after prompt consent changes', async () => {
    const boss = server.agentRepo.getIdentity('agent-boss')!;
    const modelId = 'test-readiness/fixture';
    server.modelGateway.registerCustomProvider('test-readiness', 'https://kin-readiness.invalid/v1', 'managed');
    server.agentRepo.updateAgentModelConfig(boss.id, modelId);

    const waitForStatus = (status: string) => page.waitForFunction((id, expected) =>
      (window as any).kinStore?.getState().agents.some((agent: any) => agent.id === id && agent.modelStatus === expected),
    {}, boss.id, status);
    const updateConsent = async (masterEgressEnabled: boolean, allowPrompts: boolean) => {
      const response = await fetch(`${baseUrl}/api/settings/egress`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-ipc-token': ipcToken },
        body: JSON.stringify({ masterEgressEnabled, allowPrompts }),
      });
      expect(response.status).toBe(200);
    };

    const events = page.waitForResponse(response => new URL(response.url()).pathname === '/api/events');
    await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
    expect((await events).status()).toBe(200);
    await waitForStatus('egress_blocked');
    await updateConsent(true, true);
    await waitForStatus('credential_required');
    await updateConsent(true, false);
    await waitForStatus('egress_blocked');
  });

  it('shows this month’s credential balance and updates it when usage exhausts the quota', async () => {
    const fixtureKey = 'quota-browser-fixture-key';
    const endpoint = createServer((req, res) => {
      req.resume();
      if (req.headers.authorization !== `Bearer ${fixtureKey}`) return res.writeHead(401).end();
      if (req.url === '/v1/models') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":[{"id":"quota-fixture"}]}');
      }
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        choices: [{ message: { content: 'Quota test reply' } }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      }));
    });
    await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
    try {
      const address = endpoint.address();
      if (!address || typeof address === 'string') throw new Error('Missing quota fixture address');
      const request = (path: string, body: unknown) => fetch(`${baseUrl}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ipc-token': ipcToken }, body: JSON.stringify(body),
      });
      const created = await request('/api/settings/credentials', {
        provider: 'openai', keyName: 'Quota browser fixture', apiKey: fixtureKey,
        baseUrl: `http://127.0.0.1:${address.port}/v1`, monthlyQuotaTokens: 10, scopedAgentIds: ['agent-boss'],
      });
      expect(created.status).toBe(201);
      const { credential } = await created.json();
      const now = new Date();
      const previousMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
      server.getDatabase().execute('UPDATE managed_credentials SET usage_month_start = ?, current_spend_tokens = 10 WHERE id = ?',
        previousMonth, credential.id);

      await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
      const events = page.waitForResponse(response => new URL(response.url()).pathname === '/api/events');
      await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
      expect((await events).status()).toBe(200);
      await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);
      const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.down(modifier);
      try { await page.keyboard.press('k'); } finally { await page.keyboard.up(modifier); }
      await page.locator('input[aria-label="Search commands"]').fill('Open Settings');
      await page.waitForFunction(() => document.querySelector('[aria-label="Command Palette"] [data-cmd-index="0"]')?.textContent?.includes('Open Settings'));
      await page.keyboard.press('Enter');
      await page.locator('button ::-p-text(BYOK Credentials)').click();
      const tab = '[aria-label="System Settings & Preferences"]';
      await page.waitForFunction(selector => document.querySelector<HTMLElement>(selector)?.innerText.includes('This month: 0 / 10 tokens'), {}, tab);

      const invoked = await request('/api/system/model/invoke', { modelId: 'openai/quota-fixture', messages: [{ role: 'user', content: 'Quota fixture request' }] });
      expect(invoked.status).toBe(200);
      expect(await invoked.json()).toMatchObject({ content: 'Quota test reply' });
      await page.waitForFunction(selector => {
        const content = document.querySelector<HTMLElement>(selector)?.innerText;
        return content?.includes('This month: 10 / 10 tokens') && content.includes('Quota exhausted');
      }, {}, tab);
    } finally {
      await new Promise<void>(resolve => endpoint.close(() => resolve()));
    }
  });

  it('lets an operator select an unverified custom model without claiming it was validated', async () => {
    const modelId = 'picker-custom/fixture';
    const modelName = 'Manual picker fixture';
    const endpoint = createServer((_req, res) => res.writeHead(503).end());
    await new Promise<void>((resolve, reject) => {
      endpoint.once('error', reject);
      endpoint.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = endpoint.address();
      if (!address || typeof address === 'string') throw new Error('Missing fixture address');
      const registration = await fetch(`${baseUrl}/api/models/custom`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ipc-token': ipcToken },
        body: JSON.stringify({ modelId, name: modelName, baseUrl: `http://127.0.0.1:${address.port}/v1` }),
      });
      expect(registration.status).toBe(201);
      expect(await registration.json()).toMatchObject({ model: { id: modelId, validated: false } });

      await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
      await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
      await page.locator('button[title="Open Team Workforce & Specialist Registry"]').click();
      const team = '[role="dialog"][aria-label="Team Workforce Hub"]';
      await page.locator(`${team} button[title^="Model:"]`).click();
      const picker = '[role="dialog"][aria-labelledby="kin-model-selector-title"]';
      const row = await page.waitForSelector(`${picker} [title="Select ${modelName}"]`, { visible: true });
      expect(await row?.evaluate(element => element.textContent)).toContain('Custom, unverified');
      const changed = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/api/agents/agent-boss'));
      await page.locator(`${picker} [title="Select ${modelName}"] button`).click();
      expect((await changed).status()).toBe(200);
      expect(server.agentRepo.getIdentity('agent-boss')?.activeModelId).toBe(modelId);
    } finally {
      await new Promise<void>(resolve => endpoint.close(() => resolve()));
    }
  });

  it('assigns a discovered model from Team through a reachable model dialog', async () => {
    const name = 'team-model-fixture:latest';
    const toolsModel = 'tool-capable-fixture:latest';
    const ollama = vi.spyOn(server, 'getLocalOllamaModels').mockResolvedValue({ online: true, models: [name, toolsModel] });
    const catalog = vi.spyOn(server.modelGateway, 'describeOllamaModels').mockResolvedValue([
      { id: `ollama/${name}`, name: `Ollama ${name}`, provider: 'ollama' },
      { id: `ollama/${toolsModel}`, name: `Ollama ${toolsModel}`, provider: 'ollama', supportsTools: true, contextWindow: 4096 },
    ]);
    try {
      await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
      const teamLauncher = 'button[title="Open Team Workforce & Specialist Registry"]';
      const team = '[role="dialog"][aria-label="Team Workforce Hub"]';
      const picker = '[role="dialog"][aria-modal="true"][aria-labelledby="kin-model-selector-title"]';
      const selectBossModel = async () => {
        await page.locator(teamLauncher).click();
        await page.locator(`${team} button[title^="Model:"]`).click();
        await page.waitForSelector(picker, { visible: true });
        await page.waitForSelector(team, { hidden: true });
      };
      await page.waitForFunction(() => (window as any).kinStore?.getState().availableModels.some((model: any) => model.id === 'ollama/team-model-fixture:latest'));
      await selectBossModel();
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, `${picker} input[aria-label="Search models"]`);
      const unknown = `${picker} [title="Select Ollama ${name}"]`;
      const supportsTools = `${picker} [title="Select Ollama ${toolsModel}"]`;
      const badge = '[title="Supports Function / Tool Calling"]';
      expect(await page.$eval(`${unknown} [title="Context Window Size"]`, node => node.textContent?.trim())).toBe('Unknown');
      expect(await page.$(`${unknown} ${badge}`)).toBeNull();
      await page.waitForSelector(`${supportsTools} ${badge}`, { visible: true });
      await page.locator(`${picker} button::-p-aria([name="Tools"][role="button"])`).click();
      await page.waitForSelector(unknown, { hidden: true });
      await page.waitForSelector(supportsTools, { visible: true });
      await page.keyboard.press('Escape');
      await page.waitForSelector(picker, { hidden: true });

      await selectBossModel();
      const [assignment] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'PATCH' &&
          new URL(response.url()).pathname === '/api/agents/agent-boss'),
        page.locator(`${picker} [title="Select Ollama ${name}"] button`).click(),
      ]);
      expect(assignment.status()).toBe(200);
      await page.waitForSelector(picker, { hidden: true });
      expect(server.getDatabase().queryOne(`SELECT active_model_id FROM agent_identities WHERE id = 'agent-boss'`))
        .toEqual({ active_model_id: `ollama/${name}` });
    } finally {
      catalog.mockRestore();
      ollama.mockRestore();
    }
  });

  it('opens first-run setup when Ollama is reachable with zero installed models', async () => {
    const localModels = vi.spyOn(server, 'getLocalOllamaModels').mockResolvedValue({ online: true, models: [] });
    try {
      await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
      const setup = '[role="dialog"][aria-labelledby="kin-onboarding-title"]';
      await page.waitForSelector(setup, { visible: true });
      await page.waitForFunction(selector =>
        document.querySelector(selector)?.textContent?.includes('Ollama online (0 models detected)'), {}, setup);
      const pull = page.waitForResponse(response => response.request().method() === 'POST'
        && response.url().endsWith('/api/system/ollama/pull'));
      await page.locator(`${setup} button[type="submit"]`).click();
      expect((await pull).status()).toBe(403);
      await page.waitForFunction(selector =>
        document.querySelector(selector)?.textContent?.includes('Enable external network access'), {}, setup);
      await page.keyboard.press('Escape');
      await page.waitForSelector(setup, { hidden: true });
    } finally {
      localModels.mockRestore();
    }
  });

  it('creates a default-deny credential and tests a vault-backed HTTP connector from the workbench', async () => {
    const token = 'browser-connector-fixture-185c';
    const appNetworkRequests: string[] = [];
    const appReads: string[] = [];
    const appPages: Array<string | undefined> = [];
    const stalledRead = Promise.withResolvers<void>();
    let stalledReadClosed = false;
    const endpoint = createServer(async (req, res) => {
      if (req.url === '/app-image') appNetworkRequests.push(req.url);
      if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
      if (req.method !== 'POST') return res.writeHead(405).end();
      let input = '';
      for await (const chunk of req) input += chunk;
      const { id, method, params } = JSON.parse(input);
      if (id === undefined) return res.writeHead(202).end();
      let result: object;
      switch (method) {
        case 'initialize':
          result = { protocolVersion: '2024-11-05', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'fixture', version: '1' } };
          break;
        case 'resources/list':
          appPages.push(params.cursor);
          result = params.cursor === 'second-page' ? { resources: [
            { uri: 'ui://fixture/two', name: 'Second app', mimeType: 'text/html' },
            { uri: 'ui://fixture/slow', name: 'Slow app', mimeType: 'text/html' },
          ] } : { nextCursor: 'second-page', resources: [
            { uri: 'file:///guide', name: 'Guide', mimeType: 'text/html' },
            { uri: 'ui://fixture/one', name: 'First app', mimeType: 'text/html;profile=mcp-app' },
          ] };
          break;
        case 'resources/read': {
          appReads.push(params.uri);
          if (params.uri === 'ui://fixture/slow') {
            res.once('close', () => { stalledReadClosed = true; });
            stalledRead.resolve();
            return;
          }
          const address = endpoint.address() as { port: number };
          result = { contents: [{ uri: params.uri, mimeType: 'text/html',
            text: `<h1>${params.uri === 'ui://fixture/one' ? 'First app' : 'Second app'}</h1><img alt="External image" src="http://127.0.0.1:${address.port}/app-image"><script>document.querySelector('h1').textContent = 'script ran'</script>` }] };
          break;
        }
        default: result = { tools: [{ name: 'health', inputSchema: { type: 'object' } }] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
    await new Promise<void>(resolve => endpoint.listen(0, '127.0.0.1', resolve));
    const endpointUrl = `http://127.0.0.1:${(endpoint.address() as { port: number }).port}/mcp`;
    const clickText = (label: string) => page.locator(`button ::-p-text(${label})`).click();
    const waitForApi = (pathname: string, method: string) => page.waitForResponse(response =>
      new URL(response.url()).pathname === pathname && response.request().method() === method);
    const openCommand = async (command: string) => {
      const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.down(modifier);
      try { await page.keyboard.press('k'); } finally { await page.keyboard.up(modifier); }
      await page.waitForFunction(() => document.activeElement?.matches('input[aria-label="Search commands"]'));
      await page.keyboard.type(command);
      await page.waitForFunction(label =>
        document.querySelector('[aria-label="Command Palette"] [data-cmd-index="0"]')?.textContent?.includes(label), {}, command);
      await page.keyboard.press('Enter');
    };

    let stage = 'open Credential Vault';
    try {
      await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
      await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean((window as any).kinStore?.getState().activeProjectId));
      await openCommand('Open Settings');
      await clickText('BYOK Credentials');
      await clickText('Add Provider Key');
      await page.select('#credential-provider', 'mcp');
      await page.locator('#credential-alias').fill('Browser fixture');
      await page.locator('#credential-secret').fill(token);
      const [createdResponse] = await Promise.all([
        waitForApi('/api/settings/credentials', 'POST'),
        clickText('Save Key to Vault'),
      ]);
      expect(createdResponse.status()).toBe(201);
      const { credential } = await createdResponse.json();
      expect(credential.scopedAgentIds).toEqual([]);

      await page.locator('button[title="Edit credential"]').click();
      await page.locator('input[placeholder="mcp:connector-name"]').fill('mcp:browser-http');
      const [edited] = await Promise.all([
        waitForApi(`/api/settings/credentials/${credential.id}`, 'PUT'),
        clickText('Update Key'),
      ]);
      expect(edited.status()).toBe(200);
      expect((await edited.json()).credential.scopedAgentIds).toEqual(['mcp:browser-http']);
      stage = 'open connector editor';
      await page.locator('[aria-label="Close Settings"]').click();
      await page.waitForSelector('[aria-label="System Settings & Preferences"]', { hidden: true });
      await openCommand('Open Connectors');
      await page.locator('[aria-labelledby="kin-connectors-title"] button[aria-label="Add connector"]').click();
      await page.waitForSelector('[aria-labelledby="connector-editor-title"]', { visible: true });
      stage = 'fill HTTP configuration';
      await page.locator('[aria-label="HTTP-SSE transport"]').click();
      await page.locator('input[placeholder="e.g. github, sqlite-prod, slack-bot"]').fill('browser-http');
      await page.locator('input[type="url"]').fill(endpointUrl);
      const headers = JSON.stringify({ Authorization: `Bearer {{vault:${credential.id}}}` });
      await page.locator('#connector-http-headers').fill(headers);
      stage = 'probe the draft configuration';
      const [draft] = await Promise.all([waitForApi('/api/mcp/connectors/test', 'POST'), clickText('Test Handshake')]);
      expect((await draft.json())).toMatchObject({ success: true, tools: ['health'] });
      stage = 'save HTTP connector';
      const [saved] = await Promise.all([waitForApi('/api/mcp/connectors/save', 'POST'), clickText('Save Connector')]);
      expect((await saved.json())).toMatchObject({
        success: true, connector: { name: 'browser-http', scope: 'project', hasHttpHeaders: true },
        connectors: expect.arrayContaining([expect.objectContaining({ name: 'browser-http', scope: 'project' })]),
      });
      await page.waitForSelector('#connector-http-headers', { hidden: true });
      stage = 'probe the saved connector';
      const savedButton = '[aria-labelledby="kin-connectors-title"] button[aria-label="Test browser-http (project)"]';
      await page.waitForSelector(savedButton, { visible: true });
      const [stored] = await Promise.all([
        waitForApi('/api/mcp/connectors/test', 'POST'),
        page.locator(savedButton).click(),
      ]);
      expect(stored.request().postData()).not.toContain(credential.id);
      expect((await stored.json())).toMatchObject({ success: true, tools: ['health'] });
      stage = 'read connector apps';
      const launcher = '[role="dialog"][aria-labelledby="kin-connectors-title"] button[aria-label="Open MCP Apps"]';
      const launchButton = await page.waitForSelector(launcher, { visible: true });
      if (!launchButton) throw new Error('The connector app launcher is unavailable');
      await page.waitForFunction(element => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }, { timeout: 4000 }, launchButton).catch(async cause => {
        const hit = await launchButton.evaluate(element => {
          const { x, y, width, height } = element.getBoundingClientRect();
          const describeElement = (node: Element) => ({ tag: node.tagName, classes: node.getAttribute('class'), pointerEvents: getComputedStyle(node).pointerEvents });
          return { x, y, width, height, button: describeElement(element), ancestors: [element.parentElement, element.parentElement?.parentElement].filter(Boolean).map(node => describeElement(node!)), covering: document.elementsFromPoint(x + width / 2, y + height / 2).slice(0, 5).map(describeElement) };
        });
        throw new Error(`The connector Apps button did not receive pointer input. Hit test: ${JSON.stringify(hit)}`, { cause });
      });
      await launchButton.click();
      const dialog = '[role="dialog"][aria-label="MCP Apps"]';
      await page.waitForSelector(dialog, { visible: true });
      const [listing] = await Promise.all([
        waitForApi('/api/mcp/apps', 'GET'), page.select(`${dialog} select[aria-label="MCP App connector"]`, 'browser-http'),
      ]);
      expect(listing.status(), await listing.text()).toBe(200);
      expect(await listing.json()).toEqual({ resources: [
        { uri: 'ui://fixture/one', name: 'First app' }, { uri: 'ui://fixture/two', name: 'Second app' },
        { uri: 'ui://fixture/slow', name: 'Slow app' },
      ] });
      expect(appPages).toEqual([undefined, 'second-page']);
      const resourcePicker = `${dialog} select[aria-label="App resource"]`;
      const assertApp = async (uri: string, label: string) => {
        const iframe = await page.waitForSelector(`${dialog} iframe[title="MCP App ${uri}"][sandbox=""]`);
        const frame = await iframe!.contentFrame();
        expect(await frame!.waitForSelector('h1')).toBeTruthy();
        expect(await frame!.$eval('h1', heading => heading.textContent)).toBe(label);
        expect(await frame!.$eval('img', image => image.getAttribute('src'))).toBeNull();
      };
      await assertApp('ui://fixture/one', 'First app');
      await page.select(resourcePicker, 'ui://fixture/two');
      await assertApp('ui://fixture/two', 'Second app');
      expect(appReads).toEqual(['ui://fixture/one', 'ui://fixture/two']);
      expect(appNetworkRequests).toEqual([]);
      await page.focus(resourcePicker);
      await page.keyboard.press('Tab');
      expect(await page.$eval(`${dialog} button`, element => element === document.activeElement)).toBe(true);
      await page.select(resourcePicker, 'ui://fixture/slow');
      await stalledRead.promise;
      await page.keyboard.press('Escape');
      await page.waitForSelector(dialog, { hidden: true });
      await vi.waitFor(() => expect(stalledReadClosed).toBe(true), 5_000);
      expect(await page.$eval(launcher, element => element === document.activeElement)).toBe(true);
    } catch (error) {
      const visibleDialogs = await page.$$eval('[role="dialog"]', dialogs =>
        dialogs.map(dialog => dialog.getAttribute('aria-label') ?? dialog.getAttribute('aria-labelledby')));
      throw new Error(`Connector browser flow failed at '${stage}'. Open dialogs: ${visibleDialogs.join(', ')}.`, { cause: error });
    } finally {
      endpoint.closeAllConnections();
      await new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
    }
  }, 30_000);

  it('starts browser OAuth from Connectors only after egress consent and presents a provider link', async () => {
    vi.stubEnv('KIN_GITHUB_CLIENT_ID', 'browser-oauth-fixture-client');
    vi.stubEnv('KIN_GITHUB_CLIENT_SECRET', 'private-browser-oauth-fixture-secret');
    const customConnector = await fetch(`${baseUrl}/api/mcp/connectors/save`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ipc-token': ipcToken },
      body: JSON.stringify({ scope: 'project', name: 'browser-oauth', config: { url: 'https://mcp.example.org/mcp' } }),
    });
    expect(customConnector.status).toBe(200);
    await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
    await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);

    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.down(modifier);
    try { await page.keyboard.press('k'); } finally { await page.keyboard.up(modifier); }
    await page.waitForFunction(() => document.activeElement?.matches('input[aria-label="Search commands"]'));
    await page.keyboard.type('Open Connectors');
    await page.waitForFunction(() => document.querySelector('[aria-label="Command Palette"] [data-cmd-index="0"]')?.textContent?.includes('Open Connectors'));
    await page.keyboard.press('Enter');
    const connectors = '[role="dialog"][aria-labelledby="kin-connectors-title"]';
    const endpoint = '/api/oauth/authorize/github';
    const signIn = async () => {
      const [response] = await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === endpoint),
        page.locator(`${connectors} button[aria-label="Sign in with GitHub"]`).click(),
      ]);
      return response;
    };
    expect((await signIn()).status()).toBe(403);
    expect(await page.$$(`${connectors} a[href^="https://github.com/login/oauth/authorize"]`)).toHaveLength(0);
    await page.locator(`${connectors} button[aria-label="Authorize browser-oauth (project)"]`).click();
    await page.locator(`${connectors} input::-p-aria(OAuth client ID)`).fill('public-test-client');
    const [customAuthorization] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/mcp/connectors/oauth/authorize'),
      page.locator(`${connectors} form button[type="submit"]`).click(),
    ]);
    expect(customAuthorization.status()).toBe(403);
    expect(await page.$$(`${connectors} form a`)).toHaveLength(0);
    const consent = await fetch(`${baseUrl}/api/settings/egress`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ipc-token': ipcToken },
      body: JSON.stringify({ masterEgressEnabled: true }),
    });
    expect(consent.status).toBe(200);
    const allowed = await signIn();
    expect(allowed.status()).toBe(200);
    expect(allowed.headers()['cache-control']).toBe('no-store');
    expect(JSON.parse(allowed.request().postData() ?? '{}')).toEqual({ openInSystemBrowser: false });
    const link = await page.waitForSelector(`${connectors} a[href^="https://github.com/login/oauth/authorize"]`, { visible: true });
    const href = await link!.evaluate(element => (element as HTMLAnchorElement).href);
    const authorization = new URL(href);
    expect(authorization.searchParams.get('client_id')).toBe('browser-oauth-fixture-client');
    expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
    expect(href).not.toContain('private-browser-oauth-fixture-secret');
    expect(await context.pages()).toHaveLength(1);
  });

  it('completes GitHub device sign-in from the Connectors UI without returning provider credentials', async () => {
    const hostLogin = { id: 'fixture-host-login', provider: 'github' as const, source: 'cli' as const,
      identifier: 'GitHub Fixture Login', maskedKey: 'fixture••••login', token: 'fixture-private-cli-token', alreadyImported: false };
    const hostScan = vi.spyOn(CredentialScanner, 'scanHostCredentials').mockReturnValue([hostLogin]);
    const providerToken = 'fixture-github-oauth-credential';
    const deviceCode = 'fixture-private-device-code';
    const nativeFetch = globalThis.fetch;
    const actualNow = Date.now.bind(Date);
    let timeOffset = 0;
    let polls = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => actualNow() + timeOffset);
    const provider = vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      if (String(url) === 'https://github.com/login/device/code') {
        return Promise.resolve(Response.json({
          device_code: deviceCode, user_code: 'TEST-CODE', verification_uri: 'https://github.com/login/device',
          expires_in: 900, interval: 5,
        }));
      }
      if (String(url) === 'https://github.com/login/oauth/access_token') {
        expect(JSON.parse(String(options?.body))).toMatchObject({ client_id: 'fixture-client', device_code: deviceCode });
        polls++;
        return Promise.resolve(Response.json(polls === 1
          ? { error: 'slow_down', interval: 10 }
          : { access_token: providerToken, refresh_token: 'fixture-private-refresh-token' }));
      }
      if (String(url).startsWith(baseUrl + '/')) return nativeFetch(url, options);
      return Promise.resolve(new Response(null, { status: 503 }));
    });
    vi.stubEnv('KIN_GITHUB_CLIENT_ID', 'fixture-client');
    const post = (endpoint: string, body: object = {}) => fetch(baseUrl + endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ipc-token': ipcToken }, body: JSON.stringify(body),
    });
    const startPath = '/api/oauth/github/device';
    let stage = 'open Connectors';
    try {
      expect((await post(startPath)).status).toBe(403);
      expect(provider.mock.calls.some(([url]) => String(url) === 'https://github.com/login/device/code')).toBe(false);
      expect((await post('/api/settings/egress', { masterEgressEnabled: true })).status).toBe(200);
      await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
      await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);
      const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
      await page.keyboard.down(modifier);
      await page.keyboard.press('k');
      await page.keyboard.up(modifier);
      const search = 'input[aria-label="Search commands"]';
      await page.waitForFunction(selector => document.activeElement?.matches(selector), {}, search);
      await page.keyboard.type('Open Connectors');
      await page.waitForFunction(() => document.querySelector('[aria-label="Command Palette"] [data-cmd-index="0"]')?.textContent?.includes('Open Connectors'));
      await page.keyboard.press('Enter');
      const connectors = '[role="dialog"][aria-labelledby="kin-connectors-title"]';
      await page.waitForSelector(connectors, { visible: true });
      const signInSelector = `${connectors} button[title="Sign in with GitHub Device Flow"]`;
      const clickVisibleButton = async (selector: string) => {
        const button = await page.waitForSelector(selector, { visible: true });
        if (!button) throw new Error(`Missing Connectors button ${selector}`);
        try {
          await button.evaluate(element => element.scrollIntoView({ behavior: 'instant', block: 'center' }));
          const point = await page.waitForFunction(element => {
            if ((element as HTMLButtonElement).disabled) return false;
            const bounds = element.getBoundingClientRect();
            const x = bounds.x + bounds.width / 2;
            const y = bounds.y + bounds.height / 2;
            return element.contains(document.elementFromPoint(x, y)) ? { x, y } : false;
          }, {}, button);
          try {
            const coordinates = await point.jsonValue();
            if (!coordinates) throw new Error(`Connectors button ${selector} has no clickable point`);
            await page.mouse.click(coordinates.x, coordinates.y);
          } finally {
            await point.dispose();
          }
        } finally {
          await button.dispose();
        }
      };
      const start = async (attempt: string) => {
        stage = `start ${attempt} GitHub sign-in`;
        const [response] = await Promise.all([
          page.waitForResponse(response => new URL(response.url()).pathname === startPath),
          clickVisibleButton(signInSelector),
        ]);
        expect(response.status()).toBe(200);
        expect(response.headers()['cache-control']).toBe('no-store');
        const data = await response.json();
        expect(data).toMatchObject({ success: true, user_code: 'TEST-CODE', sessionId: expect.any(String) });
        expect(JSON.stringify(data)).not.toContain(deviceCode);
        await page.waitForFunction(() => document.body.textContent?.includes('TEST-CODE'));
        return data.sessionId as string;
      };
      const canceled = await start('first');
      expect(hostScan).not.toHaveBeenCalled();
      stage = 'cancel GitHub sign-in';
      const [cancel] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith(startPath + '/cancel')),
        clickVisibleButton(`${connectors} [aria-label="Cancel GitHub sign-in"]`),
      ]);
      expect(cancel.status()).toBe(200);
      expect((await post(startPath + '/poll', { sessionId: canceled })).status).toBe(404);
      const sessionId = await start('second');
      expect((await post(startPath + '/poll', { sessionId })).status).toBe(429);
      expect(polls).toBe(0);
      timeOffset += 5000;
      const verify = async () => {
        stage = 'verify GitHub sign-in';
        const verifyButton = `${connectors} button::-p-text(Verify Login)`;
        const [response] = await Promise.all([
          page.waitForResponse(response => response.url().endsWith(startPath + '/poll')),
          clickVisibleButton(verifyButton),
        ]);
        expect(response.status()).toBe(200);
        return response.json();
      };
      expect(await verify()).toEqual({ success: true, status: 'pending', retryAfter: 10 });
      expect((await post(startPath + '/poll', { sessionId })).status).toBe(429);
      timeOffset += 10_000;
      const previousToken = 'fixture-previous-device-credential';
      const previous = CredentialScanner.importCredential(server.getDatabase(), {
        provider: 'github', keyAlias: 'github-device-oauth', token: previousToken,
      });
      expect(previous.success).toBe(true);
      server.getDatabase().execute('UPDATE managed_credentials SET scoped_grants_json = ? WHERE id = ?', '["mcp"]', previous.id);
      const result = await verify();
      expect(result).toEqual({ success: true, status: 'authorized', credentialId: expect.any(String) });
      expect(result.credentialId).not.toBe(previous.id);
      expect((await post(startPath + '/poll', { sessionId })).status).toBe(404);
      expect(polls).toBe(2);
      const row = server.getDatabase().queryOne<{ secret_hash: string; scoped_grants_json: string }>(
        'SELECT secret_hash, scoped_grants_json FROM managed_credentials WHERE id = ?', result.credentialId,
      );
      expect(row?.secret_hash).toBeTruthy();
      expect(row?.secret_hash).not.toContain(providerToken);
      expect(SecretVault.getInstance().decrypt(row!.secret_hash)).toBe(providerToken);
      expect(row?.scoped_grants_json).toBe('[]');
      const oldRow = server.getDatabase().queryOne<{ secret_hash: string; scoped_grants_json: string }>(
        'SELECT secret_hash, scoped_grants_json FROM managed_credentials WHERE id = ?', previous.id,
      );
      expect(oldRow?.scoped_grants_json).toBe('["mcp"]');
      expect(SecretVault.getInstance().decrypt(oldRow!.secret_hash)).toBe(previousToken);
      await page.waitForFunction(() => !document.body.textContent?.includes('TEST-CODE'));
      stage = 'request a local credential scan';
      const [scan] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/api/settings/credentials/scan-host')),
        clickVisibleButton(`${connectors} button::-p-text(Scan Local Logins)`),
      ]);
      expect(scan.status()).toBe(200);
      expect(hostScan).toHaveBeenCalledTimes(1);
      expect(await scan.text()).not.toContain(hostLogin.token);
      stage = 'import the discovered login by ID';
      const [imported] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/api/settings/credentials/import-discovered')),
        clickVisibleButton(`${connectors} button::-p-text(Import All into Vault)`),
      ]);
      expect(JSON.parse(imported.request().postData() ?? '{}')).toEqual({ id: hostLogin.id });
      expect(imported.status()).toBe(200);
      const importedId = (await imported.json()).id;
      const importedRow = server.getDatabase().queryOne<{ secret_hash: string }>('SELECT secret_hash FROM managed_credentials WHERE id = ?', importedId);
      expect(importedRow?.secret_hash).toBeTruthy();
      expect(importedRow?.secret_hash).not.toContain(hostLogin.token);
      expect(SecretVault.getInstance().decrypt(importedRow!.secret_hash)).toBe(hostLogin.token);
      expect((await post('/api/settings/credentials/import-discovered', { id: hostLogin.id })).status).toBe(400);
    } catch (error) {
      throw new Error(`GitHub device acceptance failed during ${stage}`, { cause: error });
    } finally {
      hostScan.mockRestore();
      provider.mockRestore();
      now.mockRestore();
    }
  });

  it('loads every Appearance font from the workbench with all external requests blocked', async () => {
    const blocked: string[] = [];
    const fonts = new Set<string>();
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== baseUrl) {
        blocked.push(request.url());
        return request.abort();
      }
      return request.continue();
    });
    page.on('response', response => {
      if (response.ok() && response.headers()['content-type'] === 'font/woff2') {
        fonts.add(new URL(response.url()).pathname);
      }
    });
    await page.evaluateOnNewDocument(() => {
      localStorage.setItem('kin_onboarding_dismissed', '1');
      localStorage.setItem('kin_master_egress_enabled', 'true');
    });
    await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);
    const modelNotice = await page.$('button[title="Dismiss notification"]');
    if (modelNotice) await modelNotice.click();
    await page.locator('button[title="Open System Settings & Preferences"]').click();
    await page.locator('::-p-aria(Appearance & Theme)').click();
    for (const [label, family, asset] of [
      ['Inter', 'Inter Variable', 'inter'],
      ['Plus Jakarta Sans', 'Plus Jakarta Sans Variable', 'plus-jakarta-sans'],
      ['Outfit', 'Outfit Variable', 'outfit'],
      ['Geist Sans', 'Geist Variable', 'geist'],
      ['JetBrains Mono', 'JetBrains Mono Variable', 'jetbrains-mono'],
    ]) {
      await page.locator(`button[aria-label="${label}"]`).click();
      await page.waitForFunction(name => document.body.style.fontFamily.includes(name), {}, family);
      const loaded = await page.evaluate(async name => {
        const faces = await document.fonts.load(`600 16px "${name}"`, 'KIN test');
        return faces.some(face => face.status === 'loaded');
      }, family);
      expect(loaded, family).toBe(true);
      expect([...fonts].some(route => route.startsWith(`/assets/${asset}-latin-wght-normal-`)), family).toBe(true);
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    const pairing = '[role="dialog"][aria-labelledby="kin-pairing-title"]';
    await page.waitForFunction(() => document.body.style.fontFamily.includes('JetBrains Mono Variable'));
    await page.locator(`${pairing} input[aria-label="IPC pairing token"]`).fill(ipcToken);
    await page.locator(`${pairing} button[type="submit"]`).click();
    await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);
    await page.evaluate(async () => { await document.fonts.ready; });
    expect(blocked).toEqual([]);
  }, 30_000);

  it('saves only edited consent fields and reports a failed revocation in Settings', async () => {
    const endpoint = '/api/settings/egress';
    const responseFor = (method: string) => page.waitForResponse(response =>
      new URL(response.url()).pathname === endpoint && response.request().method() === method);
    await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
    await page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);
    const modelNotice = await page.$('button[title="Dismiss notification"]');
    if (modelNotice) await modelNotice.click();
    await page.locator('button[title="Open System Settings & Preferences"]').click();
    const [loaded] = await Promise.all([
      responseFor('GET'),
      page.locator('::-p-aria(Cloud Egress Consent)').click(),
    ]);
    expect(loaded.status()).toBe(200);
    expect(await loaded.json()).toMatchObject({ consent: { masterEgressEnabled: false, allowPrompts: true } });
    const change = async (selector: string) => {
      const [response] = await Promise.all([responseFor('POST'), page.locator(selector).click()]);
      return response;
    };
    const db = server.getDatabase();
    db.execute(`CREATE TRIGGER fail_initial_consent_write BEFORE INSERT ON memories
      WHEN NEW.scope = 'global' AND NEW.scope_id = 'system' AND NEW.key = 'egress_consent'
      BEGIN SELECT RAISE(ABORT, 'fixture consent write failure'); END`);
    const rejected = await change('::-p-aria(Authorize Cloud Egress)');
    expect(rejected.status()).toBe(500);
    expect(await rejected.json()).toMatchObject({ success: false, consent: { masterEgressEnabled: false } });
    db.execute('DROP TRIGGER fail_initial_consent_write');
    expect((await change('::-p-aria(Authorize Cloud Egress)')).status()).toBe(200);

    // A change from another client remains in effect when this window saves a category.
    const disabled = await fetch(`${baseUrl}${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-ipc-token': ipcToken },
      body: JSON.stringify({ masterEgressEnabled: false }),
    });
    expect(disabled.status).toBe(200);
    const edited = await change('input[aria-label="User prompts"]');
    expect(JSON.parse(edited.request().postData() ?? '{}')).toEqual({ allowPrompts: false });
    expect(await edited.json()).toMatchObject({ consent: { masterEgressEnabled: false, allowPrompts: false } });
    expect((await change('::-p-aria(Authorize Cloud Egress)')).status()).toBe(200);

    const persisted = () => JSON.parse(db.queryOne<{ value_json: string }>(
      "SELECT value_json FROM memories WHERE scope = 'global' AND scope_id = 'system' AND key = 'egress_consent'"
    )!.value_json);
    db.execute(`CREATE TRIGGER fail_consent_write BEFORE UPDATE ON memories
      WHEN NEW.scope = 'global' AND NEW.scope_id = 'system' AND NEW.key = 'egress_consent'
      BEGIN SELECT RAISE(ABORT, 'fixture consent write failure'); END`);
    const failed = await change('::-p-aria(Disable Cloud Egress)');
    expect(failed.status()).toBe(500);
    expect(await failed.json()).toMatchObject({ success: false, consent: { masterEgressEnabled: false } });
    await page.waitForFunction(() => document.body.textContent?.includes('KIN could not save the revocation'));
    expect(persisted().masterEgressEnabled).toBe(true);

    db.execute('DROP TRIGGER fail_consent_write');
    await page.locator('button[title="Immediately revoke all consents"]').click();
    const retried = await change('::-p-aria(Revoke All Egress)');
    expect(retried.status()).toBe(200);
    expect(persisted()).toEqual({
      masterEgressEnabled: false, allowPrompts: false, allowSharedMemory: false,
      allowPrivateNotes: false, allowDirectMessages: false, allowWebSearchContext: false,
    });
  }, 30_000);

  it('verifies update downloads and stages a real SQLite snapshot from Settings', async () => {
    await page.evaluateOnNewDocument(() => localStorage.setItem('kin_onboarding_dismissed', '1'));
    const waitForApi = (pathname: string) => page.waitForResponse(response => new URL(response.url()).pathname === pathname)
      .catch(cause => { throw new Error(`The browser did not receive ${pathname}`, { cause }); });
    const [, state] = await Promise.all([
      page.goto(`${baseUrl}/#token=${ipcToken}`, { waitUntil: 'domcontentloaded' }),
      waitForApi('/api/state'),
    ]);
    expect(state.status()).toBe(200);
    await page.waitForFunction(() => (window as any).kinStore?.getState().isConnected === true);
    const modelNotice = await page.$('button[title="Dismiss notification"]');
    if (modelNotice) await modelNotice.click();
    const launcher = 'button[title="Open System Settings & Preferences"]';
    await page.waitForFunction((selector) => {
      const button = document.querySelector(selector);
      if (!button) return false;
      const bounds = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
    }, {}, launcher);
    await page.locator(launcher).click();
    const settings = '[role="dialog"][aria-label="System Settings & Preferences"]';
    await page.waitForSelector(settings, { visible: true });
    // The confirmation dialog scales in. Wait for the button's bounding box to settle before clicking.
    const clickButton = (label: string, scope = settings) =>
      page.locator(`${scope} ::-p-aria([name=${JSON.stringify(label)}][role="button"])`).click();
    const privacyStatus = await page.evaluate(async () => {
      const response = await fetch('/api/settings/egress', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ masterEgressEnabled: false }),
      });
      return response.status;
    });
    expect(privacyStatus).toBe(200);
    await clickButton('Diagnostics & System');
    const [update] = await Promise.all([
      waitForApi('/api/system/desktop-update/check'),
      clickButton('Check for updates'),
    ]);
    expect(update.status()).toBe(403);
    await page.waitForFunction(() => document.querySelector('[role="dialog"] [role="status"]')
      ?.textContent?.includes('Allow cloud egress before checking GitHub for releases.'));
    const tag = 'v999.0.0';
    const name = 'KIN_999.0.0_aarch64.dmg';
    const bytes = Buffer.from('disposable browser update fixture');
    const manifest = Buffer.from(`${createHash('sha256').update(bytes).digest('hex')}  ${name}\n`);
    const keys = generateKeyPairSync('ed25519');
    const signed = sign(null, manifest, keys.privateKey);
    const prefix = `https://github.com/abhayzangir1/KIN/releases/download/${tag}/`;
    let downloadMode: 'corrupt' | 'stall' | 'verified' = 'corrupt';
    const started = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    releaseFixture.options = {
      platform: 'macos-arm64',
      readKey: async () => Buffer.from(keys.publicKey.export({ format: 'pem', type: 'spki' })),
      fetcher: async (url, init) => {
        switch (String(url)) {
          case 'https://api.github.com/repos/abhayzangir1/KIN/releases/latest':
            return Response.json({ tag_name: tag, draft: false, prerelease: false,
              assets: [name, 'SHA256SUMS.txt', 'SHA256SUMS.txt.sig'].map(asset => ({ name: asset, browser_download_url: prefix + asset })) });
          case prefix + 'SHA256SUMS.txt': return new Response(manifest);
          case prefix + 'SHA256SUMS.txt.sig': return new Response(signed);
          case prefix + name:
            if (downloadMode === 'stall') {
              const signal = init?.signal;
              if (!signal) throw new Error('Installer requests must be abortable');
              return new Response(new ReadableStream({
                start(controller) {
                  signal.addEventListener('abort', () => { controller.error(signal.reason); aborted.resolve(); }, { once: true });
                  started.resolve();
                },
              }));
            }
            return new Response(downloadMode === 'verified' ? bytes : 'fixture checksum mismatch');
          default: throw new Error(`Unexpected update fixture URL: ${url}`);
        }
      },
    };
    const enableFixtureDownload = await page.evaluate(async () => (await fetch('/api/settings/egress', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ masterEgressEnabled: true }),
    })).status);
    expect(enableFixtureDownload).toBe(200);
    const [available] = await Promise.all([waitForApi('/api/system/desktop-update/check'), clickButton('Check for updates')]);
    expect(available.status()).toBe(200);
    expect((await available.json()).tag).toBe(tag);
    const [rejected] = await Promise.all([waitForApi('/api/system/desktop-update/download'), clickButton(`Download ${name}`)]);
    expect(rejected.status()).toBe(502);
    expect(fs.readdirSync(downloadDir)).toEqual([]);
    await page.waitForFunction(() => document.querySelector('[role="dialog"] [role="status"]')
      ?.textContent?.includes('Could not download and verify the selected installer.'));
    downloadMode = 'stall';
    await clickButton(`Download ${name}`);
    await started.promise;
    const duplicate = await page.evaluate(async selection => {
      const response = await fetch('/api/system/desktop-update/download', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(selection),
      });
      return { status: response.status, body: await response.json() };
    }, { tag, name, sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(duplicate).toEqual({ status: 409, body: { error: 'An update download is already in progress.' } });
    await clickButton('Cancel update download');
    await aborted.promise;
    await page.waitForFunction(() => document.querySelector('[role="dialog"] [role="status"]')
      ?.textContent?.includes('Update download canceled.'));
    expect(fs.readdirSync(downloadDir)).toEqual([]);
    downloadMode = 'verified';
    const [verified] = await Promise.all([waitForApi('/api/system/desktop-update/download'), clickButton(`Download ${name}`)]);
    expect(verified.status()).toBe(200);
    expect(verified.headers()['content-disposition']).toBe(`attachment; filename="${name}"`);
    expect(verified.headers()['x-content-type-options']).toBe('nosniff');
    await vi.waitFor(() => expect(fs.readFileSync(path.join(downloadDir, name))).toEqual(bytes), 5000);
    expect(await page.evaluate(async () => (await fetch('/api/settings/egress', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ masterEgressEnabled: false }),
    })).status)).toBe(200);
    await clickButton('Database & WAL');
    const [download] = await Promise.all([
      waitForApi('/api/system/backup'),
      clickButton('Download Backup'),
    ]);
    expect(download.status()).toBe(200);
    const snapshot = await vi.waitFor(() => {
      const name = fs.readdirSync(downloadDir).find(filename => /^kin-backup-.*\.sqlite$/.test(filename));
      if (!name) throw new Error('Chromium has not finished writing the backup');
      const file = path.join(downloadDir, name);
      expect(fs.readFileSync(file).subarray(0, 16).toString()).toBe('SQLite format 3\0');
      return file;
    }, 5_000);

    const [chooser] = await Promise.all([
      page.waitForFileChooser(),
      clickButton('Restore Snapshot'),
    ]);
    await chooser.accept([snapshot]);
    const [restore] = await Promise.all([
      waitForApi('/api/system/restore'),
      clickButton('Stage Restore', '[role="dialog"][aria-labelledby="kin-confirm-title"]'),
    ]);
    expect(restore.status()).toBe(200);
    expect(fs.readFileSync(`${testDbPath}.pending_restore`).equals(fs.readFileSync(snapshot))).toBe(true);
    await page.waitForFunction(() => document.body.innerText.includes('Verified SQLite backup staged. Restart KIN to complete restore.'));
  }, 20_000);
});
