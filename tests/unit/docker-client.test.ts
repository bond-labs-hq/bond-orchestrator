import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DockerClient, parseDockerBytes } from '../../src/runner/docker-client.ts';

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
    assert.ok(!args.includes('--add-host'));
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

describe('Ticket 4ba169ec: docker memory sizes for the live update', () => {
  it('parseDockerBytes reads docker\'s human sizes and refuses junk', () => {
    assert.strictEqual(parseDockerBytes('8g'), 8 * 1024 ** 3);
    assert.strictEqual(parseDockerBytes('2GB'), 2 * 1024 ** 3);
    assert.strictEqual(parseDockerBytes('512m'), 512 * 1024 ** 2);
    assert.strictEqual(parseDockerBytes('1024'), 1024, 'a bare number is bytes, as docker reads it');
    assert.strictEqual(parseDockerBytes('1.5g'), Math.round(1.5 * 1024 ** 3));
    assert.strictEqual(parseDockerBytes('junk'), null);
    assert.strictEqual(parseDockerBytes(''), null);
  });
});

describe('Docker en el run (plan bond-app-ajustes-imagen P4)', () => {
  const base = { runId: 'run-1', ticketId: 't-1', image: 'bond-app-runner:p7' };

  it('sin el check: perfil endurecido, sin privilegios, sin volumen ni BOND_DIND', () => {
    const args = new DockerClient().buildRunArgs(base, 'net');
    assert.ok(args.includes('--cap-drop=ALL') && args.includes('no-new-privileges'));
    assert.ok(!args.includes('--privileged'));
    assert.ok(!args.includes('BOND_DIND=1'));
    assert.ok(!args.includes('/var/lib/docker'));
    assert.ok(args.includes('--pids-limit=200'));
  });

  it('con el check: --privileged, volumen anónimo propio para /var/lib/docker, BOND_DIND=1 y pids para dockerd', () => {
    const args = new DockerClient().buildRunArgs({ ...base, docker: true }, 'net');
    assert.ok(args.includes('--privileged'));
    const v = args.indexOf('/var/lib/docker');
    assert.ok(v > 0 && args[v - 1] === '-v', 'volumen anónimo (sin ruta del host)');
    assert.ok(!args.some((a) => /:\/var\/lib\/docker/.test(a)), 'nunca un bind del host');
    assert.ok(!args.some((a) => a.includes('docker.sock')), 'nunca el socket del host');
    assert.ok(args.includes('BOND_DIND=1'));
    assert.ok(!args.includes('--cap-drop=ALL'), 'privileged sustituye al perfil endurecido');
    assert.ok(args.includes('--pids-limit=4096'));
    assert.strictEqual(args.at(-1), 'bond-app-runner:p7', 'la imagen sigue al final');
  });

  it('el entrypoint levanta dockerd solo con BOND_DIND=1 y antes de bajar a runner', () => {
    const ep = fs.readFileSync(path.join(__dirname, '..', '..', 'runner', 'entrypoint.sh'), 'utf8');
    const dind = ep.indexOf('if [ "${BOND_DIND:-0}" = "1" ]');
    assert.ok(dind > 0 && dind < ep.indexOf('exec setpriv'));
    assert.match(ep, /dockerd >\/var\/log\/dockerd\.log 2>&1 &/);
  });
});
