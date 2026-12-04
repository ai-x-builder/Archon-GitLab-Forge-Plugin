import { expect, test } from 'bun:test';
import { checkHandlers } from '../src/checks.js';

const repo = { host: 'gitlab.example', path: 'team/app' };
const ref = { repo, number: 42 };
const revision = 'a'.repeat(40);
const project = '/projects/team%2Fapp';
const mrPath = `${project}/merge_requests/42`;
const pipelinesPath = `${project}/pipelines`;
const statusesPath = `${project}/repository/commits/${revision}/statuses`;
const pipeline = { id: 118, project_id: 1, sha: revision, ref: 'feature', status: 'failed' };
const mr = {
  iid: ref.number,
  sha: revision,
  source_branch: 'feature',
  source_project_id: 1,
  target_project_id: 1,
  head_pipeline: pipeline,
};
const failed = {
  id: 51,
  name: 'unit tests',
  status: 'failed',
  stage: 'test',
  commit: { id: revision },
  pipeline: { id: pipeline.id, sha: revision },
};
const retried = { ...failed, id: 52, status: 'pending' };
const jobsPath = `${pipelinesPath}/${pipeline.id}/jobs`;

function fixture(overrides = {}) {
  const reads = {
    [mrPath]: mr,
    [jobsPath]: [failed],
    [statusesPath]: [],
    [`${project}/jobs/52`]: retried,
    [`${project}/jobs/51`]: failed,
    ...overrides,
  };
  const calls = [];
  const read = (method, path, query) => {
    calls.push({ method, path, query });
    if (!(path in reads)) throw new Error(`Unexpected GitLab request ${path}`);
    return structuredClone(reads[path]);
  };
  return {
    calls,
    client: {
      project: () => project,
      get: async (path, query) => read('GET', path, query),
      list: async (path, query) => read('GET', path, query),
      write: async (method, path) => {
        calls.push({ method, path });
        expect(path).toBe(`${project}/jobs/51/retry`);
        return { id: 52 };
      },
      stream: async (path) => {
        calls.push({ method: 'GET', path });
        expect(path).toBe(`${project}/jobs/51/trace`);
        return new Response('prefix: αβγ');
      },
    },
  };
}

test('reads exact MR CI, classifies optional failures and deduplicates native job statuses', async () => {
  const { client, calls } = fixture({
    [jobsPath]: [failed, { ...failed, id: 49, name: 'optional', allow_failure: true }],
    [statusesPath]: [
      { id: 51, name: 'unit tests', status: 'failed', sha: revision, ref: 'feature' },
      { id: 53, name: 'external gate', status: 'pending', sha: revision, ref: 'feature' },
    ],
  });
  const result = await checkHandlers['checks.state'](client, { ref });
  expect(result.revision).toBe(revision);
  expect(result.summary).toEqual({
    state: 'red',
    counts: { total: 4, green: 1, red: 2, pending: 1, gated: 0, unknown: 0 },
  });
  expect(result.units.map((item) => item.unit.id)).toEqual([
    'pipeline:118',
    'job:51',
    'job:49',
    'status:53',
  ]);
  expect(calls.find((call) => call.path === statusesPath).query).toEqual({ ref: 'feature' });
});

test('checks.commit reports the SHA obtained from the default branch', async () => {
  const { client, calls } = fixture({
    [project]: { default_branch: 'release/main' },
    [`${project}/repository/branches/release%2Fmain`]: {
      name: 'release/main',
      commit: { id: revision },
    },
    [pipelinesPath]: [{ ...pipeline, ref: 'release/main' }],
  });
  expect(
    await checkHandlers['checks.commit'](client, { repo, at: { kind: 'default_branch' } }),
  ).toMatchObject({ repo, branch: 'release/main', revision, summary: { state: 'red' } });
  expect(calls.find((call) => call.path === pipelinesPath).query).toEqual({
    sha: revision,
    ref: 'release/main',
  });
});

test('a pinned MR check keeps only pipelines and statuses for the requested revision', async () => {
  const pinned = 'b'.repeat(40);
  const { client, calls } = fixture({
    [`${project}/repository/commits/${pinned}`]: { id: pinned },
    [pipelinesPath]: [pipeline, { ...pipeline, id: 88, sha: pinned, status: 'success' }],
    [`${pipelinesPath}/88/jobs`]: [],
    [`${project}/repository/commits/${pinned}/statuses`]: [
      { id: 10, name: 'gate', status: 'pending', sha: pinned, ref: 'release' },
      { id: 11, name: 'current gate', status: 'failed', sha: revision, ref: 'feature' },
    ],
  });
  const result = await checkHandlers['checks.state'](client, { ref, revision: pinned });
  expect(result).toMatchObject({
    ref, revision: pinned, required: null, summary: { state: 'pending' },
  });
  expect(result.units.map(({ unit }) => unit.id)).toEqual(['pipeline:88', 'status:10']);
  expect(calls.find(({ path }) => path === pipelinesPath).query).toEqual({ sha: pinned });
  expect(calls.some(({ path }) => path === jobsPath || path === statusesPath)).toBe(false);
});

