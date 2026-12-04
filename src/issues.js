import { createHash } from 'node:crypto';
import { ForgeFailure } from './client.js';
import { withMarkerLock } from './marker-lock.js';
import { parseSubjectPath } from './resolve.js';

const closeReasons = new Set(['completed', 'not_planned', 'duplicate']);

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function firstLine(value) {
  return value.split(/\r?\n/, 1)[0];
}

function description(item) {
  return item.description ?? '';
}

function id(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ForgeFailure('invalid_response', 'GitLab returned an invalid record ID');
  }
  return value;
}

function invalid(message) {
  return new ForgeFailure('invalid_response', message);
}

function applied(target, changed, evidence) {
  return { target, outcome: 'applied', changed, ...evidence };
}

function unverified(message, leaveBehind, cause) {
  return new ForgeFailure(
    cause instanceof ForgeFailure ? cause.kind : 'invalid_response',
    cause instanceof ForgeFailure ? message + ': ' + cause.message : message,
    'verification_failed',
    { mutation: { leaveBehind } },
  );
}

async function readBack(leaveBehind, read) {
  try {
    return await read();
  } catch (cause) {
    throw unverified('GitLab write could not be verified', leaveBehind, cause);
  }
}

export function assertLiteralGitLabText(value) {
  // GitLab executes slash commands in descriptions and notes. This prevents a
  // text-only Archon operation from closing or relabeling an item as a side effect.
  if (typeof value !== 'string' || /(?:^|[\r\n])[^\S\r\n]*\/[A-Za-z]/.test(value)) {
    throw new ForgeFailure('invalid_request', 'GitLab text must not contain quick-action lines');
  }
}

export function assertGitLabNoteText(value) {
  assertLiteralGitLabText(value);
  if (value.includes('\r') || value !== value.trimEnd()) {
    throw new ForgeFailure(
      'invalid_request',
      'GitLab would normalize carriage returns or trailing whitespace in the note',
    );
  }
}

function subjectPath(client, { kind, ref }) {
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0 || (kind !== 'pr' && kind !== 'issue')) {
    throw new ForgeFailure('invalid_request', 'Expected a positive GitLab Issue or MR IID');
  }
  const collection = kind === 'pr' ? 'merge_requests' : 'issues';
  return client.project(ref.repo) + '/' + collection + '/' + ref.number;
}

function subjectWebUrl(value, { ref, kind }) {
  try {
    const url = new URL(value);
    const origin = new URL(url.protocol + '//' + ref.repo.host);
    const path = decodeURIComponent(url.pathname.slice(1)).replace(/\/$/, '').toLowerCase();
    const item = parseSubjectPath(path, { allowLegacy: true });
    if (
      ['https:', 'http:'].includes(url.protocol) &&
      url.host === origin.host &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      item?.path === ref.repo.path.toLowerCase() &&
      item.kind === kind &&
      item.number === ref.number
    ) {
      return url.href;
    }
  } catch {
    // Malformed forge output is reported uniformly.
  }
  throw invalid('GitLab returned a URL outside the requested Issue or MR');
}

function subjectRecord(subject, item) {
  if (item.iid !== subject.ref.number) {
    throw invalid('GitLab returned a different Issue or MR IID');
  }
  let state;
  switch (item.state) {
    case 'opened':
      state = 'open';
      break;
    case 'closed':
      state = 'closed';
      break;
    case 'merged':
      if (subject.kind !== 'pr') throw invalid('GitLab returned a merged issue');
      state = 'closed';
      break;
    default:
      throw invalid('GitLab returned an unknown Issue or MR state');
  }
  return { ...subject, url: subjectWebUrl(item.web_url, subject), state };
}

function actor(repo, user) {
  if (!user) return null;
  return { host: repo.host, id: String(id(user.id)), login: user.username || null };
}

function text(value, field) {
  if (typeof value !== 'string') throw invalid('GitLab returned invalid ' + field);
  return value;
}

