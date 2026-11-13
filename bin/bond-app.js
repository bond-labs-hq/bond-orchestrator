#!/usr/bin/env node
// Silence ExperimentalWarning for stripTypeScriptTypes in Node >= 22.15
const origEmit = process.emit;
process.emit = function (name, data, ...args) {
  if (
    name === 'warning' &&
    typeof data === 'object' &&
    data &&
    String(data.message).includes('stripTypeScriptTypes')
  ) {
    return false;
  }
  return origEmit.apply(process, [name, data, ...args]);
};

import { registerHooks, stripTypeScriptTypes } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Node 22+ disables type-stripping for files inside node_modules by default.
// When installed globally via npm (e.g. npm install -g), bond-app lives in node_modules.
// Registering a synchronous load hook with stripTypeScriptTypes ensures .ts files execute seamlessly.
if (typeof registerHooks === 'function' && typeof stripTypeScriptTypes === 'function') {
  registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.ts')) {
        try {
          const code = fs.readFileSync(fileURLToPath(url), 'utf8');
          return {
            format: 'module',
            shortCircuit: true,
            source: stripTypeScriptTypes(code),
          };
        } catch {
          // fallback
        }
      }
      return nextLoad(url, context);
    },
  });
}

const { runCli } = await import('../src/cli.ts');

runCli(process.argv.slice(2)).then(
  (exitCode) => {
    process.exit(exitCode ?? 0);
  },
  (err) => {
    console.error(`bond-app: ${err.message || err}`);
    process.exit(1);
  }
);
