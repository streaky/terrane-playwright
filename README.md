# streaky/playwright

Drive a real browser from a Terrane application or `terrane test`. Write the
workflow, assertions, error handling and fixture setup in Terrane. Locators
stay lazy and use Playwright's strict matching and actionability checks.
There is no generated test script or separate JavaScript test runner.

## Setup

Use a current Terrane CLI, Node.js 20+ and npm on Linux. From this package:

```sh
./tools/setup.sh
export TERRANE_PLAYWRIGHT_DRIVER="$PWD/.trn/playwright/driver.cjs"
terrane run examples/workflow -- .trn/preview.png
```

The [example](examples/workflow/src/main.trn) starts a [small Terrane HTTP
site](examples/workflow/src/site.trn) on a fresh loopback port, checks an
invalid request through the browser's API client, submits a form, verifies
the resulting URL and accessible heading, and optionally saves a screenshot.
Only the example needs `streaky/http-server` checked out beside this package.

Setup installs the locked Playwright 1.66.1 Node library and copies the
[adapter](bridge/driver.cjs) into `.trn/playwright`. It provisions just the
headless Chromium shell by default. Pass `firefox` or `webkit` to provision
another engine, or `--no-browser` for a pre-provisioned installation. For
headed Chromium, run `node .trn/playwright/node_modules/playwright/cli.js install chromium`.
Install your platform's browser system dependencies separately. Rerun setup
after changing the adapter or its dependencies. Compilation and launch never
install packages or browsers.

The driver path is selected by `launch-options.driver`, then
`TERRANE_PLAYWRIGHT_DRIVER`, then `.trn/playwright/driver.cjs` relative to the
working directory. Prefer an absolute path, especially in `terrane test`:
each case has its own working directory and controlled environment. Supply
the path explicitly from a test argument or `test-package-root` there.
Deploy the whole prepared directory, not just `driver.cjs`.

## Write a script

Add the library to the application's `package.toml`, adjusting the path and
including `process` in any capability allowlist:

```toml
[terrane-dependencies.streaky.playwright]
path = "../playwright"

[profile]
capabilities = ["process"]
```

```terrane
namespace walkthrough

from /streaky/playwright import launch

async function main;
    driver = await launch;
    try
        tab = await driver.new-page;
        await tab.set-content; '<label>Project <input></label>'
        field = tab.get-by-label; 'Project'
        await field.fill; 'River & Rail'
        print; (await field.input-value;)
    finally
        await driver.close;
```

## Browser API

Import the types you use from `/streaky/playwright`. Building locators,
selecting `context`, `request`, `mouse` or `keyboard` and reading already
returned data are synchronous. Browser operations use `await`.

- `launch;` accepts optional `launch-options`: `engine` (`chromium`, `firefox`
  or `webkit`), `headless`, `chromium-sandbox` (both default true), optional
  `executable-path`, `args`, `node`, `driver`, `timeout-ms` (30000),
  `command-timeout-ms` (120000) and `event-capacity` (256 per page).
  Use a matching Playwright browser build where possible.
- `browser.new-context;` creates an isolated cookie and storage session.
  Call `context.new-page;` for each tab sharing it. `browser.new-page;`
  creates a page in its own context. Both browser methods accept
  `context-options`: `width`, `height`, `device-scale-factor`, `base-url`,
  `locale`, `color-scheme`, `extra-http-headers`, `storage-state` (a document),
  `accept-downloads`, `ignore-https-errors`. Contexts expose `cookies`,
  `clear-cookies`, `storage-state`, `start-tracing` and `stop-tracing; path`.
- `page.goto; url`, `reload`, `go-back` and `go-forward` return a
  `navigation-response` with `status`, `url` and `ok;`, or `none` for a
  navigation without an HTTP response. HTTP error statuses are data, not
  launch failures. Use `set-content`, `content`, `url`, `title`,
  `set-viewport-size; width, height`, `wait-for-url; pattern`,
  `wait-for-load-state; state` and `wait-for-function; expression` for
  readiness and inspection. A page or context can `set-default-timeout; ms`.
