import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const extensionPath = path.join(root, 'dist', 'e2e');
const storageKey = 'chatgptRouteInspectorStateV1';
let context: BrowserContext;
let worker: Worker;
let extensionId: string;
let profileDir: string;
let server: Server;
let webSocketFrame: string;

async function expectPopupFits(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const root = document.documentElement;
    const body = document.body;
    const selectors = [
      '.masthead .brand',
      '.brand-mark',
      '.brand-copy',
      '.masthead-controls',
      '.popup-control-grid',
      '.popup-result-grid',
      '.route-model',
      '.route-model strong',
      '.verdict-line',
      '.button-stack',
      '.pow-readout',
      '.footer-link'
    ];
    const clipped = selectors.flatMap((selector) => {
      const elements = [...document.querySelectorAll<HTMLElement>(selector)];
      if (elements.length === 0) return [selector];
      return elements.flatMap((element, index) => {
        const box = element.getBoundingClientRect();
        return box.left < 0 || box.right > window.innerWidth || box.top < 0 || box.bottom > window.innerHeight
          ? [`${selector}:${index}`]
          : [];
      });
    });
    const brand = document.querySelector<HTMLElement>('.masthead .brand')?.getBoundingClientRect();
    const controls = document.querySelector<HTMLElement>('.masthead-controls')?.getBoundingClientRect();
    return {
      bodyWidth: Math.round(body.getBoundingClientRect().width),
      clipped,
      headerOverlap: Boolean(brand && controls && brand.right > controls.left),
      horizontalOverflow: Math.max(root.scrollWidth, body.scrollWidth) > window.innerWidth,
      scrollX: window.scrollX,
      verticalOverflow: Math.max(root.scrollHeight, body.scrollHeight) > window.innerHeight
    };
  })).toEqual({
    bodyWidth: 640,
    clipped: [],
    headerOverlap: false,
    horizontalOverflow: false,
    scrollX: 0,
    verticalOverflow: false
  });
}

