import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

function gitOutput(args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('Could not inspect the Git repository for acceptance retention.');
  return result.stdout;
}

export function acceptanceLockPath() {
  return join(gitOutput(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim(), 'docker-acceptance.lock');
}

export function acceptanceReportRoots() {
  return gitOutput(['worktree', 'list', '--porcelain', '-z']).split('\0')
    .filter(field => field.startsWith('worktree '))
    .map(field => join(field.slice('worktree '.length), 'acceptance-reports'));
}

export function acceptanceResources(projectName) {
  if (!/^personal-platform-acceptance-[0-9]+$/.test(projectName)) throw new Error('Invalid acceptance project.');
  const filter = `label=com.docker.compose.project=${projectName}`;
  const list = args => {
    const result = spawnSync('docker', args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`Could not inspect Docker resources for ${projectName}.`);
    return result.stdout.trim().split(/\s+/).filter(Boolean);
  };
  return {
    containerIds: list(['ps', '-aq', '--no-trunc', '--filter', filter]),
    volumeNames: list(['volume', 'ls', '-q', '--filter', filter]),
    networkIds: list(['network', 'ls', '-q', '--no-trunc', '--filter', filter]),
  };
}

function removeCompletedAcceptanceOneOffs({ projectName, reportDirectory, run }) {
  const list = spawnSync('docker', ['ps', '-aq', '--no-trunc',
    '--filter', `label=com.docker.compose.project=${projectName}`,
    '--filter', 'label=com.docker.compose.service=acceptance',
    '--filter', 'label=com.docker.compose.oneoff=True'], { encoding: 'utf8' });
  if (list.status !== 0) throw new Error('Could not inspect acceptance one-off containers.');
  const ids = list.stdout.trim().split(/\s+/).filter(Boolean);
  for (const id of ids) {
    const inspection = spawnSync('docker', ['inspect', id], { encoding: 'utf8' });
    if (inspection.status !== 0) throw new Error('Could not inspect completed acceptance container.');
    const item = JSON.parse(inspection.stdout)[0];
    const labels = item.Config.Labels ?? {};
    if (labels['com.docker.compose.project'] !== projectName
      || labels['com.docker.compose.service'] !== 'acceptance'
      || labels['com.docker.compose.oneoff'] !== 'True'
      || item.State.Status !== 'exited' || item.State.ExitCode !== 0) {
      throw new Error('Refusing release of a running, failed or foreign acceptance container.');
    }
    const output = spawnSync('docker', ['logs', id], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
    if (output.status !== 0) throw new Error('Could not preserve completed acceptance logs.');
    writeFileSync(`${reportDirectory}/completed-acceptance-container.json`, JSON.stringify({
      projectName, containerId: item.Id, imageId: item.Image,
      exitCode: item.State.ExitCode, status: item.State.Status,
      volumeNames: item.Mounts.filter(m => m.Type === 'volume').map(m => m.Name),
    }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    writeFileSync(`${reportDirectory}/completed-acceptance-container.log`,
      (output.stdout ?? '') + (output.stderr ?? ''), { mode: 0o600, flag: 'wx' });
    if (run('docker', ['rm', id]) !== 0)
      throw new Error('Could not retire the proven completed acceptance one-off.');
  }
}

// Preserve failed-run DB/Raw Evidence and any still-running work for reconciliation.
// Optional successful-run retention permits reconciliation without deleting volumes.
export function finalizeAcceptanceTopology({ status, compose, projectName, reportDirectory, run }) {
  if (status === 0 && process.env.ACCEPTANCE_RETAIN_TOPOLOGY !== '1') {
    try {
      removeCompletedAcceptanceOneOffs({ projectName, reportDirectory, run });
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
    const result = run('docker', [...compose, '--profile', 'test', 'down', '--volumes']);
    if (result !== 0) return result;
    try {
      if (Object.values(acceptanceResources(projectName)).some(ids => ids.length > 0)) {
        throw new Error(`Successful attempt left Docker resources in ${projectName}.`);
      }
      writeFileSync(`${reportDirectory}/retired.json`, JSON.stringify({
        projectName, actualCommandStatus: status, cleanupVerified: true,
      }) + '\n', { mode: 0o600, flag: 'wx' });
      return 0;
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      return 1;
    }
  }
  let resources;
  try {
    resources = acceptanceResources(projectName);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
  }
  const receiptName = status === 0 ? 'success-topology.json' : 'failure-topology.json';
  writeFileSync(`${reportDirectory}/${receiptName}`, JSON.stringify({
    schemaVersion: status === 0 ? 'acceptance-success-topology-retained-v1' : 'acceptance-failure-topology-retained-v1', projectName,
    actualCommandStatus: status, retentionRequested: true,
    retentionReviewAfter: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000).toISOString(),
    retentionReason: status === 0 ? 'Explicit successful baseline retention' : 'Inspect the original failure and reconcile pending work',
    retentionPolicy: 'Review within 7 days; keep the latest accepted baseline and necessary failures only. Never delete active/shared/Owner data automatically.',
    containersRetained: resources ? resources.containerIds.length > 0 : null,
    volumesRetained: resources ? resources.volumeNames.length > 0 : null,
    stopAttempted: false, deletionAttempted: false, reconcileBeforeStop: true,
    ...resources,
    limitation: 'Inventory records identifiers only. Reconcile real operations/descendants before normal owned-service stop.',
  }, null, 2) + '\n', { mode: 0o600 });
  return resources ? 0 : 1;
}
