/**
 * Hand-written, dependency-free OpenAPI 3 document for the hub's HTTP surface.
 *
 * The WebSocket protocol is not REST, so it is documented as an `x-aiomne-ws`
 * extension: enough for tooling / a custom UI to discover the frame shapes and
 * the subscription flow. packages/protocol/src/index.ts remains the source of
 * truth for those types.
 */
import { PROTOCOL_VERSION } from '@aiomne/protocol';
import { HUB_VERSION, MAX_EVENTS_PER_TOPIC, RING_TTL_MS, UI_BACKPRESSURE_BYTES } from './hub.js';

const agentInfoSchema = {
  type: 'object',
  required: ['id', 'name', 'os', 'arch', 'tags', 'version', 'caps'],
  properties: {
    id: { type: 'string', description: 'Stable per-machine id' },
    name: { type: 'string' },
    os: { type: 'string' },
    arch: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    version: { type: 'string' },
    caps: { $ref: '#/components/schemas/Capabilities' },
    mode: { type: 'string', enum: ['plan', 'edit', 'bypass'] },
    connectedAt: { type: 'integer', format: 'int64', description: 'Unix ms' },
    connections: { type: 'integer' },
  },
} as const;

const fleetErrorSchema = {
  type: 'object',
  required: ['code', 'message'],
  properties: {
    code: {
      type: 'string',
      enum: ['BAD_REQUEST', 'UNKNOWN_OP', 'UNKNOWN_AGENT', 'UNKNOWN_TOPIC', 'MODE_DENIED', 'NOT_FOUND', 'TIMEOUT', 'BUSY', 'UNSUPPORTED', 'INTERNAL'],
    },
    message: { type: 'string' },
    retriable: { type: 'boolean' },
  },
} as const;

const metricEventSchema = {
  type: 'object',
  required: ['seq', 'ts', 'data'],
  properties: {
    seq: { type: 'integer', description: 'Hub-assigned monotonic seq per (agent, topic); the agent-supplied seq is ignored' },
    ts: { type: 'integer', format: 'int64', description: 'Unix ms when the hub received it' },
    data: { type: 'object', description: 'A protocol MetricsSample payload' },
  },
} as const;

function okSchema(properties: Record<string, unknown>, required: string[] = ['ok']) {
  return {
    type: 'object',
    required,
    properties: { ok: { type: 'boolean' }, ...properties },
  };
}