async function findExtensionCapableChromium(): Promise<string> {
  const configured = process.env.ROUTE_INSPECTOR_CHROMIUM;
  const playwrightDefault = chromium.executablePath();
  const candidates = [configured, playwrightDefault].filter((value): value is string => Boolean(value));
  const cacheRoot = path.join(homedir(), 'AppData', 'Local', 'ms-playwright');
  try {
    const installations = (await readdir(cacheRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^chromium-\d+$/.test(entry.name))
      .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
    for (const installation of installations) {
      candidates.push(path.join(cacheRoot, installation.name, 'chrome-win64', 'chrome.exe'));
      candidates.push(path.join(cacheRoot, installation.name, 'chrome-win', 'chrome.exe'));
    }
  } catch {
    // The standard Playwright cache does not exist on this machine.
  }
  const match = candidates.find((candidate) => existsSync(candidate));
  if (!match) throw new Error('No extension-capable Chromium found. Run: npx playwright install chromium');
  return match;
}

test.beforeAll(async () => {
  const [requestBody, responseBody, conversationMessages, frame, deltaBody] = (await Promise.all([
    readFile(path.join(root, 'tests', 'fixtures', 'conversation-request.json'), 'utf8'),
    readFile(path.join(root, 'tests', 'fixtures', 'handoff-response.sse'), 'utf8'),
    readFile(path.join(root, 'tests', 'fixtures', 'conversation-messages.json'), 'utf8'),
    readFile(path.join(root, 'tests', 'fixtures', 'websocket-route-frame.json'), 'utf8'),
    readFile(path.join(root, 'tests', 'fixtures', 'delta-response.sse'), 'utf8')
  ])).map((body) => body.replaceAll('conv-private-123456', 'e2e-conversation')) as [string, string, string, string, string];
  webSocketFrame = frame;
  server = createServer((request, response) => {
    if (request.method === 'POST' && request.url?.startsWith('/backend-api/f/conversation?delta=')) {
      const variant = new URL(request.url, 'http://127.0.0.1:43996').searchParams.get('delta') ?? 'normal';
      let body = deltaBody.replaceAll('conv-delta', `conv-${variant}`).replaceAll('req-delta', `req-${variant}`);
      if (variant === 'missing-resolved') body = body.replace(',"resolved_model_slug":"gpt-6-pro"', '');
      if (variant === 'conflict') body = body.replace('"resolved_model_slug":"gpt-6-pro"', '"resolved_model_slug":"gpt-5-5-mini"');
      if (variant === 'unsupported') body = body.replace('data: "v1"', 'data: "v2"');
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
      let offset = 0;
      const writeChunk = () => {
        if (response.destroyed) return;
        if (offset >= body.length) { response.end(); return; }
        response.write(body.slice(offset, offset + 31));
        offset += 31;
        setTimeout(writeChunk, 2);
      };
      writeChunk();
      return;
    }
    if (request.url === '/delta-fixture') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><html><body><h1>Delta response fixture</h1></body></html>');
      return;
    }
    if (request.method === 'POST' && request.url === '/backend-api/sentinel/chat-requirements/prepare') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({
        prepare_token: 'PRIVATE_PREPARE_TOKEN',
        proofofwork: { required: true, seed: 'PRIVATE_POW_SEED', difficulty: '063556' },
        turnstile: { dx: 'PRIVATE_TURNSTILE_PAYLOAD' }
      }));
      return;
    }
    if (request.method === 'POST' && ['/backend-api/f/conversation', '/backend-api/f/conversations'].includes(request.url ?? '')) {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
      response.end(responseBody);
      return;
    }
    if (request.method === 'GET' && request.url === '/backend-api/conversations/e2e-conversation?include_has_versions=true&num_turns=100') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(conversationMessages);
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(`<!doctype html><html><body><h1>Route fixture</h1><button id="ask">Run live fixture</button><pre id="done"></pre><script>const capturedFetch1=window.fetch;window.fetch=async function o1(...args){window.__routeReceiverOne=this===window;const response=await capturedFetch1.apply(this,args);const url=String(args[0] instanceof Request?args[0].url:args[0]);if(url.includes('/backend-api/f/conversation'))return new Response('data: [DONE]',{status:response.status,headers:{'content-type':'text/event-stream'}});return response};const capturedFetch2=window.fetch;window.fetch=async function o2(...args){window.__routeReceiverTwo=this===window;return capturedFetch2.apply(this,args)};const capturedWebSocket1=window.WebSocket;function ws1(...args){window.__routeWebSocketOne=true;return Reflect.construct(capturedWebSocket1,args,capturedWebSocket1)}ws1.prototype=capturedWebSocket1.prototype;for(const key of ['CONNECTING','OPEN','CLOSING','CLOSED'])Object.defineProperty(ws1,key,{value:capturedWebSocket1[key]});window.WebSocket=ws1;const capturedWebSocket2=window.WebSocket;function ws2(...args){window.__routeWebSocketTwo=true;return Reflect.construct(capturedWebSocket2,args,capturedWebSocket2)}ws2.prototype=capturedWebSocket2.prototype;for(const key of ['CONNECTING','OPEN','CLOSING','CLOSED'])Object.defineProperty(ws2,key,{value:capturedWebSocket2[key]});window.WebSocket=ws2;window.__routeSocketMessages=[];const openSocket=()=>new Promise((resolve,reject)=>{const socket=new window.WebSocket('ws://127.0.0.1:43996/backend-api/ws');window.__routeSocket=socket;socket.addEventListener('message',(event)=>window.__routeSocketMessages.push(event.data));socket.addEventListener('open',()=>resolve(socket),{once:true});socket.addEventListener('error',reject,{once:true})});const body=${JSON.stringify(requestBody)};document.querySelector('#ask').onclick=async()=>{const socket=await openSocket();const response=await window.fetch('/backend-api/f/conversations',{method:'POST',headers:{'content-type':'application/json'},body});document.querySelector('#done').textContent=await response.text();socket.send('emit-route')};const appendAssistant=(id)=>{const assistant=document.createElement('div');assistant.dataset.messageAuthorRole='assistant';assistant.dataset.messageId=id;assistant.dataset.messageModelSlug='gpt-5-6-pro';assistant.textContent='PRIVATE_ASSISTANT_TEXT';document.body.append(assistant)};if(localStorage.getItem('route-fixture-dom-only')==='1'){localStorage.removeItem('route-fixture-dom-only');appendAssistant('fixture-dom-only-message')}if(localStorage.getItem('route-fixture-reload')==='1'){localStorage.removeItem('route-fixture-reload');appendAssistant('fixture-assistant-message');void window.fetch('/backend-api/conversations/e2e-conversation?include_has_versions=true&num_turns=100').then((response)=>response.json());}</script></body></html>`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(43996, '127.0.0.1', resolve);
  });

  profileDir = await mkdtemp(path.join(tmpdir(), 'route-inspector-e2e-'));
  const chromePath = await findExtensionCapableChromium();
  context = await chromium.launchPersistentContext(profileDir, {
    executablePath: chromePath,
    headless: true,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`
    ]
  });
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  extensionId = new URL(worker.url()).host;
  // Verify external navigation against the built site, without depending on production.
  await context.route('https://rinotice.liu-qi.cn/**', async (route) => {
    await route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>notice</title><p>notice</p>' });
  });
});

test.afterAll(async () => {
  await context?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  const resolvedProfile = path.resolve(profileDir);
  const resolvedTemp = path.resolve(tmpdir());
  if (resolvedProfile.startsWith(`${resolvedTemp}${path.sep}`)) {
    await rm(resolvedProfile, { recursive: true, force: true });
  }
});

test('shares the saved theme across extension pages and the overlay', async () => {
  const popup = await context.newPage();
  const dashboard = await context.newPage();
  const options = await context.newPage();
  const chat = await context.newPage();
  try {
    await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
    await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
    await options.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
    await chat.goto('http://127.0.0.1:43996/c/theme');
    const overlay = chat.locator('#chatgpt-route-inspector-root .probe');
    await expect(popup.locator('html')).toHaveAttribute('data-route-theme', 'dark');
    await expect(overlay).toHaveCSS('background-color', 'rgb(16, 19, 15)');

    await dashboard.locator('#theme-toggle').click();
    await expect(popup.locator('body')).toHaveCSS('background-color', 'rgb(247, 248, 250)');
    await expect(dashboard.locator('html')).toHaveAttribute('data-route-theme', 'light');
    await expect(overlay).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect.poll(() => worker.evaluate(async (key) => {
      return (await chrome.storage.local.get(key))[key].settings.theme;
    }, storageKey)).toBe('light');
    await options.reload();
    await expect(options.locator('html')).toHaveAttribute('data-route-theme', 'light');

    await overlay.locator('#theme-toggle').click();
    await expect(popup.locator('html')).toHaveAttribute('data-route-theme', 'dark');
    await expect(dashboard.locator('html')).toHaveAttribute('data-route-theme', 'dark');
    await expect(options.locator('html')).toHaveAttribute('data-route-theme', 'dark');
    await expect(overlay.locator('#theme-toggle')).toBeFocused();
    await expect(overlay).toHaveCSS('background-color', 'rgb(16, 19, 15)');
  } finally {
    await Promise.all([popup.close(), dashboard.close(), options.close(), chat.close()]);
  }
});

test('can reach the PoW and footer in a tall deep research popup in both themes', async () => {
  const chat = await context.newPage();
  const popup = await context.newPage();
  const planningModel = 'research-planning-'.repeat(14);
  const reportModel = 'research-report-'.repeat(16);
  try {
    await chat.goto('http://127.0.0.1:43996/c/research-popup');
    await expect(chat.locator('#chatgpt-route-inspector-root')).toHaveCount(1);
    const tabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find((tab) => tab.url?.endsWith('/c/research-popup'))!.id!);
    const captureContext = () => worker.evaluate(async ({ key, tabId }) => {
      return (await chrome.storage.local.get(key))[key].captureContexts?.[tabId];
    }, { key: storageKey, tabId });
    await expect.poll(captureContext).toBeTruthy();
    const captureContextId = (await captureContext()).id;
    await chat.evaluate(({ captureContextId, planningModel, reportModel }) => {
      window.postMessage({ source: 'chatgpt-route-inspector', version: 1, observation: {
        captureId: 'research-popup', captureContextId, source: 'page_fetch', captureMode: 'live', phase: 'completed',
        observedAt: new Date().toISOString(), conversationId: 'research-popup', taskKind: 'deep_research',
        requestedModel: 'research', resolvedModelSlug: planningModel, researchReportModel: reportModel
      } }, location.origin);
    }, { captureContextId, planningModel, reportModel });

    await popup.setViewportSize({ width: 640, height: 600 });
    await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
    await chat.bringToFront();
    await popup.reload();
    await expect(popup.locator('#hero .route-source-line').last()).toContainText(reportModel);
    const pow = popup.locator('.pow-readout');
    const footer = popup.locator('.footer-link');
    await popup.mouse.wheel(0, 650);
    await expect(pow).toBeInViewport({ ratio: 1 });
    await expect(footer).toBeInViewport({ ratio: 1 });

    await popup.setViewportSize({ width: 640, height: 300 });
    for (const theme of ['dark', 'light']) {
      await expect(popup.locator('html')).toHaveAttribute('data-route-theme', theme);
      await popup.evaluate(() => window.scrollTo(0, 0));
      await expect(footer).not.toBeInViewport();
      await popup.mouse.wheel(0, 650);
      await expect(pow).toBeInViewport({ ratio: 1 });
      await expect(footer).toBeInViewport({ ratio: 1 });
      expect(await popup.evaluate(() => window.scrollX)).toBe(0);
      await popup.locator('#theme-toggle').click();
    }
    await expect(popup.locator('html')).toHaveAttribute('data-route-theme', 'dark');
  } finally {
    await Promise.all([popup.close(), chat.close()]);
  }
});

test('links the dashboard version to its notice and keeps GitHub separate', async () => {
  expect(existsSync(path.join(extensionPath, 'ui/announcement'))).toBe(false);
  for (const entry of ['ui/popup/index.js', 'content/bridge.js']) {
    expect(await readFile(path.join(extensionPath, entry), 'utf8')).not.toContain('notice.documentTitle');
  }
  const dashboard = await context.newPage();
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  const version = await dashboard.evaluate(() => chrome.runtime.getManifest().version);
  await expect(dashboard.locator('#dashboard-version')).toHaveText(`v${version}`);
  await expect(dashboard.locator('#dashboard-version')).toHaveAttribute('href', 'https://rinotice.liu-qi.cn/');
  await expect(dashboard.locator('#dashboard-version')).toHaveAttribute('target', '_blank');
  const github = dashboard.locator('.masthead .brand-github');
  await expect(github).toHaveText('GitHub');
  await expect(github).toHaveAttribute('href', 'https://github.com/Liu-Bot24/chatgpt-route-inspector');
  await expect(github).toHaveAttribute('target', '_blank');
  await expect(dashboard.locator('.masthead .author-link')).toHaveCount(0);
  const titleBox = await dashboard.locator('.masthead h1').boundingBox();
  const versionBox = await dashboard.locator('#dashboard-version').boundingBox();
  const githubBox = await github.boundingBox();
  expect(titleBox && versionBox && githubBox).toBeTruthy();
  expect(versionBox!.x).toBeGreaterThan(titleBox!.x + titleBox!.width);
  expect(githubBox!.y).toBeGreaterThan(versionBox!.y + versionBox!.height);
  await dashboard.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'zh' } }));
  await expect(dashboard.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await dashboard.locator('.masthead').screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-version-github-zh.png') });
  const noticeOpened = context.waitForEvent('page');
  await dashboard.locator('#dashboard-version').click();
  const notice = await noticeOpened;
  await notice.waitForURL('https://rinotice.liu-qi.cn/');
  await notice.close();
  await dashboard.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'en' } }));
  await expect(dashboard.locator('html')).toHaveAttribute('lang', 'en');
  await dashboard.setViewportSize({ width: 375, height: 700 });
  await expect.poll(() => dashboard.evaluate(() => {
    const brand = document.querySelector<HTMLElement>('.masthead .brand')?.getBoundingClientRect();
    const controls = document.querySelector<HTMLElement>('.masthead-controls')?.getBoundingClientRect();
    return {
      headerOverlap: Boolean(brand && controls && brand.right > controls.left),
      horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth
    };
  })).toEqual({ headerOverlap: false, horizontalOverflow: false });
  await dashboard.locator('.masthead').screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-version-github-narrow-en.png') });
  await dashboard.close();
});

test('reports a matching server_ste route without resolved_model_slug as no reroute field, and links the reload to that live record', async () => {
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await settings.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      uiLanguage: 'zh', overlayEnabled: true, overlayMode: 'full', captureMode: 'live'
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const page = await context.newPage();
  await page.route('**/backend-api/f/conversation?hint=live', (route) => route.fulfill({
    contentType: 'text/event-stream',
    body: 'data: {"message":{"author":{"role":"assistant"},"metadata":{"model_slug":"gpt-5-6-pro","request_id":"req-match-live"}}}\n\n' +
      'data: {"type":"server_ste_metadata","metadata":{"model_slug":"gpt-5-6-pro","request_id":"req-match-live"}}\n\n' +
      'data: [DONE]\n\n'
  }));
  await page.route('**/backend-api/conversations/e2e-conversation?include_has_versions=true&num_turns=100', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ current_node: 'assistant-match', mapping: {
      'user-match': { parent: null, message: { id: 'user-match', author: { role: 'user' }, metadata: {} } },
      'assistant-match': { parent: 'user-match', message: { id: 'assistant-match', author: { role: 'assistant' },
        metadata: { model_slug: 'gpt-5-6-pro', request_id: 'req-match-live' } } }
    } })
  }));
  await page.goto('http://127.0.0.1:43996/c/e2e-conversation');
  const overlay = page.locator('#chatgpt-route-inspector-root');
  await page.evaluate(async () => {
    await window.fetch('/backend-api/f/conversation?hint=live', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-5-6-pro', conversation_id: 'e2e-conversation' })
    }).then((response) => response.text());
  });
  await expect.poll(() => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { turns: Array<{ captureMode: string; verdict: string; phase: string }> };
    const live = state.turns.find((turn) => turn.captureMode === 'live');
    return live && `${live.phase}:${live.verdict}`;
  }, storageKey)).toBe('completed:normal');
  // No resolved_model_slug: server_ste_metadata decides, and a match reads "no reroute field".
  await expect(overlay.locator('.status')).toHaveText('未发现改派字段');
  await expect(overlay.locator('#suspect-trigger')).toHaveCount(0);
  expect(await overlay.locator('.probe').innerText()).not.toMatch(/疑似|80%/);
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({}))
    .find((tab) => tab.url?.endsWith('/c/e2e-conversation'))!.id!);
  await expect.poll(() => worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('OK');
  const dashboard = await context.newPage();
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await expect(dashboard.locator('#rows tr').first().locator('td').nth(5)).toHaveText('未发现改派字段');
  expect(await dashboard.locator('#verdict-filter, select').allInnerTexts()).not.toContain('疑似降级');
  await dashboard.close();
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await page.bringToFront();
  await popup.reload();
  await expect(popup.locator('.verdict-line b')).toHaveText('未发现改派字段');
  await popup.close();
  await page.bringToFront();
  await overlay.locator('.probe').screenshot({ path: path.join(root, 'output/playwright/server-match-111-live-zh.png') });
  await page.evaluate(() => localStorage.setItem('route-fixture-reload', '1'));
  await page.reload();
  await expect.poll(() => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { turns: Array<{ captureMode: string; verdict: string }> };
    return state.turns.find((turn) => turn.captureMode === 'reload')?.verdict;
  }, storageKey)).toBe('unknown');
  await overlay.locator('#mode-reload').click();
  // The live capture of the same answer found no reroute, so it does not stand in: the reload keeps its own result.
  await expect(overlay.locator('.status')).toHaveText('未保存改派字段');
  await expect(overlay.locator('.probe')).not.toContainText('判定来自');
  await expect(overlay.locator('.probe')).not.toContainText('实时来源');
  await expect(overlay.locator('.probe')).toContainText('gpt-5-6-pro');
  await overlay.locator('.probe').screenshot({ path: path.join(root, 'output/playwright/server-match-111-reload-linked-zh.png') });
  await settings.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'en' } }));
  await expect(overlay.locator('.status')).toHaveText('Field not saved');
  await Promise.all([settings.close(), page.close()]);
});

test('shows the live reroute on a reload of the same answer in another tab', async () => {
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await settings.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      uiLanguage: 'zh', overlayEnabled: true, overlayMode: 'full', captureMode: 'live'
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const record = JSON.stringify({ current_node: 'assistant-reroute', mapping: {
    'user-reroute': { parent: null, message: { id: 'user-reroute', author: { role: 'user' }, metadata: {} } },
    // Saved conversations keep only the label and request_id: no resolved_model_slug.
    'assistant-reroute': { parent: 'user-reroute', message: { id: 'assistant-reroute', author: { role: 'assistant' },
      metadata: { model_slug: 'gpt-6-pro', request_id: 'req-reroute-live' } } }
  } });
  const livePage = await context.newPage();
  await livePage.route('**/backend-api/f/conversation?reroute=live', (route) => route.fulfill({
    contentType: 'text/event-stream',
    body: 'data: {"type":"server_ste_metadata","metadata":{"model_slug":"gpt-6-pro","resolved_model_slug":"gpt-6-mini","request_id":"req-reroute-live"}}\n\n' +
      'data: {"message":{"author":{"role":"assistant"},"metadata":{"model_slug":"gpt-6-pro","request_id":"req-reroute-live"}}}\n\n' +
      'data: [DONE]\n\n'
  }));
  await livePage.goto('http://127.0.0.1:43996/c/e2e-conversation');
  await livePage.evaluate(async () => {
    await window.fetch('/backend-api/f/conversation?reroute=live', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-6-pro', conversation_id: 'e2e-conversation' })
    }).then((response) => response.text());
  });
  await expect.poll(() => worker.evaluate(async () => {
    const results = (await chrome.storage.local.get('routeInspectorLiveResultsV1')).routeInspectorLiveResultsV1 as
      Array<{ conversationId: string; requestId: string; verdict: string; routeModel: string }> | undefined;
    const result = results?.[0];
    return result && `${result.conversationId}:${result.requestId}:${result.verdict}:${result.routeModel}`;
  })).toBe('e2e-conversation:req-reroute-live:mismatch:gpt-6-mini');
  await livePage.close();

  await settings.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { captureMode: 'reload' } }));
  const page = await context.newPage();
  await page.route('**/backend-api/conversations/e2e-conversation?include_has_versions=true&num_turns=100', (route) => route.fulfill({
    contentType: 'application/json', body: record
  }));
  await page.goto('http://127.0.0.1:43996/c/e2e-conversation');
  await page.evaluate(() => localStorage.setItem('route-fixture-reload', '1'));
  await page.reload();
  await expect.poll(() => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as {
      turns: Array<{ captureMode: string; verdict: string; requestId: string | null; liveResult?: { verdict: string } }>;
    };
    const reload = state.turns.find((turn) => turn.captureMode === 'reload' && turn.requestId === 'req-reroute-live');
    return reload && `${reload.verdict}:${reload.liveResult?.verdict}`;
  }, storageKey)).toBe('unknown:mismatch');
  const overlay = page.locator('#chatgpt-route-inspector-root');
  // Everything taken from the live capture says so; the reload's own source is listed apart.
  await expect(overlay.locator('.status')).toHaveText('实时检测到改派');
  await expect(overlay.locator('.hint')).toHaveText(/^判定来自 \S+ \S+ 的实时捕获，不是本次重载$/);
  await expect(overlay.locator('.probe')).toContainText('gpt-6-mini');
  await expect(overlay.locator('.probe')).toContainText('gpt-6-pro');
  const overlayText = await overlay.locator('.probe').innerText();
  expect(overlayText).toMatch(/实时请求模型\s*gpt-6-pro/);
  expect(overlayText).toMatch(/实时响应路由\s*gpt-6-mini/);
  expect(overlayText).toMatch(/实时来源\s*resolved_model_slug/);
  expect(overlayText).toMatch(/重载来源\s*assistant\.metadata\.model_slug/);
  expect(overlayText).not.toMatch(/响应来源/);
  await overlay.locator('.probe').screenshot({ path: path.join(root, 'output/playwright/reroute-111-reload-linked-zh.png') });

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await page.bringToFront();
  await popup.reload();
  await expect(popup.locator('.verdict-line b')).toHaveText('检测到改派（实时捕获时）');
  await expect(popup.locator('#hero')).toContainText('GPT 6 mini');
  const heroText = await popup.locator('#hero').innerText();
  expect(heroText).toMatch(/实时响应路由\s*GPT 6 mini/);
  expect(heroText).toMatch(/实时来源\s*resolved_model_slug/);
  expect(heroText).toMatch(/重载来源\s*assistant\.metadata\.model_slug/);
  await popup.close();

  const dashboard = await context.newPage();
  await dashboard.setViewportSize({ width: 2560, height: 1300 });
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  const reloadRow = dashboard.locator('#rows tr').filter({ hasText: '会话重载' }).first();
  await expect(reloadRow.locator('td').nth(5)).toHaveText('检测到改派（实时捕获时）');
  await expect(reloadRow.locator('td').nth(4)).toHaveText('GPT 6 mini');
  await reloadRow.click();
  await expect(dashboard.locator('body')).toContainText('实时捕获结果');
  await expect(dashboard.locator('body')).toContainText('实时响应路由');
  const detailText = await dashboard.locator('.evidence-list').innerText();
  // The reload's own rows list only its own fields; the reroute appears only in the live rows.
  expect(detailText).toMatch(/实时响应路由\s*gpt-6-mini/);
  expect(detailText).toMatch(/响应来源\s*assistant\.metadata\.model_slug/);
  expect(detailText).toMatch(/请求模型\s*重载不提供/);
  await dashboard.screenshot({ path: path.join(root, 'output/playwright/reroute-111-dashboard-zh.png') });
  await dashboard.close();

  await settings.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'en' } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  // Clearing history also clears the live results, so the same reload no longer links.
  await expect.poll(() => worker.evaluate(async () =>
    ((await chrome.storage.local.get('routeInspectorLiveResultsV1')).routeInspectorLiveResultsV1 as unknown[] | undefined)?.length ?? 0
  )).toBe(0);
  await page.evaluate(() => localStorage.setItem('route-fixture-reload', '1'));
  await page.reload();
  await expect.poll(() => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { turns: Array<{ captureMode: string; verdict: string; liveResult?: unknown }> };
    const reload = state.turns.find((turn) => turn.captureMode === 'reload');
    return reload && `${reload.verdict}:${reload.liveResult === undefined}`;
  }, storageKey)).toBe('unknown:true');
  await expect(overlay.locator('.status')).toHaveText('Field not saved');
  await expect(overlay.locator('.hint')).toHaveText('Uses the saved reroute field; else a live reroute.');
  await Promise.all([settings.close(), page.close()]);
});

test('marks -wm Work responses white and inconclusive in reload and live without mixing them', async () => {
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await settings.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      uiLanguage: 'zh', overlayEnabled: true, overlayMode: 'full', captureMode: 'reload'
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const page = await context.newPage();
  await page.route('**/backend-api/conversations/e2e-conversation?include_has_versions=true&num_turns=100', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ current_node: 'assistant-work', mapping: {
      'user-work': { parent: null, message: { id: 'user-work', author: { role: 'user' }, metadata: {} } },
      'assistant-work': { parent: 'user-work', message: { id: 'assistant-work', author: { role: 'assistant' },
        metadata: { model_slug: 'gpt-6-astra-wm' } } }
    } })
  }));
  await page.route('**/backend-api/f/conversation?work=live', (route) => route.fulfill({
    contentType: 'text/event-stream',
    body: 'data: {"type":"server_ste_metadata","metadata":{"model_slug":"gpt-6-astra-wm"}}\n\n' +
      'data: [DONE]\n\n'
  }));
  await page.goto('http://127.0.0.1:43996/c/e2e-conversation');
  await page.evaluate(() => localStorage.setItem('route-fixture-reload', '1'));
  await page.reload();
  await expect.poll(() => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { turns: Array<{ captureMode: string; verdict: string }> };
    return state.turns.find((turn) => turn.captureMode === 'reload')?.verdict;
  }, storageKey)).toBe('work_unverifiable');
  const overlay = page.locator('#chatgpt-route-inspector-root');
  const trigger = overlay.locator('.work-trigger');
  await expect(trigger).toHaveText('无法判断');
  await expect(trigger).toHaveCSS('color', 'rgb(243, 245, 236)');
  await expect(overlay.locator('#suspect-trigger')).toHaveCount(0);
  await trigger.hover();
  await expect(overlay.locator('.work-popover')).toContainText('本轮 Work 回答的路由信息不足，无法确认是否改派。其他 Codex 请求的记录不能验证这条回答。');
  await overlay.locator('.probe').screenshot({ path: path.join(root, 'output/playwright/work-mode-108-reload-zh.png') });
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({}))
    .find((tab) => tab.url?.endsWith('/c/e2e-conversation'))!.id!);
  await expect.poll(() => worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('WM');
  const dashboard = await context.newPage();
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await expect(dashboard.locator('#rows .tag.neutral')).toHaveText('无法判断');
  await dashboard.close();
  await settings.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { captureMode: 'live' } }));
  await page.evaluate(async () => {
    await window.fetch('/backend-api/f/conversation?work=live', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-6-astra-wm', conversation_id: 'e2e-conversation' })
    }).then((response) => response.text());
  });
  await expect.poll(() => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { turns: Array<{ captureMode: string; verdict: string }> };
    return state.turns.find((turn) => turn.captureMode === 'live')?.verdict;
  }, storageKey)).toBe('work_unverifiable');
  await expect(overlay.locator('.work-trigger')).toHaveText('无法判断');
  await expect.poll(() => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { turns: Array<{ captureMode: string; verdict: string }> };
    return state.turns.find((turn) => turn.captureMode === 'reload')?.verdict;
  }, storageKey)).toBe('work_unverifiable');
  await Promise.all([settings.close(), page.close()]);
});

test('ends a Work label-only WebSocket capture when the message completes without server metadata', async () => {
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await settings.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      uiLanguage: 'zh', overlayEnabled: true, overlayMode: 'full', captureMode: 'live'
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const page = await context.newPage();
  await page.route('**/backend-api/f/conversation?work=handoff', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'data: {"type":"subscribe_ws_topic","topic_id":"work-topic"}\n\n'
  }));
  await page.routeWebSocket('ws://127.0.0.1:43996/work-ws', socket => {
    socket.onMessage(command => {
      const data = command === 'label'
        ? { message: { id: 'work-answer', author: { role: 'assistant' }, metadata: { model_slug: 'gpt-6.3-astra-wm' } } }
        : { type: 'message_stream_complete', conversation_id: 'work-thread' };
      socket.send(JSON.stringify([{ topic_id: 'work-topic', payload: { payload: {
        encoded_item: 'data: ' + JSON.stringify(data) + '\n\n'
      } } }]));
    });
  });
  await page.goto('http://127.0.0.1:43996/c/work-thread');
  await page.evaluate(async () => {
    await window.fetch('/backend-api/f/conversation?work=handoff', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-6.3-astra-wm', conversation_id: 'work-thread' })
    }).then(response => response.text());
  });
  const overlay = page.locator('#chatgpt-route-inspector-root');
  await expect(overlay.locator('.probe')).toContainText('gpt-6.3-astra-wm');
  const socket = await page.evaluateHandle(async () => {
    const ws = new WebSocket('ws://127.0.0.1:43996/work-ws');
    await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
    return ws;
  });
  await socket.evaluate(ws => ws.send('label'));
  await expect(overlay.locator('.status')).toHaveText('等待服务器报告');
  await socket.evaluate(ws => ws.send('complete'));
  await expect(overlay.locator('.status')).toHaveText('无法判断');
  await expect.poll(() => worker.evaluate(async key => {
    const state = (await chrome.storage.local.get(key))[key];
    const turn = state.turns[0];
    return [turn.phase, turn.sources, turn.durationMs !== null, turn.resolvedModelSlug];
  }, storageKey)).toEqual(['completed', ['page_fetch', 'page_websocket'], true, null]);
  await Promise.all([settings.close(), page.close()]);
});

test('keeps an explicit Work reroute visible on completion and on a label-only reload of that answer', async () => {
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await settings.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      uiLanguage: 'zh', overlayEnabled: true, overlayMode: 'full', captureMode: 'live'
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const page = await context.newPage();
  const metadata = { model_slug: 'gpt-6.3-astra-wm', request_id: 'work-reroute' };
  const message = { id: 'work-answer', author: { role: 'assistant' }, metadata };
  await page.route('**/backend-api/f/conversation?work=reroute', route => route.fulfill({
    contentType: 'text/event-stream',
    body: 'data: ' + JSON.stringify({ message }) + '\n\ndata: ' + JSON.stringify({
      type: 'server_ste_metadata', metadata: { ...metadata, resolved_model_slug: 'gpt-6-mini' }
    }) + '\n\ndata: [DONE]\n\n'
  }));
  await page.route('**/backend-api/conversations/e2e-conversation?include_has_versions=true&num_turns=100', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ current_node: message.id, mapping: {
      [message.id]: { parent: null, message }
    } })
  }));
  await page.goto('http://127.0.0.1:43996/c/e2e-conversation');
  await page.evaluate(async model => {
    await window.fetch('/backend-api/f/conversation?work=reroute', {
      method: 'POST', body: JSON.stringify({ model, conversation_id: 'e2e-conversation' })
    }).then(response => response.text());
  }, metadata.model_slug);
  const overlay = page.locator('#chatgpt-route-inspector-root');
  await expect.poll(() => worker.evaluate(async key => {
    const turn = (await chrome.storage.local.get(key))[key].turns[0];
    return [turn.phase, turn.verdict];
  }, storageKey)).toEqual(['completed', 'mismatch']);
  await expect(overlay.locator('.status')).toHaveText('检测到改派');
  await expect(overlay.locator('.probe')).toContainText('gpt-6-mini');
  await overlay.locator('.probe').screenshot({ path: path.join(root, 'output/playwright/work-reroute-live-zh.png') });
  await settings.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { captureMode: 'reload' } }));
  await page.evaluate(() => localStorage.setItem('route-fixture-reload', '1'));
  await page.reload();
  await expect(overlay.locator('.status')).toHaveText('实时检测到改派');
  await expect(overlay.locator('.work-trigger')).toHaveCount(0);
  await expect(overlay.locator('.probe')).toContainText('resolved_model_slug');
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({}))
    .find(tab => tab.url?.endsWith('/c/e2e-conversation'))!.id!);
  await expect.poll(() => worker.evaluate(id => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('!');
  await overlay.locator('.probe').screenshot({ path: path.join(root, 'output/playwright/work-reroute-reload-zh.png') });
  await Promise.all([settings.close(), page.close()]);
});

test('keeps live and reload captures distinct and stores no chat text', async () => {
  const languageSetup = await context.newPage();
  await languageSetup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await languageSetup.locator('[data-language="zh"]').click();
  await languageSetup.locator('#mode-live').click();
  await languageSetup.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:clear' }));
  await expect(languageSetup.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(languageSetup.locator('.author-link')).toHaveAttribute('href', 'https://blog.liu-qi.cn/tools/');
  const popupFontSizes = await languageSetup.locator('body').evaluate((body) => Array.from(body.querySelectorAll<HTMLElement>('*'))
    .filter((element) => {
      const style = getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
    })
    .map((element) => getComputedStyle(element).fontSize)
    .filter((value, index, values) => values.indexOf(value) === index)
    .sort((left, right) => Number.parseFloat(left) - Number.parseFloat(right)));
  expect(popupFontSizes).toEqual(['10px', '12px', '14px', '16px', '18px']);
  await languageSetup.close();

  const page = await context.newPage();
  await page.routeWebSocket('ws://127.0.0.1:43996/backend-api/ws', (socket) => {
    socket.onMessage((message) => {
      if (message === 'emit-route') socket.send(webSocketFrame);
    });
  });
  await page.goto('http://127.0.0.1:43996/c/e2e-conversation');
  const overlay = page.locator('#chatgpt-route-inspector-root');
  await expect(overlay).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => window.fetch.name)).toBe('routeInspectorFetch');
  await page.evaluate(async () => {
    await window.fetch('/backend-api/sentinel/chat-requirements/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ p: 'PRIVATE_POW_FINGERPRINT' })
    });
  });
  await page.locator('#ask').click();
  await expect.poll(() => page.evaluate(() => [
    (window as Window & { __routeReceiverOne?: boolean }).__routeReceiverOne,
    (window as Window & { __routeReceiverTwo?: boolean }).__routeReceiverTwo
  ])).toEqual([true, true]);
  await expect(page.locator('#done')).toHaveText('data: [DONE]');
  await expect.poll(() => page.evaluate(() => {
    const scope = window as Window & {
      __routeSocket?: WebSocket;
      __routeSocketMessages?: unknown[];
      __routeWebSocketOne?: boolean;
      __routeWebSocketTwo?: boolean;
    };
    const socket = scope.__routeSocket;
    let noNewThrows = false;
    try {
      Reflect.apply(window.WebSocket as unknown as (...args: unknown[]) => unknown, window, ['ws://127.0.0.1:43996/backend-api/ws']);
    } catch {
      noNewThrows = true;
    }
    return [
      scope.__routeWebSocketOne,
      scope.__routeWebSocketTwo,
      Boolean(socket && socket instanceof window.WebSocket),
      Boolean(socket && Object.getPrototypeOf(socket) === window.WebSocket.prototype),
      window.WebSocket.OPEN,
      scope.__routeSocketMessages?.length ?? 0,
      noNewThrows
    ];
  })).toEqual([true, true, true, true, 1, 1, true]);

  await expect.poll(async () => worker.evaluate(async (key) => {
    const result = await chrome.storage.local.get(key);
    const state = result[key] as {
      turns?: Array<{ verdict?: string; captureMode?: string; routeModel?: string | null; modelLabel?: string | null; sources?: string[] }>;
    } | undefined;
    const live = state?.turns?.find((turn) => turn.captureMode === 'live');
    return live ? `${live.verdict}:${live.routeModel}:${live.modelLabel}:${live.sources?.join('+')}` : 'missing';
  }, storageKey)).toBe('mismatch:gpt-5-5-mini:gpt-5-6-pro:page_fetch+page_websocket');

  await expect.poll(async () => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as {
      powReadings?: Array<{ rawHex?: string; decimal?: string; tabId?: number | null }>;
    } | undefined;
    const reading = state?.powReadings?.[0];
    return reading ? `${reading.rawHex}:${reading.decimal}:${typeof reading.tabId}` : 'missing';
  }, storageKey)).toBe('063556:406870:number');

  let stored = await worker.evaluate(async (key) => JSON.stringify((await chrome.storage.local.get(key))[key]), storageKey);
  expect(stored).toContain('gpt-5-6-pro');
  expect(stored).toContain('gpt-5-5-mini');
  expect(stored).not.toMatch(/SECRET_PROMPT|SECRET_ANSWER|HANDOFF_SECRET|PRIVATE_POW_SEED|PRIVATE_POW_FINGERPRINT|PRIVATE_PREPARE_TOKEN|PRIVATE_TURNSTILE_PAYLOAD|private\.pdf|confidence|effectiveModel/i);

  let overlayText = await overlay.evaluate((element) => element.shadowRoot?.textContent ?? '');
  expect(overlayText).toContain('检测到改派');
  expect(overlayText).toContain('resolved_model_slug');
  expect(overlayText).toContain('PoW 难度');
  expect(overlayText).toContain('063556（406870）');
  const fullOverlayFontSizes = await overlay.evaluate((element) => Array.from(element.shadowRoot?.querySelectorAll<HTMLElement>('*') ?? [])
    .filter((child) => {
      const style = getComputedStyle(child);
      const box = child.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
    })
    .map((child) => getComputedStyle(child).fontSize)
    .filter((value, index, values) => values.indexOf(value) === index)
    .sort((left, right) => Number.parseFloat(left) - Number.parseFloat(right)));
  expect(fullOverlayFontSizes).toEqual(['10px', '12px', '14px', '16px']);
  const chineseStatusLayout = await overlay.evaluate((element, labels) => {
    const status = element.shadowRoot?.querySelector<HTMLElement>('.status');
    const title = element.shadowRoot?.querySelector<HTMLElement>('.title');
    const author = element.shadowRoot?.querySelector<HTMLElement>('.author');
    const compact = element.shadowRoot?.querySelector<HTMLElement>('#compact');
    const probe = element.shadowRoot?.querySelector<HTMLElement>('.probe');
    if (!status || !title || !author || !compact || !probe) return null;
    const original = status.textContent;
    const cases = labels.map((label) => {
      status.textContent = label;
      const statusBox = status.getBoundingClientRect();
      const compactBox = compact.getBoundingClientRect();
      const contentRight = Math.max(title.getBoundingClientRect().right, author.getBoundingClientRect().right);
      const probeBox = probe.getBoundingClientRect();
      return {
        contained: statusBox.left >= probeBox.left && statusBox.right <= probeBox.right,
        label,
        noBrandOverlap: contentRight <= statusBox.left,
        rightGap: Math.round(compactBox.left - statusBox.right)
      };
    });
    status.textContent = original;
    const style = getComputedStyle(status);
    return { cases, fontSize: style.fontSize, lang: probe.lang, textAlign: style.textAlign };
  }, [
    '等待下一次回答',
    '等待刷新会话',
    '服务器报告一致',
    '未发现改派字段',
    '检测到改派',
    '实时检测到改派',
    '路由字段冲突',
    '已读取响应路由',
    '等待服务器报告',
    '未取得服务器报告',
    '未保存改派字段',
    '未取得实际路由',
    '正在捕获'
  ]);
  expect(chineseStatusLayout).not.toBeNull();
  expect(chineseStatusLayout?.fontSize).toBe('12px');
  expect(chineseStatusLayout?.lang).toBe('zh-CN');
  expect(chineseStatusLayout?.textAlign).toBe('right');
  expect(chineseStatusLayout?.cases.every((entry) => entry.contained && entry.noBrandOverlap && entry.rightGap === 12)).toBe(true);

  await expect(overlay.locator('#compact')).toHaveAttribute('data-tooltip', '极简模式');
  await expect(overlay.locator('#mini')).toHaveAttribute('data-tooltip', '迷你模式');
  await expect(overlay.locator('#compact')).not.toHaveAttribute('title', /.+/);
  await expect(overlay.locator('#mini')).not.toHaveAttribute('title', /.+/);
  await expect.poll(() => overlay.evaluate((element) => [...(element.shadowRoot?.querySelectorAll<HTMLButtonElement>('.head-tools button') ?? [])]
    .map((button) => button.id)))
    .toEqual(['compact', 'mini']);
  await expect.poll(() => overlay.locator('.mode-icon').evaluateAll((icons) => icons.map((icon) => {
    const rect = icon.getBoundingClientRect();
    const style = getComputedStyle(icon);
    return `${icon.className}:${rect.width}x${rect.height}:${style.borderRadius}`;
  }))).toEqual(['mode-icon compact-icon:8x3:0px', 'mode-icon mini-icon:6x6:1px']);
  const compactButton = overlay.locator('#compact');
  await compactButton.hover();
  await expect.poll(() => compactButton.evaluate((button) => getComputedStyle(button, '::after').transitionDelay)).toBe('0.42s');
  await page.waitForTimeout(300);
  await expect.poll(() => compactButton.evaluate((button) => getComputedStyle(button, '::after').opacity)).toBe('0');
  await page.waitForTimeout(200);
  await expect.poll(() => compactButton.evaluate((button) => {
    const style = getComputedStyle(button, '::after');
    const rect = button.getBoundingClientRect();
    return {
      backgroundColor: style.backgroundColor,
      color: style.color,
      content: style.content,
      fontSize: style.fontSize,
      lineHeight: style.lineHeight,
      opacity: style.opacity,
      padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft],
      staysInViewport: rect.right <= window.innerWidth,
      visibility: style.visibility
    };
  })).toEqual({
    backgroundColor: 'rgba(255, 255, 255, 0.937)',
    color: 'rgba(0, 0, 0, 0.847)',
    content: '"极简模式"',
    fontSize: '11px',
    lineHeight: '14px',
    opacity: '1',
    padding: ['2px', '6px', '2px', '6px'],
    staysInViewport: true,
    visibility: 'visible'
  });
  await page.screenshot({ path: path.join(root, 'output', 'playwright', 'overlay-tooltip-e2e.png'), fullPage: true });
  await page.mouse.move(0, 0);
  await expect.poll(() => compactButton.evaluate((button) => getComputedStyle(button, '::after').opacity)).toBe('0');
  const miniButton = overlay.locator('#mini');
  await miniButton.hover();
  await expect.poll(() => miniButton.evaluate((button) => getComputedStyle(button, '::after').transitionDelay)).toBe('0.42s');
  await page.waitForTimeout(300);
  await expect.poll(() => miniButton.evaluate((button) => getComputedStyle(button, '::after').opacity)).toBe('0');
  await page.waitForTimeout(200);
  await expect.poll(() => miniButton.evaluate((button) => getComputedStyle(button, '::after').opacity)).toBe('1');
  await page.mouse.move(0, 0);
  await compactButton.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect.poll(() => compactButton.evaluate((button) => getComputedStyle(button, '::after').opacity)).toBe('1');
  await compactButton.evaluate((button) => button.blur());
  await overlay.locator('#compact').click();
  await expect.poll(async () => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      settings?: { overlayMode?: string; overlayMinimized?: boolean; captureMode?: string };
    } | undefined;
    return `${current?.settings?.overlayMode}:${current?.settings?.overlayMinimized}:${current?.settings?.captureMode}`;
  }, storageKey)).toBe('compact:true:live');
  overlayText = await overlay.evaluate((element) => element.shadowRoot?.textContent ?? '');
  expect(overlayText).toContain('gpt-5-6-pro');
  expect(overlayText).toContain('gpt-5-5-mini');
  expect(overlayText).toContain('063556');
  expect(overlayText).toContain('|');
  expect(overlayText).toContain('406870');
  expect(overlayText).not.toContain('诊断台');
  expect(overlayText).not.toContain('隐藏浮窗');
  const compactOverlayFontSizes = await overlay.evaluate((element) => Array.from(element.shadowRoot?.querySelectorAll<HTMLElement>('*') ?? [])
    .filter((child) => {
      const style = getComputedStyle(child);
      const box = child.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
    })
    .map((child) => getComputedStyle(child).fontSize)
    .filter((value, index, values) => values.indexOf(value) === index)
    .sort((left, right) => Number.parseFloat(left) - Number.parseFloat(right)));
  expect(compactOverlayFontSizes).toEqual(['10px', '12px', '14px', '16px']);
  await expect.poll(() => overlay.locator('.compact').evaluate((element) => {
    const route = element.querySelector<HTMLElement>('.route');
    const models = [...element.querySelectorAll<HTMLElement>('.model')];
    const values = [...element.querySelectorAll<HTMLElement>('.model b')];
    const boxes = models.map((model) => model.getBoundingClientRect());
    return {
      clippedValues: values.every((value) => getComputedStyle(value).overflow === 'hidden'),
      contained: Boolean(route && boxes.every((box) => box.left >= route.getBoundingClientRect().left && box.right <= route.getBoundingClientRect().right)),
      noModelOverlap: boxes.length === 2 && boxes[0]!.right <= boxes[1]!.left,
      noHorizontalOverflow: element.scrollWidth <= element.clientWidth
    };
  })).toEqual({ clippedValues: true, contained: true, noModelOverlap: true, noHorizontalOverflow: true });
  await expect(overlay.locator('#mini-dock')).toHaveCount(0);
  await expect(overlay.locator('#expand')).not.toHaveAttribute('title', /.+/);
  await expect(overlay.locator('#expand')).toHaveAttribute('aria-label', '展开浮窗');
  const compactTop = await overlay.locator('.compact').evaluate((element) => element.getBoundingClientRect().top);
  await page.screenshot({ path: path.join(root, 'output', 'playwright', 'overlay-compact-e2e.png'), fullPage: true });
  await overlay.locator('#expand').click();
  await expect.poll(async () => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      settings?: { overlayMode?: string; overlayMinimized?: boolean };
    } | undefined;
    return `${current?.settings?.overlayMode}:${current?.settings?.overlayMinimized}`;
  }, storageKey)).toBe('full:false');

  await overlay.locator('#mini').click();
  await expect.poll(async () => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      settings?: { overlayMode?: string; overlayMinimized?: boolean; captureMode?: string };
    } | undefined;
    return `${current?.settings?.overlayMode}:${current?.settings?.overlayMinimized}:${current?.settings?.captureMode}`;
  }, storageKey)).toBe('mini:true:live');
  const miniText = await overlay.locator('.mini-hit').textContent();
  expect(miniText).toContain('gpt-5-5-mini');
  expect(miniText).toContain('406870');
  expect(miniText).not.toContain('请求模型');
  expect(miniText).not.toContain('响应路由');
  expect(miniText).not.toContain('PoW 难度');
  expect(miniText).not.toContain('063556');
  await expect(overlay.locator('.mini-divider')).toHaveCount(1);
  await expect.poll(() => overlay.locator('.mini').evaluate((element) => {
    const values = [...element.querySelectorAll<HTMLElement>('.mini-value')];
    const boxes = values.map((value) => value.getBoundingClientRect());
    const root = element.getBoundingClientRect();
    return {
      clippedValues: values.every((value) => getComputedStyle(value).overflow === 'hidden'),
      contained: boxes.every((box) => box.left >= root.left && box.right <= root.right),
      noValueOverlap: boxes.length === 2 && boxes[0]!.bottom <= boxes[1]!.top,
      noHorizontalOverflow: element.scrollWidth <= element.clientWidth
    };
  })).toEqual({ clippedValues: true, contained: true, noValueOverlap: true, noHorizontalOverflow: true });
  await expect(overlay.locator('#mini-dock')).not.toHaveAttribute('title', /.+/);
  await expect(overlay.locator('#mini-dock')).not.toHaveAttribute('data-tooltip', /.+/);
  await expect(overlay.locator('#mini-dock')).toHaveAttribute('aria-label', '停靠到边缘');
  await expect(overlay.locator('#expand')).not.toHaveAttribute('title', /.+/);
  await expect(overlay.locator('#expand')).toHaveAttribute('aria-label', '展开浮窗');
  await expect.poll(() => overlay.locator('.mini').evaluate((element, expectedTop) => {
    const rect = element.getBoundingClientRect();
    return {
      alignedTop: Math.abs(rect.top - expectedTop) <= 1,
      dockedRight: Math.abs(window.innerWidth - rect.right) <= 1,
      narrow: rect.width <= 160
    };
  }, compactTop)).toEqual({ alignedTop: true, dockedRight: true, narrow: true });
  const miniGeometry = await overlay.evaluate((element) => {
    const mini = element.shadowRoot?.querySelector<HTMLElement>('.mini');
    const divider = element.shadowRoot?.querySelector<HTMLElement>('.mini-divider');
    const dock = element.shadowRoot?.querySelector<HTMLElement>('.mini-dock-hit');
    if (!mini || !divider || !dock) return null;
    const miniBox = mini.getBoundingClientRect();
    const dividerBox = divider.getBoundingClientRect();
    const dockBox = dock.getBoundingClientRect();
    return {
      accentWidth: Math.round(miniBox.left - dockBox.left),
      dockBoundaryMatchesDivider: Math.abs(dockBox.right - dividerBox.left) <= 1,
      dockHeightCoversMini: dockBox.top <= miniBox.top && dockBox.bottom >= miniBox.bottom,
      height: miniBox.height,
      top: miniBox.top
    };
  });
  expect(miniGeometry).not.toBeNull();
  expect(miniGeometry?.accentWidth).toBe(5);
  expect(miniGeometry?.dockBoundaryMatchesDivider).toBe(true);
  expect(miniGeometry?.dockHeightCoversMini).toBe(true);
  await expect.poll(() => overlay.locator('.mini').evaluate((element) => {
    const original = element.className;
    const read = () => getComputedStyle(element).getPropertyValue('--mini-accent').trim();
    element.setAttribute('class', 'probe mini normal');
    const normal = read();
    element.setAttribute('class', 'probe mini danger');
    const danger = read();
    element.setAttribute('class', 'probe mini warn');
    const warn = read();
    element.setAttribute('class', original);
    return { danger, normal, warn };
  })).toEqual({ danger: '#f07868', normal: '#a9f04d', warn: '#efb55d' });
  await page.screenshot({ path: path.join(root, 'output', 'playwright', 'overlay-mini-e2e.png'), fullPage: true });
  await overlay.locator('#mini-dock').click();
  await expect.poll(async () => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      settings?: { overlayMode?: string; overlayMinimized?: boolean };
    } | undefined;
    return `${current?.settings?.overlayMode}:${current?.settings?.overlayMinimized}`;
  }, storageKey)).toBe('docked:true');
  await expect(overlay.locator('.mini-docked')).toHaveCount(1);
  await expect(overlay.locator('.mini-docked')).toHaveText('');
  await expect(overlay.locator('#mini-undock')).not.toHaveAttribute('title', /.+/);
  await expect(overlay.locator('#mini-undock')).not.toHaveAttribute('data-tooltip', /.+/);
  await expect(overlay.locator('#mini-undock')).toHaveAttribute('aria-label', '恢复迷你浮窗');
  await expect.poll(() => overlay.locator('.mini-docked').evaluate((element, expected) => {
    const rect = element.getBoundingClientRect();
    const hit = element.querySelector<HTMLElement>('.mini-undock-hit')?.getBoundingClientRect();
    return {
      accentWidth: hit ? Math.round(rect.left - hit.left) : 0,
      alignedTop: Math.abs(rect.top - expected.top) <= 1,
      blackWidth: Math.round(rect.width),
      dockedRight: Math.abs(window.innerWidth - rect.right) <= 1,
      fullHandleWidth: hit ? Math.round(hit.right - hit.left) : 0,
      sameHeight: Math.abs(rect.height - expected.height) <= 1
    };
  }, miniGeometry!)).toEqual({ accentWidth: 5, alignedTop: true, blackWidth: 11, dockedRight: true, fullHandleWidth: 16, sameHeight: true });
  await page.screenshot({ path: path.join(root, 'output', 'playwright', 'overlay-mini-docked-e2e.png'), fullPage: true });
  await page.reload();
  await expect(overlay).toHaveCount(1);
  await expect(overlay.locator('.mini-docked')).toHaveCount(1);
  await expect.poll(async () => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      settings?: { overlayMode?: string; overlayMinimized?: boolean };
    } | undefined;
    return `${current?.settings?.overlayMode}:${current?.settings?.overlayMinimized}`;
  }, storageKey)).toBe('docked:true');
  await overlay.locator('#mini-undock').click();
  await expect.poll(async () => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      settings?: { overlayMode?: string; overlayMinimized?: boolean };
    } | undefined;
    return `${current?.settings?.overlayMode}:${current?.settings?.overlayMinimized}`;
  }, storageKey)).toBe('mini:true');
  await expect(overlay.locator('.mini')).toHaveCount(1);
  const regularViewport = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 640 });
  await expect.poll(() => overlay.locator('.mini').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      contained: rect.left >= 0 && rect.right <= window.innerWidth,
      dockedRight: Math.abs(window.innerWidth - rect.right) <= 1,
      noHorizontalOverflow: element.scrollWidth <= element.clientWidth
    };
  })).toEqual({ contained: true, dockedRight: true, noHorizontalOverflow: true });
  await overlay.locator('#expand').click();
  await expect.poll(async () => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      settings?: { overlayMode?: string; overlayMinimized?: boolean };
    } | undefined;
    return `${current?.settings?.overlayMode}:${current?.settings?.overlayMinimized}`;
  }, storageKey)).toBe('full:false');
  await expect.poll(() => overlay.locator('.probe').evaluate((element) => {
    const status = element.querySelector<HTMLElement>('.status');
    const title = element.querySelector<HTMLElement>('.title');
    const author = element.querySelector<HTMLElement>('.author');
    if (!status || !title || !author) return null;
    const original = status.textContent;
    status.textContent = '路由字段冲突';
    const statusBox = status.getBoundingClientRect();
    const contentRight = Math.max(title.getBoundingClientRect().right, author.getBoundingClientRect().right);
    const probeBox = element.getBoundingClientRect();
    const statusFullyVisible = status.scrollWidth <= status.clientWidth;
    status.textContent = original;
    return {
      contained: probeBox.left >= 0 && probeBox.right <= window.innerWidth,
      noBrandOverlap: contentRight <= statusBox.left,
      noHorizontalOverflow: element.scrollWidth <= element.clientWidth,
      statusFullyVisible
    };
  })).toEqual({ contained: true, noBrandOverlap: true, noHorizontalOverflow: true, statusFullyVisible: true });
  if (regularViewport) await page.setViewportSize(regularViewport);

  const untouchedTab = await context.newPage();
  await untouchedTab.goto('http://127.0.0.1:43996/');
  const untouchedOverlayHost = untouchedTab.locator('#chatgpt-route-inspector-root');
  const untouchedOverlay = await untouchedOverlayHost.evaluate((element) => element.shadowRoot?.textContent ?? '');
  expect(untouchedOverlay).toContain('等待下一次回答');
  expect(untouchedOverlay).not.toContain('检测到改派');
  await expect.poll(() => untouchedOverlayHost.evaluate((element) => {
    const status = element.shadowRoot?.querySelector<HTMLElement>('.status');
    if (!status) return null;
    const style = getComputedStyle(status);
    return {
      fits: status.scrollWidth <= status.clientWidth,
      singleLine: status.getBoundingClientRect().height <= Number.parseFloat(style.lineHeight) * 1.1,
      textAlign: style.textAlign,
      whiteSpace: style.whiteSpace
    };
  })).toEqual({ fits: true, singleLine: true, textAlign: 'right', whiteSpace: 'nowrap' });

  await overlay.locator('#mode-reload').click();
  await expect.poll(async () => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { settings?: { captureMode?: string } } | undefined;
    return state?.settings?.captureMode ?? 'missing';
  }, storageKey)).toBe('reload');
  await expect.poll(async () => overlay.evaluate((element) => element.shadowRoot?.textContent ?? ''))
    .toContain('等待刷新会话');
  await expect.poll(() => overlay.evaluate((element) => {
    const hint = element.shadowRoot?.querySelector<HTMLElement>('.hint');
    if (!hint) return null;
    const style = getComputedStyle(hint);
    return {
      fits: hint.scrollWidth <= hint.clientWidth,
      singleLine: hint.getBoundingClientRect().height <= Number.parseFloat(style.lineHeight) * 1.1,
      text: hint.textContent,
      whiteSpace: style.whiteSpace
    };
  })).toEqual({ fits: true, singleLine: true, text: '会话存有改派字段时按它判断；未保存时显示实时检测到的改派。', whiteSpace: 'nowrap' });

  const domFallbackTab = await context.newPage();
  await domFallbackTab.goto('http://127.0.0.1:43996/c/dom-only-conversation');
  await domFallbackTab.evaluate(() => localStorage.setItem('route-fixture-dom-only', '1'));
  await domFallbackTab.reload();
  await expect.poll(async () => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as {
      turns?: Array<{ captureMode?: string; routeModel?: string | null; modelLabel?: string | null; sources?: string[] }>;
    } | undefined;
    const fallback = state?.turns?.find((turn) => turn.captureMode === 'reload' && turn.sources?.includes('assistant_dom'));
    return fallback ? `${fallback.routeModel}:${fallback.modelLabel}` : 'missing';
  }, storageKey)).toBe('gpt-5-6-pro:gpt-5-6-pro');
  await domFallbackTab.close();

  const projectReloadTab = await context.newPage();
  await projectReloadTab.goto('http://127.0.0.1:43996/g/g-p-e2e-project/c/e2e-conversation');
  await projectReloadTab.evaluate(() => localStorage.setItem('route-fixture-reload', '1'));
  await projectReloadTab.reload();
  const projectOverlay = projectReloadTab.locator('#chatgpt-route-inspector-root');
  await expect(projectOverlay).toHaveCount(1);
  // The saved resolved_model_slug differs from the answer label: the reload judges it rerouted.
  await expect.poll(() => projectOverlay.evaluate((element) => element.shadowRoot?.textContent ?? ''))
    .toContain('检测到改派');
  await expect.poll(() => projectOverlay.evaluate((element) => element.shadowRoot?.textContent ?? ''))
    .toContain('resolved_model_slug');
  await projectReloadTab.close();

  await page.evaluate(() => localStorage.setItem('route-fixture-reload', '1'));
  await page.reload();
  await expect(overlay).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => window.fetch.name)).toBe('routeInspectorFetch');
  await expect.poll(async () => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as {
      turns?: Array<{ captureMode?: string; routeModel?: string | null; modelLabel?: string | null; verdict?: string; sources?: string[] }>;
    } | undefined;
    const reload = state?.turns?.find((turn) => turn.captureMode === 'reload');
    return reload ? `${reload.routeModel}:${reload.modelLabel}:${reload.verdict}:${reload.sources?.join('+')}` : 'missing';
    // The saved resolved_model_slug (gpt-5-5-mini) differs from the answer label: rerouted.
  }, storageKey)).toBe('gpt-5-5-mini:gpt-5-6-pro:mismatch:conversation_record');
  await page.waitForTimeout(1400);
  expect(await worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as {
      turns?: Array<{ captureMode?: string; sources?: string[] }>;
    } | undefined;
    const reload = state?.turns?.filter((turn) => turn.captureMode === 'reload') ?? [];
    return {
      latest: reload[0]?.sources?.join('+') ?? null,
      domFallbackCount: reload.filter((turn) => turn.sources?.includes('assistant_dom')).length
    };
  }, storageKey)).toEqual({ latest: 'conversation_record', domFallbackCount: 1 });

  overlayText = await overlay.evaluate((element) => element.shadowRoot?.textContent ?? '');
  expect(overlayText).toContain('检测到改派');
  expect(overlayText).toContain('gpt-5-5-mini');
  expect(overlayText).toContain('重载不提供');
  expect(overlayText).toContain('resolved_model_slug');
  expect(overlayText).toContain('gpt-5-6-pro');

  stored = await worker.evaluate(async (key) => JSON.stringify((await chrome.storage.local.get(key))[key]), storageKey);
  expect(stored).not.toMatch(/PRIVATE_USER_TEXT|PRIVATE_ASSISTANT_TEXT|confidence|effectiveModel/i);
  const counts = await worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { turns?: Array<{ captureMode?: string }> } | undefined;
    return {
      live: state?.turns?.filter((turn) => turn.captureMode === 'live').length ?? 0,
      reload: state?.turns?.filter((turn) => turn.captureMode === 'reload').length ?? 0
    };
  }, storageKey);
  expect(counts.live).toBe(1);
  expect(counts.reload).toBeGreaterThan(0);

  const dashboard = await context.newPage();
  await dashboard.setViewportSize({ width: 2048, height: 1200 });
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await expect(dashboard.getByText('路由诊断台')).toBeVisible();
  await expect(dashboard.getByText('实时请求').first()).toBeVisible();
  await expect(dashboard.getByText('会话重载').first()).toBeVisible();
  await expect(dashboard.getByText('GPT 5.6 Pro').first()).toBeVisible();
  await expect.poll(() => dashboard.evaluate(() => {
    const left = document.querySelector<HTMLElement>('.dashboard-grid > .column');
    const right = document.querySelector<HTMLElement>('.dashboard-grid > aside');
    const scroller = document.querySelector<HTMLElement>('.table-scroll');
    if (!left || !right || !scroller) return null;
    const leftBox = left.getBoundingClientRect();
    const rightBox = right.getBoundingClientRect();
    const scrollerBox = scroller.getBoundingClientRect();
    const shellBox = document.querySelector<HTMLElement>('.dashboard-shell')?.getBoundingClientRect();
    return {
      columnsSeparated: leftBox.right <= rightBox.left,
      scrollerContained: scrollerBox.right <= rightBox.left,
      overflowX: getComputedStyle(scroller).overflowX,
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
      shellWidth: Math.round(shellBox?.width ?? 0)
    };
  })).toEqual({ columnsSeparated: true, scrollerContained: true, overflowX: 'auto', pageOverflow: false, shellWidth: 1600 });
  await expect(dashboard.locator('#detail .notice')).toHaveCount(0);
  await expect(dashboard.getByText('工具名称', { exact: true })).toHaveCount(0);
  await dashboard.screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-e2e.png'), fullPage: true });

  const popup = await context.newPage();
  await popup.setViewportSize({ width: 640, height: 600 });
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await expect(popup.locator('.route-model strong')).toHaveText(['—', '—']);
  await expect(popup.locator('#pow-hex')).toHaveText('未捕获');
  await expect(popup.getByText('GPT 5.6 Pro')).toHaveCount(0);

  // A real action popup reads the underlying active tab. This test page is an ordinary
  // extension tab, so bring the ChatGPT fixture back to the foreground before reloading it.
  await page.bringToFront();
  await popup.reload();
  await expect(popup.locator('.route-model strong').last()).toHaveText('GPT 5.5 mini');
  await expect(popup.locator('.verdict-line b')).toHaveText('检测到改派');
  await expect(popup.getByText('重载不提供')).toBeVisible();
  await expect(popup.getByText('会话重载').first()).toBeVisible();
  await expect(popup.locator('#pow-hex')).toHaveText('063556');
  await expect(popup.locator('#pow-decimal')).toHaveText('406870');
  await expect(popup.locator('#footer-machine')).toBeVisible();
  await expect(popup.locator('.toast')).toHaveCount(0);
  await expect(popup.locator('#mode-hint')).toHaveText('会话存有改派字段时按它判断；未保存时显示实时检测到的改派。');
  await expect.poll(() => popup.locator('#mode-hint').evaluate((hint) => {
    const style = getComputedStyle(hint);
    return {
      fits: hint.scrollWidth <= hint.clientWidth,
      singleLine: hint.getBoundingClientRect().height <= Number.parseFloat(style.lineHeight) * 1.1,
      whiteSpace: style.whiteSpace
    };
  })).toEqual({ fits: true, singleLine: true, whiteSpace: 'nowrap' });
  const secondaryButtonStyles = await popup.evaluate(() => {
    const copy = getComputedStyle(document.querySelector<HTMLElement>('#copy')!);
    const options = getComputedStyle(document.querySelector<HTMLElement>('#options')!);
    return {
      copy: [copy.backgroundColor, copy.borderColor, copy.color],
      options: [options.backgroundColor, options.borderColor, options.color]
    };
  });
  expect(secondaryButtonStyles.options).toEqual(secondaryButtonStyles.copy);
  await expect(popup.getByText('本地 / 自动')).toHaveCount(0);
  await expect.poll(() => popup.evaluate(() => {
    const buttons = document.querySelector<HTMLElement>('.button-stack')!.getBoundingClientRect();
    const pow = document.querySelector<HTMLElement>('.pow-readout')!.getBoundingClientRect();
    const footer = document.querySelector<HTMLElement>('.footer-link')!.getBoundingClientRect();
    const status = document.querySelector<HTMLElement>('#footer-machine')!.getBoundingClientRect();
    const records = document.querySelector<HTMLElement>('#record-count')!.getBoundingClientRect();
    return {
      footerAtBottom: Math.abs(window.innerHeight - footer.bottom) <= 1,
      powCenteredInGap: Math.abs((pow.top - buttons.bottom) - (footer.top - pow.bottom)) <= 1,
      recordsAtRight: Math.abs(records.right - (window.innerWidth - 17)) <= 1,
      statusAtLeft: Math.abs(status.left - 17) <= 1
    };
  })).toEqual({ footerAtBottom: true, powCenteredInGap: true, recordsAtRight: true, statusAtLeft: true });
  await expectPopupFits(popup);
  await overlay.locator('#hide').click();
  await expect(overlay).toHaveCount(0);
  await expect(popup.locator('#overlay-hide')).toHaveClass(/active/);
  await popup.locator('#overlay-show').click();
  await expect(overlay).toHaveCount(1);
  await expect(popup.locator('#overlay-show')).toHaveClass(/active/);
  await expect.poll(async () => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      settings?: { overlayEnabled?: boolean; overlayMinimized?: boolean };
    } | undefined;
    return `${current?.settings?.overlayEnabled}:${current?.settings?.overlayMinimized}`;
  }, storageKey)).toBe('true:false');
  await popup.screenshot({ path: path.join(root, 'output', 'playwright', 'popup-e2e.png'), fullPage: true });

  await page.evaluate(() => {
    history.pushState({}, '', '/c/spa-conversation-b');
    const assistant = document.createElement('div');
    assistant.dataset.messageAuthorRole = 'assistant';
    assistant.dataset.messageId = 'spa-conversation-b-message';
    assistant.dataset.messageModelSlug = 'gpt-5-5-instant';
    assistant.textContent = 'PRIVATE_SPA_ASSISTANT_TEXT';
    document.body.append(assistant);
  });
  await expect.poll(async () => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as {
      turns?: Array<{
        captureMode?: string;
        conversationId?: string | null;
        routeModel?: string | null;
        modelLabel?: string | null;
        sources?: string[];
      }>;
    } | undefined;
    const spaTurn = state?.turns?.find((turn) =>
      turn.captureMode === 'reload' && turn.conversationId === 'spa-conversation-b'
    );
    return spaTurn
      ? `${spaTurn.routeModel}:${spaTurn.modelLabel}:${spaTurn.sources?.join('+')}`
      : 'missing';
  }, storageKey)).toBe('gpt-5-5-instant:gpt-5-5-instant:assistant_dom');
  expect(await worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as {
      turns: Array<{ conversationId: string; modelLabel: string }>;
    };
    return state.turns.filter((turn) => turn.conversationId === 'spa-conversation-b').map((turn) => turn.modelLabel);
  }, storageKey)).toEqual(['gpt-5-5-instant']);
  overlayText = await overlay.evaluate((element) => element.shadowRoot?.textContent ?? '');
  expect(overlayText).toContain('未保存改派字段');
  expect(overlayText).toContain('gpt-5-5-instant');
  expect(overlayText).not.toContain('gpt-5-5-mini');

  stored = await worker.evaluate(async (key) => JSON.stringify((await chrome.storage.local.get(key))[key]), storageKey);
  expect(stored).not.toContain('PRIVATE_SPA_ASSISTANT_TEXT');

  const reloadOverlayRouteGeometry = await overlay.evaluate((element) => {
    const route = element.shadowRoot?.querySelector<HTMLElement>('.route');
    const values = [...(element.shadowRoot?.querySelectorAll<HTMLElement>('.model b') ?? [])];
    return {
      routeHeight: route?.getBoundingClientRect().height ?? 0,
      valueHeights: values.map((value) => value.getBoundingClientRect().height)
    };
  });
  const reloadPopupGeometry = await popup.evaluate(() => ({
    resultHeight: document.querySelector<HTMLElement>('.popup-result-grid')?.getBoundingClientRect().height ?? 0,
    heroHeight: document.querySelector<HTMLElement>('.hero-readout')?.getBoundingClientRect().height ?? 0,
    lockupHeight: document.querySelector<HTMLElement>('.route-lockup')?.getBoundingClientRect().height ?? 0,
    valueHeights: [...document.querySelectorAll<HTMLElement>('.route-model strong')].map((value) => value.getBoundingClientRect().height)
  }));
  await popup.locator('#mode-live').click();
  await expect(popup.locator('#mode-live')).toHaveClass(/active/);
  const liveOverlayRouteGeometry = await overlay.evaluate((element) => {
    const route = element.shadowRoot?.querySelector<HTMLElement>('.route');
    const values = [...(element.shadowRoot?.querySelectorAll<HTMLElement>('.model b') ?? [])];
    return {
      routeHeight: route?.getBoundingClientRect().height ?? 0,
      valueHeights: values.map((value) => value.getBoundingClientRect().height)
    };
  });
  const livePopupGeometry = await popup.evaluate(() => ({
    resultHeight: document.querySelector<HTMLElement>('.popup-result-grid')?.getBoundingClientRect().height ?? 0,
    heroHeight: document.querySelector<HTMLElement>('.hero-readout')?.getBoundingClientRect().height ?? 0,
    lockupHeight: document.querySelector<HTMLElement>('.route-lockup')?.getBoundingClientRect().height ?? 0,
    valueHeights: [...document.querySelectorAll<HTMLElement>('.route-model strong')].map((value) => value.getBoundingClientRect().height)
  }));
  expect(liveOverlayRouteGeometry).toEqual(reloadOverlayRouteGeometry);
  expect(reloadOverlayRouteGeometry).toEqual({ routeHeight: 64, valueHeights: [18, 18] });
  expect(livePopupGeometry).toEqual(reloadPopupGeometry);
  expect(reloadPopupGeometry.resultHeight).toBe(156);
  expect(Math.abs(reloadPopupGeometry.heroHeight - 156)).toBeLessThan(1);
  expect(reloadPopupGeometry.lockupHeight).toBe(37);
  expect(reloadPopupGeometry.valueHeights).toEqual([21, 21]);
  await popup.locator('#mode-reload').click();
  await expect(popup.locator('#mode-reload')).toHaveClass(/active/);

  await popup.locator('[data-language="en"]').click();
  await expect(popup.locator('html')).toHaveAttribute('lang', 'en');
  await expect(popup.getByText('Field not saved')).toBeVisible();
  await expect(dashboard.getByText('Route diagnostics')).toBeVisible();
  await expect.poll(async () => overlay.evaluate((element) => element.shadowRoot?.textContent ?? ''))
    .toContain('Field not saved');
  await expect.poll(async () => untouchedOverlayHost.evaluate((element) => element.shadowRoot?.textContent ?? ''))
    .toContain('Awaiting reload');
  const englishRegularViewport = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 640 });
  const englishOverlayLayout = await overlay.evaluate((element, labels) => {
    const status = element.shadowRoot?.querySelector<HTMLElement>('.status');
    const title = element.shadowRoot?.querySelector<HTMLElement>('.title');
    const author = element.shadowRoot?.querySelector<HTMLElement>('.author');
    const compact = element.shadowRoot?.querySelector<HTMLElement>('#compact');
    const probe = element.shadowRoot?.querySelector<HTMLElement>('.probe');
    const hint = element.shadowRoot?.querySelector<HTMLElement>('.hint');
    if (!status || !title || !author || !compact || !probe || !hint) return null;
    const original = status.textContent;
    const cases = labels.map((label) => {
      status.textContent = label;
      const statusBox = status.getBoundingClientRect();
      const statusStyle = getComputedStyle(status);
      const contentRight = Math.max(title.getBoundingClientRect().right, author.getBoundingClientRect().right);
      return {
        fullyVisible: status.scrollWidth <= status.clientWidth,
        label,
        lines: Math.round(statusBox.height / Number.parseFloat(statusStyle.lineHeight)),
        noBrandOverlap: contentRight <= statusBox.left,
        noButtonOverlap: statusBox.right <= compact.getBoundingClientRect().left
      };
    });
    status.textContent = original;
    const hintBox = hint.getBoundingClientRect();
    const probeBox = probe.getBoundingClientRect();
    return {
      cases,
      hintContained: hintBox.left >= probeBox.left && hintBox.right <= probeBox.right && hint.scrollWidth <= hint.clientWidth,
      lang: probe.lang,
      noHorizontalOverflow: probe.scrollWidth <= probe.clientWidth,
      textAlign: getComputedStyle(status).textAlign,
      whiteSpace: getComputedStyle(status).whiteSpace
    };
  }, [
    'Awaiting answer',
    'Awaiting reload',
    'Server matches',
    'No reroute field',
    'Rerouted',
    'Live: Rerouted',
    'Route conflict',
    'Route captured',
    'Awaiting server',
    'No server report',
    'Field not saved',
    'Route missing',
    'Capturing'
  ]);
  expect(englishOverlayLayout).not.toBeNull();
  expect(englishOverlayLayout?.lang).toBe('en');
  expect(englishOverlayLayout?.textAlign).toBe('right');
  expect(englishOverlayLayout?.whiteSpace).toBe('nowrap');
  expect(englishOverlayLayout?.hintContained).toBe(true);
  expect(englishOverlayLayout?.noHorizontalOverflow).toBe(true);
  expect(englishOverlayLayout?.cases.filter((entry) =>
    !entry.fullyVisible || entry.lines !== 1 || !entry.noBrandOverlap || !entry.noButtonOverlap
  )).toEqual([]);
  await expect(overlay.locator('.full-pow > span')).toHaveText('POW');
  await expect.poll(() => overlay.locator('.full-pow > span').evaluate((label) => {
    const range = document.createRange();
    range.selectNodeContents(label);
    return { lines: range.getClientRects().length, whiteSpace: getComputedStyle(label).whiteSpace };
  })).toEqual({ lines: 1, whiteSpace: 'nowrap' });
  await page.screenshot({ path: path.join(root, 'output', 'playwright', 'overlay-english-narrow-e2e.png'), fullPage: true });
  if (englishRegularViewport) await page.setViewportSize(englishRegularViewport);
  await page.screenshot({ path: path.join(root, 'output', 'playwright', 'overlay-english-e2e.png'), fullPage: true });
  await untouchedTab.screenshot({ path: path.join(root, 'output', 'playwright', 'overlay-english-awaiting-reload-e2e.png'), fullPage: true });
  await expectPopupFits(popup);

  await popup.locator('#mode-live').click();
  await expect(popup.locator('#footer-status')).toHaveText('Switched: Live request');
  await expect(popup.locator('.route-model strong')).toHaveText(['—', '—']);
  // Revisit the matching conversation and make a new request; old live history stays hidden.
  await page.evaluate(() => history.pushState({}, '', '/c/e2e-conversation'));
  await page.locator('#ask').click();
  await expect(popup.locator('.route-model strong').last()).toHaveText('GPT 5.5 mini');
  await expect(popup.locator('.verdict-line b')).toHaveText('Rerouted');
  const adapterValue = popup.getByText('page_fetch+page_websocket');
  await expect(adapterValue).toBeVisible();
  await expect.poll(() => adapterValue.evaluate((element) => ({
    singleLine: element.getBoundingClientRect().height <= Number.parseFloat(getComputedStyle(element).lineHeight) * 1.1,
    fullyVisible: element.scrollWidth <= element.clientWidth
  }))).toEqual({ singleLine: true, fullyVisible: true });
  await expectPopupFits(popup);

  const options = await context.newPage();
  await options.setViewportSize({ width: 1600, height: 900 });
  await options.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await expect(options.getByText('Settings & privacy').first()).toBeVisible();
  await expect(options.getByText('Configuration', { exact: true })).toHaveCount(0);
  await expect(options.locator('#mode')).toHaveCount(0);
  await expect(options.getByText('Automatic capture', { exact: true })).toBeVisible();
  await expect(options.getByText('Route records stay on this device. Request IDs are redacted by default when exported.', { exact: true })).toBeVisible();
  await expect(options.locator('.author-link')).toHaveAttribute('href', 'https://blog.liu-qi.cn/tools/');
  await expect.poll(() => options.evaluate(() => ({
    shellWidth: Math.round(document.querySelector<HTMLElement>('.options-shell')?.getBoundingClientRect().width ?? 0),
    pageOverflow: document.documentElement.scrollWidth > window.innerWidth
  }))).toEqual({ shellWidth: 1040, pageOverflow: false });
  await options.locator('[data-language="zh"]').click();
  await expect(options.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(options.getByText('设置与隐私', { exact: true })).toBeVisible();
  await expect(options.getByText('配置', { exact: true })).toHaveCount(0);
  await expect(options.locator('#mode')).toHaveCount(0);
  await options.locator('[data-language="en"]').click();
  await expect(options.locator('html')).toHaveAttribute('lang', 'en');

  const onboarding = await context.newPage();
  await onboarding.goto(`chrome-extension://${extensionId}/ui/onboarding/index.html`);
  await expect(onboarding.getByText('See the route reported by the response.')).toBeVisible();
  await expect(onboarding.locator('.author-link')).toHaveText('Created by @liuqi');
  await popup.screenshot({ path: path.join(root, 'output', 'playwright', 'popup-en-e2e.png'), fullPage: true });
  await dashboard.screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-en-e2e.png'), fullPage: true });
  await options.screenshot({ path: path.join(root, 'output', 'playwright', 'options-en-e2e.png'), fullPage: true });
  await onboarding.screenshot({ path: path.join(root, 'output', 'playwright', 'onboarding-en-e2e.png'), fullPage: true });
  await page.screenshot({ path: path.join(root, 'output', 'playwright', 'overlay-en-e2e.png'), fullPage: true });

  const language = await worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as { settings?: { uiLanguage?: string } } | undefined;
    return current?.settings?.uiLanguage ?? 'missing';
  }, storageKey);
  expect(language).toBe('en');
});

