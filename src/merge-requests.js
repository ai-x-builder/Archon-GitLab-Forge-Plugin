import { createHash } from 'node:crypto';
import { ForgeFailure } from './client.js';
import { assertGitLabNoteText, assertLiteralGitLabText, upsertGitLabNote } from './issues.js';
import { prepareLegacySquash, verifyLegacySquash } from './legacy-squash.js';

const modernDraftPrefix = /^(?:\[Draft\]|\(Draft\)|Draft:)\s*/i;
const legacyDraftPrefix = /^(?:\[WIP\]|WIP:)\s*/i;
// GitLab's historical WIP expressions also matched within a title. Later releases
// anchored the Draft forms, then removed WIP recognition in 14.8.
const draftTitleRules = [
  { major: 14, minor: 8, marker: modernDraftPrefix },
  { major: 14, minor: 4, marker: /^(?:\[draft\]|\(draft\)|draft:|WIP$)|\[WIP\]|WIP:/i },
  { major: 13, minor: 11, marker: /^(?:\[draft\]|\(draft\)|draft:|draft\s-\s|draft$|WIP$)|\[WIP\]|WIP:/i },
  { major: 13, minor: 2, marker: /\[(?:WIP|draft)\]|\(draft\)|(?:WIP|draft):|draft\s-\s|(?:WIP|draft)$/i },
  { major: 0, minor: 0, marker: /\[WIP\]|WIP:|WIP\s/i },
];
const states = new Map([
  ['opened', 'open'],
  ['closed', 'closed'],
  ['merged', 'merged'],
]);
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;

function validId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function requireResponse(condition, message) {
  if (!condition) throw new ForgeFailure('invalid_response', message);
}

function digest(body) {
  return createHash('sha256').update(body).digest('hex');
}

function sameRepo(left, right) {
  return (
    left.host.toLowerCase() === right.host.toLowerCase() &&
    left.path.toLowerCase() === right.path.toLowerCase()
  );
}

function targetPath(client, ref) {
  if (!validId(ref?.number))
    throw new ForgeFailure('invalid_request', 'A merge request IID must be a positive integer');
  return `${client.project(ref.repo)}/merge_requests/${ref.number}`;
}

function mrState(mr) {
  const state = states.get(mr?.state);
  requireResponse(state, 'GitLab returned an unknown merge request state');
  return state;
}

function isDraft(mr) {
  const value = mr.draft ?? mr.work_in_progress;
  requireResponse(typeof value === 'boolean', 'GitLab omitted the merge request draft state');
  return value;
}

function responseUrl(ref, mr) {
  requireResponse(
    typeof mr.web_url === 'string' && URL.canParse(mr.web_url),
    'GitLab omitted the merge request URL',
  );
  const url = new URL(mr.web_url);
  requireResponse(
    ['https:', 'http:'].includes(url.protocol),
    'GitLab returned an invalid merge request URL',
  );
  const expected = new URL(`${url.protocol}//${ref.repo.host}`);
  const path = url.pathname.replace(/\/$/, '').toLowerCase();
  const repo = ref.repo.path.toLowerCase();
  const route = [
    `/${repo}/-/merge_requests/${ref.number}`,
    `/${repo}/merge_requests/${ref.number}`,
  ];
  const fullReference =
    typeof mr.references?.full === 'string' ? mr.references.full.toLowerCase() : undefined;
  const matchesRef = route.some(
    (suffix) =>
      path === suffix || (fullReference === `${repo}!${ref.number}` && path.endsWith(suffix)),
  );
  requireResponse(
    !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.host === expected.host &&
      matchesRef,
    'GitLab returned a merge request URL for a different target',
  );
  return mr.web_url;
}

async function readMergeRequest(client, ref) {
  const raw = await client.get(targetPath(client, ref));
  requireResponse(raw?.iid === ref.number, 'GitLab returned a different merge request IID');
  responseUrl(ref, raw);
  return raw;
}

