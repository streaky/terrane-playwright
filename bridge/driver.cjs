'use strict';

// One local driver per Terrane browser. This adapter owns only JS
// handles, event listeners and conversions that require the Node library. It
// never runs a scenario or evaluates caller-supplied code in the Node process.
const { EventEmitter } = require('node:events');
const { chromium, firefox, webkit } = require('playwright');
const engines = new Map(Object.entries({ chromium, firefox, webkit }));
const objects = new Map();
const contexts = new WeakMap();
const observations = new WeakMap();
const requestIds = new WeakMap();
const policies = new WeakMap();
const holds = new WeakMap();
const staticRoutes = new WeakMap();
let nextId = 1;
let browser, guardedBrowser, launchOptions, timeout, capacity, stopping = false;

function remember(object) {
  const id = nextId++;
  objects.set(id, object);
  object.once('close', () => objects.delete(id));
  return id;
}

function registerContext(context) {
  if (!contexts.has(context)) {
    contexts.set(context, remember(context));
    context.setDefaultTimeout(timeout);
  }
  return contexts.get(context);
}

function requestId(request) {
  if (!requestIds.has(request)) requestIds.set(request, nextId++);
  return requestIds.get(request);
}

function eventBuffer() {
  let events = [], dropped = 0, size = 0;
  return {
    record(event) {
      const length = (event.url?.length ?? 0) + (event.text?.length ?? 0) + (event.method?.length ?? 0);
      if (events.length >= capacity || size + length > 1024 * 1024) {
        dropped++;
        return;
      }
      size += length;
      events.push(event);
    },
    drain() {
      const result = { events, dropped, enabled: capacity > 0 };
      events = [];
      dropped = size = 0;
      return result;
    },
  };
}

async function registerPage(page) {
  const context = registerContext(page.context());
  const id = remember(page);
  const batch = eventBuffer();
  observations.set(page, batch);
  if (capacity) {
    const { record } = batch;
    page.on('pageerror', error => record({ kind: 'pageerror', text: error.message }));
    page.on('console', message => record({ kind: 'console', level: message.type(), text: message.text() }));
    page.on('download', file => record({ kind: 'download', url: file.url(), text: file.suggestedFilename() }));
    page.on('request', r => record({ kind: 'request', 'request-id': requestId(r), url: r.url(), method: r.method() }));
    page.on('response', r => record({ kind: 'response', 'request-id': requestId(r.request()), url: r.url(), status: r.status() }));
    page.on('requestfailed', r => record({ kind: 'requestfailed', 'request-id': requestId(r), url: r.url(), method: r.method(), text: r.failure()?.errorText ?? '' }));
  }
  const policy = policies.get(page.context());
  if (policy && !policy.context) await guardFirstPage(page, policy);
  return { id, context };
}

// Use the same path segments for a URL copied into the policy and for a
// request. Refuse ambiguous dot segments exposed by decoding a separator.
function policyPath(raw) {
  let path;
  try { path = decodeURIComponent(raw); } catch { return; }
  path = path.replace(/[/\\]+/g, '/');
  if (!/\/\.\.?(\/|$)/.test(path)) return path;
}

function webOrigin(origin) {
  const url = new URL(origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + '/') throw Error('Expected an HTTP(S) origin');
  return url;
}

function requestPolicy({ origin, paths, images }, baseURL) {
  const base = webOrigin(origin);
  const directory = images && new URL(images);
  const web = url => ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  const exclusions = paths.map(raw => {
    const path = policyPath(raw);
    if (!path || !raw.startsWith('/') || raw.includes('?') || raw.includes('#') || path.endsWith('/'))
      throw Error('Blocked paths must be absolute with valid escapes and no dot segments, trailing slash, query or fragment');
    return path;
  });
  if (images !== undefined && (!directory || !web(directory) || !directory.pathname.endsWith('/') || directory.search || directory.hash))
    throw Error('Expected an absolute HTTP(S) image directory ending in /');
  const blocked = eventBuffer();
  return {
    baseURL, blocked, frames: [],
    admit(url, method, type) {
      const path = policyPath(url.pathname);
      if (web(url) && path !== undefined) {
        if (url.origin === base.origin) {
          if (!exclusions.some(p => path === p || path.startsWith(p + '/'))) return true;
        } else if (type === 'image' && method === 'GET' && directory && url.origin === directory.origin &&
                   url.pathname.startsWith(directory.pathname)) return true;
      }
      blocked.record({ kind: 'blocked', method, url: url.href, text: type });
      return false;
    },
  };
}