test('restores a detached overlay host while respecting manual hide', async () => {
  const page = await context.newPage();
  await page.routeWebSocket('ws://127.0.0.1:43996/backend-api/ws', (socket) => {
    socket.onMessage((message) => {
      if (message === 'emit-route') socket.send(webSocketFrame);
    });
  });
  await page.goto('http://127.0.0.1:43996/c/overlay-lifecycle');

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await popup.locator('#mode-live').click();
  await popup.locator('#overlay-show').click();

  const overlay = page.locator('#chatgpt-route-inspector-root');
  await expect(overlay).toHaveCount(1);

  async function runLiveFixture(): Promise<void> {
    const before = await worker.evaluate(async (key) => {
      const current = (await chrome.storage.local.get(key))[key] as {
        turns?: Array<{ captureMode?: string }>;
      } | undefined;
      return current?.turns?.filter((turn) => turn.captureMode === 'live').length ?? 0;
    }, storageKey);
    await page.locator('#done').evaluate((element) => { element.textContent = ''; });
    await page.locator('#ask').click();
    await expect(page.locator('#done')).toHaveText('data: [DONE]');
    await expect.poll(() => worker.evaluate(async ({ key, previous }) => {
      const current = (await chrome.storage.local.get(key))[key] as {
        turns?: Array<{ captureMode?: string }>;
      } | undefined;
      return (current?.turns?.filter((turn) => turn.captureMode === 'live').length ?? 0) > previous;
    }, { key: storageKey, previous: before })).toBe(true);
  }

  await popup.locator('#overlay-hide').click();
  await expect(overlay).toHaveCount(0);
  await runLiveFixture();
  await expect(overlay).toHaveCount(0);

  await popup.locator('#overlay-show').click();
  await expect(overlay).toHaveCount(1);
  const removed = await page.evaluate(() => {
    const element = document.getElementById('chatgpt-route-inspector-root');
    if (!element) return false;
    element.remove();
    return true;
  });
  expect(removed).toBe(true);

  await expect(overlay).toHaveCount(1);
  await runLiveFixture();
  await expect(overlay).toHaveCount(1);
});

