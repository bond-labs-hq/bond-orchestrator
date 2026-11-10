import { describe, it } from 'node:test';
import assert from 'node:assert';
import { generateEphemeralSSHKey } from '../../src/runner/ssh-keys.ts';

describe('Ephemeral SSH Keys', () => {
  it('generates a valid ed25519 keypair for remote herdr attachment', () => {
    const key = generateEphemeralSSHKey('test-run-1');

    assert.ok(key.privateKey);
    assert.ok(key.publicKey);

    assert.ok(key.privateKey.includes('BEGIN OPENSSH PRIVATE KEY'));
    assert.ok(key.publicKey.startsWith('ssh-ed25519 '));
    assert.ok(key.publicKey.endsWith('bond-app-test-run-1'));
  });
});