- `locator; selector`, `frame-locator; selector`, `get-by-role; role, name`,
  `get-by-label`, `get-by-text`, `get-by-test-id`, `get-by-placeholder`,
  `get-by-alt-text` and `get-by-title` can start or extend a query. Role
  names and text searches accept `exact = true`. For regular expressions,
  use `get-by-role-matching; 'button', '^save [0-9]+$', 'i'` or
  `get-by-text-matching; pattern, flags` (JavaScript syntax, flags optional).
  Narrow with `filter; has-text`, `first`, `last` or `nth; index`. Keep a
  locator across re-renders.
- [Locator operations](src/locator.trn) include `wait-for; state, timeout-ms`,
  `click`, `double-click`, `hover`, `focus`, `scroll-into-view`, `fill`,
  `press`, `press-sequentially`, `check`, `uncheck`, `select-option`,
  `select-options`, `set-input-files; paths` and `upload; name, mime-type, data`.
  Read text, input values, attributes, lists of texts, counts, visibility,
  checked/enabled/editable state and optional `bounding-box` coordinates.
  Use the [keyboard and mouse](src/input.trn) for direct input.
- `click-for-download; path` saves to your chosen destination and returns the
  suggested filename. `click-for-response; url-pattern` returns an
  `api-response`; `click-for-popup;` returns a page. These arm the waiter
  **before** clicking. Page and locator `screenshot` return PNG or JPEG bytes.
- `page.goto-for-response; url, pattern` captures an HTTP response triggered
  during navigation, including requests started by the initial document.
  It and `click-for-response` return the matching response, not necessarily
  the main document. `page.wait-for-response; pattern` only sees future
  responses. Use a Playwright URL glob such as `**/api/catalog` for `pattern`.
- `page.evaluate; expression` returns a `/core/documents` `document-value`.
  Pass function source and a document argument to `evaluate; source, argument`.
  On a locator the function receives the element (or element array for
  `evaluate-all`) before the optional argument. Code executes in the page,
  not in the Node host. Return a JSON value; JavaScript numbers have their
  usual precision. Use separate arguments instead of interpolating data.
- `request = tab.request;` or `request = context.request;` shares the browser
  cookie jar. `get`, `post` and `fetch` accept [request options](src/network.trn)
  for headers, redirect limits, timeouts and one of form fields, string data
  or a JSON document. Responses preserve raw `body` bytes and repeated
  headers; use `header-values; 'Set-Cookie'`, `text;` or `json;`.
- `abort-route; pattern`, `fulfill-route; pattern, body, content-type, status`
  and `unroute; pattern` configure page or context browser traffic, not API
  client requests. `page.events;` drains console, page error, request, response
  and failed request records. Overflow drops new records and increments the
  batch's `dropped` count. Set capacity to 0 to disable collection. Each batch
  retains at most 1,048,576 UTF-16 code units of URLs, methods and messages.

## Lifetime and limits

One browser owns one Node process. Await one operation at a time per browser;
independent browsers can run concurrently. `playwright-error` reports
validation, Playwright and driver failures. An ordinary action timeout does
not invalidate the browser. A cancelled exchange, I/O failure or **command**
deadline retires the entire session rather than risking a misdirected reply.
Choose a command deadline longer than your longest operation.

Close pages and contexts when done; `browser.close;` closes the remaining
contexts and browser. Closing is idempotent. The final shared handle also
owns cleanup, but use `finally` for deterministic shutdown and error reporting.
Requests and reply metadata are capped at 16 MiB each, binary replies at
64 MiB; in-memory uploads count against the request limit after Base64.
Downloads saved by path do not pass through that buffer.

Use trusted Node and driver paths, browser arguments and test content.
The browser and API client have host network access. Routes are test tools,
not network isolation. Page scripts, traces, storage state, headers,
diagnostics, screenshots and downloads may contain sensitive information.

## Verification

```sh
terrane check .
terrane test . --tier unit
./tools/setup.sh
terrane test . --tier integration --timeout 60s
```

Integration tests launch real browsers against local fixtures. The first
optional `--argument` selects the engine, the second its executable path.
Unit tests require neither Node nor a browser installation.