test('captures delta metadata through real fetch chunks and interleaved WebSocket frames', async () => {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await popup.locator('#mode-live').click();
  await popup.locator('#overlay-show').click();
  const page = await context.newPage();
  const frames: string[] = [];
  await page.routeWebSocket('ws://127.0.0.1:43996/delta-ws', (socket) => {
    let index = 0;
    socket.onMessage(() => { if (index < frames.length) socket.send(frames[index++]!); });
  });
  await page.goto('http://127.0.0.1:43996/delta-fixture');

  for (const variant of ['normal', 'missing-resolved', 'conflict']) {
    await page.evaluate(async (variant) => {
      const response = await window.fetch(`/backend-api/f/conversation?delta=${variant}`, {
        method: 'POST', body: JSON.stringify({ model: 'gpt-6-pro', conversation_id: `conv-${variant}` })
      });
      await response.text();
    }, variant);
    await expect.poll(() => worker.evaluate(async ({ key, variant }) => {
      const current = (await chrome.storage.local.get(key))[key] as {
        turns: Array<{ requestId: string; phase: string; responseModelSlug: string; resolvedModelSlug: string | null; serverModelSlug: string; verdict: string }>;
      };
      const turn = current.turns.find((item) => item.requestId === `req-${variant}`);
      return turn && {
        phase: turn.phase, label: turn.responseModelSlug, resolved: turn.resolvedModelSlug,
        server: turn.serverModelSlug, verdict: turn.verdict
      };
    }, { key: storageKey, variant })).toEqual({
      phase: 'completed', label: 'gpt-6-pro', server: 'gpt-6-pro',
      resolved: variant === 'missing-resolved' ? null : variant === 'conflict' ? 'gpt-5-5-mini' : 'gpt-6-pro',
      // resolved_model_slug decides when present, even though server_ste_metadata still says Pro.
      verdict: variant === 'conflict' ? 'mismatch' : 'normal'
    });
    if (variant === 'missing-resolved') {
      const status = page.locator('#chatgpt-route-inspector-root').locator('.status');
      await expect(status).toHaveText('No reroute field');
      await expect(page.locator('#chatgpt-route-inspector-root').locator('#suspect-trigger')).toHaveCount(0);
      await expect(page.locator('#chatgpt-route-inspector-root').locator('#notice-star')).toHaveCount(0);
    }
  }
  await expect(page.locator('#chatgpt-route-inspector-root')).toContainText('gpt-6-pro');
  await expect(page.locator('#chatgpt-route-inspector-root')).toContainText('assistant.metadata.model_slug');

  const unsupportedResponse = await page.evaluate(async () => {
    const response = await window.fetch('/backend-api/f/conversation?delta=unsupported', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-6-pro', conversation_id: 'conv-unsupported' })
    });
    return response.text();
  });
  expect(unsupportedResponse).toContain('[DONE]');
  await expect.poll(() => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      turns: Array<{ conversationId: string; phase: string; errorCode: string }>;
    };
    const turn = current.turns.find((item) => item.conversationId === 'conv-unsupported');
    return turn && { phase: turn.phase, error: turn.errorCode };
  }, storageKey)).toEqual({ phase: 'failed', error: 'stream_parse_failed:unsupported_delta_encoding' });
  // A parser failure still keeps the full field inventory, server report included, and no answer text.
  await expect.poll(() => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      turns: Array<{ conversationId: string; captureId: string; rawFieldCount?: number }>;
    };
    const turn = current.turns.find((item) => item.conversationId === 'conv-unsupported');
    if (!turn) return null;
    const rawKey = `routeInspectorRawV1:${turn.captureId}`;
    const raw = (await chrome.storage.local.get(rawKey))[rawKey] as { paths: Record<string, unknown[]> } | undefined;
    return raw && {
      counted: (turn.rawFieldCount ?? 0) > 0,
      server: raw.paths['stream:delta[server_ste_metadata].metadata.model_slug'],
      requestModel: raw.paths['request.model'],
      text: JSON.stringify(raw).includes('SECRET')
    };
  }, storageKey)).toEqual({ counted: true, server: ['gpt-6-pro'], requestModel: ['gpt-6-pro'], text: false });

  const encode = (topic: string, value: unknown) => JSON.stringify([{
    topic_id: topic, payload: { payload: { encoded_item: `event: delta\ndata: ${JSON.stringify(value)}\n\n` } }
  }]);
  // Subscription and answer use the same topic. The old generic fixture subscribed
  // to topic-private-123456 but sent ws-assistant, relying on missing topic checks.
  await page.route('**/backend-api/conversation', (route) => route.fulfill({
    contentType: 'text/event-stream',
    body: 'data: {"conversation_id":"conv-ws-delta"}\n\n' +
      'data: {"type":"subscribe_ws_topic","topic":"ws-assistant"}\n\n'
  }));
  frames.push(
    encode('wrong-topic', { p: '', o: 'add', v: {
      conversation_id: 'conv-ws-delta', parent_id: 'input-ws-delta', resolved_model_slug: 'wrong-topic-model'
    } }),
    encode('ws-assistant', { p: '', o: 'add', v: {
      message: { author: { role: 'assistant' }, metadata: {} }
    } }),
    encode('ws-user', { p: '', o: 'add', v: {
      message: { id: 'unrelated-user', author: { role: 'user' }, metadata: {} }, conversation_id: 'unrelated-conv'
    } }),
    encode('ws-user', { p: '/message/metadata/model_slug', o: 'add', v: 'untrusted-user-label' }),
    JSON.stringify([{ topic_id: 'ws-assistant', payload: { payload: { encoded_item:
      'data: {"type":"server_ste_metadata","metadata":{"model_slug":"gpt-6-pro","request_id":"req-ws-delta"}}\n\n'
    } } }]),
    encode('ws-assistant', { p: '', o: 'patch', v: [
      { p: '/message/metadata', o: 'append', v: { model_slug: 'gpt-6-pro', resolved_model_slug: 'gpt-6-pro', request_id: 'req-ws-delta' } },
      { p: '/message/content', o: 'add', v: { parts: ['SECRET_DELTA_WS_ANSWER'] } }
    ] }),
    JSON.stringify([{ topic_id: 'ws-assistant', payload: { payload: { encoded_item: 'data: [DONE]\n\n' } } }])
  );
  await page.evaluate(async (frameCount) => {
    await window.fetch('/backend-api/conversation', {
      method: 'POST', body: JSON.stringify({ model: 'gpt-6-pro', conversation_id: null, messages: [{ id: 'input-ws-delta', author: { role: 'user' } }] })
    }).then((response) => response.text());
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket('ws://127.0.0.1:43996/delta-ws');
      let count = 0;
      socket.addEventListener('open', () => socket.send('next'));
      socket.addEventListener('error', reject);
      socket.addEventListener('message', () => {
        if (++count === frameCount) { socket.close(); resolve(); }
        else socket.send('next');
      });
    });
  }, frames.length);
  await expect.poll(() => worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as {
      turns: Array<{ requestId: string; responseModelSlug: string; resolvedModelSlug: string; conversationId: string; phase: string; verdict: string; sources: string[] }>;
    };
    const turn = current.turns.find((item) => item.requestId === 'req-ws-delta');
    return turn && { label: turn.responseModelSlug, resolved: turn.resolvedModelSlug, conversation: turn.conversationId,
      phase: turn.phase, verdict: turn.verdict, sources: turn.sources };
  }, storageKey)).toEqual({ label: 'gpt-6-pro', resolved: 'gpt-6-pro', conversation: 'conv-ws-delta',
    phase: 'completed', verdict: 'normal', sources: ['page_fetch', 'page_websocket'] });
  const stored = await worker.evaluate(async (key) => JSON.stringify((await chrome.storage.local.get(key))[key]), storageKey);
  expect(stored).not.toMatch(/SECRET_DELTA|untrusted-user-label|wrong-topic-model|ws-assistant/);

  // The WebSocket continuation joins the same inventory; other topics and answer text stay out.
  const wsTurn = await worker.evaluate(async (key) => {
    const current = (await chrome.storage.local.get(key))[key] as { turns: Array<{ requestId: string; captureId: string; rawFieldCount?: number }> };
    const turn = current.turns.find((item) => item.requestId === 'req-ws-delta')!;
    const rawKey = `routeInspectorRawV1:${turn.captureId}`;
    return { captureId: turn.captureId, count: turn.rawFieldCount ?? 0,
      raw: (await chrome.storage.local.get(rawKey))[rawKey] as { paths: Record<string, unknown[]> } };
  }, storageKey);
  expect(wsTurn.raw.paths['ws:delta.message.metadata.resolved_model_slug']).toEqual(['gpt-6-pro']);
  expect(wsTurn.raw.paths['ws:message[server_ste_metadata].metadata.model_slug']).toEqual(['gpt-6-pro']);
  expect(JSON.stringify(wsTurn.raw)).not.toMatch(/SECRET|untrusted-user-label|wrong-topic-model/);

  // The dashboard shows the inventory on demand, collapsed by default and filterable.
  const dashboard = await context.newPage();
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await dashboard.locator(`tr[data-id="${wsTurn.captureId}"]`).click();
  const rawSection = dashboard.locator('#detail .raw-fields');
  await expect(rawSection.locator('summary')).toContainText(String(wsTurn.count));
  await expect(rawSection.locator('.raw-list')).toHaveCount(0);
  await rawSection.locator('summary').click();
  await expect(rawSection.locator('.raw-list')).toContainText('ws:delta.message.metadata.resolved_model_slug');
  await rawSection.locator('.raw-filter').fill('server_ste');
  await expect(rawSection.locator('.raw-list')).not.toContainText('request.model');
  await expect(rawSection.locator('.raw-list')).toContainText('[server_ste_metadata]');
  await dashboard.close();
  await page.close();
  await popup.close();
});

