# Playwright for Terrane

Start with a browser script that needs no web server, add it to `terrane test`, or run the included application against a real Terrane HTTP server. The [manual](src/manual.yaml) is a Terrane format-1 publication. The links below open its individual sources; [render the manual](#render-the-manual) for a single document with highlighted examples and cross-references.

## Start here

1. [Prepare the driver and browser](src/records/guides/introduction.yaml) — prerequisites, headless and headed runs, driver paths and deployment.
2. [Write your first script](src/records/tutorials/first-script.yaml) — a complete `package.toml` and `src/main.trn`, with expected output.
3. [Add a browser test](src/records/tutorials/browser-tests.yaml) — a discoverable case, assertions, runner arguments and CI timeouts.
4. [Exercise an HTTP application](src/records/tutorials/http-workflow.yaml) — the [included client](../examples/workflow/src/main.trn) and [loopback site](../examples/workflow/src/site.trn), from request validation through form submission and screenshot.

### Run the included example

Use Linux, a current Terrane CLI, Node.js 20 or newer, npm and the browser's system libraries. For this example only, put `streaky/http-server` in a sibling directory named `http-server`. From the **playwright package root**:

```sh
./tools/setup.sh
export TERRANE_PLAYWRIGHT_DRIVER="$PWD/.trn/playwright/driver.cjs"
terrane run examples/workflow -- "$PWD/.trn/preview.png"
```

Look for `River & Rail` in the console and in `.trn/preview.png`. No server needs to be started separately. Without the HTTP package, use the [standalone first script](src/records/tutorials/first-script.yaml) instead.

## How do I…?

| Task | Guide |
| --- | --- |
| Pick one of several identical buttons, fill a form or wait for a result | [Locators, controls and frames](src/records/guides/locators.yaml) |
| Sign in through HTTP, share cookies across tabs or compare a member and a guest | [Sessions and authenticated requests](src/records/guides/sessions.yaml) |
| Catch an immediate response, serve test data or simulate a network failure | [Routes, response waits and events](src/records/guides/network.yaml) |
| Read page data, wait for a canvas or operate a custom control | [Evaluation and input](src/records/guides/inspection.yaml) |
| Upload or download files, follow a popup, save screenshots or record a trace | [Files and evidence](src/records/guides/files.yaml) |
| Diagnose a failed launch, intermittent test, timeout or closed session | [Troubleshooting and limits](src/records/guides/troubleshooting.yaml) |

## API reference

- [Browser and context](src/records/api/browser.yaml) — launch settings, option defaults, storage, tracing, errors and lifetime.
- [Page](src/records/api/page.yaml) — navigation results, load states, response waits, screenshots and event fields.
- [Locator and frame-locator](src/records/api/locator.yaml) — queries, filters, actions, inspection and click-triggered results.
- [Keyboard and mouse](src/records/api/input.yaml) — focus, chords, pointer coordinates, scrolling and dragging.
- [HTTP and routes](src/records/api/network.yaml) — request bodies, redirects, repeated headers and binary responses.

## Render the manual

From the package root, set `DOCS_CONVERTER` to the absolute path of a built Terrane docs-converter executable. If you build from source, the converter lives in `projects/docs-converter` in a Terrane checkout. Markdown needs no browser, Node installation or syntax-highlighting runtime.

```sh
mkdir -p .trn
"$DOCS_CONVERTER" markdown docs/src .trn/playwright-manual.md
```

HTML uses the private Pygments environment. Provision it once if needed, then render the publication:

```sh
python3 ../pygments/tools/setup.py
"$DOCS_CONVERTER" html docs/src .trn/playwright-manual.html \
  --pygments-venv ../pygments/.trn/venv
```

Open `.trn/playwright-manual.html` in a browser. Edit the YAML sources under `docs/src`, not the generated files. To exercise the package itself, see the [test commands](src/records/tutorials/browser-tests.yaml) and [integration cases](../tests/integration).
