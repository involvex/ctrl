import { ChannelManager } from '@involvex/ctrl-c';
import {
  assembleContextPreview,
  ingestAttachment,
  reindexWorkspaceVectors,
  searchKnowledgeHybrid,
} from '@involvex/ctrl-k';

// Simple rate limiter for expensive operations
const reindexRateLimit = new Map<string, number[]>();
function checkRateLimit(
  key: string,
  maxRequests = 5,
  windowMs = 60000
): boolean {
  const now = Date.now();
  const timestamps = reindexRateLimit.get(key) || [];
  const recent = timestamps.filter((t) => now - t < windowMs);
  if (recent.length >= maxRequests) {
    reindexRateLimit.set(key, recent);
    return false;
  }
  recent.push(now);
  reindexRateLimit.set(key, recent);
  return true;
}
import {
  mcpPersistPath,
  resolveMcpClientFromEnv,
  savePersistedMcp,
} from '@involvex/ctrl-m';
import {
  createEmbedderFromEnv,
  createLitertLmSidecarFromEnv,
  createLlamaSidecarFromEnv,
  createProviderRuntime,
  createRerankerFromEnv,
  listHfModelCatalog,
  probeOpenAiModels,
  type LitertLmSidecar,
  type LlamaSidecar,
} from '@involvex/ctrl-r';
import {
  clientControlMessageSchema,
  createAgentProfileInputSchema,
  createAttachmentInputSchema,
  createBackupInputSchema,
  restoreBackupInputSchema,
  createChannelInputSchema,
  createConversationInputSchema,
  renameConversationInputSchema,
  createMcpServerInputSchema,
  createMemoryInputSchema,
  createMessageInputSchema,
  createSkillInputSchema,
  upsertMessagesInputSchema,
  createWorkspaceInputSchema,
  healthResponseSchema,
  inboundWebhookSchema,
  knowledgeReindexInputSchema,
  knowledgeSearchInputSchema,
  pairingAckInputSchema,
  providerIdSchema,
  sendChannelMessageInputSchema,
  updateAgentProfileInputSchema,
  updateAttachmentInputSchema,
  updateMemoryInputSchema,
  updateProviderConfigInputSchema,
  updateSkillInputSchema,
  upsertIdentityInputSchema,
  workspaceExportSchema,
  type AgentEvent,
  type AgentProfile,
  type ChannelMessage,
  type CreateAttachmentInput,
  type HealthResponse,
  type KnowledgeHit,
  type LocalBackendInfo,
  type PairingAck,
  type UpdateAttachmentInput,
} from '@involvex/ctrl-s';
import { applySkillsToProfile, SkillStore } from '@involvex/ctrl-slash';
import {
  createApprovalGate,
  registerBuiltinTools,
  runAgentLoop,
  ToolRegistry,
} from '@involvex/ctrl-x';
import {
  BackupStore,
  ChannelStore,
  KnowledgeStore,
  openDatabase,
  readBlob,
  Store,
} from '@involvex/ctrl-z';
import path from 'node:path';
import {
  channelApprovalFallbackFromEnv,
  createApprovalBroker,
  createBrokeredApprovalGate,
} from './approval-broker';
import { gatewayTokenFromEnv, isAuthorized, isPublicPath } from './auth';
import { listLanGatewayUrls } from './lan';
import { demoAgentEvents } from './mock-stream';

/** Bind all interfaces so Expo / LAN clients can reach the gateway. */
const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 7331;
const VERSION = '0.0.1';
const CHUNK_DELAY_MS = 40;

/**
 * Prefer CTRL_A_HOST. Only honor generic HOST when it is an explicit bind address —
 * Windows/dev shells often set HOST to the machine name or 127.0.0.1.
 */
function resolveListenHost(): string {
  if (process.env['CTRL_A_HOST']) {
    return process.env['CTRL_A_HOST'];
  }
  const host = process.env['HOST'];
  if (
    host === '0.0.0.0' ||
    host === '127.0.0.1' ||
    host === '::' ||
    host === '::1'
  ) {
    return host;
  }
  return DEFAULT_HOST;
}

type SocketData =
  | { kind: 'demo' }
  | {
      kind: 'chat';
      conversationId: string;
      content: string;
      runId: string;
      abort: AbortController;
      approvals: ReturnType<typeof createApprovalGate>;
    }
  | {
      kind: 'approvals';
      workspaceId: string;
      subscriberId: string;
    };

function healthPayload(): HealthResponse {
  return healthResponseSchema.parse({
    ok: true,
    version: VERSION,
    service: 'ctrl-a',
  });
}

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    Vary: 'Origin',
  };
}