test('aligns diagnostic evidence fields without adding PoW', async () => {
  const dashboard = await context.newPage();
  await dashboard.setViewportSize({ width: 1600, height: 1100 });
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await dashboard.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'zh' } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const evidence = (name: string) => dashboard.locator('#detail .evidence').filter({ has: dashboard.locator('small', { hasText: name }) }).locator('code');
  for (const [phase, label] of [['requested', '已发起请求'], ['responding', '响应中'], ['completed', '已完成'], ['failed', '捕获失败']] as const) {
    await dashboard.evaluate(async (phase) => {
      const time = new Date(Date.now() + 1000).toISOString();
      await chrome.runtime.sendMessage({ type: 'route:clear' });
      await chrome.runtime.sendMessage({ type: 'route:observation', observation: {
        captureId: `detail-${phase}`, source: 'page_fetch', captureMode: 'live', phase, observedAt: time, startedAt: time,
        requestedModel: 'gpt-test', ...(phase === 'failed' ? { errorCode: 'http_403' } : {})
      } });
    }, phase);
    await expect(evidence('捕获状态')).toHaveText(label);
    await expect(evidence('请求模型')).toHaveText('gpt-test');
    await expect(evidence('深度研究剩余额度')).toHaveText('未捕获');
    await expect(evidence('图片生成重置时间')).toHaveText('未捕获');
    await expect(dashboard.locator('#detail .evidence-note')).toHaveCount(0);
    if (phase === 'failed') await expect(evidence('错误码')).toHaveText('http_403');
    else await expect(evidence('错误码')).toHaveCount(0);
  }
  await dashboard.evaluate(async () => {
    const time = new Date(Date.now() + 1000).toISOString();
    await chrome.runtime.sendMessage({ type: 'route:clear' });
    await chrome.runtime.sendMessage({ type: 'route:observation', observation: {
      captureId: 'detail-conflict', source: 'page_fetch', captureMode: 'live', phase: 'completed', observedAt: time, startedAt: time,
      requestedModel: 'gpt-pro', resolvedModelSlug: 'gpt-pro', serverModelSlug: 'gpt-pro',
      responseModelSlug: 'gpt-mini', domModelSlug: 'gpt-mini', planType: 'pro', thinkingEffort: 'max', fastConvo: true,
      requestId: 'detail-request'
    } });
  });
  await expect(evidence('响应路由')).toHaveText('路由字段冲突');
  await expect(dashboard.locator('#detail .evidence small')).toHaveText([
    '捕获模式', '捕获状态',
    '请求模型', '响应路由', '响应来源', '解析模型', '服务端模型', '回答模型标签', '回答标签来源',
    '页面模型标签', '思考强度', '快速会话', '套餐类型',
    '深度研究剩余额度', '深度研究重置时间', '图片生成剩余额度', '图片生成重置时间', '请求 ID', '耗时', '捕获来源'
  ]);
  await expect(evidence('回答标签来源')).toHaveText('assistant.metadata.model_slug');
  await expect(evidence('请求模型')).toHaveText('gpt-pro');
  const referenceNote = dashboard.locator('#detail .evidence-note');
  await expect(referenceNote).toHaveText('*');
  await expect(dashboard.locator('#detail')).not.toContainText('仅供参考');
  expect(await referenceNote.evaluate((element) => getComputedStyle(element).borderTopWidth)).toBe('0px');
  await referenceNote.hover();
  await expect(referenceNote).toHaveAttribute('title', /assistant\.metadata\.model_slug\n回答元数据中的模型标签，不保证与实际执行模型一致/);
  await referenceNote.locator('..').locator('..').screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-label-asterisk.png') });
  await expect(evidence('套餐类型')).toHaveText('pro');
  await expect(evidence('思考强度')).toHaveText('max');
  await expect(evidence('快速会话')).toHaveText('true');
  await expect(dashboard.locator('#detail small').filter({ hasText: /^模型标签$/ })).toHaveCount(0);
  const fieldLabels = [
    ['resolved_model_slug', '解析模型', 'Resolved model'],
    ['server_ste_metadata.model_slug', '服务端模型', 'Server model'],
    ['assistant.metadata.model_slug', '回答模型标签', 'Assistant model label'],
    ['assistant[data-message-model-slug]', '页面模型标签', 'Page model label']
  ] as const;
  for (const [field, chinese] of fieldLabels) {
    const label = dashboard.locator('#detail .evidence small').filter({ hasText: chinese });
    await expect(label).toHaveText(chinese);
    await label.hover();
    if (field === 'assistant.metadata.model_slug') await expect(label).toHaveAttribute('title', await referenceNote.getAttribute('title') ?? '');
    else await expect(label).toHaveAttribute('title', field);
  }
  await expect(dashboard.locator('#detail')).not.toContainText(/PoW|工具名称/i);
  await dashboard.screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-evidence-aligned-zh.png'), fullPage: true });
  await dashboard.locator('#detail').screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-evidence-reference-zh.png') });
  await dashboard.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'en' } }));
  await expect(evidence('Capture status')).toHaveText('Completed');
  await expect(evidence('Response route')).toHaveText('Route conflict');
  await expect(evidence('Assistant label source')).toHaveText('assistant.metadata.model_slug');
  await expect(evidence('Requested model')).toHaveText('gpt-pro');
  await expect(referenceNote).toHaveText('*');
  await expect(dashboard.locator('#detail')).not.toContainText('Reference only');
  await expect(referenceNote).toHaveAttribute('title', /does not guarantee the model that actually executed/);
  await expect(dashboard.locator('#detail small').filter({ hasText: /^Model label$/ })).toHaveCount(0);
  for (const [field, , english] of fieldLabels) {
    const label = dashboard.locator('#detail .evidence small').filter({ hasText: english });
    await expect(label).toHaveText(english);
    if (field !== 'assistant.metadata.model_slug') await expect(label).toHaveAttribute('title', field);
  }
  await expect(dashboard.locator('#detail')).not.toContainText(/[\u4e00-\u9fff]/);
  expect(await dashboard.locator('#detail .evidence small').evaluateAll((labels) => labels.every((label) =>
    label.scrollWidth <= label.clientWidth + 1 && getComputedStyle(label).textTransform === 'none'
  ))).toBe(true);
  expect(await dashboard.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await dashboard.screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-evidence-aligned-en.png'), fullPage: true });
  await dashboard.close();
});