export const OPENAPI_DOCUMENT = {
  openapi: '3.0.3',
  info: {
    title: 'AIOmne hub API',
    version: HUB_VERSION,
    description:
      'HTTP/REST surface of a AIOmne hub. Live calls and streams use the WebSocket endpoint at /ws ' +
      `(protocol v${PROTOCOL_VERSION}, see the x-aiomne-ws extension below). ` +
      'Use Authorization: Bearer for all administrative requests. Never put credentials in query strings.',
  },
  servers: [{ url: '/', description: 'This hub' }],
  tags: [
    { name: 'legacy', description: 'Frozen v1 endpoints used by the old UI' },
    { name: 'v1', description: 'Stable REST API' },
    { name: 'meta', description: 'Discovery / documentation' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', description: 'The shared room secret (--token)' },
    },
    schemas: {
      AgentInfo: agentInfoSchema,
      Capabilities: {
        type: 'object',
        description: 'Capability name -> version. A UI must gate its panels on this map.',
        additionalProperties: { type: 'integer', minimum: 1 },
        example: { 'sys.info': 1, exec: 1, metrics: 1, 'metrics.stream': 1, logs: 1 },
      },
      FleetError: fleetErrorSchema,
      MetricEvent: metricEventSchema,
      Health: okSchema({
        version: { type: 'string' },
        protocolVersion: { type: 'integer' },
        uptimeSec: { type: 'integer' },
        rooms: { type: 'integer' },
        agents: { type: 'integer' },
        uis: { type: 'integer' },
        subscriptions: { type: 'integer' },
      }),
      Connection: okSchema(
        {
          url: { type: 'string', description: 'HTTP(S) base URL derived from the request (X-Forwarded-* aware)' },
          wsUrl: { type: 'string', description: 'WebSocket URL of the hub, including the /ws path' },
          room: { type: 'string' },
        },
        ['ok', 'url', 'wsUrl', 'room'],
      ),
    },
  },
  paths: {
    '/api/health': {
      get: {
        tags: ['legacy'],
        summary: 'Legacy health + roster counts',
        description: 'Kept byte-compatible for the v1 UI. Prefer /api/v1/health.',
        responses: {
          200: {
            description: 'Hub is alive',
            content: {
              'application/json': {
                schema: okSchema({
                  protocolVersion: { type: 'integer' },
                  rooms: { type: 'integer' },
                  agents: { type: 'integer' },
                  uis: { type: 'integer' },
                  uptimeSec: { type: 'integer' },
                }),
              },
            },
          },
        },
      },
    },
    '/api/peers': {
      get: {
        tags: ['legacy'],
        summary: 'Legacy agent roster of a room',
        description: 'Prefer /api/v1/agents. Requires a valid bearer header.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'room', in: 'query', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: {
            description: 'Agents online in the room',
            content: {
              'application/json': {
                schema: okSchema({ peers: { type: 'array', items: agentInfoSchema } }),
              },
            },
          },
          401: { description: 'room and token required' },
        },
      },
    },
    '/api/v1/health': {
      get: {
        tags: ['v1'],
        summary: 'Hub health, version and counters',
        responses: { 200: { description: 'Hub is alive', content: { 'application/json': { schema: { $ref: '#/components/schemas/Health' } } } } },
      },
    },
    '/api/v1/connection': {
      get: {
        tags: ['v1'],
        summary: 'Server addresses and room for manual setup',
        description:
          'Returns the HTTP base URL, the WebSocket URL (https becomes wss) and room. Credentials are never returned. ' +
          'X-Forwarded-Proto / X-Forwarded-Host are honoured so a reverse-proxied hub reports its public address. ' +
          'Native administrators only. Generate single-use computer invitations in a connected owner desktop.',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'room',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: "Room name to report (defaults to the hub's --room, usually main)",
          },
        ],
        responses: {
          200: {
            description: 'Connection URLs and room',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Connection' } } },
          },
          401: { description: 'Missing or invalid bearer token' },
          403: { description: 'Native administrators only' },
        },
      },
    },
    '/api/v1/agents': {
      get: {
        tags: ['v1'],
        summary: 'Agents online in a room, including their capability map',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'room', in: 'query', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'Agents online in the room',
            content: {
              'application/json': {
                schema: okSchema({
                  room: { type: 'string' },
                  count: { type: 'integer' },
                  peers: { type: 'array', items: agentInfoSchema, description: 'Agents online in the room (alias of agents)' },
                  agents: { type: 'array', items: agentInfoSchema },
                }),
              },
            },
          },
          400: { description: 'room query param required' },
          401: { description: 'Missing bearer token' },
        },
      },
    },
    '/api/v1/agents/{id}/metrics': {
      get: {
        tags: ['v1'],
        summary: 'Recent metrics events buffered by the hub',
        description:
          `Returns up to ${MAX_EVENTS_PER_TOPIC} events (5 min TTL) from the hub's ring buffer for the agent's ` +
          '`metrics` topic - the same events a WS `sub` with `since` would replay. ' +
          'The hub never queries the agent itself.',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          {
            name: 'room',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Required for room isolation; without it the hub token must match and all rooms are searched',
          },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: MAX_EVENTS_PER_TOPIC, default: MAX_EVENTS_PER_TOPIC } },
        ],
        responses: {
          200: {
            description: 'Buffered metrics events, oldest first',
            content: {
              'application/json': {
                schema: okSchema({
                  agent: agentInfoSchema,
                  room: { type: 'string' },
                  topic: { type: 'string', enum: ['metrics'] },
                  seq: { type: 'integer', nullable: true, description: 'Newest buffered seq' },
                  buffered: { type: 'integer' },
                  events: { type: 'array', items: metricEventSchema },
                  samples: { type: 'array', items: { type: 'object' }, description: 'MetricsSample payloads (alias of events[].data)' },
                }),
              },
            },
          },
          401: { description: 'Missing bearer token (or hub token required for cross-room lookup)' },
          404: { description: 'Agent not online / no buffered metrics' },
        },
      },
    },
    '/openapi.json': {
      get: {
        tags: ['meta'],
        summary: 'This document',
        responses: { 200: { description: 'OpenAPI 3 description of the hub API', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    },
  },
  'x-aiomne-ws': {
    endpoint: '/ws',
    protocolVersion: PROTOCOL_VERSION,
    summary:
      'JSON frames over one WebSocket. Start authentication within 10 s. Browsers use device.hello or link.open. ' +
      'Native administrators use hello. Invited computers use agent.claim once and agent.hello on each connection. ' +
      'A v2 hub rejects v1 agent hellos whose caps is an array instead of a capability->version object.',
    hello: {
      ui: { type: 'hello', role: 'ui', room: 'main', token: '<secret>', client: 'native-admin' },
      browser: { type: 'device.hello', id: '<paired device id>' },
      challenge: { type: 'device.challenge', nonce: '<per-connection nonce>' },
      authenticate: { type: 'device.auth', signature: '<base64url signature>' },
      pair: { type: 'link.open', kind: 'pair', id: '<invitation id>', proof: '<proof>', publicKey: '<base64url SPKI>' },
      agentClaim: { type: 'agent.claim', id: '<invitation id>', proof: '<proof>', publicKey: '<base64url SPKI>', name: '<computer name>' },
      agentReady: { type: 'agent.ready', id: '<invitation id>', box: '<sealed invitation>' },
      agentHello: { type: 'agent.hello', id: '<invitation id>' },
      agentChallenge: { type: 'agent.challenge', nonce: '<per-connection nonce>' },
      agentAuth: { type: 'agent.auth', signature: '<P-256 signature over aiomne.agent.v1/<id>/<nonce>, IEEE P1363, base64url>',
        agent: { caps: { 'device.pair': 1, e2e: 1 } } },
      share: { type: 'link.open', kind: 'share', id: '<share id>', proof: '<proof>' },
      agent: {
        type: 'hello',
        role: 'agent',
        room: 'main',
        token: '<secret>',
        agent: { id: 'uuid', name: 'desk-1', os: 'win32', arch: 'x64', tags: ['home'], version: '0.2.0', caps: { 'sys.info': 1, exec: 1 }, mode: 'plan' },
      },
      reply: { type: 'hello_ok', protocolVersion: PROTOCOL_VERSION, self: '<id>', peers: ['AgentInfo'] },
    },
    closeCodes: {
      4001: 'no hello in time',
      4002: 'missing room',
      4003: 'invalid credential or revoked device',
      4004: 'room not allowed',
      4005: 'invalid capability map or replaced machine connection',
      4100: 'invalid, used, replaced or revoked link',
      4101: 'share expired',
      4102: 'permissions changed, authenticate again',
    },
    clientToHub: ['hello', 'cmd {id, to, op, args}', 'sub {id, to, topic, args, since: last hub seq seen}', 'unsub {subId}', 'cancel {id}', 'ping {at?}'],
    hubToClient: [
      'hello_ok',
      'agent.sync (owner Agents only, refresh missing device grants)',
      'device.result {requestId, ok, devices, agents, expiresAt?, error?} (owner Agents only)',
      'peers',
      'cmd (forwards to agent, id replaced by routing id)',
      'result {id, ok, data?, error?, err?}',
      'sub_ok {id(ui id), subId(routing id), seq: next hub seq the UI will receive}',
      'event {subId, topic, seq: hub-assigned monotonic per agent+topic, data}',
      'gap {subId, from, to}',
      'error {error, code?}',
      'pong {at}',
    ],
    agentToHub: [
      'device.manage {action, requestId, ...} (owner Agents only, actions include agent.create, agent.grant, agent.revoke)',
      'result {id, ok, data?, error?, err?}',
      'sub_ok {id(routing id), subId, seq: ignored}',
      'event {subId(routing id), topic, seq: ignored — the hub assigns its own, data}',
      'ping',
      'error',
    ],
    hubOps: ['hub.peers', 'hub.ping', 'hub.info'],
    subscriptions: {
      flow:
        'UI sub -> hub allocates routing id (rid) and forwards sub{id:rid} -> agent replies sub_ok{id:rid,...} -> ' +
        'hub forwards sub_ok{id:uiId,subId:rid} to UI -> agent events {subId:rid} are forwarded unchanged -> ' +
        'UI unsub{subId:rid} is forwarded and the route dropped. On UI disconnect the hub unsubscribes everything that UI held.',
      replay:
        `The hub owns event seqs: every agent event gets the next monotonic seq per (agent, topic) and is buffered ` +
        `(last ${MAX_EVENTS_PER_TOPIC} events / ${RING_TTL_MS / 60_000} min); the agent's own seq is ignored, so the ` +
        'sequence stays monotonic across reconnects and re-subscriptions. `since` is the last hub seq the UI saw: ' +
        'the hub replays buffered events with seq > since after sub_ok, and if `since` is older than the ring\'s first-1 ' +
        'it first sends gap{subId, from: since, to: first-1} and then replays from `first`. sub_ok.seq is the first seq ' +
        'the UI will receive (first replayed seq, or the next live seq).',
      backpressure: `Events are dropped for a UI socket whose bufferedAmount exceeds ${UI_BACKPRESSURE_BYTES} bytes; a gap frame is sent once the socket drains.`,
    },
    errors: ['BAD_REQUEST', 'UNKNOWN_OP', 'UNKNOWN_AGENT', 'UNKNOWN_TOPIC', 'MODE_DENIED', 'NOT_FOUND', 'TIMEOUT', 'BUSY', 'UNSUPPORTED', 'INTERNAL'],
  },
} as const;