function labelNames(item) {
  if (
    !Array.isArray(item.labels) ||
    item.labels.some((name) => typeof name !== 'string' || !name)
  ) {
    throw invalid('GitLab returned an invalid label list');
  }
  return [...new Set(item.labels)];
}

async function readSubject(client, subject) {
  const path = subjectPath(client, subject);
  const item = await client.get(path);
  return { path, item, record: subjectRecord(subject, item) };
}

function makeNoteUrl(record, noteId) {
  const url = new URL(record.url);
  url.hash = 'note_' + id(noteId);
  return url.href;
}

function noteRecord(record, note) {
  return {
    ref: record.ref,
    id: String(id(note.id)),
    url: makeNoteUrl(record, note.id),
    bodyDigest: digest(text(note.body, 'note body')),
  };
}

async function listNotes(client, path) {
  const notes = await client.list(path + '/notes', { sort: 'asc', order_by: 'created_at' });
  return notes.filter((note) => !note.system);
}

export async function upsertGitLabNote(client, subject, marker, body) {
  if (!marker || /[\r\n]/.test(marker) || typeof body !== 'string' || firstLine(body) !== marker) {
    throw new ForgeFailure('invalid_request', 'GitLab note must begin with its exact marker');
  }
  assertGitLabNoteText(body);
  const collection = subjectPath(client, subject) + '/notes';
  return withMarkerLock(client, subject.ref.repo, collection, marker, () =>
    upsertMarkedNote(client, subject, marker, body),
  );
}

async function markedNote(client, path, marker) {
  const notes = await listNotes(client, path);
  const matches = notes.filter((note) => firstLine(text(note.body, 'note body')) === marker);
  if (matches.length > 1) {
    throw new ForgeFailure('conflict', 'Multiple GitLab notes carry the canonical marker');
  }
  return matches[0];
}

async function upsertMarkedNote(client, subject, marker, body) {
  const { path, record } = await readSubject(client, subject);
  const previous = await markedNote(client, path, marker);
  if (previous?.body === body) {
    return applied(subject.ref, false, { workitem: record, comment: noteRecord(record, previous) });
  }

  const notesPath = path + '/notes';
  const written = await client.write(
    previous ? 'PUT' : 'POST',
    previous ? notesPath + '/' + id(previous.id) : notesPath,
    { body },
  );
  const leaveBehind = 'a note on the GitLab item may have changed';
  return readBack(leaveBehind, async () => {
    const writtenId = id(written.id);
    const note = await markedNote(client, path, marker);
    if (note?.id !== writtenId || (previous && writtenId !== previous.id) || note.body !== body) {
      throw invalid('GitLab note read-back did not match the requested body');
    }
    return applied(subject.ref, true, { workitem: record, comment: noteRecord(record, note) });
  });
}

async function viewIssue(client, { ref }) {
  const { item, record } = await readSubject(client, { kind: 'issue', ref });
  return {
    ...record,
    title: text(item.title, 'issue title'),
    body: text(description(item), 'issue description'),
    labels: labelNames(item),
    author: actor(ref.repo, item.author),
  };
}

async function createIssue(client, request) {
  const { repo, marker, body } = request;
  if (!marker || /[\r\n]/.test(marker) || typeof body !== 'string' || firstLine(body) !== marker) {
    throw new ForgeFailure(
      'invalid_request',
      'GitLab issue description must begin with its exact marker',
    );
  }
  assertLiteralGitLabText(body);
  const path = client.project(repo) + '/issues';
  return withMarkerLock(client, repo, path, marker, () => createMarkedIssue(client, path, request));
}

function markedIssue(issues, marker) {
  const matches = issues.filter(
    (issue) => firstLine(text(description(issue), 'issue description')) === marker,
  );
  if (matches.length > 1) {
    throw new ForgeFailure('conflict', 'Multiple GitLab issues carry the canonical marker');
  }
  return matches[0];
}