test('shows only GPT-5.6 and GPT-5.5 auto reasoning in the dashboard, popup and overlay', async () => {
  const dashboard = await context.newPage();
  await dashboard.setViewportSize({ width: 1600, height: 1150 });
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await dashboard.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      uiLanguage: 'zh', captureMode: 'live', autoCaptureEnabled: true, overlayEnabled: true, overlayMode: 'full'
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const samples = [
    { id: 'auto-55', requested: 'gpt-5-5', route: 'gpt-5-5-auto-thinking', label: 'gpt-5-5-thinking', verdict: 'auto_reasoning' },
    { id: 'auto-54', requested: 'gpt-5-6', route: 'gpt-5-4-auto-thinking', label: null, verdict: 'mismatch' },
    { id: 'auto-54-conflict', requested: 'gpt-5-6', route: 'gpt-5-4-auto-thinking', label: 'gpt-5-6-thinking', verdict: 'mismatch' },
    { id: 'normal', requested: 'gpt-5-6-thinking', route: 'gpt-5-6-thinking', label: 'gpt-5-6-thinking', verdict: 'normal' },
    { id: 'auto-56', requested: 'gpt-5-6', route: 'gpt-5-6-auto-thinking', label: 'gpt-5-6-thinking', verdict: 'auto_reasoning' }
  ];
  const page = await context.newPage();
  await page.route('**/backend-api/f/conversation?auto-case=*', (route) => {
    const id = new URL(route.request().url()).searchParams.get('auto-case');
    const sample = samples.find((item) => item.id === id)!;
    const body = [
      { conversation_id: `preview-${id}`, message: { author: { role: 'assistant' }, metadata: { model_slug: sample.label } } },
      { type: 'server_ste_metadata', metadata: { model_slug: sample.route, resolved_model_slug: sample.route, request_id: `preview-${id}`, plan_type: 'plus', fast_convo: true } }
    ].map((item) => `data: ${JSON.stringify(item)}\n\n`).join('') + 'data: [DONE]\n\n';
    return route.fulfill({ contentType: 'text/event-stream', body });
  });
  await page.goto('http://127.0.0.1:43996/delta-fixture');
  const overlay = page.locator('#chatgpt-route-inspector-root');
  await expect(overlay).toHaveCount(1);
  for (const sample of samples) {
    await page.evaluate(async (sample) => {
      await window.fetch(`/backend-api/f/conversation?auto-case=${sample.id}`, {
        method: 'POST', body: JSON.stringify({ model: sample.requested, conversation_id: `preview-${sample.id}` })
      }).then((response) => response.text());
    }, sample);
    await expect.poll(() => worker.evaluate(async ({ key, id }) => {
      const state = (await chrome.storage.local.get(key))[key];
      const turn = state.turns.find((item: { requestId: string }) => item.requestId === `preview-${id}`);
      return turn && `${turn.phase}:${turn.verdict}`;
    }, { key: storageKey, id: sample.id })).toBe(`completed:${sample.verdict}`);
  }
  await expect(overlay.locator('.status')).toHaveText('自动推理');
  await expect(overlay.locator('.status')).toHaveCSS('color', 'rgb(117, 197, 216)');
  // The overlay re-renders on each stored update; retry if a late update replaces the node mid-capture.
  await expect(async () => {
    await overlay.locator('.probe').screenshot({ path: path.join(root, 'output', 'playwright', 'auto-reasoning-overlay-zh.png') });
  }).toPass({ timeout: 5000 });
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find((tab) => tab.url?.endsWith('/delta-fixture'))!.id!);
  await expect.poll(() => worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), tabId)).toBe('AUTO');

  await expect(dashboard.locator('#rows tr')).toHaveCount(5);
  await dashboard.locator('[data-filter="auto_reasoning"]').click();
  await expect(dashboard.locator('#rows tr')).toHaveCount(2);
  await dashboard.locator('#rows tr').first().click();
  await expect(dashboard.locator('#detail-tag')).toHaveText('自动推理');
  await expect(dashboard.locator('#detail-tag')).toHaveClass('tag auto');
  await expect(dashboard.locator('#detail')).toContainText('gpt-5-6-auto-thinking');
  await expect(dashboard.locator('#detail')).toContainText('gpt-5-6-thinking');
  await dashboard.screenshot({ path: path.join(root, 'output', 'playwright', 'auto-reasoning-dashboard-zh.png'), fullPage: true });
  await dashboard.locator('aside .panel').first().screenshot({ path: path.join(root, 'output', 'playwright', 'auto-reasoning-detail-zh.png') });

  const popup = await context.newPage();
  await popup.setViewportSize({ width: 640, height: 600 });
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await page.bringToFront();
  await popup.reload();
  await expect(popup.locator('.verdict-line b')).toHaveText('自动推理');
  await expectPopupFits(popup);
  await popup.screenshot({ path: path.join(root, 'output', 'playwright', 'auto-reasoning-popup-zh.png') });
  await dashboard.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'en' } }));
  await expect(dashboard.locator('#detail-tag')).toHaveText('Auto reasoning');
  await expect(popup.locator('.verdict-line b')).toHaveText('Auto reasoning');
  await expect(overlay.locator('.status')).toHaveText('Auto reasoning');
  const downloadPromise = dashboard.waitForEvent('download');
  await dashboard.locator('#export-json').click();
  const download = await downloadPromise;
  const exported = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(exported.turns.filter((turn: { verdict: string }) => turn.verdict === 'auto_reasoning')).toHaveLength(2);
  expect(exported.turns.find((turn: { resolvedModelSlug: string }) => turn.resolvedModelSlug === 'gpt-5-6-auto-thinking')).toMatchObject({
    responseModelSlug: 'gpt-5-6-thinking', requestedModel: 'gpt-5-6', serverModelSlug: 'gpt-5-6-auto-thinking'
  });
  await Promise.all([page.close(), popup.close(), dashboard.close()]);
});

