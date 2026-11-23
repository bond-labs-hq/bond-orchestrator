import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DockerClient } from '../../src/runner/docker-client.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('DockerClient container run arguments and Dockerfile environment (P3)', () => {
  it('buildRunArgs includes BOND_APP=1 and BOND_TEAM_NO_TABLE=1 env flags', () => {
    const client = new DockerClient();
    const args = client.buildRunArgs(
      {
        runId: 'run-123',
        ticketId: 't-456',
        instanceId: 'inst-789',
        image: 'bond-app-runner:test',
        extraMounts: ['/tmp/test:/var/run/bond-app'],
      },
      'bond-net-run-123'
    );

    assert.ok(args.includes('run'));
    assert.ok(args.includes('-d'));
    assert.ok(args.includes('--name'));
    assert.ok(args.includes('bond-app-run-123'));
    assert.ok(args.includes('bond-app-run-id=run-123'));
    assert.ok(args.includes('bond-app-ticket-id=t-456'));
    assert.ok(args.includes('bond-app-instance=inst-789'));
    assert.ok(args.includes('--network'));
    assert.ok(args.includes('bond-net-run-123'));
    assert.ok(args.includes('--init'));

    // Check env flags
    const eIndices = args.flatMap((arg, i) => (arg === '-e' ? [i] : []));
    const envValues = eIndices.map((i) => args[i + 1]);
    assert.ok(envValues.includes('BOND_APP=1'), 'Container run args must pass -e BOND_APP=1 (D-BB)');
    assert.ok(envValues.includes('BOND_TEAM_NO_TABLE=1'), 'Container run args must pass -e BOND_TEAM_NO_TABLE=1');

    // Mounts and image
    assert.ok(args.includes('/tmp/test:/var/run/bond-app'));
    assert.strictEqual(args[args.length - 1], 'bond-app-runner:test');
  });

  it('runner/Dockerfile declares ENV BOND_APP=1', () => {
    const dockerfilePath = path.resolve(__dirname, '../../runner/Dockerfile');
    const content = fs.readFileSync(dockerfilePath, 'utf8');

    assert.match(
      content,
      /ENV\s+([^#\n]*\s+)?BOND_APP=1/,
      'runner/Dockerfile must declare ENV BOND_APP=1'
    );
  });
});
