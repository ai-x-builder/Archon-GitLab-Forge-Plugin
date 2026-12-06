import { ForgeFailure } from './client.js';

const concluded = {
  success: ['green', 'success'],
  failed: ['red', 'failure'],
  canceled: ['red', 'cancelled'],
  skipped: ['green', 'skipped'],
  manual: ['gated', 'action_required'],
  blocked: ['gated', 'action_required'],
};
const waiting = new Set(['created', 'pending', 'preparing', 'scheduled', 'waiting_for_resource']);
const retryable = new Set(['failed', 'canceled']);
const logLimit = 1024 * 1024;

function invalidGitLab(message) {
  throw new ForgeFailure('invalid_response', message);
}

function isFullSha(value) {
  return typeof value === 'string' && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value);
}

function sha(value, label) {
  if (!isFullSha(value)) {
    invalidGitLab(`GitLab did not provide a complete ${label}`);
  }
  return value;
}

function requestedSha(value) {
  if (!isFullSha(value)) {
    throw new ForgeFailure('invalid_request', 'Specify a full Git commit SHA for GitLab checks');
  }
}

function apiId(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    invalidGitLab(`GitLab did not provide a valid ${label} ID`);
  }
  return value;
}

function sameSha(left, right) {
  return typeof left === 'string' && left.toLowerCase() === right.toLowerCase();
}

function unitStatus(nativeState, allowFailure) {
  if (typeof nativeState !== 'string' || nativeState.length === 0) {
    invalidGitLab('GitLab returned a check without a status');
  }

  if (nativeState === 'running' || waiting.has(nativeState)) {
    return {
      nativeState,
      phase: nativeState === 'running' ? 'running' : 'pending',
      nativeResult: null,
      result: null,
      state: 'pending',
    };
  }
  let outcome = Object.hasOwn(concluded, nativeState) ? concluded[nativeState] : undefined;
  if (allowFailure && (retryable.has(nativeState) || nativeState === 'manual')) {
    outcome = ['green', 'neutral'];
  }
  if (!outcome) {
    return { nativeState, phase: 'unknown', nativeResult: null, result: null, state: 'unknown' };
  }
  const [state, result] = outcome;
  return { nativeState, phase: 'completed', nativeResult: nativeState, result, state };
}

function summarize(units) {
  const counts = { total: units.length, green: 0, red: 0, pending: 0, gated: 0, unknown: 0 };
  for (const unit of units) counts[unit.state]++;
  return {
    state:
      ['red', 'gated', 'unknown', 'pending', 'green'].find((state) => counts[state] > 0) ?? 'none',
    counts,
  };
}

function pipelineUnit(pipeline, exact) {
  const id = apiId(pipeline.id, 'pipeline');
  const observation = unitStatus(pipeline.status, false);
  // A merged-results pipeline can run a synthetic revision. A skipped aggregate
  // also supplies no evidence of a job that passed on the requested SHA.
  const proven = exact && pipeline.status !== 'skipped';
  return {
    unit: { kind: 'check', id: `pipeline:${id}`, name: `GitLab pipeline #${id}` },
    ...observation,
    ...(proven ? {} : { phase: 'unknown', result: null, state: 'unknown' }),
    rerun: null,
  };
}

function jobIdentity(job, pipelineId, revision) {
  const id = apiId(job.id, 'job');
  if (
    job.pipeline?.id !== pipelineId ||
    !sameSha(job.commit?.id ?? job.pipeline?.sha, revision) ||
    typeof job.name !== 'string' ||
    !job.name ||
    typeof job.stage !== 'string'
  ) {
    invalidGitLab('GitLab returned a job outside the requested pipeline and revision');
  }
  return { id, group: JSON.stringify([pipelineId, job.stage, job.name]) };
}

function jobUnit(job, pipelineId, revision) {
  const { id, group } = jobIdentity(job, pipelineId, revision);
  const external = job.stage === 'external';
  const observation = unitStatus(job.status, job.allow_failure === true);
  const canRetry =
    !external && job.archived !== true && observation.state === 'red' && retryable.has(job.status);
  return {
    unit: {
      kind: external ? 'commit_status' : 'check',
      id: `${external ? 'status' : 'job'}:${id}`,
      name: job.name,
    },
    ...observation,
    rerun: canRetry ? { id: group, attempt: id } : null,
  };
}