async function createMarkedIssue(client, path, { repo, title, marker, body }) {
  // An HTML marker in Markdown is not reliably indexed by GitLab search.
  const query = { scope: 'all', state: 'all', order_by: 'created_at', sort: 'desc' };
  const issues = await client.list(path, query);
  const previous = markedIssue(issues, marker);
  const evidence = (item, number, changed) => {
    const ref = { repo, number };
    const record = subjectRecord({ kind: 'issue', ref }, item);
    const observedBody = text(description(item), 'issue description');
    const observedTitle = text(item.title, 'issue title');
    if (
      firstLine(observedBody) !== marker ||
      (changed && (observedTitle !== title || observedBody !== body || record.state !== 'open'))
    ) {
      throw new ForgeFailure(
        'conflict',
        'GitLab issue read-back did not match the canonical issue',
      );
    }
    return applied(repo, changed, {
      workitem: record,
      markerDigest: digest(firstLine(observedBody)),
      titleDigest: digest(observedTitle),
      bodyDigest: digest(observedBody),
    });
  };

  if (previous) {
    const number = id(previous.iid);
    return evidence(await client.get(path + '/' + number), number, false);
  }
  const created = await client.write('POST', path, { title, description: body });
  return readBack('a GitLab issue carrying the canonical marker may exist', async () => {
    const number = id(created.iid);
    // An older issue can acquire the same marker while we create this one.
    // Read changes since the server's pre-write timestamp (inclusive).
    const since = issues[0]?.created_at;
    const recent = await client.list(path, {
      ...query,
      ...(Number.isFinite(Date.parse(since)) && Date.parse(since) <= Date.parse(created.created_at)
        ? { updated_after: since }
        : {}),
    });
    const observed = markedIssue(recent, marker);
    if (!observed) throw invalid('GitLab did not return the newly created marked issue');
    return evidence(observed, number, true);
  });
}

async function editIssueBody(client, { ref, body }) {
  assertLiteralGitLabText(body);
  const subject = { kind: 'issue', ref };
  const { path, item, record } = await readSubject(client, subject);
  const bodyDigest = digest(body);
  if (description(item) === body) {
    return applied(ref, false, { workitem: record, bodyDigest });
  }
  await client.write('PUT', path, { description: body });
  return readBack('the GitLab issue description may have changed', async () => {
    const after = await readSubject(client, subject);
    if (description(after.item) !== body) {
      throw invalid('GitLab issue read-back did not match the requested description');
    }
    return applied(ref, true, { workitem: after.record, bodyDigest });
  });
}

function checkedClosedIssue(target) {
  const { item, record } = target;
  if (
    record.state !== 'closed' ||
    typeof item.closed_at !== 'string' ||
    !Number.isFinite(Date.parse(item.closed_at))
  ) {
    throw invalid('GitLab did not report a closed issue with a close timestamp');
  }
  const closer = id(item.closed_by?.id);
  // The close time and actor distinguish reopen/close cycles. A stale reason
  // note left by a prior close cannot silently satisfy a later request.
  return {
    closer,
    marker: '<!-- archon-gitlab-close:' + digest(item.closed_at + ' ' + closer) + ' -->',
  };
}

function closeNote(marker, reason) {
  return marker + '\n\nArchon issue close reason: ' + reason;
}

async function closeReasonNote(client, path, closer, marker) {
  const notes = await listNotes(client, path);
  const matches = notes.filter(
    (note) => note.author?.id === closer && firstLine(text(note.body, 'note body')) === marker,
  );
  if (matches.length > 1) {
    throw new ForgeFailure('conflict', 'Multiple GitLab notes describe this issue close');
  }
  return matches[0];
}

async function closeIssue(client, { ref, reason }) {
  if (!closeReasons.has(reason)) {
    throw new ForgeFailure('invalid_request', 'Unsupported GitLab issue close reason');
  }
  const subject = { kind: 'issue', ref };
  return withMarkerLock(client, ref.repo, subjectPath(client, subject), 'close', () =>
    closeWithReason(client, subject, reason),
  );
}