// Speculation Rules GETs bypass both Playwright and CDP Fetch. Disabling
// prerender alone still permits a prefetch. On the pinned Chromium, give
// neither the base nor the burst prefetch queue a slot. These switches are
// process-wide, so only policy contexts share this second browser.
async function guardedLaunchOptions() {
  const session = await browser.newBrowserCDPSession();
  try {
    // Chromium takes the last occurrence of each switch. Preserve the
    // caller's effective feature lists, or Playwright's defaults otherwise.
    const { commandLine } = await session.send('SystemInfo.getInfo');
    const defaults = commandLine.split(' ');
    const args = [...(launchOptions.args ?? [])];
    for (const [prefix, feature] of [
      ['--disable-features=', 'Prerender2'],
      ['--enable-features=', 'PrefetchSchedulerTesting:kPrefetchSchedulerTestingActiveSetSizeLimitForBase/0/kPrefetchSchedulerTestingActiveSetSizeLimitForBurst/0'],
    ]) {
      const matches = arg => arg.startsWith(prefix);
      const current = args.findLast(matches) ?? defaults.find(matches);
      if (!current) throw Error('Cannot read Chromium feature switches for a request policy');
      if (current.includes('PrefetchSchedulerTesting'))
        throw Error('Request policies require control of Chromium’s PrefetchSchedulerTesting feature');
      args.push(current + (current === prefix ? '' : ',') + feature);
    }
    return { ...launchOptions, args };
  } finally {
    await session.detach();
  }
}

async function launchBrowser(engine, options) {
  const instance = await engine.launch(options);
  if (stopping) await instance.close(); // EOF during launch.
  return instance;
}

async function openContext(options, singlePage) {
  const { requestPolicy: rules, ...settings } = options;
  if (!rules) return singlePage ? browser.newPage(settings) : browser.newContext(settings);
  if (browser.browserType() !== chromium) throw Error('Request policies require Chromium redirect interception');
  const policy = requestPolicy(rules, settings.baseURL);
  guardedBrowser ??= await launchBrowser(chromium, await guardedLaunchOptions());
  settings.serviceWorkers = 'block';
  // The native shortcut awaits its private context's shutdown on page.close().
  // A detached close listener races the next command and driver teardown.
  const owner = singlePage ? await guardedBrowser.newPage(settings) : await guardedBrowser.newContext(settings);
  const context = singlePage ? owner.context() : owner;
  policies.set(context, policy);
  try {
    // Neither shared-worker traffic nor streaming socket handshakes go
    // through Playwright's page routes.
    const disableUnroutedAPIs = () => {
      delete globalThis.SharedWorker;
      delete globalThis.WebSocketStream;
    };
    await context.addInitScript(disableUnroutedAPIs);
    if (singlePage) await owner.evaluate(disableUnroutedAPIs);
    // A predicate, not a string glob: unroute("**/*") cannot remove the guard.
    await context.route(() => true, route => {
      const r = route.request();
      return policy.admit(new URL(r.url()), r.method(), r.resourceType()) ? route.continue() : route.abort('blockedbyclient');
    });
    await context.routeWebSocket('**/*', socket => {
      policy.blocked.record({ kind: 'blocked', url: socket.url(), text: 'websocket' });
      return socket.close();
    });
    return owner;
  } catch (error) {
    await context.close();
    throw error;
  }
}

// A popup's page event is too late for its initial redirect, and may never be
// observed by the caller. Pause new page targets at the browser, then workers
// and out-of-process frames at their parent, before any application code runs.
const guardedContexts = new Map();
const guardedFrames = new Map();
let monitor;

async function guardFirstPage(page, policy) {
  const context = page.context();
  try {
    const session = await context.newCDPSession(page);
    const { targetInfo } = await session.send('Target.getTargetInfo');
    if (!monitor) {
      const root = await guardedBrowser.newBrowserCDPSession();
      listenForReplies(root);
      await guardRequests(root);
      await watchChildren(root, [{ type: 'page' }]);
      monitor = root;
    }
    policy.context = context;
    guardedContexts.set(targetInfo.browserContextId, policy);
    context.once('close', () => {
      guardedContexts.delete(targetInfo.browserContextId);
      // Keepalive requests can still redirect after their page disappears.
      for (const id of policy.frames) guardedFrames.delete(id);
      policy.frames = null;
    });
    await guardTarget(session, 'page', policy);
  } catch (error) {
    await context.close();
    throw error;
  }
}