test('collects both modes independently and isolates reloads, SPA visits and late responses', async () => {
  const setup = await context.newPage();
  await setup.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await setup.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:clear' });
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      captureMode: 'live', uiLanguage: 'zh', autoCaptureEnabled: true, overlayEnabled: true, overlayMode: 'full'
    } });
  });
  const page = await context.newPage();
  let releaseLate: (() => void) | undefined;
  let startedLate: (() => void) | undefined;
  await page.route('**/c/**', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body>Dual capture fixture</body></html>' }));
  await page.route('**/backend-api/conversation/*', async (route) => {
    if (new URL(route.request().url()).searchParams.has('late')) {
      startedLate?.();
      await new Promise<void>((resolve) => { releaseLate = resolve; });
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ resolved_model_slug: 'reload-route' }) });
  });
  await page.route('**/backend-api/f/conversation', (route) => route.fulfill({ contentType: 'text/event-stream', body:
    `data: ${JSON.stringify({ conversation_id: 'dual-a', resolved_model_slug: 'live-route' })}\n\ndata: [DONE]\n\n` }));
  await page.goto('http://127.0.0.1:43996/c/dual-a');
  const overlay = page.locator('#chatgpt-route-inspector-root');
  await expect(overlay).toHaveCount(1);
  const readRecord = () => page.evaluate(async () => {
    await fetch('/backend-api/conversation/dual-a').then((r) => r.text());
  });
  const ask = () => page.evaluate(async () => {
    await fetch('/backend-api/f/conversation', { method: 'POST', body: JSON.stringify({ model: 'live-route', conversation_id: 'dual-a' }) }).then((r) => r.text());
    const answer = document.createElement('div');
    answer.dataset.messageAuthorRole = 'assistant'; answer.dataset.messageModelSlug = 'live-dom'; answer.dataset.messageId = 'new-live-answer';
    document.body.append(answer);
  });
  const storedModes = () => worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key] as { turns: Array<{ captureMode: string; conversationId: string }> };
    return state.turns.filter((t) => t.conversationId === 'dual-a').map((t) => t.captureMode).sort();
  }, storageKey);

  // Reload happens in the background while the live view stays empty.
  await readRecord();
  await expect.poll(storedModes).toEqual(['reload']);
  await expect(overlay.locator('.status')).not.toContainText('reload-route');
  await expect(overlay.locator('.model b').first()).toHaveText('—');
  await overlay.locator('#mode-reload').click();
  await expect(overlay).toContainText('reload-route');
  // Sending with reload selected updates only the live channel.
  await ask();
  await expect.poll(storedModes).toEqual(['live', 'reload']);
  await expect(overlay).toContainText('reload-route');
  await expect(overlay).not.toContainText('live-route');
  await overlay.locator('#mode-live').click();
  await expect(overlay).toContainText('live-route');
  await overlay.locator('#mode-reload').click();
  await expect(overlay).toContainText('reload-route');

  // A fresh document cannot reuse either channel's history.
  await page.reload();
  await expect(overlay.locator('.model b').first()).toHaveText('—');
  await ask();
  await page.waitForTimeout(1500);
  await expect(overlay).not.toContainText('live-dom');
  await expect(overlay).not.toContainText('reload-route');
  await expect(overlay.locator('.model b').first()).toHaveText('—');
  await overlay.locator('#mode-live').click();
  await expect(overlay).toContainText('live-route');

  // Old requests finish in their original scope; even returning to A creates a new visit.
  await page.reload();
  const lateStarted = new Promise<void>((resolve) => { startedLate = resolve; });
  await page.evaluate(() => { void fetch('/backend-api/conversation/dual-a?late=1').then((r) => r.text()); });
  await lateStarted;
  await page.evaluate(() => history.pushState({}, '', '/c/dual-b'));
  releaseLate!();
  await expect.poll(storedModes).toEqual(['live', 'live', 'reload', 'reload']);
  await overlay.locator('#mode-reload').click();
  await expect(overlay.locator('.model b').first()).toHaveText('—');
  await expect(overlay).not.toContainText('reload-route');
  await page.evaluate(() => history.pushState({}, '', '/c/dual-a'));
  await expect(overlay.locator('.model b').first()).toHaveText('—');
  await expect(overlay).not.toContainText('reload-route');
  await overlay.locator('#mode-live').click();
  await expect(overlay).not.toContainText('live-route');

  // Popup and badge use the same empty current-context selection, not tab-wide history.
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await page.bringToFront();
  await popup.reload();
  await expect(popup.locator('.route-model strong')).toHaveText(['—', '—']);
  await expect.poll(() => worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({ active: true });
    const tab = tabs.find((t) => t.url?.includes('/c/dual-a'));
    return tab?.id === undefined ? 'missing' : chrome.action.getBadgeText({ tabId: tab.id });
  })).toBe('');
  for (const order of ['url-first', 'response-first']) {
    await page.goto('http://127.0.0.1:43996/delta-fixture');
    await expect(overlay).toHaveCount(1);
    await overlay.locator('#mode-reload').click();
    await page.evaluate(async (order) => {
      const response = fetch('/backend-api/f/conversation', { method: 'POST', body: JSON.stringify({ model: 'live-route' }) });
      if (order === 'url-first') history.replaceState({}, '', '/c/dual-a');
      await response.then((r) => r.text());
      if (order === 'response-first') history.replaceState({}, '', '/c/dual-a');
    }, order);
    await expect(overlay.locator('.model b').first()).toHaveText('—');
    await overlay.locator('#mode-live').click();
    await expect(overlay).toContainText('live-route');
  }
  await Promise.all([page.close(), setup.close(), popup.close()]);
});

test('captures passive quota snapshots and displays four rows immediately above request ID', async () => {
  const dashboard = await context.newPage();
  await dashboard.setViewportSize({ width: 1600, height: 1250 });
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await dashboard.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { captureMode: 'live', autoCaptureEnabled: true, overlayEnabled: true, uiLanguage: 'zh' } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const page = await context.newPage();
  let imageRemaining = 987;
  const quotaRequests: string[] = [];
  page.on('request', (request) => { if (request.url().includes('/backend-api/conversation/init')) quotaRequests.push(request.url()); });
  await page.route('**/backend-api/conversation/init', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
    type: 'conversation_detail_metadata', limits_progress: [
      { feature_name: 'deep_research', remaining: 0, reset_after: '2026-10-11T12:37:00Z' },
      { feature_name: 'image_gen', remaining: imageRemaining, reset_after: '2026-09-12T12:37:00Z', token: 'SECRET_QUOTA_TOKEN' }
    ]
  }) }));
  await page.goto('http://127.0.0.1:43996/delta-fixture');
  await expect(page.locator('#chatgpt-route-inspector-root')).toHaveCount(1);
  const capture = async (variant: string) => page.evaluate(async (variant) => {
    await window.fetch('/backend-api/conversation/init', { method: 'POST', body: '{}' }).then((response) => response.json());
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await window.fetch(`/backend-api/f/conversation?delta=${variant}`, {
      method: 'POST', body: JSON.stringify({ model: 'gpt-6-pro', conversation_id: `conv-${variant}` })
    }).then((response) => response.text());
  }, variant);
  await capture('normal');
  const evidence = (name: string) => dashboard.locator('#detail .evidence').filter({ has: dashboard.locator('small', { hasText: name }) }).locator('code');
  await expect(evidence('深度研究剩余额度')).toHaveText('0');
  await expect(evidence('图片生成剩余额度')).toHaveText('987');
  await expect(evidence('深度研究重置时间')).toHaveText('2026/10/11 20:37 （北京时间）');
  await expect(evidence('图片生成重置时间')).toHaveText('2026/09/12 20:37 （北京时间）');
  const labels = await dashboard.locator('#detail .evidence small').allTextContents();
  expect(labels.slice(labels.indexOf('请求 ID') - 4, labels.indexOf('请求 ID'))).toEqual([
    '深度研究剩余额度', '深度研究重置时间', '图片生成剩余额度', '图片生成重置时间'
  ]);
  await expect(dashboard.locator('#detail small').filter({ hasText: '图片生成剩余额度' })).toHaveAttribute('title', /limits_progress\[feature_name=image_gen\]\.remaining/);
  const firstId = await dashboard.locator('#rows tr').first().getAttribute('data-id');
  await dashboard.locator('#detail').screenshot({ path: path.join(root, 'output', 'playwright', 'dashboard-usage-quota-zh.png') });
  imageRemaining = 986;
  await capture('missing-resolved');
  await expect(dashboard.locator('#rows tr')).toHaveCount(2);
  await dashboard.locator('#rows tr').first().click();
  await expect(evidence('图片生成剩余额度')).toHaveText('986');
  await dashboard.locator(`#rows tr[data-id="${firstId}"]`).click();
  await expect(evidence('图片生成剩余额度')).toHaveText('987');
  expect(quotaRequests).toHaveLength(2);
  const stored = await worker.evaluate(async (key) => JSON.stringify((await chrome.storage.local.get(key))[key]), storageKey);
  expect(stored).not.toContain('SECRET_QUOTA_TOKEN');
  await dashboard.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'en' } }));
  await expect(evidence('Deep research remaining')).toHaveText('0');
  await expect(evidence('Image generation reset time')).toHaveText('12/09/2026, 20:37 (UTC+08:00)');
  await expect(dashboard.locator('#detail')).not.toContainText(/[\u4e00-\u9fff]/);
  await page.close();
  await dashboard.close();
});

test('retires the current route and badge when the same tab leaves the supported site', async () => {
  const setup = await context.newPage();
  await setup.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await setup.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      captureMode: 'live', uiLanguage: 'en', autoCaptureEnabled: true, overlayEnabled: true, overlayMode: 'full'
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const page = await context.newPage();
  const popup = await context.newPage();
  try {
    await page.goto('http://127.0.0.1:43996/c/site-exit');
    const overlay = page.locator('#chatgpt-route-inspector-root');
    await expect(overlay).toHaveCount(1);
    const tabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find((tab) => tab.url?.endsWith('/c/site-exit'))!.id!);
    const current = () => worker.evaluate(async ({ key, tabId }) => (await chrome.storage.local.get(key))[key].captureContexts?.[tabId], { key: storageKey, tabId });
    await expect.poll(current).toBeTruthy();
    const originalId = (await current()).id;
    const capture = async (captureId: string, captureContextId: string) => page.evaluate(({ captureId, captureContextId }) => {
      window.postMessage({ source: 'chatgpt-route-inspector', version: 1, observation: {
        captureId, captureContextId, source: 'page_fetch', captureMode: 'live', phase: 'completed',
        observedAt: new Date().toISOString(), conversationId: 'site-exit', requestedModel: 'same-route', resolvedModelSlug: 'same-route'
      } }, location.origin);
    }, { captureId, captureContextId });
    await capture('before-exit', originalId);
    await expect(overlay).toContainText('same-route');
    const badge = () => worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), tabId);
    await expect.poll(badge).toBe('OK');
    await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
    await page.bringToFront();
    await popup.reload();
    await expect(popup.locator('.route-model strong')).toHaveText(['same-route', 'same-route']);
    await page.goto('about:blank');
    await expect.poll(badge).toBe('');
    await popup.reload();
    await expect(popup.locator('.route-model strong')).toHaveText(['—', '—']);
    const count = () => worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key].turns.length, storageKey);
    expect(await count()).toBe(1);
    await setup.evaluate(async () => chrome.runtime.sendMessage({ type: 'route:update-settings', settings: { uiLanguage: 'en' } }));
    await expect.poll(badge).toBe('');
    await page.goto('http://127.0.0.1:43996/c/site-exit');
    await expect(overlay).toHaveCount(1);
    await expect.poll(async () => (await current())?.id).not.toBe(originalId);
    await popup.reload();
    await expect(popup.locator('.route-model strong')).toHaveText(['—', '—']);
    await capture('after-return', (await current()).id);
    await expect(overlay).toContainText('same-route');
    await expect.poll(badge).toBe('OK');
    await expect(popup.locator('.route-model strong')).toHaveText(['same-route', 'same-route']);
    expect(await count()).toBe(2);
  } finally { await Promise.all([page.close(), popup.close(), setup.close()]); }
});