function newestPipelines(pipelines, revision, branch, acrossProjects = false) {
  const byRef = new Map();
  for (const pipeline of pipelines) {
    if (!sameSha(pipeline.sha, revision) || (branch !== null && pipeline.ref !== branch)) continue;
    const id = apiId(pipeline.id, 'pipeline');
    const ref = pipeline.ref;
    if (typeof ref !== 'string' || !ref) invalidGitLab('GitLab returned a pipeline without a ref');
    // Older GitLab versions omit the project and source on MR pipeline lists.
    // In a fork MR those rows cannot safely supersede another pipeline.
    const owner = acrossProjects ? pipeline.project_id : null;
    const key =
      acrossProjects && (!owner || !pipeline.source)
        ? id
        : JSON.stringify([owner, ref, pipeline.source ?? null]);
    const previous = byRef.get(key);
    if (!previous || id > previous.id) byRef.set(key, pipeline);
  }
  return [...byRef.values()];
}

function forkPipelines(listed, revision, head) {
  const byId = new Map();
  if (head) byId.set(head.id, head);
  for (const row of listed) {
    const previous = byId.get(row.id);
    const owner = row.project_id ?? previous?.project_id;
    if (
      previous &&
      (typeof row.sha !== 'string' ||
        !sameSha(previous.sha, row.sha) ||
        (previous.project_id != null && owner !== previous.project_id))
    ) {
      invalidGitLab('GitLab returned conflicting identities for a merge request pipeline');
    }
    // The later list read supplies the status. MR detail can fill missing ownership.
    byId.set(row.id, {
      ...row,
      project_id: owner,
      source: row.source ?? previous?.source,
    });
  }
  return newestPipelines(byId.values(), revision, null, true);
}

async function checkUnits(
  client,
  project,
  revision,
  pipelines,
  { branch, otherPipelines = [], localCommit = true },
) {
  const units = otherPipelines.map((pipeline) => pipelineUnit(pipeline, false));
  const jobIds = new Set();
  for (const pipeline of pipelines) {
    units.push(pipelineUnit(pipeline, true));
    if (pipeline.foreign) continue;

    const jobs = await client.list(`${project}/pipelines/${pipeline.id}/jobs`);
    for (const job of jobs) {
      const unit = jobUnit(job, pipeline.id, revision);
      if (jobIds.has(job.id)) continue;
      jobIds.add(job.id);
      units.push(unit);
    }
  }

  const statusIds = new Set();
  const statuses = localCommit
    ? await client.list(
        `${project}/repository/commits/${revision}/statuses`,
        branch === null ? {} : { ref: branch },
      )
    : [];
  for (const status of statuses) {
    if (!sameSha(status.sha, revision) || (branch !== null && status.ref !== branch)) continue;
    const id = apiId(status.id, 'commit status');
    if (jobIds.has(id) || statusIds.has(id)) continue;
    statusIds.add(id);
    if (typeof status.name !== 'string' || !status.name) {
      invalidGitLab('GitLab returned a commit status without a name');
    }
    units.push({
      unit: { kind: 'commit_status', id: `status:${id}`, name: status.name },
      ...unitStatus(status.status, status.allow_failure === true),
      rerun: null,
    });
  }
  return { units, summary: summarize(units) };
}

function mergeRequestPath(client, ref) {
  if (!Number.isSafeInteger(ref.number) || ref.number < 1) {
    throw new ForgeFailure('invalid_request', 'Invalid GitLab merge request IID');
  }
  return `${client.project(ref.repo)}/merge_requests/${ref.number}`;
}

function mrChecksResult(ref, revision, { units, summary }, atHead) {
  return {
    ref,
    revision,
    units: atHead ? units : units.map((check) => ({ ...check, rerun: null })),
    summary,
    required: null,
  };
}

async function checksAtProjectCommit(client, ref, revision) {
  const checks = await commitState(client, {
    repo: ref.repo,
    at: { kind: 'revision', revision },
  });
  return mrChecksResult(ref, revision, checks, false);
}

