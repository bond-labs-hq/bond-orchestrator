import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateEphemeralSSHKey } from '../../src/runner/ssh-keys.ts';

describe('Ephemeral SSH Keys', () => {
  it('generates a valid ed25519 keypair for remote herdr attachment and cleans up temp files', () => {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-scratch-test-'));
    try {
      const key = generateEphemeralSSHKey('test-run-1', scratchDir);

      assert.ok(key.privateKey);
      assert.ok(key.publicKey);

      assert.ok(key.privateKey.includes('BEGIN OPENSSH PRIVATE KEY'));
      assert.ok(key.publicKey.startsWith('ssh-ed25519 '));
      assert.ok(key.publicKey.endsWith('bond-app-test-run-1'));

      // Check that no temporary key subdirectories remain in scratchDir
      const remainingFiles = fs.readdirSync(scratchDir);
      assert.strictEqual(remainingFiles.length, 0);
    } finally {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