// Browser auto-attach requires flat sessions, but Playwright's CDPSession
// cannot address a flat child. Keep the pause until a separate, addressable
// session has acknowledged setup. Commands must await the target's reply,
// not just the browser's receipt of the envelope.
const sessions = new Map();
function listenForReplies(root) {
  root.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    const { id, method, params, result, error } = JSON.parse(message);
    if (method) return session.emit(method, params);
    const pending = session.pending.get(id);
    session.pending.delete(id);
    if (error) pending.reject(Error(error.message));
    else pending.resolve(result);
  });
  root.on('Target.detachedFromTarget', ({ sessionId }) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    for (const pending of session.pending.values()) pending.reject(Error('Target closed'));
  });
}

async function targetSession(targetId) {
  const { sessionId } = await monitor.send('Target.attachToTarget', { targetId, flatten: false });
  const session = new EventEmitter();
  sessions.set(sessionId, session);
  session.pending = new Map();
  session.send = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const message = JSON.stringify({ id, method, params });
    session.pending.set(id, { resolve, reject });
    monitor.send('Target.sendMessageToTarget', { sessionId, message }).catch(error => {
      session.pending.delete(id);
      reject(error);
    });
  });
  return session;
}

function guardFailure(policy, error) {
  // A navigation or close can discard a paused request or its entire target.
  if (stopping || /Invalid InterceptionId|Target closed|has been closed|No target with given id|No session with given id/.test(error.message)) return;
  if (!policy) throw error;
  return policy.context.close({ reason: `Request interception failed: ${error.message}` });
}

async function watchChildren(parent, filter, owner) {
  parent.on('Target.attachedToTarget', async ({ sessionId, targetInfo, waitingForDebugger }) => {
    if (!waitingForDebugger) return; // Existing targets and our own explicit attachments.
    const policy = owner ?? guardedContexts.get(targetInfo.browserContextId);
    try {
      if (policy) await guardTarget(await targetSession(targetInfo.targetId), targetInfo.type, policy);
      await parent.send('Target.detachFromTarget', { sessionId });
    } catch (error) {
      await guardFailure(policy, error);
    }
  });
  await parent.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter });
}

// Runs in a dedicated worker before its first script, including blob and
// module workers. Playwright's routeWebSocket only runs in window realms.
function guardWorkerSockets() {
  const report = globalThis.__terraneBlockedSocket;
  delete globalThis.__terraneBlockedSocket;
  delete globalThis.WebSocketStream;
  globalThis.WebSocket = class WebSocket {
    constructor(input) {
      const url = new URL(input, location.href);
      if (url.protocol === 'http:') url.protocol = 'ws:';
      if (url.protocol === 'https:') url.protocol = 'wss:';
      report(url.href);
      throw new DOMException('WebSocket blocked by request policy', 'SecurityError');
    }
  };
}

async function guardTarget(session, type, policy) {
  await watchChildren(session, [{ type: 'worker' }, { type: 'iframe' }], policy);
  if (type === 'worker') {
    const name = '__terraneBlockedSocket';
    session.on('Runtime.bindingCalled', event => {
      if (event.name === name) policy.blocked.record({ kind: 'blocked', url: event.payload, text: 'websocket' });
    });
    await session.send('Runtime.enable');
    await session.send('Runtime.addBinding', { name });
    const reply = await session.send('Runtime.evaluate', { expression: `(${guardWorkerSockets})()` });
    if (reply.exceptionDetails) throw Error('Could not install the worker WebSocket guard');
  } else {
    await guardRequests(session, policy);
  }
}