async function closeWithReason(client, subject, reason) {
  const { ref } = subject;
  const before = await readSubject(client, subject);
  if (before.record.state === 'closed') {
    const { closer, marker } = checkedClosedIssue(before);
    const note = await closeReasonNote(client, before.path, closer, marker);
    if (note?.body !== closeNote(marker, reason)) {
      throw new ForgeFailure(
        'conflict',
        'GitLab issue is already closed with a different or unverified reason',
      );
    }
    const latest = await readSubject(client, subject);
    if (checkedClosedIssue(latest).marker !== marker) {
      throw new ForgeFailure('conflict', 'GitLab issue close changed while checking its reason');
    }
    return applied(ref, false, { workitem: latest.record, reason });
  }

  // GitLab's state_event has no reason field. An ordinary note on the same
  // issue stores the reason for this verified close without changing its body
  // or labels. A partial close gets a reconciliation outcome, never success.
  const currentActor = id((await client.get('/user')).id);
  const written = await client.write('PUT', before.path, { state_event: 'close' });
  return readBack(
    'the GitLab issue may already be closed without a verified Archon reason note',
    async () => {
      const closed = await readSubject(client, subject);
      const { closer, marker } = checkedClosedIssue(closed);
      const acknowledged = checkedClosedIssue({
        item: written,
        record: subjectRecord(subject, written),
      });
      if (closer !== currentActor || acknowledged.marker !== marker) {
        throw new ForgeFailure(
          'conflict',
          'GitLab issue close changed before its reason could be recorded',
        );
      }
      const body = closeNote(marker, reason);
      const path = closed.path + '/notes';
      const existing = await closeReasonNote(client, closed.path, closer, marker);
      if (existing && existing.body !== body) {
        throw new ForgeFailure('conflict', 'GitLab notes disagree about the issue close reason');
      }

      const note = existing ?? (await client.write('POST', path, { body }));
      const noteId = id(note.id);
      const observedNote = await closeReasonNote(client, closed.path, closer, marker);
      const observedIssue = await readSubject(client, subject);
      if (
        observedNote?.id !== noteId ||
        observedNote.body !== body ||
        checkedClosedIssue(observedIssue).marker !== marker
      ) {
        throw invalid('GitLab issue close reason read-back did not match');
      }
      return applied(ref, true, { workitem: observedIssue.record, reason });
    },
  );
}

async function comments(client, { subject }) {
  const { path, record } = await readSubject(client, subject);
  const notes = await listNotes(client, path);
  return {
    workitem: record,
    comments: notes.map((note) => ({
      id: String(id(note.id)),
      author: actor(subject.ref.repo, note.author),
      url: makeNoteUrl(record, note.id),
      body: text(note.body, 'note body'),
    })),
  };
}

async function labels(client, repo) {
  const path = client.project(repo) + '/labels';
  return { path, items: await client.list(path) };
}

async function listLabels(client, { repo }) {
  const { items } = await labels(client, repo);
  return {
    repo,
    labels: [...new Set(items.map((label) => text(label.name, 'label name')))].map((name) => ({
      name,
    })),
  };
}