async function pullState(client, ref, requestedRevision) {
  if (requestedRevision !== undefined) requestedSha(requestedRevision);
  const project = client.project(ref.repo);
  const path = mergeRequestPath(client, ref);
  const mr = await client.get(path);
  if (mr.iid !== ref.number) invalidGitLab('GitLab returned a different merge request');
  const head = sha(mr.sha, 'merge request head SHA');
  const revision = requestedRevision ?? head;
  const atHead = sameSha(head, revision);
  const target = mr.target_project_id ?? mr.project_id;
  const localCommit = !(mr.source_project_id && target && mr.source_project_id !== target);
  if (!atHead && localCommit) return checksAtProjectCommit(client, ref, revision);
  if (typeof mr.source_branch !== 'string' || !mr.source_branch) {
    invalidGitLab('GitLab did not provide the merge request source branch');
  }

  const headPipeline = mr.head_pipeline;
  const exactHeadPipeline = headPipeline && sameSha(headPipeline.sha, revision);
  let pipelines;
  const otherPipelines = [];
  if (localCommit && exactHeadPipeline) {
    apiId(headPipeline.id, 'pipeline');
    pipelines = [headPipeline];
  } else {
    const listed = await client.list(`${path}/pipelines`);
    pipelines = localCommit
      ? newestPipelines(listed, revision, null)
      : forkPipelines(listed, revision, headPipeline);
    if (!atHead && pipelines.length === 0) {
      // A fork MR can also name a commit already present in the target project.
      return checksAtProjectCommit(client, ref, revision);
    }
    if (atHead && headPipeline && !exactHeadPipeline) {
      otherPipelines.push(headPipeline);
    } else if (pipelines.length === 0 && target && mr.source_project_id === target) {
      const listedOnBranch = await client.list(`${project}/pipelines`, {
        sha: revision,
        ref: mr.source_branch,
      });
      pipelines = newestPipelines(listedOnBranch, revision, mr.source_branch);
    }
  }

  // An MR can have pipelines from a fork. The aggregate returned on the MR is usable,
  // while a rerunnable job must be readable under the requested GitLab project.
  pipelines = pipelines.map((pipeline) => ({
    ...pipeline,
    foreign:
      (target && pipeline.project_id && pipeline.project_id !== target) ||
      (!pipeline.project_id && mr.source_project_id && target && mr.source_project_id !== target),
  }));
  const checks = await checkUnits(client, project, revision, pipelines, {
    branch: atHead ? mr.source_branch : null,
    otherPipelines,
    localCommit,
  });
  return mrChecksResult(ref, revision, checks, atHead);
}

async function commitState(client, input) {
  const { repo, at } = input;
  const project = client.project(repo);
  let branch = null;
  let revision;
  if (at.kind === 'default_branch') {
    const data = await client.get(project);
    branch = data.default_branch;
    if (typeof branch !== 'string' || branch.length === 0) {
      throw new ForgeFailure('not_found', 'GitLab project has no default branch');
    }
    const current = await client.get(
      `${project}/repository/branches/${encodeURIComponent(branch)}`,
    );
    if (current.name !== branch) invalidGitLab('GitLab returned a different default branch');
    revision = sha(current.commit?.id, 'default branch SHA');
  } else {
    requestedSha(at.revision);
    const commit = await client.get(`${project}/repository/commits/${at.revision}`);
    if (!sameSha(commit.id, at.revision)) invalidGitLab('GitLab returned a different commit');
    revision = at.revision;
  }
  const listed = await client.list(`${project}/pipelines`, {
    sha: revision,
    ...(branch === null ? {} : { ref: branch }),
  });
  const pipelines = newestPipelines(listed, revision, branch);
  const checks = await checkUnits(client, project, revision, pipelines, { branch });
  return { repo, branch, revision, ...checks };
}

function refuseRerun(kind, message) {
  throw new ForgeFailure(kind, message, 'refused');
}

