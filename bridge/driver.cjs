'use strict';

// One local Playwright instance per Terrane browser. This adapter owns only JS
// handles, event listeners and conversions that require the Node library. It
// never runs a scenario or evaluates caller-supplied code in the Node process.
const { chromium, firefox, webkit } = require('playwright');
const engines = new Map(Object.entries({ chromium, firefox, webkit }));
const objects = new Map();
const contexts = new WeakMap();
const observations = new WeakMap();
let nextId = 1;
let browser, timeout, capacity, stopping = false;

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

function registerPage(page) {
  const context = registerContext(page.context());
  const id = remember(page);
  const batch = { events: [], dropped: 0, size: 0 };
  observations.set(page, batch);
  if (capacity) {
    const record = event => {
      // Bound retained text as well as record count. Never cut a URL or an
      // error in half and report it as if it were the original observation.
      const size = (event.url?.length ?? 0) + (event.text?.length ?? 0) + (event.method?.length ?? 0);
      if (batch.events.length >= capacity || batch.size + size > 1024 * 1024) {
        batch.dropped++;
        return;
      }
      batch.size += size;
      batch.events.push(event);
    };
    page.on('pageerror', error => record({ kind: 'pageerror', text: error.message }));
    page.on('console', message => record({ kind: 'console', level: message.type(), text: message.text() }));
    page.on('request', r => record({ kind: 'request', url: r.url(), method: r.method() }));
    page.on('response', r => record({ kind: 'response', url: r.url(), status: r.status() }));
    page.on('requestfailed', r => record({ kind: 'requestfailed', url: r.url(), method: r.method(), text: r.failure()?.errorText ?? '' }));
  }
  return { id, context };
}

const selectors = new Set([
  'locator', 'frameLocator', 'getByRole', 'getByText', 'getByLabel', 'getByTestId',
  'getByAltText', 'getByPlaceholder', 'getByTitle', 'filter', 'first', 'last', 'nth',
]);
const direct = new Set([
  'version', 'close', 'isClosed', 'setDefaultTimeout', 'clearCookies', 'cookies',
  'url', 'title', 'content', 'setContent', 'setViewportSize', 'waitForURL', 'waitForLoadState',
  'waitFor', 'click', 'dblclick', 'hover', 'focus', 'fill', 'press', 'pressSequentially', 'check',
  'uncheck', 'selectOption', 'setInputFiles', 'scrollIntoViewIfNeeded', 'count', 'innerText',
  'textContent', 'inputValue', 'getAttribute', 'allInnerTexts', 'allTextContents', 'isVisible',
  'isEnabled', 'isDisabled', 'isEditable', 'isChecked', 'boundingBox', 'unroute',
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
    browser = await engines.get(engine).launch(options);
    if (stopping) await browser.close();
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
  if (direct.has(method)) return { value: await target[method](...args) };
  if (devices.has(method)) {
    const [device, action] = method.split('.');
    await owner[device][action](...args);
    return {};
  }
  const [first, second, third] = args;
  switch (method) {
    case 'newContext': return { value: registerContext(await browser.newContext(first)) };
    case 'newPage': return { value: registerPage(await owner.newPage(...args)) };
    case 'storageState': return { value: await owner.storageState(), replacer: storageValue };
    case 'traceStart': await owner.tracing.start(first); return {};
    case 'traceStop': await owner.tracing.stop({ path: first }); return {};
    case 'abortRoute': await owner.route(first, route => route.abort()); return {};
    case 'fulfillRoute': await owner.route(first, route => route.fulfill(second)); return {};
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
    case 'clickForPopup': return { value: registerPage(await waitDuring(owner, 'popup', first, s => target.click(s))) };
    case 'clickForDownload': {
      const file = await waitDuring(owner, 'download', second, s => target.click(s));
      await file.saveAs(first);
      return { value: file.suggestedFilename() };
    }
    case 'clickForResponse': return captureResponse(await waitDuring(owner, 'response', second, s => target.click(s), first));
    case 'gotoForResponse': return captureResponse(await waitDuring(owner, 'response', third, s => owner.goto(first, s), second));
    case 'waitForResponse': return captureResponse(await owner.waitForResponse(first, second));
    case 'fetch': {
      const reply = await owner.request.fetch(first, second);
      try {
        return { value: await responseInfo(reply), body: await reply.body() };
      } finally {
        await reply.dispose();
      }
    }
    case 'events': {
      const batch = observations.get(owner);
      const { events, dropped } = batch;
      batch.events = [];
      batch.dropped = batch.size = 0;
      return { value: { events, dropped } };
    }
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
// EOF must still interrupt a command whose Playwright operation is pending.
process.stdin.once('end', async () => {
  stopping = true;
  if (!browser) return;
  try {
    try {
      await Promise.all(browser.contexts().map(context => context.close()));
    } finally {
      await browser.close();
    }
  } catch {
    process.exitCode = 1;
  }
});
