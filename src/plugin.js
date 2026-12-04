import {
  checksObservationSchema,
  checksRequestSchema,
  forgeRequestSchema,
  forgeResponseSchema,
  isMutationRequest,
  mutationAttempt,
  mutationTarget,
  pluginMetadataSchema,
} from '@archon/forge/operations';
import { version } from '../package.json';
import { ForgeFailure, GitLabClient } from './client.js';
import { parseArguments, resolveGitLabRequest } from './resolve.js';
import { checkHandlers } from './checks.js';
import { issueHandlers } from './issues.js';
import { mergeRequestHandlers } from './merge-requests.js';

const identity = { name: 'gitlab', version };
// The release baseline strips the optional revision added to checks.state later.
const checksStateRequestSchema = checksRequestSchema.shape.revision
  ? checksRequestSchema
  : checksRequestSchema.extend({ revision: checksObservationSchema.shape.revision.optional() });
const handlers = Object.freeze({
  ...checkHandlers,
  ...issueHandlers,
  ...mergeRequestHandlers,
});

function metadata(host) {
  return pluginMetadataSchema.parse({
    ...identity,
    protocol: 1,
    forge: 'gitlab',
    hosts: [host],
    capabilities: ['resolve', 'resolve:subject', 'pr.view:any-state', ...Object.keys(handlers)],
    token_env: ['GITLAB_TOKEN'],
    mutationConditions: { 'pr.merge': ['head'] },
  });
}

function send(value) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(value) + '\n', (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

function errorResponse(operationId, failure, request, writeAcknowledged = false) {
  const error = {
    kind: failure.kind,
    message: failure.message,
    ...(failure.status === undefined ? {} : { status: failure.status }),
  };
  if (request === undefined || !isMutationRequest(request)) {
    return { operationId, ok: false, error };
  }
  const outcome =
    writeAcknowledged && failure.outcome === 'refused' ? 'verification_failed' : failure.outcome;
  return {
    operationId,
    ok: false,
    error,
    mutation: {
      ...mutationAttempt(request),
      ...failure.mutation,
      op: request.op,
      target: mutationTarget(request),
      outcome,
      ...(outcome === 'verification_failed'
        ? { leaveBehind: failure.mutation?.leaveBehind ?? failure.message }
        : {}),
    },
  };
}

async function perform(request, config) {
  const operationId = request.operationId;
  const client = new GitLabClient({ ...config, token: process.env.ARCHON_FORGE_TOKEN });
  try {
    let value;
    if (request.op === 'resolve') {
      value = resolveGitLabRequest(request, config.host, identity);
    } else {
      if (!Object.hasOwn(handlers, request.op)) {
        throw new ForgeFailure('unsupported_op', 'GitLab plugin does not implement this operation');
      }
      value = await handlers[request.op](client, request);
    }
    const response = forgeResponseSchema.safeParse({
      operationId,
      ok: true,
      result: { op: request.op, value },
    });
    if (!response.success) {
      throw new ForgeFailure(
        'invalid_response',
        'GitLab result did not satisfy the Archon Forge response schema',
      );
    }
    return response.data;
  } catch (error) {
    const failure =
      error instanceof ForgeFailure
        ? error
        : new ForgeFailure(
            'invalid_response',
            'GitLab returned unexpected data for this operation',
          );
    return errorResponse(operationId, failure, request, client.writeAcknowledged);
  }
}

async function run(argv) {
  let config;
  try {
    config = parseArguments(argv);
  } catch (error) {
    process.stderr.write(
      (error instanceof ForgeFailure ? error.message : 'Invalid configuration') + '\n',
    );
    return 1;
  }
  if (config.command.length === 1 && config.command[0] === 'metadata') {
    await send(metadata(config.host));
    return 0;
  }

  let raw;
  try {
    raw = JSON.parse(await Bun.stdin.text());
  } catch {
    await send(
      errorResponse(
        'invalid',
        new ForgeFailure('invalid_request', 'stdin must be one JSON request'),
      ),
    );
    return 1;
  }
  const schema = raw?.op === 'checks.state' ? checksStateRequestSchema : forgeRequestSchema;
  const request = schema.safeParse(raw);
  if (!request.success) {
    const operationId =
      typeof raw?.operationId === 'string' && raw.operationId !== '' ? raw.operationId : 'invalid';
    await send(
      errorResponse(
        operationId,
        new ForgeFailure('invalid_request', 'stdin does not match the Archon Forge request schema'),
      ),
    );
    return 1;
  }
  if (
    config.command.length !== 2 ||
    config.command[0] !== 'op' ||
    config.command[1] !== request.data.op
  ) {
    await send(
      errorResponse(
        request.data.operationId,
        new ForgeFailure(
          'invalid_request',
          'Executable arguments must match the request operation',
        ),
        request.data,
      ),
    );
    return 1;
  }

  const response = await perform(request.data, config);
  await send(response);
  return response.ok ? 0 : 1;
}

process.exitCode = await run(process.argv.slice(2));