async function readProject(client, repo) {
  const project = await client.get(client.project(repo));
  requireResponse(
    validId(project?.id) &&
      typeof project.path_with_namespace === 'string' &&
      project.path_with_namespace.toLowerCase() === repo.path.toLowerCase(),
    'GitLab returned a different project',
  );
  return project;
}

async function readHeadRepo(client, ref, mr) {
  if (mr.source_project_id === null) return null;
  requireResponse(
    validId(mr.source_project_id) && validId(mr.target_project_id),
    'GitLab omitted source or target project identity',
  );
  if (mr.source_project_id === mr.target_project_id) return ref.repo;
  try {
    const source = await client.get(`/projects/${mr.source_project_id}`);
    requireResponse(
      source?.id === mr.source_project_id && nonempty(source.path_with_namespace),
      'GitLab returned a different source project',
    );
    return { ...ref.repo, path: source.path_with_namespace };
  } catch (error) {
    if (error instanceof ForgeFailure && error.kind === 'not_found') return null;
    throw error;
  }
}

async function prRecord(client, ref, mr) {
  requireResponse(
    nonempty(mr.source_branch) && nonempty(mr.target_branch),
    'GitLab omitted the merge request branches',
  );
  return {
    schemaVersion: 1,
    ...ref,
    url: responseUrl(ref, mr),
    head: mr.source_branch,
    base: mr.target_branch,
    is_draft: isDraft(mr),
    state: mrState(mr),
    head_repo: await readHeadRepo(client, ref, mr),
    head_revision: mr.sha ?? mr.diff_refs?.head_sha ?? null,
    base_revision: mr.diff_refs?.start_sha ?? null,
    maintainer_can_modify: mr.allow_collaboration ?? mr.allow_maintainer_to_push ?? null,
  };
}

function actor(repo, author) {
  if (!validId(author?.id)) return null;
  return {
    host: repo.host,
    id: String(author.id),
    login: nonempty(author.username) ? author.username : null,
    type: typeof author.bot === 'boolean' ? (author.bot ? 'bot' : 'user') : null,
  };
}

