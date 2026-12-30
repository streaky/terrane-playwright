# streaky/playwright

`streaky/playwright` is a browser automation library for [Terrane](https://github.com/streaky/terrane). It lets applications and native Terrane tests drive real browsers, check what users see and inspect the HTTP traffic behind a page.

Workflows, assertions and error handling stay in Terrane. A small local Node.js driver connects the library to Playwright's Chromium, Firefox and WebKit engines. There is no separate JavaScript test suite to maintain.

- **Browser interaction:** accessible locators, forms, frames, popups, keyboard and mouse input.
- **Session and network testing:** isolated users, cookie-sharing HTTP clients, controlled responses and browser events.
- **Evidence:** screenshots, downloads and interaction traces.

[Documentation](docs/README.md) · [Example Terrane application](examples/workflow/src/main.trn) · [API reference](docs/README.md#api-reference)
