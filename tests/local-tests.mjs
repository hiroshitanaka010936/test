import { spawnSync } from 'node:child_process';

// DOM, simulated IndexedDB, and Node WebCrypto. Native browser tests are
// intentionally separate and remain required for rendering/device acceptance.
const cases = [
  ['tests/master-xlsx.test.mjs', { KOKUBAN_TEST_DOM: 'node' }],
  ['tests/master-ui-dom.test.mjs', {}],
  ['tests/master-state.test.mjs', {}],
  ['tests/retention.test.mjs', {}],
  ['tests/company-export.test.mjs', {}],
];
for (const [file, environment] of cases) {
  const result = spawnSync(process.execPath, [file], {
    stdio: 'inherit',
    env: { ...process.env, ...environment },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