function stamp(value) {
  if (typeof value !== 'string' || !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

async function readTimestamps(client, ref, raw, state) {
  const created_at = stamp(raw.created_at);
  const merged_at = stamp(raw.merged_at);
  let closed_at = stamp(raw.closed_at);
  if (state === 'closed' && closed_at === null) {
    const events = await client.list(`${targetPath(client, ref)}/resource_state_events`);
    const closes = events
      .filter((event) => event.state === 'closed')
      .map((event) => stamp(event.created_at))
      .filter(Boolean);
    closed_at = closes.sort().at(-1) ?? null;
  }
  requireResponse(
    created_at &&
      (state === 'merged' ? merged_at !== null : merged_at === null) &&
      (state === 'closed' ? closed_at !== null : state === 'merged' || closed_at === null),
    'GitLab merge request timestamps were absent or inconsistent with its state',
  );
  return { created_at, merged_at, closed_at };
}

async function viewValue(client, ref, raw) {
  const pr = await prRecord(client, ref, raw);
  requireResponse(typeof raw.title === 'string', 'GitLab omitted the merge request title');
  return {
    pr,
    title: raw.title,
    body: raw.description ?? '',
    author: actor(ref.repo, raw.author),
    timestamps: await readTimestamps(client, ref, raw, pr.state),
  };
}

async function view(client, { selector }) {
  if (selector.kind === 'number') {
    return viewValue(client, selector.ref, await readMergeRequest(client, selector.ref));
  }
  if (selector.kind !== 'head' || !nonempty(selector.head)) {
    throw new ForgeFailure('invalid_request', 'Expected a merge request number or qualified head');
  }
  const { repo, headRepo, head, base, state } = selector;
  if (repo.host.toLowerCase() !== headRepo.host.toLowerCase()) {
    throw new ForgeFailure(
      'invalid_request',
      'Source and target projects must use the same GitLab host',
    );
  }
  const [destination, source] = sameRepo(repo, headRepo)
    ? await readProject(client, repo).then((project) => [project, project])
    : await Promise.all([readProject(client, repo), readProject(client, headRepo)]);
  const candidates = await client.list(`${client.project(repo)}/merge_requests`, {
    scope: 'all',
    source_branch: head,
    target_branch: base,
    state: state === 'any' ? undefined : 'opened',
    order_by: 'created_at',
    sort: 'desc',
  });
  const exact = candidates.filter(
    (mr) =>
      mr.source_branch === head &&
      mr.source_project_id === source.id &&
      mr.target_project_id === destination.id &&
      (base === undefined || mr.target_branch === base) &&
      (state === 'any' || mr.state === 'opened'),
  );
  if (exact.length === 0) return null;
  if (exact.length > 1 && state !== 'any') {
    throw new ForgeFailure(
      'conflict',
      'More than one open merge request matches the requested head',
    );
  }
  exact.sort((left, right) => {
    const leftTime = stamp(left.created_at);
    const rightTime = stamp(right.created_at);
    requireResponse(leftTime && rightTime, 'GitLab omitted creation time for a head match');
    return rightTime.localeCompare(leftTime) || right.iid - left.iid;
  });
  const ref = { repo, number: exact[0].iid };
  const observed = await readMergeRequest(client, ref);
  if (
    observed.source_project_id !== source.id ||
    observed.target_project_id !== destination.id ||
    observed.source_branch !== head ||
    (base !== undefined && observed.target_branch !== base) ||
    (state !== 'any' && observed.state !== 'opened')
  ) {
    throw new ForgeFailure('conflict', 'The matching merge request changed during the lookup');
  }
  return viewValue(client, ref, observed);
}

function applied(target, changed, value) {
  return { target, outcome: 'applied', changed, ...value };
}

async function verifyWrite(leaveBehind, verify) {
  try {
    return await verify();
  } catch (cause) {
    const reason =
      cause instanceof ForgeFailure ? cause.message : 'GitLab read-back did not complete';
    const kind = cause instanceof ForgeFailure ? cause.kind : 'invalid_response';
    throw new ForgeFailure(kind, reason, 'verification_failed', {
      status: cause instanceof ForgeFailure ? cause.status : undefined,
      mutation: { leaveBehind },
    });
  }
}

async function readBranch(client, repo, name) {
  if (!nonempty(name) || name === '.' || name === '..') {
    throw new ForgeFailure('invalid_request', 'A valid GitLab branch name is required');
  }
  const branch = await client.get(
    `${client.project(repo)}/repository/branches/${encodeURIComponent(name)}`,
  );
  requireResponse(
    branch?.name === name && typeof branch.commit?.id === 'string' && sha.test(branch.commit.id),
    'GitLab returned a different branch or omitted its commit',
  );
  return branch.commit.id;
}

async function titleForCreate(client, repo, project, title, draft) {
  if (!draft && !draftTitleRules.some(({ marker }) => marker.test(title))) return title;

  // squash_option proves Draft: support. Use it only if all versions supporting
  // Draft: agree on whether the original title already marks this MR as a draft.
  const modern = draftTitleRules[0];
  const matchesModern = modern.marker.test(title);
  const sameAfterWipRename = draftTitleRules.slice(0, -1).every(({ marker }) =>
    marker.test(title) === matchesModern,
  );
  let rule = modern;
  if (!sameAfterWipRename || typeof project?.squash_option !== 'string') {
    try {
      const metadata = await client.get('/version');
      const version = /^(\d+)\.(\d+)(?:\.|$)/.exec(metadata?.version);
      requireResponse(version, 'GitLab did not identify a supported draft title marker');
      const major = Number(version[1]);
      const minor = Number(version[2]);
      rule = draftTitleRules.find((row) =>
        major > row.major || (major === row.major && minor >= row.minor),
      );
    } catch (error) {
      if (!(error instanceof ForgeFailure && ['authorization', 'not_found'].includes(error.kind))) {
        throw error;
      }
      if (
        !sameAfterWipRename ||
        project ||
        typeof (await readProject(client, repo)).squash_option !== 'string'
      ) {
        throw error;
      }
    }
  }
  if (rule.marker.test(title)) {
    if (!draft) throw new ForgeFailure('invalid_request', 'GitLab would mark this title as a draft');
    return title;
  }
  return draft ? (rule.major === 0 ? 'WIP: ' : 'Draft: ') + title : title;
}

async function create(client, request) {
  const { repo, headRepo, head, headRevision, base, body, draft } = request;
  assertLiteralGitLabText(body);
  if (repo.host.toLowerCase() !== headRepo.host.toLowerCase()) {
    throw new ForgeFailure(
      'invalid_request',
      'Source and target projects must use the same GitLab host',
    );
  }
  if (!nonempty(request.title) || typeof draft !== 'boolean') {
    throw new ForgeFailure('invalid_request', 'Merge request title and draft status disagree');
  }
  const fork = !sameRepo(repo, headRepo);
  const [headAtStart, destination] = await Promise.all([
    readBranch(client, headRepo, head),
    fork ? readProject(client, repo) : undefined,
  ]);
  if (headAtStart !== headRevision)
    throw new ForgeFailure('conflict', 'GitLab source branch no longer matches the requested head');
  const title = await titleForCreate(client, repo, destination, request.title, draft);
  const written = await client.write('POST', `${client.project(headRepo)}/merge_requests`, {
    source_branch: head,
    target_branch: base,
    title,
    description: body,
    ...(destination ? { target_project_id: destination.id } : {}),
  });
  return verifyWrite('A merge request may have been created', async () => {
    requireResponse(validId(written?.iid), 'GitLab did not return the created merge request IID');
    const ref = { repo, number: written.iid };
    const after = await readMergeRequest(client, ref);
    const pr = await prRecord(client, ref, after);
    requireResponse(
      pr.state === 'open' &&
        pr.is_draft === draft &&
        pr.head === head &&
        pr.base === base &&
        pr.head_revision === headRevision &&
        pr.head_repo &&
        sameRepo(pr.head_repo, headRepo) &&
        after.title === title &&
        (after.description ?? '') === body,
      'Created merge request did not match the requested fields',
    );
    return applied(repo, true, { pr });
  });
}

async function editBody(client, { ref, body }) {
  assertLiteralGitLabText(body);
  const before = await readMergeRequest(client, ref);
  if ((before.description ?? '') === body) {
    return applied(ref, false, {
      pr: await prRecord(client, ref, before),
      bodyDigest: digest(body),
    });
  }
  await client.write('PUT', targetPath(client, ref), { description: body });
  return verifyWrite('The merge request description may have changed', async () => {
    const after = await readMergeRequest(client, ref);
    requireResponse(
      (after.description ?? '') === body,
      'Merge request description read-back did not match',
    );
    return applied(ref, true, { pr: await prRecord(client, ref, after), bodyDigest: digest(body) });
  });
}

async function setDraft(client, { ref }, draft) {
  const before = await readMergeRequest(client, ref);
  if (mrState(before) !== 'open')
    throw new ForgeFailure('conflict', 'Only an open merge request can change draft status');
  if (isDraft(before) === draft)
    return applied(ref, false, { pr: await prRecord(client, ref, before) });
  requireResponse(nonempty(before.title), 'GitLab omitted the merge request title');
  // The observed draft flag establishes that the leading marker is meaningful. Keep a
  // following title from the other dialect intact, e.g. "Draft: WIP: Migration".
  const existingPrefix = [modernDraftPrefix, legacyDraftPrefix].find((prefix) =>
    prefix.test(before.title),
  ) ?? /^(?:\(WIP\)|WIP\s+|Draft\s-\s)\s*/i;
  const title = draft
    ? (typeof before.draft === 'boolean' ? 'Draft: ' : 'WIP: ') + before.title
    : before.title.replace(existingPrefix, '');
  if (!nonempty(title) || (!draft && existingPrefix.test(title)) || title === before.title) {
    throw new ForgeFailure('unsupported_op', 'GitLab did not expose an editable draft title');
  }
  await client.write('PUT', targetPath(client, ref), { title });
  return verifyWrite('The merge request title and draft status may have changed', async () => {
    const after = await readMergeRequest(client, ref);
    requireResponse(
      mrState(after) === 'open' && isDraft(after) === draft && after.title === title,
      'Merge request draft status or title read-back did not match',
    );
    return applied(ref, true, { pr: await prRecord(client, ref, after) });
  });
}

async function close(client, { ref }) {
  const before = await readMergeRequest(client, ref);
  const state = mrState(before);
  if (state === 'merged')
    throw new ForgeFailure('conflict', 'A merged merge request cannot be closed');
  if (state === 'closed') return applied(ref, false, { pr: await prRecord(client, ref, before) });
  await client.write('PUT', targetPath(client, ref), { state_event: 'close' });
  return verifyWrite('The merge request may have closed', async () => {
    const after = await readMergeRequest(client, ref);
    requireResponse(
      mrState(after) === 'closed',
      'Merge request closure was not visible on read-back',
    );
    return applied(ref, true, { pr: await prRecord(client, ref, after) });
  });
}

function diffFile(raw) {
  requireResponse(
    nonempty(raw?.old_path) && nonempty(raw.new_path),
    'GitLab omitted a merge request diff filename',
  );
  const status = raw.renamed_file
    ? 'renamed'
    : raw.new_file
      ? 'added'
      : raw.deleted_file
        ? 'removed'
        : 'modified';
  return {
    path: raw.new_path,
    previous_path: status === 'renamed' ? raw.old_path : null,
    status,
    patch: nonempty(raw.diff) && !raw.too_large && !raw.collapsed ? raw.diff : null,
  };
}

function exactChangeCount(value) {
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new ForgeFailure('invalid_response', 'GitLab did not report an exact changed-file count');
  }
  return count;
}

async function readDiffFiles(client, ref, before, expectedCount) {
  const path = targetPath(client, ref);
  try {
    return await client.list(`${path}/diffs`);
  } catch (error) {
    if (!(error instanceof ForgeFailure && error.status === 404)) throw error;
  }
  const snapshot = await client.get(`${path}/changes`);
  requireResponse(
    snapshot?.iid === ref.number,
    'GitLab returned changes for a different merge request',
  );
  responseUrl(ref, snapshot);
  requireResponse(
    snapshot.sha === before.sha &&
      snapshot.diff_refs?.head_sha === before.sha &&
      snapshot.diff_refs.base_sha === before.diff_refs.base_sha &&
      snapshot.diff_refs.start_sha === before.diff_refs.start_sha &&
      (snapshot.overflow === undefined || snapshot.overflow === false) &&
      exactChangeCount(snapshot.changes_count) === expectedCount &&
      Array.isArray(snapshot.changes),
    'GitLab returned an incomplete or stale merge request change list',
  );
  return snapshot.changes;
}

async function files(client, { ref }) {
  const before = await readMergeRequest(client, ref);
  const expectedCount = exactChangeCount(before.changes_count);
  const head = before.sha;
  requireResponse(
    typeof head === 'string' &&
      sha.test(head) &&
      before.diff_refs?.head_sha === head &&
      nonempty(before.diff_refs?.base_sha) &&
      nonempty(before.diff_refs?.start_sha),
    'GitLab has not prepared a diff for the merge request head',
  );
  const listed = (await readDiffFiles(client, ref, before, expectedCount)).map(diffFile);
  const after = await readMergeRequest(client, ref);
  if (
    after.sha !== head ||
    after.diff_refs?.head_sha !== head ||
    after.diff_refs?.base_sha !== before.diff_refs.base_sha ||
    after.diff_refs?.start_sha !== before.diff_refs.start_sha
  ) {
    throw new ForgeFailure('conflict', 'Merge request diff changed while GitLab listed it');
  }
  requireResponse(
    listed.length === expectedCount &&
      listed.length === exactChangeCount(after.changes_count) &&
      new Set(listed.map((file) => file.path)).size === listed.length,
    'GitLab returned an incomplete merge request diff',
  );
  return { ref, head_revision: head, files: listed };
}

async function mergeState(client, { ref }) {
  const before = await readMergeRequest(client, ref);
  const head = before.sha;
  requireResponse(
    typeof head === 'string' && sha.test(head),
    'GitLab omitted the merge request source commit',
  );
  const base = await readBranch(client, ref.repo, before.target_branch);
  requireResponse(
    validId(before.source_project_id) && validId(before.target_project_id),
    'GitLab omitted source or target project identity',
  );
  let behind = 0;
  if (head !== base) {
    const compare = await client.get(`${client.project(ref.repo)}/repository/compare`, {
      from: head,
      to: base,
      straight: true,
      ...(before.source_project_id !== before.target_project_id
        ? { from_project_id: before.source_project_id }
        : {}),
    });
    // GitLab exposes the last commit in head..base, or null when base is already in head.
    requireResponse(
      Array.isArray(compare?.commits) &&
        compare.commits.every((commit) => typeof commit?.id === 'string' && sha.test(commit.id)) &&
        new Set(compare.commits.map((commit) => commit.id)).size === compare.commits.length &&
        (compare.commits.length === 0
          ? compare.commit === null && compare.compare_same_ref === false
          : compare.commit?.id === base && compare.compare_same_ref !== true),
      'GitLab did not compare the requested source and target commits',
    );
    behind = compare.commits.length;
  }
  const after = await readMergeRequest(client, ref);
  if (
    after.sha !== head ||
    after.target_branch !== before.target_branch ||
    after.source_project_id !== before.source_project_id ||
    after.target_project_id !== before.target_project_id
  ) {
    throw new ForgeFailure('conflict', 'The merge request changed during the branch comparison');
  }
  const mergeable =
    after.has_conflicts === true || after.detailed_merge_status === 'conflict'
      ? 'conflict'
      : after.detailed_merge_status === 'mergeable'
        ? 'clean'
        : 'unknown';
  return {
    ref,
    head_revision: head,
    base_branch: after.target_branch,
    base_revision: base,
    behind,
    mergeable,
    merge_commit: after.merge_commit_sha ?? after.squash_commit_sha ?? null,
  };
}

function mergePolicy(project, mr, method) {
  const { merge_method, squash_option } = project;
  // GitLab 12.10 reports the effective squash choice only on the merge request.
  const legacySquash = squash_option === undefined && mr.squash_on_merge === undefined;
  if (
    !['merge', 'rebase_merge', 'ff'].includes(merge_method) ||
    (!legacySquash && !['never', 'always', 'default_on', 'default_off'].includes(squash_option))
  ) {
    throw new ForgeFailure(
      'unsupported_op',
      'GitLab did not expose a supported merge and squash policy',
    );
  }
  const squash = legacySquash
    ? mr.squash
    : (mr.squash_on_merge ??
      (squash_option === 'always' ? true : squash_option === 'never' ? false : mr.squash));
  if (typeof squash !== 'boolean') {
    throw new ForgeFailure(
      'unsupported_op',
      'GitLab did not expose the merge request squash setting',
    );
  }
  if (squash !== (method === 'squash') || (method === 'merge' && merge_method === 'ff')) {
    throw new ForgeFailure(
      'conflict',
      'GitLab merge method differs from the requested method. Set the project or merge request policy first.',
    );
  }
  return legacySquash && method === 'squash';
}

async function merge(client, { ref, method, conditions }) {
  if (
    !['merge', 'squash'].includes(method) ||
    !conditions ||
    typeof conditions.head !== 'string' ||
    !sha.test(conditions.head)
  ) {
    throw new ForgeFailure(
      'invalid_request',
      'GitLab merge requests require a valid expected source commit and merge method',
    );
  }
  if (Object.keys(conditions).some((key) => key !== 'head')) {
    throw new ForgeFailure(
      'unsupported_op',
      'GitLab cannot atomically enforce a base commit or tree merge condition',
    );
  }
  const before = await readMergeRequest(client, ref);
  if (mrState(before) !== 'open' || isDraft(before) || before.sha !== conditions.head) {
    throw new ForgeFailure(
      'conflict',
      'Merge request must be open, ready, and still at the requested source commit',
    );
  }
  const project = await readProject(client, ref.repo);
  const needsLegacyProof = mergePolicy(project, before, method);
  const projectPath = client.project(ref.repo);
  const legacyPlan = needsLegacyProof
    ? await prepareLegacySquash(
        client,
        projectPath,
        project,
        before,
        conditions.head,
        await readBranch(client, ref.repo, before.target_branch),
      )
    : undefined;
  const path = targetPath(client, ref);
  // GitLab can update the squash setting before a later check refuses a merge.
  // Use the existing policy so the irreversible operation does not edit the request.
  await client.write('PUT', `${path}/merge`, { sha: conditions.head });
  return verifyWrite('The merge request may have landed', async () => {
    const after = await readMergeRequest(client, ref);
    const pr = await prRecord(client, ref, after);
    requireResponse(
      pr.state === 'merged' && pr.head_revision === conditions.head,
      'GitLab did not show a merge of the requested source commit',
    );
    const squashCommit = after.squash_commit_sha ?? null;
    const commit = legacyPlan ? after.merge_commit_sha : (after.merge_commit_sha ?? squashCommit);
    requireResponse(
      typeof commit === 'string' &&
        sha.test(commit) &&
        (legacyPlan ||
          (method === 'squash'
            ? typeof squashCommit === 'string' && sha.test(squashCommit)
            : squashCommit === null)),
      'GitLab did not return evidence of the requested merge method',
    );
    const landed = await client.get(projectPath + '/repository/commits/' + commit);
    requireResponse(
      landed?.id === commit &&
        Array.isArray(landed.parent_ids) &&
        landed.parent_ids.every((id) => typeof id === 'string' && sha.test(id)),
      'GitLab did not return the landed commit and its parents',
    );
    if (legacyPlan) {
      await verifyLegacySquash(client, projectPath, after, landed, legacyPlan);
    } else {
      requireResponse(
        method === 'squash'
          ? commit === squashCommit || landed.parent_ids.includes(squashCommit)
          : landed.parent_ids.length > 1 && landed.parent_ids.includes(conditions.head),
        'Landed commit does not prove the requested merge method',
      );
    }
    const mergedAt = stamp(after.merged_at);
    return applied(ref, true, {
      pr,
      method,
      conditions,
      enforcedConditions: ['head'],
      landed: { commit, tree: null, parents: landed.parent_ids },
      ...(mergedAt ? { merged_at: mergedAt } : {}),
    });
  });
}

function discussionPath(client, ref, thread) {
  if (!nonempty(thread) || thread === '.' || thread === '..') {
    throw new ForgeFailure('invalid_request', 'A GitLab discussion ID is required');
  }
  return `${targetPath(client, ref)}/discussions/${encodeURIComponent(thread)}`;
}

function discussionNotes(discussion) {
  requireResponse(
    nonempty(discussion?.id) && Array.isArray(discussion.notes),
    'GitLab returned an invalid merge request discussion',
  );
  return discussion.notes.filter((note) => note.system !== true);
}

function isResolved(notes) {
  const resolvable = notes.filter((note) => note.resolvable === true);
  return resolvable.length > 0 && resolvable.every((note) => note.resolved === true);
}

function noteUrl(mr, note) {
  requireResponse(validId(note?.id), 'GitLab omitted a merge request note ID');
  return `${mr.web_url}#note_${note.id}`;
}

function noteFields(note) {
  const createdAt = stamp(note.created_at);
  return {
    ...(createdAt ? { createdAt } : {}),
    commit: note.position?.head_sha ?? note.commit_id ?? null,
  };
}

async function threads(client, { ref }) {
  const mr = await readMergeRequest(client, ref);
  const discussions = await client.list(`${targetPath(client, ref)}/discussions`);
  const observed = discussions.flatMap((discussion) => {
    const notes = discussionNotes(discussion);
    const first = notes[0];
    if (discussion.individual_note === true || first === undefined) return [];
    const line = first.position?.new_line ?? first.position?.old_line ?? null;
    return [
      {
        id: discussion.id,
        ...noteFields(first),
        resolved: isResolved(notes),
        outdated: first.outdated === true,
        path: first.position?.new_path ?? first.position?.old_path ?? null,
        line: Number.isInteger(line) ? line : null,
        comments: notes.map((note) => ({
          id: String(note.id),
          author: actor(ref.repo, note.author),
          ...noteFields(note),
          body: note.body ?? '',
          url: noteUrl(mr, note),
        })),
      },
    ];
  });
  return { ref, threads: observed };
}

async function readThread(client, path, thread) {
  const discussion = await client.get(path);
  requireResponse(
    discussion?.id === thread && discussion.individual_note !== true,
    'GitLab returned a different merge request discussion',
  );
  return discussionNotes(discussion);
}

async function reply(client, { ref, thread, body }) {
  assertGitLabNoteText(body);
  const mr = await readMergeRequest(client, ref);
  const path = discussionPath(client, ref, thread);
  await readThread(client, path, thread);
  const written = await client.write('POST', `${path}/notes`, { body });
  return verifyWrite('A merge request discussion reply may exist', async () => {
    requireResponse(validId(written?.id), 'GitLab did not return the discussion reply ID');
    const note = (await readThread(client, path, thread)).find((row) => row.id === written.id);
    requireResponse(note?.body === body, 'Merge request discussion reply read-back did not match');
    return applied(ref, true, {
      thread,
      comment: { ref, id: String(note.id), url: noteUrl(mr, note), bodyDigest: digest(body) },
    });
  });
}

async function resolveThread(client, { ref, thread }) {
  await readMergeRequest(client, ref);
  const path = discussionPath(client, ref, thread);
  const before = await readThread(client, path, thread);
  if (!before.some((note) => note.resolvable === true)) {
    throw new ForgeFailure('conflict', 'GitLab discussion does not support resolution');
  }
  if (isResolved(before)) return applied(ref, false, { thread, resolved: true });
  await client.write('PUT', path, { resolved: true });
  return verifyWrite('The merge request discussion may have been resolved', async () => {
    requireResponse(
      isResolved(await readThread(client, path, thread)),
      'GitLab discussion resolution read-back did not match',
    );
    return applied(ref, true, { thread, resolved: true });
  });
}

async function commentUpsert(client, { ref, marker, body }) {
  const { workitem, ...result } = await upsertGitLabNote(client, { kind: 'pr', ref }, marker, body);
  return result;
}

export const mergeRequestHandlers = {
  'pr.view': view,
  'pr.create': create,
  'pr.edit-body': editBody,
  'pr.ready': (client, request) => setDraft(client, request, false),
  'pr.draft': (client, request) => setDraft(client, request, true),
  'pr.close': close,
  'pr.files': files,
  'pr.merge-state': mergeState,
  'pr.merge': merge,
  'pr.threads': threads,
  'pr.thread.reply': reply,
  'pr.thread.resolve': resolveThread,
  'comment.upsert': commentUpsert,
};