test('a pinned fork check reads only MR-linked aggregates for foreign pipelines', async () => {
  const pinned = 'b'.repeat(40);
  const { client, calls } = fixture({
    [mrPath]: { ...mr, source_project_id: 2 },
    [`${mrPath}/pipelines`]: [pipeline, { ...pipeline, project_id: 2, sha: pinned, id: 70 }],
  });
  const result = await checkHandlers['checks.state'](client, { ref, revision: pinned });
  expect(result.revision).toBe(pinned);
  expect(result.units.map(({ unit }) => unit.id)).toEqual(['pipeline:70']);
  expect(calls.map(({ path }) => path)).toEqual([mrPath, `${mrPath}/pipelines`]);
});

test('only MR-head observations offer to retry a failed job from an MR check', async () => {
  const pinned = 'b'.repeat(40);
  const historicalPipeline = { ...pipeline, sha: pinned };
  const job = { ...failed, commit: { id: pinned }, pipeline: { id: pipeline.id, sha: pinned } };
  const setup = {
    [`${project}/repository/commits/${pinned}`]: { id: pinned },
    [`${project}/repository/commits/${pinned}/statuses`]: [],
    [pipelinesPath]: [historicalPipeline],
    [jobsPath]: [job],
  };
  const selected = (result) => result.units.find(({ unit }) => unit.id === 'job:51');
  for (const sourceProject of [1, 2]) {
    const { client } = fixture({
      ...setup,
      [mrPath]: { ...mr, source_project_id: sourceProject },
      [`${mrPath}/pipelines`]: [historicalPipeline],
    });
    const state = await checkHandlers['checks.state'](client, { ref, revision: pinned });
    expect(selected(state)).toMatchObject({ state: 'red', rerun: null });
  }
  const { client } = fixture(setup);
  const commit = await checkHandlers['checks.commit'](client, {
    repo, at: { kind: 'revision', revision: pinned },
  });
  expect(selected(commit).rerun).toMatchObject({ attempt: 51 });
  const head = await checkHandlers['checks.state'](fixture().client, { ref, revision });
  expect(selected(head).rerun).toMatchObject({ attempt: 51 });
});

test('a pinned MR check rejects an invalid Git object ID before reading GitLab', async () => {
  const { client, calls } = fixture();
  await expect(
    checkHandlers['checks.state'](client, { ref, revision: 'feature' }),
  ).rejects.toMatchObject({ kind: 'invalid_request' });
  expect(calls).toHaveLength(0);
});

test('a merged-result pipeline for another commit supplies no proof about the MR head', async () => {
  const { client } = fixture({
    [mrPath]: { ...mr, head_pipeline: { ...pipeline, status: 'success', sha: 'b'.repeat(40) } },
    [`${mrPath}/pipelines`]: [],
  });
  expect(await checkHandlers['checks.state'](client, { ref })).toMatchObject({
    revision,
    summary: { state: 'unknown' },
  });
});

test('a rerun validates the full batch before posting and reads the new native attempt', async () => {
  const { client, calls } = fixture();
  const state = await checkHandlers['checks.state'](client, { ref });
  const { unit, rerun } = state.units.find((item) => item.unit.id === 'job:51');
  const input = { ref, revision, units: [{ unit, rerun }] };
  const stale = { unit: { ...unit, id: 'job:50' }, rerun: { ...rerun, attempt: 50 } };
  await expect(
    checkHandlers['checks.rerun'](client, { ...input, units: [...input.units, stale] }),
  ).rejects.toThrow('no longer matches');
  expect(calls.filter((call) => call.method === 'POST')).toEqual([]);

  expect(await checkHandlers['checks.rerun'](client, input)).toMatchObject({
    target: ref,
    outcome: 'applied',
    changed: true,
    ref,
    revision,
    units: [{ unit, rerun: { id: rerun.id, attempt: 52 } }],
  });
  expect(calls.filter((call) => call.method === 'POST')).toEqual([
    { method: 'POST', path: `${project}/jobs/51/retry` },
  ]);
  expect(calls.at(-1).path).toBe(`${project}/jobs/52`);
});

test('reads the selected job log and bounds a UTF-8 tail to the requested bytes', async () => {
  const { client } = fixture();
  const unit = { kind: 'check', id: 'job:51', name: failed.name };
  expect(await checkHandlers['checks.logs'](client, { repo, unit, maxBytes: 5 })).toEqual({
    repo,
    unit,
    log: {
      kind: 'text',
      text: 'βγ',
      truncated: true,
      totalBytes: Buffer.byteLength('prefix: αβγ'),
    },
  });
});

test('an accepted retry without matching read-back reports uncertain completion without retrying the POST', async () => {
  const { client, calls } = fixture({
    [`${project}/jobs/52`]: { ...retried, commit: { id: 'b'.repeat(40) } },
  });
  const { units } = await checkHandlers['checks.state'](client, { ref });
  const { unit, rerun } = units.find((item) => item.unit.id === 'job:51');
  const selected = [{ unit, rerun }];
  await expect(
    checkHandlers['checks.rerun'](client, { ref, revision, units: selected }),
  ).rejects.toMatchObject({
    kind: 'invalid_response',
    outcome: 'verification_failed',
    mutation: { rerun: { revision, requested: selected, observed: [] } },
  });
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
});
