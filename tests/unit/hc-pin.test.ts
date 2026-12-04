// herdr-core is pinned (decision 2026-12-04): the host install, the runner image and Bond
// carry the same version, and setup never asks for upstream's latest.
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { HC_VERSION, MIN_HC_VERSION, compareVersions } from '../../src/runner/hc-client.ts';
import { HERDR_CORE_MANIFEST_URL } from '../../src/core/setup-install.ts';

const root = path.join(import.meta.dirname, '..', '..');

describe('herdr-core pin', () => {
  it('setup installs the pinned release, not latest.json', () => {
    assert.strictEqual(HERDR_CORE_MANIFEST_URL, `https://releases.herdr.dev/core/${HC_VERSION}/manifest.json`);
    assert.ok(!HERDR_CORE_MANIFEST_URL.includes('latest'));
  });
  it('the runner image carries the same version', () => {
    const dockerfile = fs.readFileSync(path.join(root, 'runner', 'Dockerfile'), 'utf8');
    assert.match(dockerfile, new RegExp(`^ARG HC_VERSION=${HC_VERSION.replace(/\./g, '\\.')}$`, 'm'));
  });
  it('the pin meets the minimum', () => {
    assert.ok(compareVersions(HC_VERSION, MIN_HC_VERSION) >= 0);
  });
});