// Target interception identifies the owning context, but can precede
// Playwright's static replies and holds. Browser interception runs after
// those routes and survives target teardown. Check every outbound hop there:
// a CORS redirect can omit redirectedRequestId, and Network events can come
// after Fetch pauses. No request IDs or event ordering heuristics are needed.
async function guardRequests(session, owner) {
  session.on('Fetch.requestPaused', async ({ requestId, frameId, redirectedRequestId, request, resourceType }) => {
    const policy = owner ?? guardedFrames.get(frameId);
    try {
      if (owner?.frames && !guardedFrames.has(frameId)) {
        owner.frames.push(frameId);
        guardedFrames.set(frameId, owner);
      }
      // An explicit redirect cannot be a route's first hop. Refuse it
      // immediately: Playwright can stall beacon redirects until page close.
      const check = !owner || redirectedRequestId;
      if (check && policy && !policy.admit(new URL(request.url), request.method, resourceType.toLowerCase())) {
        await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
        return;
      }
      await session.send('Fetch.continueRequest', { requestId });
    } catch (error) {
      await guardFailure(policy, error);
    }
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
}

// Playwright unroute(pattern) removes every matching handler, including a
// hold on another page. Remove only the public abort and fulfil handlers.
async function staticRoute(owner, pattern, handler) {
  await owner.route(pattern, handler);
  if (!staticRoutes.has(owner)) staticRoutes.set(owner, new Map());
  const routes = staticRoutes.get(owner);
  if (!routes.has(pattern)) routes.set(pattern, []);
  routes.get(pattern).push(handler);
}

async function unroute(owner, pattern) {
  const routes = staticRoutes.get(owner);
  for (const handler of routes?.get(pattern) ?? []) await owner.unroute(pattern, handler);
  routes?.delete(pattern);
}

// Keep the hold and the admission handler in the same route chain. Expiring
// the last page route on fallback can resume it before a context handler runs.
// Page request events identify the owner even before a navigation has a frame.
async function holdNext(page, pattern) {
  if (holds.has(page)) throw Error('A request hold is already armed');
  const incoming = new WeakSet();
  const hold = { pattern, track: request => incoming.add(request) };
  hold.ready = new Promise(resolve => {
    hold.capture = route => {
      if (hold.route || !incoming.has(route.request())) return route.fallback();
      hold.route = route;
      hold.id = requestId(route.request());
      resolve(hold.id);
    };
  });
  page.on('request', hold.track);
  try {
    await page.context().route(pattern, hold.capture);
  } catch (error) {
    page.off('request', hold.track);
    throw error;
  }
  holds.set(page, hold);
}

async function disarm(page, hold) {
  holds.delete(page);
  page.off('request', hold.track);
  await page.context().unroute(hold.pattern, hold.capture);
}

async function cancelHold(page) {
  const hold = holds.get(page);
  if (!hold) return;
  // Removing the last handler first would let a pending write escape.
  try {
    if (hold.route) await hold.route.abort();
  } finally {
    await disarm(page, hold);
  }
}

async function waitForHeld(page, options) {
  const hold = holds.get(page);
  if (!hold) throw Error('No request hold is armed');
  let timer;
  try {
    return await Promise.race([hold.ready, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timeout waiting for held request')), options.timeout ?? timeout);
    })]);
  } catch (error) {
    await cancelHold(page);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function releaseHeld(page, id, options) {
  const hold = holds.get(page);
  if (!hold?.route || hold.id !== id) throw Error('No matching held request');
  const request = hold.route.request();
  let controller;
  try {
    if (!options.expectFailure || request.failure()) return await hold.route.fallback();
    controller = new AbortController();
    const failed = page.waitForEvent('requestfailed', {
      predicate: other => other === request, timeout: options.timeout ?? timeout, signal: controller.signal,
    });
    await Promise.all([failed, hold.route.fallback()]);
  } finally {
    controller?.abort();
    await disarm(page, hold);
  }
}

const selectors = new Set([
  'locator', 'frameLocator', 'getByRole', 'getByText', 'getByLabel', 'getByTestId',
  'getByAltText', 'getByPlaceholder', 'getByTitle', 'filter', 'first', 'last', 'nth',
]);
const direct = new Set([
  'version', 'close', 'isClosed', 'setDefaultTimeout', 'clearCookies', 'clearPermissions', 'cookies',
  'url', 'title', 'content', 'setContent', 'setViewportSize', 'waitForURL', 'waitForLoadState',
  'waitFor', 'click', 'dblclick', 'hover', 'focus', 'fill', 'press', 'pressSequentially', 'check',
  'uncheck', 'selectOption', 'setInputFiles', 'scrollIntoViewIfNeeded', 'count', 'innerText',
  'textContent', 'inputValue', 'getAttribute', 'allInnerTexts', 'allTextContents', 'isVisible',
  'isEnabled', 'isDisabled', 'isEditable', 'isChecked', 'boundingBox',
]);
const devices = new Set([
  'mouse.move', 'mouse.click', 'mouse.up', 'mouse.down', 'mouse.wheel',
  'keyboard.press', 'keyboard.up', 'keyboard.down', 'keyboard.type', 'keyboard.insertText',
]);

async function responseInfo(reply) {
  return { status: reply.status(), url: reply.url(), headers: await reply.headersArray() };
}

async function captureResponse(reply) {
  const value = await responseInfo(reply);
  // A redirect or subsequent navigation can leave just the metadata. The
  // triggering action already succeeded; don't turn a failed read into a retry.
  const body = await reply.body().catch(error => {
    value['body-error'] = String(error).slice(0, 32768);
  });
  return { value, body };
}

// Register before triggering even when the page responds synchronously. If
// either operation fails, do not leave its sibling running into the next call.
async function waitDuring(page, event, options, trigger, pattern) {
  const controller = new AbortController();
  const settings = { ...options, signal: controller.signal };
  try {
    const waiting = event === 'response' ? page.waitForResponse(pattern, settings) : page.waitForEvent(event, settings);
    const [result] = await Promise.all([waiting, trigger(settings)]);
    return result;
  } finally {
    controller.abort();
  }
}

async function dispatch({ id, steps = [], method, args = [] }) {
  if (method === 'launch') {
    const [engine, options, eventCapacity] = args;
    timeout = options.timeout;
    capacity = eventCapacity;
    launchOptions = options;
    browser = await launchBrowser(engines.get(engine), options);
    objects.set(0, browser);
    return {};
  }
  const owner = objects.get(id);
  if (!owner) {
    if (method === 'close') return {};
    if (method === 'isClosed') return { value: true };
    throw new Error('Page or browser context is closed');
  }
  let target = owner;
  for (const [step, ...values] of steps) {
    if (step === 'roleMatching') {
      target = target.getByRole(values[0], { name: new RegExp(values[1], values[2]) });
    } else if (step === 'textMatching') {
      target = target.getByText(new RegExp(values[0], values[1]));
    } else if (selectors.has(step)) {
      target = target[step](...values);
    } else throw new Error('Unknown locator step');
  }
  if (method === 'close' && holds.has(owner)) await cancelHold(owner);
  if (direct.has(method)) return { value: await target[method](...args) };
  if (devices.has(method)) {
    const [device, action] = method.split('.');
    await owner[device][action](...args);
    return {};
  }
  const [first, second, third] = args;
  switch (method) {
    case 'newContext': return { value: registerContext(await openContext(first, false)) };
    case 'newPage': return { value: await registerPage(owner === browser ? await openContext(first, true) : await owner.newPage()) };
    case 'grantPermissions':
      await owner.grantPermissions(second, { origin: webOrigin(first).origin });
      return {};
    case 'blockedRequests': {
      const policy = policies.get(owner);
      if (!policy) throw Error('No request policy on this context');
      return { value: policy.blocked.drain() };
    }
    case 'holdNext': await holdNext(owner, first); return {};
    case 'waitForHeld': return { value: await waitForHeld(owner, first) };
    case 'releaseHeld': await releaseHeld(owner, first, second); return {};
    case 'cancelHold': await cancelHold(owner); return {};
    case 'storageState': return { value: await owner.storageState(), replacer: storageValue };
    case 'traceStart': await owner.tracing.start(first); return {};
    case 'traceStop': await owner.tracing.stop({ path: first }); return {};
    case 'abortRoute': await staticRoute(owner, first, route => route.abort()); return {};
    case 'fulfillRoute': await staticRoute(owner, first, route => route.fulfill(second)); return {};
    case 'unroute': await unroute(owner, first); return {};
    case 'goto': case 'reload': case 'goBack': case 'goForward': {
      const r = await owner[method](...args);
      return { value: r && { status: r.status(), url: r.url() } };
    }
    case 'waitForFunction': {
      const handle = await owner.waitForFunction(first, undefined, second);
      await handle.dispose();
      return {};
    }
    case 'evaluate': case 'evaluateAll': {
      // These callbacks are serialized by Playwright and execute in the page.
      // Arguments travel separately; they are never spliced into source text.
      let value;
      if (steps.length) {
        value = await target[method]((element, [source, arg]) => (0, eval)(`(${source})`)(element, arg), args);
      } else if (args.length === 2) {
        value = await owner.evaluate(([source, arg]) => (0, eval)(`(${source})`)(arg), args);
      } else {
        value = await owner.evaluate(first);
      }
      if (value === undefined) throw new Error('Evaluation did not return a JSON value');
      return { value };
    }
    case 'screenshot': return { body: await target.screenshot(first) };
    case 'upload': {
      await target.setInputFiles({ name: first, mimeType: second, buffer: Buffer.from(third, 'base64') });
      return {};
    }
    case 'clickForPopup': return { value: await registerPage(await waitDuring(owner, 'popup', first, s => target.click(s))) };
    case 'clickForDownload': {
      const file = await waitDuring(owner, 'download', second, s => target.click(s));
      await file.saveAs(first);
      return { value: file.suggestedFilename() };
    }
    case 'clickForResponse': return captureResponse(await waitDuring(owner, 'response', second, s => target.click(s), first));
    case 'gotoForResponse': return captureResponse(await waitDuring(owner, 'response', third, s => owner.goto(first, s), second));
    case 'waitForResponse': return captureResponse(await owner.waitForResponse(first, second));
    case 'fetch': {
      const policy = policies.get(owner === browser || contexts.has(owner) ? owner : owner.context());
      let url = first;
      if (policy) {
        const destination = new URL(first, policy.baseURL);
        if (!policy.admit(destination, second.method, 'api')) throw Error('Destination blocked by request policy');
        if (second.maxRedirects) throw Error('Guarded API requests cannot follow redirects');
        second.maxRedirects = 0;
        url = destination.href;
      }
      if (second.multipart) {
        const form = new FormData();
        for (const [field, value, type, data] of second.multipart) {
          form.append(field, data === undefined ? value : new File([Buffer.from(data, 'base64')], value, { type }));
        }
        second.multipart = form;
      }
      const reply = await owner.request.fetch(url, second);
      try {
        return { value: await responseInfo(reply), body: await reply.body() };
      } finally {
        await reply.dispose();
      }
    }
    case 'events': return { value: observations.get(owner).drain() };
    default: throw new Error('Unknown Playwright operation');
  }
}

function checkJsonValue(key, value) {
  // Renaming a malformed key could merge distinct properties.
  if (!key.isWellFormed()) throw new Error('Result contains an unpaired UTF-16 surrogate in an object key');
  if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    throw new Error('Result contains a non-JSON value');
  }
}

function jsonValue(key, value) {
  checkJsonValue(key, value);
  return typeof value === 'string' ? value.toWellFormed() : value;
}

function storageValue(key, value) {
  checkJsonValue(key, value);
  // Snapshots are replayed. Even localStorage keys travel as string values
  // in { name, value } entries. Don't change them or expose them in errors.
  if (typeof value === 'string' && !value.isWellFormed()) {
    const field = key === 'name' ? 'name' : 'value';
    throw new Error(`Cannot save storage state: unpaired UTF-16 surrogate in a storage ${field}`);
  }
  return value;
}

function send(failed, metadata, body) {
  const text = Buffer.from(metadata);
  const size = body?.length ?? 0;
  if (text.length > 16 * 1024 * 1024 || size > 64 * 1024 * 1024) throw new Error('Playwright reply exceeds the transfer limit');
  const header = Buffer.alloc(9);
  header[0] = failed ? 1 : 0;
  header.writeUInt32BE(text.length, 1);
  header.writeUInt32BE(size, 5);
  process.stdout.write(header);
  process.stdout.write(text);
  if (size) process.stdout.write(body);
}

async function command(line) {
  try {
    const { value, body, replacer = jsonValue } = await dispatch(JSON.parse(line));
    if (!stopping) send(false, JSON.stringify(value ?? null, replacer), body);
  } catch (error) {
    if (!stopping) send(true, String(error).slice(0, 32768));
  }
}

// Only LF terminates a command. Decode across UTF-8 chunk boundaries and
// scan each new chunk once: U+2028 and U+2029 are ordinary JSON string data.
let partial = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  let start = 0;
  let end;
  while ((end = chunk.indexOf('\n', start)) !== -1) {
    void command(partial + chunk.slice(start, end));
    partial = '';
    start = end + 1;
  }
  partial += chunk.slice(start);
});

async function closeBrowser(instance) {
  if (!instance) return;
  try {
    await Promise.all(instance.contexts().map(context => context.close()));
  } finally {
    await instance.close();
  }
}

// EOF must still interrupt a command whose Playwright operation is pending.
process.stdin.once('end', async () => {
  stopping = true;
  try {
    await Promise.all([closeBrowser(browser), closeBrowser(guardedBrowser)]);
  } catch {
    process.exitCode = 1;
  }
});