function withCors(req: Request, res: Response): Response {
  const headers = new Headers(res.headers);
  const cors = corsHeaders(req);
  headers.set(
    'Access-Control-Allow-Origin',
    cors['Access-Control-Allow-Origin']!
  );
  headers.set(
    'Access-Control-Allow-Methods',
    cors['Access-Control-Allow-Methods']!
  );
  headers.set(
    'Access-Control-Allow-Headers',
    cors['Access-Control-Allow-Headers']!
  );
  headers.set('Vary', cors['Vary']!);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function json(req: Request, data: unknown, status = 200): Response {
  return withCors(req, Response.json(data, { status }));
}

function resolveDataDir(): string {
  if (process.env['CTRL_DATA_DIR']) {
    return process.env['CTRL_DATA_DIR'];
  }
  // `bun run --filter @involvex/ctrl-a` uses packages/ctrl-a as cwd — keep DB at repo root.
  const cwd = process.cwd();
  const normalized = cwd.replaceAll('\\', '/');
  if (normalized.endsWith('/packages/ctrl-a')) {
    return path.join(cwd, '..', '..', 'data');
  }
  return path.join(cwd, 'data');
}

function isAddrInUse(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = 'code' in err ? String(err.code) : '';
  // Bun may omit code; only treat explicit EADDRINUSE (not every "Is port in use?" listen failure).
  return code === 'EADDRINUSE';
}

function resolveDbPath(): string {
  if (process.env['CTRL_DB_PATH']) {
    return process.env['CTRL_DB_PATH'];
  }
  return path.join(resolveDataDir(), 'app.db');
}

function resolveSandboxRoot(): string {
  if (process.env['CTRL_SANDBOX_ROOT']) {
    return process.env['CTRL_SANDBOX_ROOT'];
  }
  return path.join(resolveDataDir(), 'sandbox');
}

function decodeAttachmentBytes(
  input: Pick<CreateAttachmentInput, 'text' | 'contentBase64'>
): Uint8Array | null {
  if (typeof input.text === 'string') {
    return new TextEncoder().encode(input.text);
  }
  if (
    typeof input.contentBase64 === 'string' &&
    input.contentBase64.length > 0
  ) {
    return Uint8Array.from(Buffer.from(input.contentBase64, 'base64'));
  }
  return null;
}

function decodeUpdateAttachmentBytes(
  input: UpdateAttachmentInput
): Uint8Array | null {
  return decodeAttachmentBytes(input);
}

async function streamIterable(
  ws: {
    readyState: number;
    send: (data: string) => void;
  },
  events: AsyncIterable<AgentEvent> | Iterable<AgentEvent>,
  pace = false
): Promise<string> {
  let assembled = '';
  for await (const event of events) {
    if (ws.readyState !== 1) {
      return assembled;
    }
    ws.send(JSON.stringify(event));
    if (event.type === 'message.delta') {
      assembled += event.text;
    }
    if (pace) {
      await Bun.sleep(CHUNK_DELAY_MS);
    }
  }
  return assembled;
}

export type StartedGateway = {
  server: ReturnType<typeof Bun.serve>;
  shutdown: (reason?: string) => Promise<void>;
};

export async function startServer(): Promise<StartedGateway> {
  const host = resolveListenHost();
  const port = Number(
    process.env['PORT'] ?? process.env['CTRL_A_PORT'] ?? DEFAULT_PORT
  );
  const expectedToken = gatewayTokenFromEnv();
  const db = openDatabase(resolveDbPath());
  const store = new Store(db);
  const knowledge = new KnowledgeStore(db);
  const backups = new BackupStore(resolveDataDir(), store);

  // Create sidecars but do NOT await start here — broken PATH binaries
  // (e.g. Python uv "llama-server") used to block /healthz for 30s+.
  let llama: LlamaSidecar | null = createLlamaSidecarFromEnv();
  let litertLm: LitertLmSidecar | null = createLitertLmSidecarFromEnv();

  const providerRuntime = createProviderRuntime(process.env, {
    dataDir: resolveDataDir(),
  });
  const embedder = createEmbedderFromEnv(
    process.env,
    providerRuntime.getConfig()
  );
  const reranker = createRerankerFromEnv(
    process.env,
    providerRuntime.getConfig()
  );
  const sandboxRoot = resolveSandboxRoot();
  const dataDir = resolveDataDir();
  const mcpPath = mcpPersistPath(dataDir);
  const skillStore = new SkillStore(dataDir);
  const registry = new ToolRegistry();
  registerBuiltinTools(registry, sandboxRoot);
  const mcp = resolveMcpClientFromEnv({ persistPath: mcpPath });
  await mcp.connectConfigured();
  mcp.ensureDemoStubIfEmpty();
  mcp.mountOn(registry);

  const syncProfileTools = (current: AgentProfile): AgentProfile => {
    const names = registry.listNames();
    return store.updateAgentProfile(current.id, { toolNames: names });
  };

  let profile = syncProfileTools(
    store.ensureDefaultProfile(registry.listNames())
  );

  const effectiveProfile = (): AgentProfile =>
    applySkillsToProfile(profile, skillStore.list());

  const persistMcpAndReload = async (): Promise<void> => {
    savePersistedMcp(mcpPath, mcp.listServers());
    await mcp.reload(registry);
    profile = syncProfileTools(profile);
  };

  let lastPairingAck: PairingAck | null = null;
  const approvalBroker = createApprovalBroker();
  const channelApprovalFallback = channelApprovalFallbackFromEnv();

  const channels = new ChannelManager({
    store: new ChannelStore(db),
    onInbound: async (message: ChannelMessage) => {
      const channel = channels.getConfig(message.channelId);
      if (!channel) {
        return;
      }
      try {
        const title = `channel:${message.channelId}:${message.externalUserId}`;
        const existing = store
          .listConversations(channel.workspaceId)
          .find((c) => c.title === title);
        const conversation =
          existing ?? store.createConversation(channel.workspaceId, title);

        store.addMessage(conversation.id, 'user', message.text);
        const history = store.listMessages(conversation.id).map((m) => ({
          role: m.role,
          content: m.content,
        }));
        const runId = `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
        const abort = new AbortController();
        const approvals = createBrokeredApprovalGate(
          approvalBroker,
          {
            workspaceId: channel.workspaceId,
            conversationId: conversation.id,
            runId,
            source: 'channel',
            channelId: message.channelId,
          },
          { channelFallback: channelApprovalFallback }
        );
        store.appendAudit({
          workspaceId: channel.workspaceId,
          conversationId: conversation.id,
          runId,
          action: 'run.started',
          detail: { source: 'channel', channelId: message.channelId },
        });
        let assembled = '';
        for await (const event of runAgentLoop(
          {
            runId,
            messages: history,
            profile: effectiveProfile(),
            signal: abort.signal,
          },
          {
            provider: providerRuntime.getProvider(),
            registry,
            approvals,
            sandboxRoot,
          }
        )) {
          if (event.type === 'message.delta') {
            assembled += event.text;
          }
          auditFromEvent(store, event, {
            workspaceId: channel.workspaceId,
            conversationId: conversation.id,
            runId,
          });
        }
        if (assembled.trim().length > 0) {
          store.addMessage(conversation.id, 'assistant', assembled);
          channels.enqueue(message.channelId, {
            externalUserId: message.externalUserId,
            text: assembled,
          });
          await channels.processOutbox();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[ctrl-a] channel inbound agent failed (${message.channelId}): ${msg}\n`
        );
      }
    },
  });
  channels.startWorker(750);

  async function collectLocalBackends(): Promise<LocalBackendInfo[]> {
    const candidates: Array<{
      id: 'llama' | 'litert-lm';
      port: number;
      baseUrl: string;
      sidecar: LlamaSidecar | LitertLmSidecar | null;
    }> = [
      {
        id: 'llama',
        port: llama?.getPort() ?? 8080,
        baseUrl: llama?.getBaseUrl() ?? 'http://127.0.0.1:8080/v1',
        sidecar: llama,
      },
      {
        id: 'litert-lm',
        port: litertLm?.getPort() ?? 9379,
        baseUrl: litertLm?.getBaseUrl() ?? 'http://127.0.0.1:9379/v1',
        sidecar: litertLm,
      },
    ];
    const out: LocalBackendInfo[] = [];
    for (const c of candidates) {
      const sidecarState = c.sidecar?.getStatus().state;
      let running = sidecarState === 'running';
      let modelsPreview: string[] = [];
      if (!running) {
        const probe = await probeOpenAiModels(c.baseUrl);
        if (probe.ok) {
          running = true;
          modelsPreview = probe.models.slice(0, 8);
        }
      } else {
        const probe = await probeOpenAiModels(c.baseUrl);
        if (probe.ok) {
          modelsPreview = probe.models.slice(0, 8);
        }
      }
      out.push({
        id: c.id,
        port: c.port,
        running,
        baseUrl: c.baseUrl,
        modelsPreview,
        binFound: Boolean(c.sidecar),
        ...(c.id === 'llama' && !c.sidecar
          ? {
              installHint:
                'Install llama-server and set CTRL_LLAMA_BIN (or Start from desktop Host).',
            }
          : {}),
        ...(c.id === 'litert-lm' && !c.sidecar
          ? {
              installHint:
                'Install litert-lm and set CTRL_LITERT_LM_BIN (or Start from desktop Host).',
            }
          : {}),
      });
    }
    return out;
  }

  process.stderr.write(
    `[ctrl-a] provider ${providerRuntime.getProvider().id}\n`
  );
  process.stderr.write(
    `[ctrl-a] embeddings ${
      embedder ? `${embedder.id} (${embedder.model}, ${embedder.dims}d)` : 'off'
    }\n`
  );
  process.stderr.write(
    `[ctrl-a] rerank ${
      reranker ? `${reranker.id} (${reranker.model})` : 'off'
    }\n`
  );
  process.stderr.write(`[ctrl-a] tools ${registry.listNames().join(', ')}\n`);
  process.stderr.write(`[ctrl-a] sandbox ${sandboxRoot}\n`);
  process.stderr.write(
    `[ctrl-a] mcp ${
      mcp
        .listServers()
        .map((s) => s.id)
        .join(', ') || '(none)'
    }\n`
  );
  process.stderr.write(
    `[ctrl-a] auth ${expectedToken ? 'token-required' : 'open'}\n`
  );
  process.stderr.write(`[ctrl-a] db ${resolveDbPath()}\n`);

  let server: ReturnType<typeof Bun.serve<SocketData>>;
  try {
    server = Bun.serve<SocketData>({
      hostname: host,
      port,
      async fetch(req, srv) {
        const url = new URL(req.url);

        if (req.method === 'OPTIONS') {
          return withCors(req, new Response(null, { status: 204 }));
        }

        if (req.method === 'GET' && url.pathname === '/healthz') {
          return json(req, healthPayload());
        }

        if (!isPublicPath(url.pathname) && !isAuthorized(req, expectedToken)) {
          return json(req, { error: 'unauthorized' }, 401);
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/pairing') {
          const localBackends = await collectLocalBackends();
          return json(req, {
            required: Boolean(expectedToken),
            port,
            urls: listLanGatewayUrls(port),
            llama: llama?.getStatus() ?? { state: 'stopped' },
            localBackends,
            lastAck: lastPairingAck,
          });
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/pairing/ack') {
          const body = pairingAckInputSchema.parse(
            await req.json().catch(() => ({}))
          );
          lastPairingAck = {
            at: new Date().toISOString(),
            ...(body.label ? { label: body.label } : {}),
          };
          process.stderr.write(
            `[ctrl-a] pairing ack${body.label ? ` · ${body.label}` : ''}\n`
          );
          return json(req, { ok: true, lastAck: lastPairingAck });
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/tools') {
          return json(req, { items: registry.list() });
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/provider') {
          const localBackends = await collectLocalBackends();
          return json(req, providerRuntime.status(localBackends));
        }

        if (req.method === 'PATCH' && url.pathname === '/api/v1/provider') {
          const body = updateProviderConfigInputSchema.parse(await req.json());
          const status = providerRuntime.update(body);
          process.stderr.write(
            `[ctrl-a] provider → ${providerRuntime.getProvider().id}\n`
          );
          const localBackends = await collectLocalBackends();
          return json(req, { ...status, localBackends });
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/models') {
          const rawProvider = url.searchParams.get('provider');
          const provider = rawProvider
            ? providerIdSchema.parse(rawProvider)
            : undefined;
          const items = await providerRuntime.listModels(provider);
          return json(req, {
            provider: provider ?? providerRuntime.getConfig().active,
            items,
          });
        }

        if (
          req.method === 'GET' &&
          url.pathname === '/api/v1/models/catalog/hf'
        ) {
          return json(req, { items: listHfModelCatalog() });
        }

        const workspaceAttachments =
          /^\/api\/v1\/workspaces\/([^/]+)\/attachments$/.exec(url.pathname);
        if (workspaceAttachments) {
          const workspaceId = workspaceAttachments[1]!;
          if (!store.getWorkspace(workspaceId)) {
            return json(req, { error: 'workspace not found' }, 404);
          }
          if (req.method === 'GET') {
            return json(req, { items: knowledge.listAttachments(workspaceId) });
          }
          if (req.method === 'POST') {
            const body: unknown = await req.json();
            const input = createAttachmentInputSchema.parse(body);
            const bytes = decodeAttachmentBytes(input);
            if (!bytes) {
              return json(
                req,
                { error: 'text or contentBase64 required' },
                400
              );
            }
            const attachment = knowledge.createAttachment(
              workspaceId,
              input,
              bytes
            );
            const ingest = await ingestAttachment(knowledge, attachment, {
              embedder,
            });
            const ready = knowledge.getAttachment(attachment.id) ?? attachment;
            return json(
              req,
              {
                ...ready,
                embeddedCount: ingest.embeddedCount,
              },
              201
            );
          }
        }

        const attachmentBlob = /^\/api\/v1\/attachments\/([^/]+)\/blob$/.exec(
          url.pathname
        );
        if (attachmentBlob && req.method === 'GET') {
          const attachmentId = attachmentBlob[1]!;
          const existing = knowledge.getAttachment(attachmentId);
          if (!existing || existing.deletedAt != null) {
            return json(req, { error: 'attachment not found' }, 404);
          }
          try {
            const bytes = readBlob(knowledge.blobRoot, existing.blobPath);
            const body = new Uint8Array(bytes);
            const safeName = existing.filename
              .replace(/[^\w.-]+/g, '_')
              .slice(0, 120);
            return withCors(
              req,
              new Response(body, {
                status: 200,
                headers: {
                  'Content-Type':
                    existing.mimeType || 'application/octet-stream',
                  'Content-Length': String(body.byteLength),
                  'Content-Disposition': `attachment; filename="${safeName}"`,
                },
              })
            );
          } catch {
            return json(req, { error: 'blob not found' }, 404);
          }
        }

        const attachmentItem = /^\/api\/v1\/attachments\/([^/]+)$/.exec(
          url.pathname
        );
        if (attachmentItem) {
          const attachmentId = attachmentItem[1]!;
          const existing = knowledge.getAttachment(attachmentId);
          if (!existing) {
            return json(req, { error: 'attachment not found' }, 404);
          }
          if (req.method === 'PATCH') {
            const body: unknown = await req.json();
            const input = updateAttachmentInputSchema.parse(body);
            const bytes = decodeUpdateAttachmentBytes(input);
            const hasBody =
              typeof input.text === 'string' ||
              (typeof input.contentBase64 === 'string' &&
                input.contentBase64.length > 0);
            if (hasBody && !bytes) {
              return json(
                req,
                { error: 'text or contentBase64 required' },
                400
              );
            }
            if (
              !hasBody &&
              input.filename === undefined &&
              input.mimeType === undefined
            ) {
              return json(
                req,
                { error: 'filename, mimeType, or body required' },
                400
              );
            }
            const updated = knowledge.updateAttachment(
              attachmentId,
              input,
              bytes
            );
            if (!updated) {
              return json(req, { error: 'attachment not found' }, 404);
            }
            if (bytes) {
              const ingest = await ingestAttachment(knowledge, updated, {
                embedder,
                seedMemory: false,
              });
              const ready = knowledge.getAttachment(attachmentId) ?? updated;
              return json(req, {
                ...ready,
                embeddedCount: ingest.embeddedCount,
              });
            }
            return json(req, updated);
          }
          if (req.method === 'DELETE') {
            const deleted = knowledge.softDeleteAttachment(attachmentId);
            if (!deleted) {
              return json(req, { error: 'attachment not found' }, 404);
            }
            return json(req, deleted);
          }
        }

        const workspaceKnowledgeChunks =
          /^\/api\/v1\/workspaces\/([^/]+)\/knowledge\/chunks$/.exec(
            url.pathname
          );
        if (workspaceKnowledgeChunks && req.method === 'GET') {
          const workspaceId = workspaceKnowledgeChunks[1]!;
          if (!store.getWorkspace(workspaceId)) {
            return json(req, { error: 'workspace not found' }, 404);
          }
          const limitRaw = url.searchParams.get('limit');
          const limit = limitRaw ? Number(limitRaw) : undefined;
          const chunkOpts =
            Number.isFinite(limit) && limit && limit > 0
              ? { limit: Math.min(limit, 5000) }
              : undefined;
          return json(req, {
            items: knowledge.listChunks(workspaceId, chunkOpts),
          });
        }

        const workspaceKnowledgeReindex =
          /^\/api\/v1\/workspaces\/([^/]+)\/knowledge\/reindex$/.exec(
            url.pathname
          );
        if (workspaceKnowledgeReindex && req.method === 'POST') {
          const workspaceId = workspaceKnowledgeReindex[1]!;
          if (!store.getWorkspace(workspaceId)) {
            return json(req, { error: 'workspace not found' }, 404);
          }
          if (!embedder) {
            return json(req, { error: 'embeddings disabled' }, 409);
          }
          if (!checkRateLimit(`reindex:${workspaceId}`)) {
            return json(req, { error: 'rate limit exceeded' }, 429);
          }
          const body: unknown = await req.json().catch(() => ({}));
          const input = knowledgeReindexInputSchema.parse(body ?? {});
          try {
            const result = await reindexWorkspaceVectors(
              knowledge,
              embedder,
              workspaceId,
              {
                force: input.force ?? false,
                ...(input.limit ? { limit: input.limit } : {}),
              }
            );
            return json(req, result);
          } catch (err) {
            return json(
              req,
              { error: err instanceof Error ? err.message : String(err) },
              502
            );
          }
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/embeddings') {
          const workspaceId = url.searchParams.get('workspaceId');
          const model = embedder?.model;
          return json(req, {
            enabled: Boolean(embedder),
            provider: embedder?.id ?? 'off',
            model: embedder?.model ?? 'none',
            dims: embedder?.dims ?? 0,
            indexedChunks:
              workspaceId && model
                ? knowledge.countVectors(workspaceId, model)
                : 0,
            totalChunks: workspaceId ? knowledge.countChunks(workspaceId) : 0,
            ...(embedder
              ? {}
              : { hint: 'Set CTRL_EMBEDDINGS=hash|openai|llama|litert' }),
            rerank: {
              enabled: Boolean(reranker),
              provider: reranker?.id ?? 'off',
              model: reranker?.model ?? 'none',
            },
          });
        }

        // Cross-workspace knowledge search (optional workspaceIds filter).
        if (
          req.method === 'POST' &&
          url.pathname === '/api/v1/knowledge/search'
        ) {
          const body: unknown = await req.json();
          const input = knowledgeSearchInputSchema.parse(body);
          const allWorkspaces = store.listWorkspaces();
          const targetIds =
            input.workspaceIds && input.workspaceIds.length > 0
              ? input.workspaceIds
              : allWorkspaces.map((w) => w.id);
          const validIds = targetIds.filter((id) =>
            allWorkspaces.some((w) => w.id === id)
          );
          if (validIds.length === 0) {
            return json(req, { error: 'no valid workspaces' }, 400);
          }
          try {
            const merged: KnowledgeHit[] = [];
            for (const wsId of validIds) {
              const items = await searchKnowledgeHybrid(
                knowledge,
                embedder,
                wsId,
                input.query,
                {
                  ...(input.mode ? { mode: input.mode } : {}),
                  limit: input.limit ?? 8,
                  reranker,
                }
              );
              merged.push(...items);
            }
            // Sort by rank (lower is better) then truncate.
            merged.sort((a, b) => a.rank - b.rank);
            const limit = input.limit ?? 8;
            const items = merged.slice(0, limit);
            return json(req, {
              items,
              mode: input.mode ?? (embedder ? 'hybrid' : 'fts'),
              workspaces: validIds,
            });
          } catch (err) {
            return json(
              req,
              { error: err instanceof Error ? err.message : String(err) },
              502
            );
          }
        }

        const workspaceKnowledgeSearch =
          /^\/api\/v1\/workspaces\/([^/]+)\/knowledge\/search$/.exec(
            url.pathname
          );
        if (workspaceKnowledgeSearch && req.method === 'POST') {
          const workspaceId = workspaceKnowledgeSearch[1]!;
          if (!store.getWorkspace(workspaceId)) {
            return json(req, { error: 'workspace not found' }, 404);
          }
          const body: unknown = await req.json();
          const input = knowledgeSearchInputSchema.parse(body);
          try {
            const items = await searchKnowledgeHybrid(
              knowledge,
              embedder,
              workspaceId,
              input.query,
              {
                ...(input.mode ? { mode: input.mode } : {}),
                limit: input.limit ?? 8,
                reranker,
              }
            );
            return json(req, {
              items,
              mode: input.mode ?? (embedder ? 'hybrid' : 'fts'),
            });
          } catch (err) {
            return json(
              req,
              { error: err instanceof Error ? err.message : String(err) },
              502
            );
          }
        }

        const workspaceMemory = /^\/api\/v1\/workspaces\/([^/]+)\/memory$/.exec(
          url.pathname
        );
        if (workspaceMemory) {
          const workspaceId = workspaceMemory[1]!;
          if (!store.getWorkspace(workspaceId)) {
            return json(req, { error: 'workspace not found' }, 404);
          }
          if (req.method === 'GET') {
            const status = url.searchParams.get('status');
            return json(req, {
              items: knowledge.listMemory(
                workspaceId,
                status === 'active' ||
                  status === 'archived' ||
                  status === 'pending_review'
                  ? { status }
                  : undefined
              ),
            });
          }
          if (req.method === 'POST') {
            const body: unknown = await req.json();
            const input = createMemoryInputSchema.parse(body);
            return json(req, knowledge.createMemory(workspaceId, input), 201);
          }
        }

        const memoryItem = /^\/api\/v1\/memory\/([^/]+)$/.exec(url.pathname);
        if (memoryItem && req.method === 'PATCH') {
          const memoryId = memoryItem[1]!;
          const body: unknown = await req.json();
          const input = updateMemoryInputSchema.parse(body);
          const updated = knowledge.updateMemory(memoryId, input);
          if (!updated) {
            return json(req, { error: 'memory not found' }, 404);
          }
          return json(req, updated);
        }

        const workspaceContext =
          /^\/api\/v1\/workspaces\/([^/]+)\/context$/.exec(url.pathname);
        if (workspaceContext && req.method === 'GET') {
          const workspaceId = workspaceContext[1]!;
          if (!store.getWorkspace(workspaceId)) {
            return json(req, { error: 'workspace not found' }, 404);
          }
          const conversationId = url.searchParams.get('conversationId');
          const query = url.searchParams.get('q') ?? '';
          const recentMessages = conversationId
            ? store
                .listMessages(conversationId)
                .slice(-8)
                .map((m) => ({
                  role: m.role,
                  content: m.content,
                  createdAt: m.createdAt,
                }))
            : [];
          const pinnedMemory = knowledge.listPinnedMemory(workspaceId);
          const knowledgeHits =
            query.trim().length > 0
              ? await searchKnowledgeHybrid(
                  knowledge,
                  embedder,
                  workspaceId,
                  query,
                  { limit: 6, reranker }
                )
              : [];
          return json(
            req,
            assembleContextPreview({
              workspaceId,
              conversationId,
              recentMessages,
              pinnedMemory,
              knowledgeHits,
            })
          );
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/profiles') {
          return json(req, { items: store.listAgentProfiles() });
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/profiles') {
          const body: unknown = await req.json();
          const input = createAgentProfileInputSchema.parse(body);
          return json(req, store.createAgentProfile(input), 201);
        }

        const profileMatch = /^\/api\/v1\/profiles\/([^/]+)$/.exec(
          url.pathname
        );
        if (profileMatch && req.method === 'PATCH') {
          const profileId = profileMatch[1]!;
          const body: unknown = await req.json();
          const input = updateAgentProfileInputSchema.parse(body);
          try {
            return json(req, store.updateAgentProfile(profileId, input));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const status = message.includes('not found') ? 404 : 400;
            return json(req, { error: message }, status);
          }
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/audit') {
          const limit = Number(url.searchParams.get('limit') ?? 100);
          return json(req, { items: store.listAudit(limit) });
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/mcp/servers') {
          return json(req, { items: mcp.listServers() });
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/mcp/servers') {
          try {
            const body: unknown = await req.json();
            const input = createMcpServerInputSchema.parse(body);
            const saved = mcp.upsertServer({
              id: input.id,
              name: input.name,
              command: input.command ?? '',
              args: input.args ?? [],
            });
            await persistMcpAndReload();
            return json(req, saved, 201);
          } catch (err) {
            return json(
              req,
              {
                error: err instanceof Error ? err.message : String(err),
              },
              400
            );
          }
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/mcp/reload') {
          try {
            await persistMcpAndReload();
            return json(req, {
              ok: true,
              servers: mcp.listServers(),
              tools: registry.list(),
            });
          } catch (err) {
            return json(
              req,
              {
                error: err instanceof Error ? err.message : String(err),
              },
              500
            );
          }
        }

        const mcpServerMatch = /^\/api\/v1\/mcp\/servers\/([^/]+)$/.exec(
          url.pathname
        );
        if (mcpServerMatch && req.method === 'DELETE') {
          const serverId = decodeURIComponent(mcpServerMatch[1]!);
          if (!mcp.removeServer(serverId)) {
            return json(req, { error: 'mcp server not found' }, 404);
          }
          try {
            await persistMcpAndReload();
            return json(req, { ok: true });
          } catch (err) {
            return json(
              req,
              {
                error: err instanceof Error ? err.message : String(err),
              },
              500
            );
          }
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/skills') {
          return json(req, { items: skillStore.list() });
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/skills') {
          try {
            const body: unknown = await req.json();
            const input = createSkillInputSchema.parse(body);
            return json(req, skillStore.create(input), 201);
          } catch (err) {
            return json(
              req,
              {
                error: err instanceof Error ? err.message : String(err),
              },
              400
            );
          }
        }

        const skillMatch = /^\/api\/v1\/skills\/([^/]+)$/.exec(url.pathname);
        if (skillMatch && req.method === 'PATCH') {
          const skillId = decodeURIComponent(skillMatch[1]!);
          try {
            const body: unknown = await req.json();
            const input = updateSkillInputSchema.parse(body);
            return json(req, skillStore.update(skillId, input));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const status = message.includes('not found') ? 404 : 400;
            return json(req, { error: message }, status);
          }
        }

        if (skillMatch && req.method === 'DELETE') {
          const skillId = decodeURIComponent(skillMatch[1]!);
          try {
            if (!skillStore.delete(skillId)) {
              return json(req, { error: 'skill not found' }, 404);
            }
            return json(req, { ok: true });
          } catch (err) {
            return json(
              req,
              {
                error: err instanceof Error ? err.message : String(err),
              },
              400
            );
          }
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/workspaces') {
          return json(req, { items: store.listWorkspaces() });
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/workspaces') {
          const body: unknown = await req.json();
          const input = createWorkspaceInputSchema.parse(body);
          return json(req, store.createWorkspace(input.name), 201);
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/import') {
          const body: unknown = await req.json();
          const dump = workspaceExportSchema.parse(body);
          return json(req, store.importWorkspace(dump), 201);
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/backups') {
          return json(req, { items: backups.list() });
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/backups') {
          const body: unknown = await req.json().catch(() => ({}));
          try {
            const input = createBackupInputSchema.parse(body ?? {});
            return json(req, backups.create(input), 201);
          } catch (err) {
            return json(
              req,
              {
                error: err instanceof Error ? err.message : String(err),
              },
              400
            );
          }
        }

        const backupRestoreMatch =
          /^\/api\/v1\/backups\/([^/]+)\/restore$/.exec(url.pathname);
        if (backupRestoreMatch && req.method === 'POST') {
          const backupId = backupRestoreMatch[1]!;
          try {
            const body: unknown = await req.json().catch(() => ({}));
            const input = restoreBackupInputSchema.parse(body ?? {});
            const result = backups.restore(backupId, input);
            return json(req, {
              backupId: result.backupId,
              workspaceIds: result.workspaces.map((w) => w.id),
              items: result.workspaces,
            });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const status = message.includes('not found') ? 404 : 400;
            return json(req, { error: message }, status);
          }
        }

        const backupGetMatch = /^\/api\/v1\/backups\/([^/]+)$/.exec(
          url.pathname
        );
        if (backupGetMatch && req.method === 'GET') {
          const snap = backups.get(backupGetMatch[1]!);
          if (!snap) {
            return json(req, { error: 'backup not found' }, 404);
          }
          return json(req, snap);
        }

        const exportMatch = /^\/api\/v1\/workspaces\/([^/]+)\/export$/.exec(
          url.pathname
        );
        if (exportMatch && req.method === 'GET') {
          const workspaceId = exportMatch[1]!;
          try {
            return json(req, store.exportWorkspace(workspaceId));
          } catch {
            return json(req, { error: 'workspace not found' }, 404);
          }
        }

        const workspaceConversations =
          /^\/api\/v1\/workspaces\/([^/]+)\/conversations$/.exec(url.pathname);
        if (workspaceConversations) {
          const workspaceId = workspaceConversations[1]!;
          if (req.method === 'GET') {
            if (!store.getWorkspace(workspaceId)) {
              return json(req, { error: 'workspace not found' }, 404);
            }
            return json(req, {
              items: store.listConversations(workspaceId),
            });
          }
          if (req.method === 'POST') {
            const body: unknown = await req.json();
            const input = createConversationInputSchema.parse({
              ...(typeof body === 'object' && body !== null ? body : {}),
              workspaceId,
            });
            try {
              const conversation = store.createConversation(
                input.workspaceId,
                input.title ?? 'New chat'
              );
              return json(req, conversation, 201);
            } catch {
              return json(req, { error: 'workspace not found' }, 404);
            }
          }
        }

        const conversationById = /^\/api\/v1\/conversations\/([^/]+)$/.exec(
          url.pathname
        );
        if (conversationById) {
          const conversationId = conversationById[1]!;
          if (req.method === 'PATCH') {
            const existing = store.getConversation(conversationId);
            if (!existing) {
              return json(req, { error: 'conversation not found' }, 404);
            }
            const body: unknown = await req.json();
            const input = renameConversationInputSchema.parse(body);
            try {
              return json(
                req,
                store.renameConversation(conversationId, input.title)
              );
            } catch {
              return json(req, { error: 'conversation not found' }, 404);
            }
          }
        }

        const conversationMessages =
          /^\/api\/v1\/conversations\/([^/]+)\/messages$/.exec(url.pathname);
        if (conversationMessages) {
          const conversationId = conversationMessages[1]!;
          if (!store.getConversation(conversationId)) {
            return json(req, { error: 'conversation not found' }, 404);
          }
          if (req.method === 'GET') {
            return json(req, { items: store.listMessages(conversationId) });
          }
          if (req.method === 'POST') {
            const body: unknown = await req.json();
            const input = upsertMessagesInputSchema.parse(body);
            const items = input.items.map((item) =>
              store.upsertMessage({
                id: item.id,
                conversationId,
                role: item.role,
                content: item.content,
                createdAt: item.createdAt,
              })
            );
            return json(req, { items }, 201);
          }
        }

        if (url.pathname === '/ws/v1/demo') {
          const upgraded = srv.upgrade(req, { data: { kind: 'demo' } });
          if (upgraded) {
            return undefined;
          }
          return withCors(
            req,
            new Response('WebSocket upgrade failed', { status: 400 })
          );
        }

        const approvalsWs = /^\/ws\/v1\/workspaces\/([^/]+)\/approvals$/.exec(
          url.pathname
        );
        if (approvalsWs && req.method === 'GET') {
          const workspaceId = approvalsWs[1]!;
          if (!store.getWorkspace(workspaceId)) {
            return json(req, { error: 'workspace not found' }, 404);
          }
          const subscriberId = `aprsub_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
          const upgraded = srv.upgrade(req, {
            data: {
              kind: 'approvals',
              workspaceId,
              subscriberId,
            },
          });
          if (upgraded) {
            return undefined;
          }
          return withCors(
            req,
            new Response('WebSocket upgrade failed', { status: 400 })
          );
        }

        const chatWs = /^\/ws\/v1\/conversations\/([^/]+)\/runs$/.exec(
          url.pathname
        );
        if (chatWs && req.method === 'GET') {
          const conversationId = chatWs[1]!;
          const content = url.searchParams.get('content') ?? '';
          if (!content) {
            return json(req, { error: 'content query required' }, 400);
          }
          const conversation = store.getConversation(conversationId);
          if (!conversation) {
            return json(req, { error: 'conversation not found' }, 404);
          }
          const runId = `run_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
          const approvals = createBrokeredApprovalGate(approvalBroker, {
            workspaceId: conversation.workspaceId,
            conversationId,
            runId,
            source: 'chat',
          });
          const upgraded = srv.upgrade(req, {
            data: {
              kind: 'chat',
              conversationId,
              content,
              runId,
              abort: new AbortController(),
              approvals,
            },
          });
          if (upgraded) {
            return undefined;
          }
          return withCors(
            req,
            new Response('WebSocket upgrade failed', { status: 400 })
          );
        }

        const chatPost = /^\/api\/v1\/conversations\/([^/]+)\/runs$/.exec(
          url.pathname
        );
        if (chatPost && req.method === 'POST') {
          const conversationId = chatPost[1]!;
          const body: unknown = await req.json();
          const input = createMessageInputSchema.parse(body);
          if (input.role !== 'user') {
            return json(req, { error: 'role must be user' }, 400);
          }
          if (!store.getConversation(conversationId)) {
            return json(req, { error: 'conversation not found' }, 404);
          }
          return json(
            req,
            {
              wsPath: `/ws/v1/conversations/${conversationId}/runs?content=${encodeURIComponent(input.content)}`,
            },
            201
          );
        }

        const workspaceChannels =
          /^\/api\/v1\/workspaces\/([^/]+)\/channels$/.exec(url.pathname);
        if (workspaceChannels) {
          const workspaceId = workspaceChannels[1]!;
          if (!store.getWorkspace(workspaceId)) {
            return json(req, { error: 'workspace not found' }, 404);
          }
          if (req.method === 'GET') {
            return json(req, { items: channels.list(workspaceId) });
          }
          if (req.method === 'POST') {
            const body: unknown = await req.json();
            const input = createChannelInputSchema.parse(body);
            const created = await channels.create(workspaceId, input);
            return json(req, created, 201);
          }
        }

        const channelItem = /^\/api\/v1\/channels\/([^/]+)$/.exec(url.pathname);
        if (channelItem) {
          const channelId = channelItem[1]!;
          if (req.method === 'GET') {
            const item = channels.get(channelId);
            if (!item) {
              return json(req, { error: 'channel not found' }, 404);
            }
            return json(req, item);
          }
          if (req.method === 'DELETE') {
            try {
              await channels.deleteChannel(channelId);
              return json(req, { ok: true });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              const status = msg === 'channel not found' ? 404 : 400;
              return json(req, { error: msg }, status);
            }
          }
        }

        const channelStart = /^\/api\/v1\/channels\/([^/]+)\/start$/.exec(
          url.pathname
        );
        if (channelStart && req.method === 'POST') {
          try {
            return json(req, await channels.startChannel(channelStart[1]!));
          } catch (err) {
            return json(
              req,
              { error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }

        const channelStop = /^\/api\/v1\/channels\/([^/]+)\/stop$/.exec(
          url.pathname
        );
        if (channelStop && req.method === 'POST') {
          try {
            return json(req, await channels.stopChannel(channelStop[1]!));
          } catch (err) {
            return json(
              req,
              { error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }

        const channelSend = /^\/api\/v1\/channels\/([^/]+)\/send$/.exec(
          url.pathname
        );
        if (channelSend && req.method === 'POST') {
          const channelId = channelSend[1]!;
          const body: unknown = await req.json();
          const input = sendChannelMessageInputSchema.parse(body);
          try {
            const job = channels.enqueue(channelId, input);
            await channels.processOutbox();
            return json(
              req,
              channels.listOutbox(channelId).find((j) => j.id === job.id) ??
                job,
              201
            );
          } catch (err) {
            return json(
              req,
              { error: err instanceof Error ? err.message : String(err) },
              404
            );
          }
        }

        const channelMessages = /^\/api\/v1\/channels\/([^/]+)\/messages$/.exec(
          url.pathname
        );
        if (channelMessages && req.method === 'GET') {
          const channelId = channelMessages[1]!;
          if (!channels.get(channelId)) {
            return json(req, { error: 'channel not found' }, 404);
          }
          return json(req, { items: channels.listMessages(channelId) });
        }

        const channelOutbox = /^\/api\/v1\/channels\/([^/]+)\/outbox$/.exec(
          url.pathname
        );
        if (channelOutbox && req.method === 'GET') {
          const channelId = channelOutbox[1]!;
          if (!channels.get(channelId)) {
            return json(req, { error: 'channel not found' }, 404);
          }
          return json(req, { items: channels.listOutbox(channelId) });
        }

        const channelIdentities =
          /^\/api\/v1\/channels\/([^/]+)\/identities$/.exec(url.pathname);
        if (channelIdentities) {
          const channelId = channelIdentities[1]!;
          if (!channels.get(channelId)) {
            return json(req, { error: 'channel not found' }, 404);
          }
          if (req.method === 'GET') {
            return json(req, { items: channels.listIdentities(channelId) });
          }
          if (req.method === 'POST') {
            const body: unknown = await req.json();
            const input = upsertIdentityInputSchema.parse(body);
            return json(req, channels.upsertIdentity(channelId, input), 201);
          }
        }

        const hookMatch = /^\/hooks\/v1\/([^/]+)$/.exec(url.pathname);
        if (hookMatch && req.method === 'POST') {
          const channelId = hookMatch[1]!;
          const full = channels.getConfig(channelId);
          if (!full) {
            return json(req, { error: 'channel not found' }, 404);
          }
          const secret =
            typeof full.config['webhookSecret'] === 'string'
              ? full.config['webhookSecret']
              : null;
          if (secret) {
            const provided =
              req.headers.get('x-ctrl-webhook-secret') ??
              url.searchParams.get('secret');
            if (provided !== secret) {
              return json(req, { error: 'unauthorized' }, 401);
            }
          }
          const body: unknown = await req.json();
          const input = inboundWebhookSchema.parse(body);
          try {
            const message = await channels.handleInbound(channelId, input);
            return json(req, message, 201);
          } catch (err) {
            return json(
              req,
              { error: err instanceof Error ? err.message : String(err) },
              400
            );
          }
        }

        return json(req, { error: 'Not Found' }, 404);
      },
      websocket: {
        open(ws) {
          if (ws.data.kind === 'demo') {
            void (async () => {
              await streamIterable(ws, demoAgentEvents(), true);
              ws.close(1000, 'demo complete');
            })();
            return;
          }

          if (ws.data.kind === 'approvals') {
            const { workspaceId, subscriberId } = ws.data;
            approvalBroker.subscribe({
              id: subscriberId,
              workspaceId,
              send: (payload) => {
                if (ws.readyState === 1) {
                  ws.send(payload);
                }
              },
            });
            return;
          }

          if (ws.data.kind === 'chat') {
            const { conversationId, content, runId, abort, approvals } =
              ws.data;
            void (async () => {
              store.addMessage(conversationId, 'user', content);
              const conversation = store.getConversation(conversationId);
              store.appendAudit({
                workspaceId: conversation?.workspaceId,
                conversationId,
                runId,
                action: 'run.started',
              });

              const history = store.listMessages(conversationId).map((m) => ({
                role: m.role,
                content: m.content,
              }));

              let assembled = '';
              try {
                for await (const event of runAgentLoop(
                  {
                    runId,
                    messages: history,
                    profile: effectiveProfile(),
                    signal: abort.signal,
                  },
                  {
                    provider: providerRuntime.getProvider(),
                    registry,
                    approvals,
                    sandboxRoot,
                  }
                )) {
                  if (ws.readyState !== 1) {
                    break;
                  }
                  ws.send(JSON.stringify(event));
                  if (event.type === 'message.delta') {
                    assembled += event.text;
                  }
                  auditFromEvent(store, event, {
                    workspaceId: conversation?.workspaceId,
                    conversationId,
                    runId,
                  });
                }
              } catch (err) {
                const failed: AgentEvent = {
                  type: 'run.failed',
                  error: {
                    message: err instanceof Error ? err.message : String(err),
                  },
                };
                if (ws.readyState === 1) {
                  ws.send(JSON.stringify(failed));
                }
                store.appendAudit({
                  workspaceId: conversation?.workspaceId,
                  conversationId,
                  runId,
                  action: 'run.failed',
                  detail: failed.error,
                });
              }

              if (assembled.length > 0) {
                store.addMessage(conversationId, 'assistant', assembled);
              }
              ws.close(1000, 'run complete');
            })();
          }
        },
        message(ws, raw) {
          let parsed: unknown;
          try {
            parsed =
              typeof raw === 'string'
                ? JSON.parse(raw)
                : JSON.parse(new TextDecoder().decode(raw));
          } catch {
            return;
          }
          const msg = clientControlMessageSchema.safeParse(parsed);
          if (!msg.success) {
            return;
          }
          if (ws.data.kind === 'approvals') {
            if (msg.data.type === 'approval.resolve') {
              approvalBroker.resolve(msg.data.approvalId, msg.data.decision);
            }
            return;
          }
          if (ws.data.kind !== 'chat') {
            return;
          }
          if (msg.data.type === 'run.cancel') {
            ws.data.abort.abort(msg.data.reason ?? 'client cancel');
            return;
          }
          if (msg.data.type === 'approval.resolve') {
            ws.data.approvals.resolve(msg.data.approvalId, msg.data.decision);
            approvalBroker.resolve(msg.data.approvalId, msg.data.decision);
          }
        },
        close(ws) {
          if (ws.data.kind === 'approvals') {
            approvalBroker.unsubscribe(ws.data.subscriberId);
          }
        },
      },
    });
  } catch (err) {
    if (isAddrInUse(err)) {
      process.stderr.write(
        `[ctrl-a] port ${port} already in use on ${host}\n` +
          `[ctrl-a] stop the other gateway (desktop app, leftover bun, or prior br dev:gateway) or set PORT=…\n` +
          `[ctrl-a] Windows: Get-NetTCPConnection -LocalPort ${port} | % OwningProcess | Stop-Process -Force\n`
      );
      process.exit(1);
    }
    throw err;
  }

  const boundPort = Number(server.port);
  const lanUrls = listLanGatewayUrls(boundPort);
  process.stderr.write(`[ctrl-a] listening on http://${host}:${boundPort}\n`);
  if (host === '127.0.0.1' || host === '::1') {
    process.stderr.write(
      `[ctrl-a] warn: loopback only — use CTRL_A_HOST=0.0.0.0 for LAN/Expo\n`
    );
  }
  if (lanUrls.length > 0 && host !== '127.0.0.1' && host !== '::1') {
    process.stderr.write(`[ctrl-a] lan ${lanUrls.join(' ')}\n`);
  }
  process.stderr.write(`[ctrl-a] press Ctrl+C to stop\n`);

  // Sidecars start after /healthz is up so desktop can attach immediately.
  void (async () => {
    if (llama) {
      try {
        const { baseUrl } = await llama.start();
        process.env['CTRL_LLAMA_BASE_URL'] = baseUrl;
        process.env['CTRL_OPENAI_BASE_URL'] =
          process.env['CTRL_OPENAI_BASE_URL'] ?? baseUrl;
        process.env['CTRL_OPENAI_API_KEY'] =
          process.env['CTRL_OPENAI_API_KEY'] ??
          process.env['OPENAI_API_KEY'] ??
          'local';
        const patch: {
          active?: 'llama';
          llama: { baseUrl: string };
        } = { llama: { baseUrl } };
        if (!process.env['CTRL_PROVIDER']) {
          process.env['CTRL_PROVIDER'] = 'llama';
          patch.active = 'llama';
        }
        providerRuntime.update(patch);
        process.stderr.write(`[ctrl-a] llama-server ${baseUrl}\n`);
      } catch (err) {
        process.stderr.write(
          `[ctrl-a] llama-server failed: ${err instanceof Error ? err.message : String(err)}\n` +
            `[ctrl-a] hint: CTRL_LLAMA_BIN must be llama.cpp llama-server, not the Python uv tool\n`
        );
        llama = null;
      }
    }
    if (litertLm) {
      try {
        const { baseUrl } = await litertLm.start();
        process.env['CTRL_LITERT_LM_BASE_URL'] = baseUrl;
        process.env['CTRL_OPENAI_API_KEY'] =
          process.env['CTRL_OPENAI_API_KEY'] ??
          process.env['OPENAI_API_KEY'] ??
          'local';
        const patch: {
          active?: 'litert';
          litert: { baseUrl: string };
        } = { litert: { baseUrl } };
        if (!process.env['CTRL_PROVIDER']) {
          process.env['CTRL_PROVIDER'] = 'litert';
          patch.active = 'litert';
        }
        providerRuntime.update(patch);
        process.stderr.write(`[ctrl-a] litert-lm ${baseUrl}\n`);
      } catch (err) {
        process.stderr.write(
          `[ctrl-a] litert-lm failed: ${err instanceof Error ? err.message : String(err)}\n`
        );
        litertLm = null;
      }
    }
  })();

  let shuttingDown = false;
  const shutdown = async (reason = 'signal'): Promise<void> => {
    if (shuttingDown) {
      process.stderr.write(`[ctrl-a] force exit (second ${reason})\n`);
      process.exit(1);
    }
    shuttingDown = true;
    process.stderr.write(`[ctrl-a] shutting down (${reason})\n`);
    const forceTimer = setTimeout(() => {
      process.stderr.write(`[ctrl-a] force exit\n`);
      process.exit(1);
    }, 2500);
    try {
      channels.stopWorker();
      await mcp.close().catch(() => undefined);
      await llama?.stop().catch(() => undefined);
      await litertLm?.stop().catch(() => undefined);
      await Promise.resolve(server.stop(true));
      db.close();
    } catch (err) {
      process.stderr.write(
        `[ctrl-a] shutdown error: ${err instanceof Error ? err.message : String(err)}\n`
      );
    } finally {
      clearTimeout(forceTimer);
      process.exit(0);
    }
  };

  return { server, shutdown };
}

function auditFromEvent(
  store: Store,
  event: AgentEvent,
  ctx: {
    workspaceId?: string;
    conversationId: string;
    runId: string;
  }
): void {
  switch (event.type) {
    case 'tool.requested':
      store.appendAudit({
        ...ctx,
        action: 'tool.requested',
        detail: event.call,
      });
      break;
    case 'tool.started':
      store.appendAudit({
        ...ctx,
        action: 'tool.started',
        detail: { callId: event.callId },
      });
      break;
    case 'tool.completed':
      store.appendAudit({
        ...ctx,
        action: 'tool.completed',
        detail: { callId: event.callId, result: event.result },
      });
      break;
    case 'approval.requested':
      store.appendAudit({
        ...ctx,
        action: 'approval.requested',
        detail: {
          approvalId: event.approvalId,
          call: event.call,
          risk: event.risk,
        },
      });
      break;
    case 'approval.resolved':
      store.appendAudit({
        ...ctx,
        action: 'approval.resolved',
        detail: {
          approvalId: event.approvalId,
          decision: event.decision,
        },
      });
      if (event.decision !== 'approved') {
        store.appendAudit({
          ...ctx,
          action: 'tool.denied',
          detail: {
            approvalId: event.approvalId,
            decision: event.decision,
          },
        });
      }
      break;
    case 'run.completed':
      store.appendAudit({
        ...ctx,
        action: 'run.completed',
        detail: { finishReason: event.finishReason },
      });
      break;
    case 'run.failed':
      store.appendAudit({
        ...ctx,
        action: 'run.failed',
        detail: event.error,
      });
      break;
    case 'run.cancelled':
      store.appendAudit({
        ...ctx,
        action: 'run.cancelled',
        detail: { reason: event.reason },
      });
      break;
    default:
      break;
  }
}

if (import.meta.main) {
  const { shutdown } = await startServer();
  const onSignal = (signal: string) => {
    void shutdown(signal);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  // Windows Ctrl+Break / console close
  process.on('SIGBREAK', () => onSignal('SIGBREAK'));
  process.on('SIGHUP', () => onSignal('SIGHUP'));
}
