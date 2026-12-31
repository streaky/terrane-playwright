'use strict';
// The real adapter runs in this process. Publish its PID before it accepts
// commands, so the loopback test can kill it after receiving a browser write.
require('fs').writeFileSync(`playwright-driver-${process.ppid}.pid`, String(process.pid), { flag: 'wx' });
require('../../.trn/playwright/driver.cjs');
