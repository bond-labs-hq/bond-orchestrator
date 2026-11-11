import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  rebuildRunnerImage,
  InvalidVersionError,
  RunnerBuildError,
  type DockerExec,
} from '../../src/runner/image-builder.ts';

/**
 * Review M4: the REAL rebuildRunnerImage function is tested with a fake execFile;
 * no docker build is ever run here (limit of the phase).
 */
describe('image-builder: rebuildRunnerImage (real function, fake execFile)', () => {
  interface Call {
    file: string;
    args: string[];
    options: Record<string, unknown>;
  }
  const calls: Call[] = [];
  const okExec: DockerExec = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: '', stderr: '' };
  };

  it('uses the classic builder, --pull, a timeout and the runner context', async () => {
    calls.length = 0;
    await rebuildRunnerImage('bond-app-runner:test', {}, okExec);
    assert.strictEqual(calls.length, 1);
    const { file, args, options } = calls[0];
    assert.strictEqual(file, 'docker');
    assert.strictEqual(args[0], 'build');
    assert.ok(args.includes('--pull'), 'M4: base image re-resolved');
    assert.ok(args.includes('-t') && args.includes('bond-app-runner:test'));
    assert.ok(String(args.at(-1)).endsWith('runner'), 'build context is runner/');
    const env = (options as { env: Record<string, string> }).env;
    assert.strictEqual(env.DOCKER_BUILDKIT, '0', 'M4: no buildx on this machine (P0)');
    const timeout = (options as { timeout: number }).timeout;
    assert.ok(Number.isFinite(timeout) && timeout > 0, 'M4: bounded build time');
  });

  it('passes validated version overrides as --build-arg', async () => {
    calls.length = 0;
    await rebuildRunnerImage(
      'img:1',
      { bond: '1.15.0', hc: '0.1.20', hc_sha256: 'a'.repeat(64), pi: '1.6.0-beta_2' },
      okExec
    );
    const args = calls[0].args;
    assert.ok(args.includes('BOND_VERSION=1.15.0'));
    assert.ok(args.includes('HC_VERSION=0.1.20'));
    assert.ok(args.includes(`HC_SHA256=${'a'.repeat(64)}`));
    assert.ok(args.includes('PI_VERSION=1.6.0-beta_2'));
    // every --build-arg is immediately followed by its KEY=value pair
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--build-arg') {
        assert.match(args[i + 1], /^(BOND_VERSION|HC_VERSION|HC_SHA256|PI_VERSION)=/);
      }
    }
  });

  it('rejects versions outside ^[A-Za-z0-9._-]+$ without invoking docker', async () => {
    calls.length = 0;
    for (const bad of ['1.0; rm -rf /', 'a b', 'v$(x)', '', 'a\nb']) {
      await assert.rejects(
        () => rebuildRunnerImage('img:1', { pi: bad }, okExec),
        InvalidVersionError,
        `must reject '${bad}'`
      );
    }
    assert.strictEqual(calls.length, 0, 'docker never invoked for invalid versions');
  });

  it('requires hc and hc_sha256 together and a 64-hex checksum (P2 debt N1)', async () => {
    calls.length = 0;
    await assert.rejects(() => rebuildRunnerImage('img:1', { hc: '0.1.20' }, okExec), InvalidVersionError);
    await assert.rejects(() => rebuildRunnerImage('img:1', { hc_sha256: 'a'.repeat(64) }, okExec), InvalidVersionError);
    await assert.rejects(() => rebuildRunnerImage('img:1', { hc: '0.1.20', hc_sha256: 'xyz' }, okExec), InvalidVersionError);
    assert.strictEqual(calls.length, 0, 'docker never invoked');
  });

  it('never leaks docker stderr in the thrown error', async () => {
    const leaking: DockerExec = async () => {
      throw new Error('Command failed: docker build ...\n#7 ERROR: docker stderr junk s3cr3t');
    };
    const origError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(
        () => rebuildRunnerImage('img:1', {}, leaking),
        (err: unknown) => {
          assert.ok(err instanceof RunnerBuildError);
          assert.ok(!(err as Error).message.includes('s3cr3t'), 'docker stderr must stay out of the message');
          assert.ok(!(err as Error).message.includes('Command failed'));
          return true;
        }
      );
    } finally {
      console.error = origError;
    }
  });
});