function labelRecord(label) {
  return {
    name: text(label.name, 'label name'),
    color: text(label.color, 'label color').replace(/^#/, '').toLowerCase(),
    descriptionDigest: digest(text(description(label), 'label description')),
  };
}

async function ensureLabel(client, { repo, name, color, description }) {
  const { path, items } = await labels(client, repo);
  const existing = items.find((label) => label.name === name);
  if (existing) return applied(repo, false, { label: labelRecord(existing) });

  const expectedColor = color.toLowerCase();
  const created = await client.write('POST', path, {
    name,
    color: '#' + expectedColor,
    description,
  });
  return readBack('the GitLab project label may have been created', async () => {
    const label = labelRecord(
      await client.get(path + '/' + id(created.id), { include_ancestor_groups: false }),
    );
    if (
      label.name !== name ||
      label.color !== expectedColor ||
      label.descriptionDigest !== digest(description)
    ) {
      throw invalid('GitLab label read-back did not match its requested fields');
    }
    return applied(repo, true, { label });
  });
}

function labelScope(name) {
  const separator = name.lastIndexOf('::');
  return separator === -1 ? null : name.slice(0, separator);
}

async function scopedLabelsFromEdition(client) {
  // Community Edition has no scoped-label replacement. Older EE projects
  // can inherit licensing beyond their namespace's reported plan.
  if ((await client.get('/version'))?.enterprise === false) return false;
  throw new ForgeFailure(
    'unsupported_op',
    'GitLab could not confirm whether scoped labels are enabled',
  );
}

async function projectAllowsScopedLabels(client, repo, expectedProjectId) {
  let result;
  try {
    result = await client.projectLabelSettings(repo);
  } catch (error) {
    if (error instanceof ForgeFailure && [401, 403, 404, 405].includes(error.status)) {
      return scopedLabelsFromEdition(client);
    }
    throw error;
  }
  const errors = result?.errors;
  if (Array.isArray(errors) && errors.length > 0 && result.data == null) {
    return scopedLabelsFromEdition(client);
  }
  const project = result?.data?.project;
  const nodes = project?.workItemTypes?.nodes;
  const widgets = Array.isArray(nodes) && nodes.length === 1 ? nodes[0]?.widgetDefinitions : null;
  if (
    (errors !== undefined && (!Array.isArray(errors) || errors.length > 0)) ||
    typeof project?.fullPath !== 'string' ||
    project.fullPath.toLowerCase() !== repo.path.toLowerCase() ||
    typeof project.id !== 'string' ||
    !/^gid:\/\/gitlab\/Project\/[1-9]\d*$/.test(project.id) ||
    (expectedProjectId != null && project.id !== 'gid://gitlab/Project/' + id(expectedProjectId)) ||
    !Array.isArray(widgets) ||
    widgets.some((widget) => typeof widget?.__typename !== 'string')
  ) {
    throw invalid('GitLab did not return label settings for the requested project');
  }
  const settings = widgets.filter(
    (widget) => widget.__typename === 'WorkItemWidgetDefinitionLabels',
  );
  if (settings.length !== 1 || typeof settings[0].allowsScopedLabels !== 'boolean') {
    throw invalid('GitLab did not return an unambiguous scoped label setting');
  }
  return settings[0].allowsScopedLabels;
}

async function changeLabel(client, { subject, name }, adding) {
  if (typeof name !== 'string' || !name || name.trim() !== name || /[,\r\n]/.test(name)) {
    throw new ForgeFailure(
      'invalid_request',
      'GitLab label changes require one exact, comma-free label name',
    );
  }

  const { path, item, record } = await readSubject(client, subject);
  const current = labelNames(item);
  if (current.includes(name) === adding) {
    return applied(subject.ref, false, { workitem: record, labels: current });
  }
  const scope = adding ? labelScope(name) : null;
  const peers = scope === null ? [] : current.filter((label) => labelScope(label) === scope);
  if (adding) {
    // GitLab's add_labels creates a project label if it does not exist.
    const { items } = await labels(client, subject.ref.repo);
    if (!items.some((label) => label.name === name)) {
      throw new ForgeFailure(
        'not_found',
        'The requested GitLab project or group label does not exist',
      );
    }
    if (scope !== null && (await projectAllowsScopedLabels(client, subject.ref.repo, item.project_id))) {
      if (peers.length) {
        throw new ForgeFailure(
          'conflict',
          'Adding this GitLab label would replace another label in its scope',
        );
      }
      // A competing writer can add a sibling after the pre-read. GitLab has
      // no conditional label addition that preserves that sibling.
      throw new ForgeFailure(
        'unsupported_op',
        'GitLab cannot atomically add this scoped label while preserving other labels',
      );
    }
  }

  // GitLab's delta endpoint preserves unrelated labels set by other clients.
  await client.write('PUT', path, adding ? { add_labels: name } : { remove_labels: name });
  return readBack('the GitLab item label may have changed', async () => {
    const after = await readSubject(client, subject);
    const names = labelNames(after.item);
    if (names.includes(name) !== adding || peers.some((label) => !names.includes(label))) {
      throw invalid('GitLab item read-back did not match the requested label change');
    }
    return applied(subject.ref, true, { workitem: after.record, labels: names });
  });
}

async function repoFile(client, { repo, path, revision }) {
  if (
    typeof path !== 'string' ||
    path.includes('\0') ||
    path.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new ForgeFailure(
      'invalid_request',
      'A repository file path must stay inside the GitLab project',
    );
  }

  const file = await client.get(
    client.project(repo) + '/repository/files/' + encodeURIComponent(path),
    { ref: revision },
  );
  if (
    file.file_path !== path ||
    file.commit_id !== revision ||
    file.encoding !== 'base64' ||
    typeof file.content !== 'string' ||
    !/^(?:[a-zA-Z0-9+/]{4})*(?:[a-zA-Z0-9+/]{2}==|[a-zA-Z0-9+/]{3}=)?$/.test(file.content)
  ) {
    throw invalid('GitLab file read-back did not match its path, commit, or encoding');
  }

  let contents;
  try {
    const bytes = Buffer.from(file.content, 'base64');
    if (bytes.includes(0)) throw invalid('GitLab file contains binary data');
    contents = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw invalid('GitLab repository file is not UTF-8 text');
  }
  return { repo, path, revision, text: contents };
}

async function searchWorkItems(client, { repo, text: search, kind, state = 'open', limit = 30 }) {
  const project = client.project(repo);
  const query = { search, scope: 'all', order_by: 'updated_at', sort: 'desc' };
  const sourceState = state === 'open' ? 'opened' : state === 'closed' ? 'closed' : 'all';
  const collect = async (kind, path, gitlabState) => {
    const items = new Map();
    // Each GitLab stream is ordered newest first. One extra distinct match proves truncation.
    const pages = client.pages(project + path, { ...query, state: gitlabState }, limit + 1);
    for await (const page of pages) {
      for (const row of page) {
        const subject = { kind, ref: { repo, number: id(row.iid) } };
        const record = subjectRecord(subject, row);
        if ((state !== 'any' && record.state !== state) || items.has(row.iid)) continue;
        if (typeof row.updated_at !== 'string' || !Number.isFinite(Date.parse(row.updated_at))) {
          throw invalid('GitLab returned an invalid item update time');
        }
        items.set(row.iid, {
          ...record,
          title: text(row.title, 'work item title'),
          updatedAt: row.updated_at,
        });
        if (items.size > limit) return [...items.values()];
      }
    }
    return [...items.values()];
  };
  const lists = [];
  if (kind !== 'pr') lists.push(collect('issue', '/issues', sourceState));
  if (kind !== 'issue') {
    lists.push(collect('pr', '/merge_requests', sourceState));
    // GitLab models merged as its own state. The Forge contract also
    // includes those merge requests when searching for closed items.
    if (state === 'closed') lists.push(collect('pr', '/merge_requests', 'merged'));
  }
  const matches = (await Promise.all(lists)).flat();
  matches.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const seen = new Set();
  const distinct = matches.filter((item) => {
    const key = item.kind + ':' + item.ref.number;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    repo,
    text: search,
    items: distinct.slice(0, limit),
    truncated: distinct.length > limit,
  };
}

export const issueHandlers = {
  'workitem.view': viewIssue,
  'workitem.create': createIssue,
  'workitem.edit-body': editIssueBody,
  'workitem.close': closeIssue,
  'workitem.comments': comments,
  'workitem.comment.upsert': (client, { subject, marker, body }) =>
    upsertGitLabNote(client, subject, marker, body),
  'workitem.label.add': (client, request) => changeLabel(client, request, true),
  'workitem.label.remove': (client, request) => changeLabel(client, request, false),
  'workitem.search': searchWorkItems,
  'repo.labels.list': listLabels,
  'repo.label.ensure': ensureLabel,
  'repo.file': repoFile,
};