async function rerunChecks(client, { ref, revision, units }) {
  const project = client.project(ref.repo);
  const before = await pullState(client, ref);
  if (!sameSha(before.revision, revision)) {
    refuseRerun('conflict', 'GitLab merge request head differs from the requested rerun revision');
  }

  const selections = new Set(units.map(({ unit }) => `${unit.kind}:${unit.id}`));
  if (units.length === 0 || selections.size !== units.length) {
    refuseRerun('invalid_request', 'Select one or more distinct GitLab jobs to retry');
  }
  const jobs = units.map((selection) => {
    if (selection.unit.kind !== 'check' || !selection.rerun) {
      refuseRerun('unsupported_op', 'Only a selected failed GitLab CI job can be retried');
    }
    const current = before.units.find(
      (unit) => unit.unit.kind === selection.unit.kind && unit.unit.id === selection.unit.id,
    );
    if (
      current?.state !== 'red' ||
      current.unit.name !== selection.unit.name ||
      current.rerun?.id !== selection.rerun.id ||
      current.rerun.attempt !== selection.rerun.attempt
    ) {
      refuseRerun(
        'conflict',
        'A selected GitLab CI job no longer matches the current failed attempt',
      );
    }
    return selection;
  });

  const observed = [];
  for (const job of jobs) {
    const identity = job.rerun;
    const [pipelineId] = JSON.parse(identity.id);
    let acknowledged = false;
    try {
      // The GitLab retry endpoint targets this immutable job ID, not a moving branch or pipeline name.
      const answer = await client.write('POST', `${project}/jobs/${identity.attempt}/retry`);
      acknowledged = true;
      const newId = apiId(answer?.id, 'retried job');
      const readback = await client.get(`${project}/jobs/${newId}`);
      const latest = jobIdentity(readback, pipelineId, revision);
      if (latest.id !== newId || latest.id <= identity.attempt || latest.group !== identity.id) {
        invalidGitLab('GitLab retry read-back did not confirm a newer matching job');
      }
      observed.push({ unit: job.unit, rerun: { id: identity.id, attempt: latest.id } });
    } catch (error) {
      const options = { mutation: { rerun: { revision, requested: units, observed } } };
      if (
        acknowledged ||
        error?.outcome === 'verification_failed' ||
        (observed.length > 0 && error?.outcome !== 'outcome_unknown')
      ) {
        throw new ForgeFailure(
          'invalid_response',
          'GitLab accepted one or more job retries, but the full requested set was not verified',
          'verification_failed',
          options,
        );
      }
      if (
        error instanceof ForgeFailure &&
        (observed.length || error.outcome === 'outcome_unknown')
      ) {
        throw new ForgeFailure(error.kind, error.message, 'outcome_unknown', options);
      }
      throw error;
    }
  }
  return { target: ref, outcome: 'applied', changed: true, ref, revision, units: observed };
}

function utf8Tail(buffer, cap) {
  let start = Math.max(0, buffer.length - cap);
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start);
}

async function readTrace(response, cap) {
  const chunks = [];
  let bytes = 0;
  let kept = 0;
  const reader = response.body?.getReader();
  try {
    for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
      chunks.push(read.value);
      bytes += read.value.length;
      kept += read.value.length;
      while (chunks.length > 1 && kept - chunks[0].length >= cap) {
        kept -= chunks.shift().length;
      }
    }
  } catch {
    throw new ForgeFailure('unavailable', 'GitLab job trace download was interrupted');
  } finally {
    reader?.releaseLock();
  }
  const raw = utf8Tail(Buffer.concat(chunks, kept), cap);
  const decoded = Buffer.from(raw.toString('utf8'));
  const tail = utf8Tail(decoded, cap);
  return {
    kind: 'text',
    text: tail.toString('utf8'),
    truncated: bytes > raw.length || tail.length < decoded.length,
    totalBytes: bytes,
  };
}

async function checkLogs(client, input) {
  const { repo, unit } = input;
  const project = client.project(repo);
  const cap = input.maxBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > logLimit) {
    throw new ForgeFailure('invalid_request', 'Invalid GitLab job trace limit');
  }
  const jobId = /^job:(\d+)$/.exec(unit.id)?.[1];
  if (unit.kind === 'commit_status' || /^pipeline:\d+$/.test(unit.id)) {
    return { repo, unit, log: { kind: 'none', reason: 'unit_has_no_log' } };
  }
  if (!jobId || !Number.isSafeInteger(Number(jobId)) || Number(jobId) < 1) {
    throw new ForgeFailure('invalid_request', 'Select a GitLab job returned by a check query');
  }
  try {
    const job = await client.get(`${project}/jobs/${jobId}`);
    if (String(job.id) !== jobId || job.name !== unit.name) {
      throw new ForgeFailure('conflict', 'GitLab job does not match the selected check');
    }
    const log = await readTrace(await client.stream(`${project}/jobs/${jobId}/trace`), cap);
    return { repo, unit, log };
  } catch (error) {
    if (!(error instanceof ForgeFailure) || error.kind !== 'not_found') throw error;
    return { repo, unit, log: { kind: 'none', reason: 'log_unavailable' } };
  }
}

export const checkHandlers = {
  'checks.state': (client, { ref, revision }) => pullState(client, ref, revision),
  'checks.commit': commitState,
  'checks.rerun': rerunChecks,
  'checks.logs': checkLogs,
};