test('keeps normal and 256-character model fields inside full and compact overlays', async () => {
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await options.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      captureMode: 'live', uiLanguage: 'en', overlayEnabled: true, overlayMode: 'full', autoCaptureEnabled: true
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const page = await context.newPage();
  try {
    await page.goto('http://127.0.0.1:43996/c/layout-regression');
    const overlay = page.locator('#chatgpt-route-inspector-root');
    await expect(overlay).toHaveCount(1);
    const getContextId = () => worker.evaluate(async (key) => {
      const state = (await chrome.storage.local.get(key))[key];
      return (Object.values(state.captureContexts ?? {}) as Array<{ id: string; pageUrl: string }>)
        .find((entry) => entry.pageUrl.endsWith('/c/layout-regression'))?.id;
    }, storageKey);
    await expect.poll(getContextId).toBeTruthy();
    const captureContextId = await getContextId();
    for (const language of ['en', 'zh']) {
      for (const mode of ['full', 'compact']) {
        await options.evaluate(async ({ mode, language }) => chrome.runtime.sendMessage({
          type: 'route:update-settings', settings: { overlayMode: mode, uiLanguage: language }
        }), { mode, language });
        for (const width of [1200, 360, 280]) {
          await page.setViewportSize({ width, height: 900 });
          for (const length of [16, 196, 256]) {
            const model = 'gpt-' + 'a'.repeat(length - 4);
            await page.evaluate(({ captureContextId, model }) => {
              const now = new Date().toISOString();
              window.postMessage({ source: 'chatgpt-route-inspector', version: 1, observation: {
                captureId: 'layout-capture', captureContextId, captureMode: 'live', source: 'page_fetch',
                phase: 'completed', observedAt: now, startedAt: now, conversationId: 'layout-regression',
                requestedModel: model, resolvedModelSlug: model
              } }, location.origin);
            }, { captureContextId, model });
            await expect(overlay.locator('.model b')).toHaveText([model, model]);
            await expect.poll(() => overlay.locator('.route').evaluate((route) => {
              const box = route.getBoundingClientRect();
              return route.scrollWidth <= route.clientWidth + 1 &&
                [...route.querySelectorAll('.model')].every((model) => {
                  const child = model.getBoundingClientRect();
                  return child.left >= box.left && child.right <= box.right;
                });
            }), { message: `${language}/${mode}/${width}px/${length} characters` }).toBe(true);
          }
        }
      }
    }
  } finally {
    await Promise.all([page.close(), options.close()]);
  }
});

test('rejects stale UI snapshots, keeps overlay nodes stable, and blocks post-clear resurrection', async () => {
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/ui/options/index.html`);
  await options.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'route:update-settings', settings: {
      captureMode: 'live', uiLanguage: 'en', overlayEnabled: true, overlayMode: 'full', autoCaptureEnabled: true
    } });
    await chrome.runtime.sendMessage({ type: 'route:clear' });
  });
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:43996/c/audit-regression');
  const overlay = page.locator('#chatgpt-route-inspector-root');
  await expect(overlay).toHaveCount(1);
  const startedAt = new Date().toISOString();
  const captureContextId = await worker.evaluate(async (key) => {
    const state = (await chrome.storage.local.get(key))[key];
    return (Object.values(state.captureContexts) as Array<{ id: string; pageUrl: string }>).find((c) => c.pageUrl.endsWith('/c/audit-regression'))!.id;
  }, storageKey);
  const observation = {
    captureContextId,
    captureId: 'audit-stable-capture', source: 'page_fetch', captureMode: 'live', phase: 'completed',
    observedAt: startedAt, startedAt, requestedModel: 'gpt-audit', resolvedModelSlug: 'gpt-audit', conversationId: 'audit-regression'
  };
  await page.evaluate((observation) => window.postMessage({ source: 'chatgpt-route-inspector', version: 1, observation }, location.origin), observation);
  await expect(overlay).toContainText('gpt-audit');
  const dashboard = await context.newPage();
  await dashboard.goto(`chrome-extension://${extensionId}/ui/dashboard/index.html`);
  await expect(dashboard.locator('#rows tr')).toHaveCount(1);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/ui/popup/index.html`);
  await expect(popup.locator('#overlay-show')).toHaveClass(/active/);

  // A metadata timestamp refresh must not rebuild identical visible overlay controls.
  await overlay.evaluate((element) => {
    const root = element.shadowRoot!;
    (element as HTMLElement & { auditButton?: Element }).auditButton = root.querySelector('#mini')!;
  });
  await page.evaluate((observation) => window.postMessage({ source: 'chatgpt-route-inspector', version: 1,
    observation: { ...observation, observedAt: new Date().toISOString() }
  }, location.origin), observation);
  const staleSnapshot = await options.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'route:get-state' })).state);
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({})).find((tab) => tab.url?.endsWith('/c/audit-regression'))!.id!);
  await worker.evaluate(async ({ tabId, snapshot }) => {
    snapshot.revision -= 1;
    snapshot.settings.overlayEnabled = false;
    snapshot.settings.uiLanguage = 'zh';
    snapshot.turns = [];
    await chrome.tabs.sendMessage(tabId, { type: 'route:state-changed', state: snapshot });
    await chrome.runtime.sendMessage({ type: 'route:state-changed', state: snapshot }).catch(() => undefined);
  }, { tabId, snapshot: staleSnapshot });
  await expect(overlay).toHaveCount(1);
  expect(await overlay.evaluate((element) => (element as HTMLElement & { auditButton?: Element }).auditButton === element.shadowRoot?.querySelector('#mini'))).toBe(true);
  await expect(popup.locator('#overlay-show')).toHaveClass(/active/);
  await expect(dashboard.locator('#rows tr')).toHaveCount(1);
  await expect(options.locator('html')).toHaveAttribute('lang', 'en');

  const cleared = await options.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'route:clear' })).state);
  await page.evaluate((observation) => window.postMessage({ source: 'chatgpt-route-inspector', version: 1,
    observation: { ...observation, observedAt: new Date().toISOString() }
  }, location.origin), observation);
  await expect.poll(() => worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key].turns.length, storageKey)).toBe(0);
  await expect(dashboard.locator('#rows tr')).toHaveCount(0);
  await expect.poll(() => worker.evaluate((tabId) => chrome.action.getBadgeText({ tabId }), tabId)).toBe('');
  const rejected = await options.evaluate(async () => (await chrome.runtime.sendMessage({ type: 'route:get-state' })).state);
  // Closing fallback in each document legitimately publishes context revisions after clear.
  expect(rejected.turns).toEqual([]);
  expect(rejected.parserHealth).toEqual(cleared.parserHealth);
  expect(rejected.clearedAt).toBe(cleared.clearedAt);

  // A failed save reports failure without a success toast or an unhandled promise rejection.
  const errors: string[] = [];
  options.on('pageerror', (error) => errors.push(error.message));
  await options.evaluate(() => {
    chrome.runtime.sendMessage = (async () => ({ ok: false, error: 'Simulated storage failure' })) as typeof chrome.runtime.sendMessage;
  });
  await options.locator('#save').click();
  await expect(options.getByRole('alert')).toHaveText('Simulated storage failure');
  await expect(options.locator('#toast')).not.toHaveClass(/show/);
  expect(errors).toEqual([]);
  await Promise.all([options.close(), popup.close(), dashboard.close(), page.close()]);
});


test('asks to reload a ChatGPT tab that was open before installation', async () => {
  // Install after the page is open through CDP, the state a user is in right after installing from the store.
  const installProfile = await mkdtemp(path.join(tmpdir(), 'route-inspector-install-'));
  const installContext = await chromium.launchPersistentContext(installProfile, {
    executablePath: await findExtensionCapableChromium(),
    headless: true,
    args: ['--enable-unsafe-extension-debugging'],
    ignoreDefaultArgs: ['--disable-extensions']
  });
  try {
    const page = await installContext.newPage();
    await page.goto('http://127.0.0.1:43996/c/e2e-conversation');
    const cdp = await installContext.browser()!.newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked' as never, { path: extensionPath } as never) as { id: string };
    await expect.poll(() => installContext.pages().find((candidate) => candidate.url().endsWith('/ui/onboarding/index.html'))?.locator('.onboarding-refresh-note').textContent())
      .toMatch(/安装前已经打开的 ChatGPT 页面需要刷新一次|open before installation need to be reloaded once/);
    // A real action popup reads the underlying active tab, so foreground the fixture before loading it.
    const openPopup = async () => {
      const popup = await installContext.newPage();
      await popup.setViewportSize({ width: 640, height: 600 });
      await popup.goto(`chrome-extension://${id}/ui/popup/index.html`);
      await page.bringToFront();
      await popup.reload();
      return popup;
    };

    const stale = await openPopup();
    await expect(page.locator('#chatgpt-route-inspector-root')).toHaveCount(0);
    await expect(stale.locator('#page-notice')).toBeVisible();
    await expect(stale.locator('#page-notice-text')).toHaveText(/尚未连接扩展|not connected yet/);
    await expect(stale.locator('#capture-status')).toHaveText(/页面未连接|Page not connected/);
    await expect(stale.locator('#footer-status')).toHaveText(/页面未连接|Page not connected/);
    await stale.locator('[data-language="zh"]').click();
    await expect(stale.locator('#page-notice-text')).toHaveText('此页面尚未连接扩展。请先刷新；若仍无法捕获，再检查扩展的网站访问权限。');
    await expectPopupFits(stale);
    await stale.screenshot({ path: path.join(root, 'output', 'playwright', 'popup-reload-needed.png'), fullPage: true });
    await Promise.all([page.waitForEvent('load'), stale.locator('#page-refresh').click()]);

    const reconnected = await openPopup();
    await expect(page.locator('#chatgpt-route-inspector-root')).toHaveCount(1);
    await expect(reconnected.locator('#page-notice')).toBeHidden();
    await expect(reconnected.locator('#capture-status')).toHaveText('实时监听');
  } finally {
    await installContext.close();
    await rm(installProfile, { recursive: true, force: true });
  }
});

test('reloads an on-click page without mistaking temporary access for missing permission', async () => {
  const permissionProfile = await mkdtemp(path.join(tmpdir(), 'route-inspector-permission-'));
  const permissionContext = await chromium.launchPersistentContext(permissionProfile, {
    executablePath: await findExtensionCapableChromium(),
    headless: true,
    args: ['--enable-unsafe-extension-debugging'],
    ignoreDefaultArgs: ['--disable-extensions']
  });
  try {
    await permissionContext.route('https://**/*', (route) => route.abort());
    const page = await permissionContext.newPage();
    await page.goto('http://127.0.0.1:43996/delta-fixture');
    const cdp = await permissionContext.browser()!.newBrowserCDPSession();
    const { id } = await cdp.send('Extensions.loadUnpacked' as never, { path: extensionPath } as never) as { id: string };
    const permissionWorker = permissionContext.serviceWorkers().find((candidate) => candidate.url().startsWith(`chrome-extension://${id}/`))
      ?? await permissionContext.waitForEvent('serviceworker');
    await expect.poll(() => permissionContext.pages().find((candidate) => candidate.url().endsWith('/ui/onboarding/index.html'))).toBeTruthy();
    await permissionContext.pages().find((candidate) => candidate.url().endsWith('/ui/onboarding/index.html'))!.close();

    // Set the browser's real on-click state; do not mock Chrome permissions or the bridge.
    const manager = await permissionContext.newPage();
    await manager.goto(`chrome://extensions/?id=${id}`);
    const automaticName = /自动允许访问以下网站|Automatically allow access/;
    const automaticAccess = manager.getByRole('switch', { name: automaticName })
      .or(manager.getByRole('button', { name: automaticName }));
    await automaticAccess.waitFor();
    if (await automaticAccess.getAttribute('aria-checked') === 'true' || await automaticAccess.getAttribute('aria-pressed') === 'true') {
      await automaticAccess.click();
    }
    const siteAccess = manager.getByRole('switch', { name: 'http://127.0.0.1/*', exact: true })
      .or(manager.getByRole('button', { name: 'http://127.0.0.1/*', exact: true }));
    if (await siteAccess.getAttribute('aria-checked') === 'true' || await siteAccess.getAttribute('aria-pressed') === 'true') {
      await siteAccess.click();
    }
    await manager.close();
    await page.reload();
    await page.bringToFront();
    const hasPersistentAccess = () => permissionWorker.evaluate(() => chrome.permissions.contains({ origins: ['http://127.0.0.1/*'] }));
    await expect.poll(hasPersistentAccess).toBe(false);
    await expect(page.locator('#chatgpt-route-inspector-root')).toHaveCount(0);

    const { targetInfos } = await cdp.send('Target.getTargets', { filter: [{ type: 'tab', exclude: false }] });
    const target = targetInfos.find((candidate) => candidate.type === 'tab' && candidate.url === page.url());
    expect(target).toBeTruthy();
    await cdp.send('Extensions.triggerAction' as never, { id, targetId: target!.targetId } as never);
    await expect.poll(() => permissionWorker.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.url)).toBe(page.url());
    await expect.poll(hasPersistentAccess).toBe(false);

    // Native browser permission UI may intercept the action. Render the same popup
    // document against the real active tab, as in the installation regression above.
    const openPopup = async () => {
      const popup = await permissionContext.newPage();
      await popup.setViewportSize({ width: 640, height: 600 });
      await popup.goto(`chrome-extension://${id}/ui/popup/index.html`);
      await page.bringToFront();
      await popup.reload();
      return popup;
    };
    const stale = await openPopup();
    await expect(stale.locator('#page-notice')).toBeVisible();
    await expect(stale.locator('#page-notice-text')).toHaveText(/尚未连接扩展|not connected yet/);
    await expect(stale.locator('#page-notice-text')).not.toContainText(/Chrome 未允许|Chrome has not allowed/);
    await stale.locator('[data-language="en"]').click();
    await expect(stale.locator('#page-notice-text')).toHaveText("This page is not connected yet. Reload it first. If capture still fails, check the extension's site access.");
    await expectPopupFits(stale);
    await stale.screenshot({ path: test.info().outputPath('temporary-access-before-refresh.png') });
    await Promise.all([page.waitForEvent('load'), stale.locator('#page-refresh').click()]);

    await expect(page.locator('#chatgpt-route-inspector-root')).toHaveCount(1);
    const reconnected = await openPopup();
    await expect(reconnected.locator('#page-notice')).toBeHidden();
    await expect(reconnected.locator('#capture-status')).toHaveText('Live capture');
    await expect.poll(hasPersistentAccess).toBe(false);
    await page.evaluate(async () => {
      const response = await fetch('/backend-api/f/conversation?delta=normal', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6-pro', conversation_id: 'conv-normal' })
      });
      await response.text();
    });
    await expect(page.locator('#chatgpt-route-inspector-root .route .model b')).toHaveText(['gpt-6-pro', 'gpt-6-pro']);
    await expect(reconnected.locator('.route-model strong')).toHaveText(['GPT 6 Pro', 'GPT 6 Pro']);
    await expect(reconnected.locator('#metrics')).toContainText('page_fetch');
    await reconnected.screenshot({ path: test.info().outputPath('temporary-access-captured.png') });
  } finally {
    await permissionContext.close();
    const resolvedProfile = path.resolve(permissionProfile);
    if (resolvedProfile.startsWith(`${path.resolve(tmpdir())}${path.sep}`) && path.basename(resolvedProfile).startsWith('route-inspector-permission-')) {
      await rm(resolvedProfile, { recursive: true, force: true });
    }
  }
});
