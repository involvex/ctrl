import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createBackup,
  createChannel,
  createConversation,
  createWorkspace,
  deleteChannel,
  exportWorkspace,
  renameConversation,
  getEmbeddingStatus,
  getProviderStatus,
  importWorkspace,
  inspectContext,
  listBackups,
  listChannels,
  listConversations,
  listHfModelCatalog,
  resolveHfCatalogQuant,
  createSkill,
  deleteMcpServer,
  deleteSkill,
  listMcpServers,
  listMemory,
  listMessages,
  listSkills,
  listTools,
  listModels,
  listWorkspaces,
  postChannelWebhook,
  reindexKnowledge,
  reloadMcp,
  restoreBackup,
  searchKnowledge,
  sendChannelMessage,
  setClientAuth,
  streamApprovals,
  streamChat,
  updateMemory,
  updateProviderConfig,
  updateSkill,
  upsertMcpServer,
  uploadAttachmentText,
  type ChannelPublic,
  type Conversation,
  type EmbeddingStatus,
  type HfModelCatalogEntry,
  type HostBackupManifest,
  type KnowledgeHit,
  type KnowledgeSearchMode,
  type McpServerInfo,
  type MemoryItem,
  type Message,
  type ProviderStatusResponse,
  type ApprovalSession,
  type RunSession,
  type SkillManifest,
  type Workspace,
} from '@involvex/ctrl-i';
import {
  workspaceExportSchema,
  type ProviderId,
  type ToolCall,
  type ToolDefinition,
} from '@involvex/ctrl-s';
import { Markdown } from './markdown';
import { PairQr } from './pair-qr';
import { BackupsPanel } from './panels/BackupsPanel';
import { ChannelsPanel } from './panels/ChannelsPanel';
import { ToolsPanel } from './panels/ToolsPanel';

type PendingApproval = {
  approvalId: string;
  call: ToolCall;
  risk: 'low' | 'high';
  timeoutMs: number;
  source?: 'chat' | 'channel';
  channelId?: string;
};

/** Narrow the `<select>` value without an unchecked cast. */
function toKnowledgeSearchMode(value: string): KnowledgeSearchMode {
  if (value === 'vector' || value === 'fts') {
    return value;
  }
  return 'hybrid';
}

/** Exclusive side panels — opening one closes the others. */
type DesktopPanel =
  | 'host'
  | 'conversations'
  | 'knowledge'
  | 'channels'
  | 'providers'
  | 'tools'
  | 'backups'
  | null;

type DesktopApi = {
  platform: string;
  getGatewayUrl: () => Promise<string>;
  getGatewayStatus: () => Promise<{
    state: string;
    url?: string;
    error?: string;
    attempt?: number;
  }>;
  getLanUrls: () => Promise<string[]>;
  getAutostart: () => Promise<{ openAtLogin: boolean }>;
  setAutostart: (next: {
    openAtLogin: boolean;
  }) => Promise<{ openAtLogin: boolean }>;
  getUpdateStatus: () => Promise<{
    state: string;
    reason?: string;
    version?: string;
    message?: string;
  }>;
  checkForUpdates: () => Promise<{ state: string }>;
  secretsAvailable: () => Promise<boolean>;
  getGatewayToken: () => Promise<string | null>;
  rotateGatewayToken: () => Promise<string | null>;
  setOpenAiKey: (key: string) => Promise<{ ok: boolean }>;
  hasOpenAiKey: () => Promise<boolean>;
  listLocalBackends: () => Promise<LocalBackendRow[]>;
  startLocalBackend: (id: string) => Promise<LocalBackendRow>;
  stopLocalBackend: (id: string) => Promise<LocalBackendRow>;
  setLocalBackendBin: (id: string, binPath: string) => Promise<{ ok: boolean }>;
  pickLocalBackendBin: (
    id: string
  ) => Promise<{ ok: boolean; path: string | null }>;
  downloadLocalBackendBin: (
    id: string,
    url: string
  ) => Promise<{ ok: boolean; path: string }>;
  downloadPinnedLocalBackendBin: (id: string) => Promise<{
    ok: boolean;
    path: string;
    skipped: boolean;
    reason?: string;
    version?: string;
    label?: string;
  }>;
  listLocalModels: () => Promise<{
    dir: string;
    files: string[];
    selectedPath: string | null;
    selectedFilename: string | null;
  }>;
  selectLocalModel: (
    filename: string
  ) => Promise<{ ok: boolean; path: string }>;
  downloadLocalModel: (
    id: string,
    url: string,
    filename: string
  ) => Promise<{ ok: boolean; path: string; skipped: boolean }>;
  onDownloadProgress?: (
    callback: (info: {
      id: string;
      downloaded: number;
      total?: number;
      percent?: number;
      done?: boolean;
    }) => void
  ) => () => void;
};

type LocalBackendRow = {
  id: string;
  port: number;
  running: boolean;
  baseUrl: string;
  modelsPreview: string[];
  binFound: boolean;
  binPath: string | null;
  modelPath: string | null;
  installHint: string;
  error?: string;
};

declare global {
  interface Window {
    ctrlGatewayUrl?: string;
    ctrlDesktop?: DesktopApi;
  }
}

export function App() {
  const [gatewayUrl, setGatewayUrl] = useState(
    window.ctrlGatewayUrl ?? 'starting…'
  );
  const [status, setStatus] = useState('starting');
  const [lanUrls, setLanUrls] = useState<string[]>([]);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [conversationItems, setConversationItems] = useState<Conversation[]>(
    []
  );
  const [conversationTitleDraft, setConversationTitleDraft] = useState('');
  const [renameConversationId, setRenameConversationId] = useState<
    string | null
  >(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] =
    useState<PendingApproval | null>(null);
  const [toolStatus, setToolStatus] = useState<string | null>(null);
  const [openPanel, setOpenPanel] = useState<DesktopPanel>(null);
  const [openAtLogin, setOpenAtLogin] = useState(false);
  const [secretsOk, setSecretsOk] = useState(false);
  const [gatewayToken, setGatewayToken] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [hasOpenAiKey, setHasOpenAiKey] = useState(false);
  const [openAiDraft, setOpenAiDraft] = useState('');
  const [updateLabel, setUpdateLabel] = useState('idle');
  const [knowledgeDraft, setKnowledgeDraft] = useState('');
  const [knowledgeFilename, setKnowledgeFilename] = useState('notes.md');
  const [knowledgeQuery, setKnowledgeQuery] = useState('');
  const [knowledgeMode, setKnowledgeMode] =
    useState<KnowledgeSearchMode>('hybrid');
  const [embeddingStatus, setEmbeddingStatus] =
    useState<EmbeddingStatus | null>(null);
  const [knowledgeHits, setKnowledgeHits] = useState<KnowledgeHit[]>([]);
  const [memoryItems, setMemoryItems] = useState<MemoryItem[]>([]);
  const [contextPreview, setContextPreview] = useState<string | null>(null);
  const [contextTokenEstimate, setContextTokenEstimate] = useState<
    number | null
  >(null);
  const [firstRunDismissed, setFirstRunDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('ctrl.firstRunDismissed') === '1';
    } catch {
      return false;
    }
  });
  const [channelItems, setChannelItems] = useState<ChannelPublic[]>([]);
  const [channelKind, setChannelKind] = useState<
    'webhook' | 'telegram' | 'discord' | 'slack'
  >('webhook');
  const [channelName, setChannelName] = useState('webhook');
  const [channelBotToken, setChannelBotToken] = useState('');
  const [channelAppToken, setChannelAppToken] = useState('');
  const [channelTestRecipient, setChannelTestRecipient] = useState('');
  const [binPathDrafts, setBinPathDrafts] = useState<Record<string, string>>(
    {}
  );
  const [backupItems, setBackupItems] = useState<HostBackupManifest[]>([]);
  const [backupLabel, setBackupLabel] = useState('manual');
  const [backupPassphrase, setBackupPassphrase] = useState('');
  const [providerStatus, setProviderStatus] =
    useState<ProviderStatusResponse | null>(null);
  const [localBackends, setLocalBackends] = useState<LocalBackendRow[]>([]);
  const [binDownloadId, setBinDownloadId] = useState<'llama' | 'litert-lm'>(
    'llama'
  );
  const [binDownloadUrl, setBinDownloadUrl] = useState('');
  const [downloadProgress, setDownloadProgress] = useState<{
    id: string;
    downloaded: number;
    total?: number;
    percent?: number;
    done?: boolean;
  } | null>(null);
  const [modelItems, setModelItems] = useState<
    Array<{ id: string; displayName?: string }>
  >([]);
  const [hfModels, setHfModels] = useState<HfModelCatalogEntry[]>([]);
  /** Selected quant id per HF catalog model id. */
  const [hfQuantByModelId, setHfQuantByModelId] = useState<
    Record<string, string>
  >({});
  const [localModelFiles, setLocalModelFiles] = useState<string[]>([]);
  const [selectedModelFilename, setSelectedModelFilename] = useState<
    string | null
  >(null);
  const [providerKeyDraft, setProviderKeyDraft] = useState('');
  const [providerModelDraft, setProviderModelDraft] = useState('');
  const [toolItems, setToolItems] = useState<ToolDefinition[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  const [skillItems, setSkillItems] = useState<SkillManifest[]>([]);
  const [mcpIdDraft, setMcpIdDraft] = useState('demo');
  const [mcpNameDraft, setMcpNameDraft] = useState('Demo MCP');
  const [mcpCommandDraft, setMcpCommandDraft] = useState('');
  const [mcpArgsDraft, setMcpArgsDraft] = useState('');
  const [skillIdDraft, setSkillIdDraft] = useState('');
  const [skillNameDraft, setSkillNameDraft] = useState('');
  const [skillDescriptionDraft, setSkillDescriptionDraft] = useState('');
  const [skillInstructionsDraft, setSkillInstructionsDraft] = useState('');
  const [skillToolsDraft, setSkillToolsDraft] = useState('');
  const [skillEditingId, setSkillEditingId] = useState<string | null>(null);
  const hostOpen = openPanel === 'host';
  const conversationsOpen = openPanel === 'conversations';
  const knowledgeOpen = openPanel === 'knowledge';
  const channelsOpen = openPanel === 'channels';
  const providersOpen = openPanel === 'providers';
  const toolsOpen = openPanel === 'tools';
  const backupsOpen = openPanel === 'backups';

  const togglePanel = useCallback(
    (panel: Exclude<DesktopPanel, null>, onOpen?: () => void) => {
      setOpenPanel((prev) => {
        if (prev === panel) {
          return null;
        }
        if (onOpen) {
          queueMicrotask(onOpen);
        }
        return panel;
      });
    },
    []
  );
  const sessionRef = useRef<RunSession | null>(null);
  const approvalsSessionRef = useRef<ApprovalSession | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const refreshLocalBackends = useCallback(async () => {
    const api = window.ctrlDesktop;
    if (!api?.listLocalBackends) {
      return;
    }
    try {
      const rows = await api.listLocalBackends();
      setLocalBackends(rows);
      setBinPathDrafts((prev) => {
        const next = { ...prev };
        for (const row of rows) {
          if (next[row.id] === undefined) {
            next[row.id] = row.binPath ?? '';
          }
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshLocalModels = useCallback(async () => {
    const api = window.ctrlDesktop;
    if (!api?.listLocalModels) {
      return;
    }
    try {
      const listed = await api.listLocalModels();
      setLocalModelFiles(listed.files);
      setSelectedModelFilename(listed.selectedFilename);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function refresh(): Promise<void> {
      const api = window.ctrlDesktop;
      if (!api) {
        return;
      }
      try {
        const [url, st, lan] = await Promise.all([
          api.getGatewayUrl(),
          api.getGatewayStatus(),
          api.getLanUrls(),
        ]);
        if (cancelled) {
          return;
        }
        setGatewayUrl(url);
        setStatus(st.state);
        setLanUrls(lan);
      } catch {
        if (!cancelled) {
          setStatus('unavailable');
        }
      }
    }

    void refresh();
    const id = window.setInterval(() => {
      void refresh();
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, []);

  useEffect(() => {
    const api = window.ctrlDesktop;
    if (!api?.onDownloadProgress) {
      return undefined;
    }
    const unsub = api.onDownloadProgress((info) => {
      setDownloadProgress(info);
      if (info.done) {
        void refreshLocalBackends();
        void refreshLocalModels();
        setTimeout(() => setDownloadProgress(null), 3000);
      }
    });
    return () => {
      unsub();
    };
  }, [refreshLocalBackends, refreshLocalModels]);

  useEffect(() => {
    const api = window.ctrlDesktop;
    if (!api?.getGatewayToken) {
      return;
    }
    void (async () => {
      try {
        const [available, token, autostart, update, keyed] = await Promise.all([
          api.secretsAvailable(),
          api.getGatewayToken(),
          api.getAutostart(),
          api.getUpdateStatus(),
          api.hasOpenAiKey(),
        ]);
        setSecretsOk(available);
        setGatewayToken(token);
        setOpenAtLogin(autostart.openAtLogin);
        setUpdateLabel(update.state);
        setHasOpenAiKey(keyed);
        if (token) {
          setClientAuth({ token });
        }
      } catch {
        // browser / non-electron preview
      }
    })();
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (status === 'running' && gatewayUrl.startsWith('http')) {
      void (async () => {
        try {
          const workspaces = await listWorkspaces(gatewayUrl);
          let ws = workspaces[0] ?? null;
          if (!ws) {
            ws = await createWorkspace(gatewayUrl, 'Local');
          }
          if (cancelled) {
            return;
          }
          setWorkspace(ws);
          let conversations = await listConversations(gatewayUrl, ws.id);
          let cv = conversations[0] ?? null;
          if (!cv) {
            cv = await createConversation(gatewayUrl, ws.id, 'Chat');
            conversations = await listConversations(gatewayUrl, ws.id);
          }
          if (cancelled) {
            return;
          }
          setConversationItems(conversations);
          setConversation(cv);
          setMessages(await listMessages(gatewayUrl, cv.id));
          setError(null);
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }
      })();
    }
    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, status]);

  useEffect(() => {
    if (!workspace || !gatewayUrl.startsWith('http')) {
      approvalsSessionRef.current?.close();
      approvalsSessionRef.current = null;
      return undefined;
    }
    approvalsSessionRef.current?.close();
    approvalsSessionRef.current = streamApprovals(gatewayUrl, workspace.id, {
      onEvent: (event) => {
        if (event.type === 'approval.requested' && event.source === 'channel') {
          setPendingApproval({
            approvalId: event.approvalId,
            call: event.call,
            risk: event.risk,
            timeoutMs: event.timeoutMs,
            source: 'channel',
            ...(event.channelId ? { channelId: event.channelId } : {}),
          });
        }
        if (event.type === 'approval.resolved' && event.source === 'channel') {
          setPendingApproval((prev) =>
            prev?.approvalId === event.approvalId ? null : prev
          );
        }
      },
      onError: (err) => {
        setError(err.message);
      },
    });
    return () => {
      approvalsSessionRef.current?.close();
      approvalsSessionRef.current = null;
    };
  }, [gatewayUrl, workspace]);

  useEffect(() => {
    const length = messages.length + (streaming ? 1 : 0);
    if (length === 0) {
      return;
    }
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, streaming]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && openPanel !== null) {
        setOpenPanel(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openPanel]);

  const refreshConversations = useCallback(async () => {
    if (!workspace || !gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      const items = await listConversations(gatewayUrl, workspace.id);
      setConversationItems(items);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [gatewayUrl, workspace]);

  const switchConversation = useCallback(
    async (next: Conversation) => {
      if (busy) {
        setError('finish or stop the current run before switching chats');
        return;
      }
      if (!gatewayUrl.startsWith('http')) {
        return;
      }
      try {
        setConversation(next);
        setMessages(await listMessages(gatewayUrl, next.id));
        setStreaming('');
        setPendingApproval(null);
        setError(null);
        setOpenPanel(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [busy, gatewayUrl]
  );

  const createDesktopConversation = useCallback(async () => {
    if (!workspace || !gatewayUrl.startsWith('http') || busy) {
      if (busy) {
        setError('finish or stop the current run before creating a chat');
      }
      return;
    }
    try {
      const title = conversationTitleDraft.trim() || 'New chat';
      const created = await createConversation(gatewayUrl, workspace.id, title);
      setConversationTitleDraft('');
      const items = await listConversations(gatewayUrl, workspace.id);
      setConversationItems(items);
      await switchConversation(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [busy, conversationTitleDraft, gatewayUrl, switchConversation, workspace]);

  const submitRenameConversation = useCallback(async () => {
    if (!renameConversationId || !gatewayUrl.startsWith('http')) {
      return;
    }
    const title = renameDraft.trim();
    if (!title) {
      return;
    }
    try {
      const updated = await renameConversation(
        gatewayUrl,
        renameConversationId,
        title
      );
      setRenameConversationId(null);
      setRenameDraft('');
      await refreshConversations();
      setConversation((prev) =>
        prev && prev.id === updated.id ? updated : prev
      );
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [gatewayUrl, refreshConversations, renameConversationId, renameDraft]);

  const refreshModels = useCallback(async () => {
    if (!gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      const listed = await listModels(gatewayUrl);
      setModelItems(listed.items);
    } catch {
      setModelItems([]);
    }
  }, [gatewayUrl]);

  const refreshHfModels = useCallback(async () => {
    if (!gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      const listed = await listHfModelCatalog(gatewayUrl);
      setHfModels(listed.items);
      setHfQuantByModelId((prev) => {
        const next = { ...prev };
        for (const item of listed.items) {
          const current = next[item.id];
          const valid =
            Boolean(current) &&
            (item.quantizations ?? []).some((q) => q.id === current);
          if (!valid) {
            next[item.id] =
              item.defaultQuant ?? item.quantizations?.[0]?.id ?? 'Q4_K_M';
          }
        }
        return next;
      });
    } catch {
      setHfModels([]);
    }
  }, [gatewayUrl]);

  const refreshProviders = useCallback(async () => {
    if (!gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      const provider = await getProviderStatus(gatewayUrl);
      setProviderStatus(provider);
      setProviderModelDraft(provider.model ?? '');
      await refreshLocalBackends();
      await refreshLocalModels();
      await refreshModels();
      await refreshHfModels();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [
    gatewayUrl,
    refreshLocalBackends,
    refreshLocalModels,
    refreshModels,
    refreshHfModels,
  ]);

  const refreshTools = useCallback(async () => {
    if (!gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      const [tools, servers, skills] = await Promise.all([
        listTools(gatewayUrl),
        listMcpServers(gatewayUrl),
        listSkills(gatewayUrl),
      ]);
      setToolItems(tools);
      setMcpServers(servers);
      setSkillItems(skills);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [gatewayUrl]);

  const selectProvider = useCallback(
    async (id: ProviderId) => {
      if (!gatewayUrl.startsWith('http')) {
        return;
      }
      try {
        const patch: Parameters<typeof updateProviderConfig>[1] = {
          active: id,
        };
        if (
          providerKeyDraft.trim() &&
          (id === 'openai' || id === 'zen' || id === 'kilo')
        ) {
          if (id === 'openai') {
            patch.openai = { apiKey: providerKeyDraft.trim() };
          } else if (id === 'zen') {
            patch.zen = { apiKey: providerKeyDraft.trim() };
          } else {
            patch.kilo = { apiKey: providerKeyDraft.trim() };
          }
        }
        if (providerModelDraft.trim()) {
          patch.model = providerModelDraft.trim();
        }
        const provider = await updateProviderConfig(gatewayUrl, patch);
        setProviderStatus(provider);
        setProviderKeyDraft('');
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [gatewayUrl, providerKeyDraft, providerModelDraft]
  );

  const send = useCallback(() => {
    if (
      !conversation ||
      !gatewayUrl.startsWith('http') ||
      busy ||
      draft.trim().length === 0
    ) {
      return;
    }
    const content = draft.trim();
    setDraft('');
    setBusy(true);
    setStreaming('');
    setError(null);
    setMessages((prev) => [
      ...prev,
      {
        id: `local_${Date.now()}`,
        conversationId: conversation.id,
        role: 'user',
        content,
        createdAt: Date.now(),
      },
    ]);

    sessionRef.current?.close();
    setPendingApproval(null);
    setToolStatus(null);
    sessionRef.current = streamChat(gatewayUrl, conversation.id, content, {
      onEvent: (event) => {
        if (event.type === 'message.delta') {
          setStreaming((prev) => prev + event.text);
        }
        if (event.type === 'tool.requested') {
          setToolStatus(`tool requested: ${event.call.name}`);
        }
        if (event.type === 'tool.started') {
          setToolStatus(`tool running…`);
        }
        if (event.type === 'tool.completed') {
          setToolStatus(`tool done`);
        }
        if (event.type === 'approval.requested') {
          setPendingApproval({
            approvalId: event.approvalId,
            call: event.call,
            risk: event.risk,
            timeoutMs: event.timeoutMs,
          });
        }
        if (event.type === 'approval.resolved') {
          setPendingApproval(null);
        }
        if (event.type === 'run.failed') {
          setError(event.error.message);
          setBusy(false);
          setStreaming('');
          setPendingApproval(null);
        }
        if (event.type === 'run.cancelled') {
          setError(event.reason ?? 'cancelled');
          setBusy(false);
          setPendingApproval(null);
        }
        if (event.type === 'run.completed') {
          setBusy(false);
          setPendingApproval(null);
        }
      },
      onError: (err) => {
        setError(err.message);
        setBusy(false);
      },
      onClose: () => {
        void (async () => {
          const items = await listMessages(gatewayUrl, conversation.id);
          setMessages(items);
          setStreaming('');
          setBusy(false);
          setPendingApproval(null);
          setToolStatus(null);
          sessionRef.current = null;
        })();
      },
    });
  }, [busy, conversation, draft, gatewayUrl]);

  const stop = useCallback(() => {
    sessionRef.current?.cancel('user stop');
    sessionRef.current = null;
    setPendingApproval(null);
    setBusy(false);
  }, []);

  const decide = useCallback(
    (decision: 'approved' | 'denied') => {
      if (!pendingApproval) {
        return;
      }
      if (pendingApproval.source === 'channel') {
        approvalsSessionRef.current?.resolveApproval(
          pendingApproval.approvalId,
          decision
        );
      } else if (sessionRef.current) {
        sessionRef.current.resolveApproval(
          pendingApproval.approvalId,
          decision
        );
      } else {
        approvalsSessionRef.current?.resolveApproval(
          pendingApproval.approvalId,
          decision
        );
      }
      setPendingApproval(null);
    },
    [pendingApproval]
  );

  const onExport = useCallback(async () => {
    if (!workspace || !gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      const dump = await exportWorkspace(gatewayUrl, workspace.id);
      const blob = new Blob([JSON.stringify(dump, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `ctrl-${workspace.name.replace(/\s+/g, '-')}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [gatewayUrl, workspace]);

  const onImportFile = useCallback(
    async (file: File) => {
      if (!gatewayUrl.startsWith('http')) {
        return;
      }
      try {
        const dump = workspaceExportSchema.parse(
          JSON.parse(await file.text()) as unknown
        );
        const ws = await importWorkspace(gatewayUrl, dump);
        setWorkspace(ws);
        const conversations = await listConversations(gatewayUrl, ws.id);
        const cv =
          conversations[0] ??
          (await createConversation(gatewayUrl, ws.id, 'Chat'));
        setConversation(cv);
        setMessages(await listMessages(gatewayUrl, cv.id));
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [gatewayUrl]
  );

  const refreshChannels = useCallback(async () => {
    if (!workspace || !gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      setChannelItems(await listChannels(gatewayUrl, workspace.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [gatewayUrl, workspace]);

  const refreshBackups = useCallback(async () => {
    if (!gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      setBackupItems(await listBackups(gatewayUrl));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [gatewayUrl]);

  const onCreateBackup = useCallback(async () => {
    if (!gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      const passphrase = backupPassphrase.trim();
      const createOpts: {
        label?: string;
        workspaceIds?: string[];
        passphrase?: string;
      } = {
        label: backupLabel.trim() || undefined,
        workspaceIds: workspace ? [workspace.id] : undefined,
      };
      if (passphrase.length >= 8) {
        createOpts.passphrase = passphrase;
      }
      await createBackup(gatewayUrl, createOpts);
      await refreshBackups();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [backupLabel, backupPassphrase, gatewayUrl, refreshBackups, workspace]);

  const onRestoreBackup = useCallback(
    async (id: string, encrypted: boolean) => {
      if (!gatewayUrl.startsWith('http')) {
        return;
      }
      try {
        const passphrase = backupPassphrase.trim();
        if (encrypted && passphrase.length < 8) {
          setError('enter passphrase (≥8 chars) to restore encrypted backup');
          return;
        }
        const restoreOpts: { passphrase?: string } = {};
        if (encrypted && passphrase) {
          restoreOpts.passphrase = passphrase;
        }
        const result = await restoreBackup(gatewayUrl, id, restoreOpts);
        const restored = result.items[0];
        if (restored) {
          setWorkspace(restored);
          const conversations = await listConversations(
            gatewayUrl,
            restored.id
          );
          const first = conversations[0] ?? null;
          setConversation(first);
          setMessages(first ? await listMessages(gatewayUrl, first.id) : []);
        }
        await refreshBackups();
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [backupPassphrase, gatewayUrl, refreshBackups]
  );

  const onCreateChannel = useCallback(async () => {
    if (!workspace || !gatewayUrl.startsWith('http')) {
      return;
    }
    if (
      (channelKind === 'telegram' || channelKind === 'discord') &&
      channelBotToken.trim().length === 0
    ) {
      setError(`${channelKind} bot token required`);
      return;
    }
    if (channelKind === 'slack') {
      if (channelBotToken.trim().length === 0) {
        setError('slack bot token required');
        return;
      }
      if (channelAppToken.trim().length === 0) {
        setError('slack app token (xapp) required for Socket Mode inbound');
        return;
      }
    }
    try {
      const config =
        channelKind === 'telegram' || channelKind === 'discord'
          ? { botToken: channelBotToken.trim() }
          : channelKind === 'slack'
            ? {
                botToken: channelBotToken.trim(),
                appToken: channelAppToken.trim(),
              }
            : undefined;
      await createChannel(gatewayUrl, workspace.id, {
        kind: channelKind,
        name: channelName.trim() || channelKind,
        ...(config ? { config } : {}),
      });
      setChannelBotToken('');
      setChannelAppToken('');
      await refreshChannels();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [
    channelAppToken,
    channelBotToken,
    channelKind,
    channelName,
    gatewayUrl,
    refreshChannels,
    workspace,
  ]);

  const onRemoveChannel = useCallback(
    async (channelId: string) => {
      if (!gatewayUrl.startsWith('http')) {
        return;
      }
      try {
        await deleteChannel(gatewayUrl, channelId);
        await refreshChannels();
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [gatewayUrl, refreshChannels]
  );

  const onTestChannel = useCallback(
    async (ch: ChannelPublic) => {
      if (!gatewayUrl.startsWith('http')) {
        return;
      }
      try {
        if (ch.kind === 'webhook') {
          await postChannelWebhook(gatewayUrl, ch.id, {
            externalUserId: 'desktop-test',
            text: 'ctrl channel test',
            displayName: 'Desktop',
          });
        } else {
          const recipient = channelTestRecipient.trim();
          if (!recipient) {
            setError(
              'enter a test recipient (Telegram chat id / Discord or Slack channel id) first'
            );
            return;
          }
          await sendChannelMessage(gatewayUrl, ch.id, {
            externalUserId: recipient,
            text: 'ctrl channel test',
          });
        }
        setError(null);
        setToolStatus(`channel test ok · ${ch.name}`);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [channelTestRecipient, gatewayUrl]
  );

  const onSaveBinPath = useCallback(
    async (id: string) => {
      const path = (binPathDrafts[id] ?? '').trim();
      if (!path) {
        setError('binary path required');
        return;
      }
      try {
        await window.ctrlDesktop?.setLocalBackendBin(id, path);
        await refreshLocalBackends();
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [binPathDrafts, refreshLocalBackends]
  );

  const onBrowseBinPath = useCallback(
    async (id: string) => {
      try {
        const result = await window.ctrlDesktop?.pickLocalBackendBin(id);
        if (result?.ok && result.path) {
          setBinPathDrafts((prev) => ({ ...prev, [id]: result.path! }));
          await refreshLocalBackends();
          setError(null);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [refreshLocalBackends]
  );

  const refreshKnowledge = useCallback(async () => {
    if (!workspace || !gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      setMemoryItems(await listMemory(gatewayUrl, workspace.id));
      setEmbeddingStatus(
        await getEmbeddingStatus(gatewayUrl, workspace.id).catch(() => null)
      );
      if (knowledgeQuery.trim()) {
        setKnowledgeHits(
          await searchKnowledge(
            gatewayUrl,
            workspace.id,
            knowledgeQuery.trim(),
            undefined,
            knowledgeMode
          )
        );
      }
      const ctx = await inspectContext(gatewayUrl, workspace.id, {
        conversationId: conversation?.id,
        q: knowledgeQuery.trim() || undefined,
      });
      setContextPreview(ctx.assembledPreview);
      setContextTokenEstimate(ctx.tokenEstimate ?? null);
      setContextTokenEstimate(ctx.tokenEstimate ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [conversation, gatewayUrl, knowledgeMode, knowledgeQuery, workspace]);

  const onReindexKnowledge = useCallback(async () => {
    if (!workspace || !gatewayUrl.startsWith('http')) {
      return;
    }
    try {
      await reindexKnowledge(gatewayUrl, workspace.id);
      await refreshKnowledge();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [gatewayUrl, refreshKnowledge, workspace]);

  const onIngestNote = useCallback(async () => {
    if (
      !workspace ||
      !gatewayUrl.startsWith('http') ||
      !knowledgeDraft.trim()
    ) {
      return;
    }
    try {
      await uploadAttachmentText(gatewayUrl, workspace.id, {
        filename: knowledgeFilename.trim() || 'notes.md',
        mimeType: 'text/markdown',
        text: knowledgeDraft,
        conversationId: conversation?.id,
      });
      setKnowledgeDraft('');
      await refreshKnowledge();
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [
    conversation,
    gatewayUrl,
    knowledgeDraft,
    knowledgeFilename,
    refreshKnowledge,
    workspace,
  ]);

  return (
    <div className="shell">
      <header className="top">
        <h1 className="brand">ctrl</h1>
        <p className="meta">
          gateway [{status}] → {gatewayUrl}
          {conversation ? ` · ${conversation.title}` : ''}
        </p>
        {lanUrls.length > 0 ? (
          <p className="meta lan">LAN: {lanUrls.join(' · ')}</p>
        ) : null}
        <div className="actions">
          <button
            type="button"
            className={`ghost-btn${hostOpen ? ' ghost-btn-active' : ''}`}
            onClick={() => {
              togglePanel('host', () => {
                void refreshLocalBackends();
              });
            }}
          >
            host
          </button>
          <button
            type="button"
            className={`ghost-btn${conversationsOpen ? ' ghost-btn-active' : ''}`}
            onClick={() => {
              togglePanel('conversations', () => {
                void refreshConversations();
              });
            }}
          >
            chats
          </button>
          <button
            type="button"
            className={`ghost-btn${knowledgeOpen ? ' ghost-btn-active' : ''}`}
            onClick={() => {
              togglePanel('knowledge', () => {
                void refreshKnowledge();
              });
            }}
          >
            knowledge
          </button>
          <button
            type="button"
            className={`ghost-btn${channelsOpen ? ' ghost-btn-active' : ''}`}
            onClick={() => {
              togglePanel('channels', () => {
                void refreshChannels();
              });
            }}
          >
            channels
          </button>
          <button
            type="button"
            className={`ghost-btn${providersOpen ? ' ghost-btn-active' : ''}`}
            onClick={() => {
              togglePanel('providers', () => {
                void refreshProviders();
              });
            }}
          >
            providers
          </button>
          <button
            type="button"
            className={`ghost-btn${toolsOpen ? ' ghost-btn-active' : ''}`}
            onClick={() => {
              togglePanel('tools', () => {
                void refreshTools();
              });
            }}
          >
            tools
          </button>
          <button
            type="button"
            className={`ghost-btn${backupsOpen ? ' ghost-btn-active' : ''}`}
            onClick={() => {
              togglePanel('backups', () => {
                void refreshBackups();
              });
            }}
          >
            backups
          </button>
          <button type="button" className="ghost-btn" onClick={onExport}>
            export
          </button>
          <button
            type="button"
            className="ghost-btn"
            onClick={() => fileRef.current?.click()}
          >
            import
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="application/json,.json"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                void onImportFile(file);
              }
              e.target.value = '';
            }}
          />
        </div>
      </header>

      {conversationsOpen ? (
        <aside className="host-panel knowledge-panel host-panel-scroll">
          <section className="host-section">
            <p className="host-title">conversations</p>
            <p className="meta">
              Host threads in this workspace. Switching is blocked while a run
              is busy.
            </p>
            <div className="host-row">
              <input
                className="host-input"
                value={conversationTitleDraft}
                onChange={(e) => {
                  setConversationTitleDraft(e.target.value);
                }}
                placeholder="new chat title"
                disabled={busy}
              />
              <button
                type="button"
                className="demo-btn"
                disabled={busy || !workspace}
                onClick={() => {
                  void createDesktopConversation();
                }}
              >
                new
              </button>
            </div>
            <ul className="host-card-list">
              {conversationItems.map((item) => (
                <li key={item.id} className="host-card">
                  {renameConversationId === item.id ? (
                    <div className="host-row">
                      <input
                        className="host-input"
                        value={renameDraft}
                        onChange={(e) => {
                          setRenameDraft(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            void submitRenameConversation();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="demo-btn"
                        onClick={() => {
                          void submitRenameConversation();
                        }}
                      >
                        save
                      </button>
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => {
                          setRenameConversationId(null);
                          setRenameDraft('');
                        }}
                      >
                        cancel
                      </button>
                    </div>
                  ) : (
                    <div className="host-row">
                      <button
                        type="button"
                        className={`ghost-btn${conversation?.id === item.id ? ' ghost-btn-active' : ''}`}
                        disabled={busy && conversation?.id !== item.id}
                        onClick={() => {
                          void switchConversation(item);
                        }}
                      >
                        {item.title}
                      </button>
                      <button
                        type="button"
                        className="ghost-btn"
                        onClick={() => {
                          setRenameConversationId(item.id);
                          setRenameDraft(item.title);
                        }}
                      >
                        rename
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </aside>
      ) : null}

      {hostOpen ? (
        <aside className="host-panel host-panel-scroll">
          <section className="host-section">
            <p className="host-title">desktop host</p>
            <label className="host-row">
              <input
                type="checkbox"
                checked={openAtLogin}
                onChange={(e) => {
                  const next = e.target.checked;
                  setOpenAtLogin(next);
                  void window.ctrlDesktop?.setAutostart({ openAtLogin: next });
                }}
              />
              open at login
            </label>
            <p className="meta">
              safeStorage: {secretsOk ? 'available' : 'unavailable'} · updates:{' '}
              {updateLabel}
            </p>
            {updateLabel === 'disabled' ? (
              <p className="meta">updates disabled while running from source</p>
            ) : (
              <div className="host-row">
                <button
                  type="button"
                  className="ghost-btn"
                  onClick={() => {
                    void window.ctrlDesktop?.checkForUpdates().then((s) => {
                      setUpdateLabel(s.state);
                      return undefined;
                    });
                  }}
                >
                  check updates
                </button>
              </div>
            )}
          </section>

          <section className="host-section">
            <p className="host-title">pairing token</p>
            <p className="meta">
              {gatewayToken
                ? showToken
                  ? gatewayToken
                  : `${gatewayToken.slice(0, 10)}…`
                : '(none)'}
            </p>
            <div className="host-row">
              <button
                type="button"
                className="ghost-btn"
                onClick={() => setShowToken((v) => !v)}
                disabled={!gatewayToken}
              >
                {showToken ? 'hide' : 'reveal'}
              </button>
              <button
                type="button"
                className="ghost-btn"
                disabled={!gatewayToken}
                onClick={() => {
                  if (gatewayToken) {
                    void navigator.clipboard.writeText(gatewayToken);
                  }
                }}
              >
                copy
              </button>
              <button
                type="button"
                className="ghost-btn"
                onClick={() => {
                  void window.ctrlDesktop?.rotateGatewayToken().then((t) => {
                    setGatewayToken(t);
                    if (t) {
                      setClientAuth({ token: t });
                    }
                    setError(
                      'Token rotated — restart the app so the gateway picks it up.'
                    );
                    return undefined;
                  });
                }}
              >
                rotate
              </button>
            </div>
          </section>

          <section className="host-section">
            <p className="host-title">openai key</p>
            <p className="meta">
              {hasOpenAiKey ? 'saved in safeStorage' : 'not set'}
            </p>
            <div className="host-row">
              <input
                className="host-input"
                type="password"
                placeholder="sk-… (saved encrypted)"
                value={openAiDraft}
                onChange={(e) => setOpenAiDraft(e.target.value)}
              />
              <button
                type="button"
                className="ghost-btn"
                disabled={openAiDraft.trim().length === 0}
                onClick={() => {
                  void window.ctrlDesktop
                    ?.setOpenAiKey(openAiDraft.trim())
                    .then(() => {
                      setHasOpenAiKey(true);
                      setOpenAiDraft('');
                      setError(
                        'API key saved — restart the app to apply to the gateway.'
                      );
                      return undefined;
                    });
                }}
              >
                save key
              </button>
            </div>
          </section>
          <section className="host-section">
            <p className="host-title">phone pair</p>
            {gatewayToken ? (
              <>
                <PairQr
                  gatewayUrl={
                    lanUrls[0] ??
                    (gatewayUrl.startsWith('http')
                      ? gatewayUrl
                      : 'http://127.0.0.1:7331')
                  }
                  token={gatewayToken}
                />
                <div className="host-row">
                  <button
                    type="button"
                    className="ghost-btn"
                    disabled={
                      lanUrls.length === 0 && !gatewayUrl.startsWith('http')
                    }
                    onClick={() => {
                      const url =
                        lanUrls[0] ??
                        (gatewayUrl.startsWith('http') ? gatewayUrl : '');
                      if (url) {
                        void navigator.clipboard.writeText(url);
                      }
                    }}
                  >
                    copy LAN URL
                  </button>
                  <span className="meta">
                    {lanUrls[0] ??
                      '(no Wi‑Fi/Ethernet IP — phone cannot use 127.0.0.1)'}
                  </span>
                </div>
                {lanUrls.length === 0 ? (
                  <p className="meta warn">
                    No LAN IP detected — phone needs the PC Wi‑Fi/Ethernet
                    address. Windows firewall: allow inbound TCP on the gateway
                    port (usually 7331).
                  </p>
                ) : null}
              </>
            ) : (
              <p className="meta">
                pairing token required before QR is available
              </p>
            )}
          </section>

          <section className="host-section">
            <p className="host-title">local models</p>
            <p className="meta">
              Set your own binary paths (llama.cpp llama-server / litert-lm),
              then start. Prefer llama.cpp — not the Python uv llama-server.
            </p>
            <div className="host-row">
              <button
                type="button"
                className="ghost-btn"
                onClick={() => {
                  void refreshLocalBackends();
                }}
              >
                detect
              </button>
            </div>
            {localBackends.length === 0 ? (
              <p className="meta warn">
                Tap detect, or browse to a binary path below after detect fills
                rows.
              </p>
            ) : null}
            <ul className="host-card-list">
              {localBackends.map((b) => (
                <li key={b.id} className="host-card">
                  <div className="host-card-head">
                    <code>{b.id}</code>
                    <span className="meta">
                      :{b.port} · {b.running ? 'running' : 'stopped'}
                      {b.modelsPreview.length > 0
                        ? ` · ${b.modelsPreview.slice(0, 3).join(', ')}`
                        : ''}
                    </span>
                  </div>
                  {b.id === 'llama' && b.modelPath ? (
                    <p className="meta">GGUF -m: {b.modelPath}</p>
                  ) : null}
                  <div className="host-row">
                    <input
                      className="host-input"
                      value={binPathDrafts[b.id] ?? b.binPath ?? ''}
                      onChange={(e) => {
                        const value = e.target.value;
                        setBinPathDrafts((prev) => ({
                          ...prev,
                          [b.id]: value,
                        }));
                      }}
                      placeholder={`path to ${b.id} binary`}
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => {
                        void onBrowseBinPath(b.id);
                      }}
                    >
                      browse
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => {
                        void onSaveBinPath(b.id);
                      }}
                    >
                      save path
                    </button>
                  </div>
                  <div className="host-row">
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={!b.binFound || b.running}
                      onClick={() => {
                        void (async () => {
                          const row =
                            await window.ctrlDesktop?.startLocalBackend(b.id);
                          if (row) {
                            await refreshLocalBackends();
                            const active =
                              b.id === 'llama' ? 'llama' : 'litert';
                            await updateProviderConfig(gatewayUrl, {
                              active,
                              ...(b.id === 'llama'
                                ? { llama: { baseUrl: row.baseUrl } }
                                : { litert: { baseUrl: row.baseUrl } }),
                            });
                            await refreshProviders();
                          }
                        })();
                      }}
                    >
                      start
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={!b.running}
                      onClick={() => {
                        void (async () => {
                          await window.ctrlDesktop?.stopLocalBackend(b.id);
                          await refreshLocalBackends();
                        })();
                      }}
                    >
                      stop
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={!b.running}
                      onClick={() => {
                        void (async () => {
                          const active = b.id === 'llama' ? 'llama' : 'litert';
                          await updateProviderConfig(gatewayUrl, {
                            active,
                            ...(b.id === 'llama'
                              ? { llama: { baseUrl: b.baseUrl } }
                              : { litert: { baseUrl: b.baseUrl } }),
                          });
                          await refreshProviders();
                        })();
                      }}
                    >
                      use
                    </button>
                  </div>
                  {!b.binFound ? (
                    <p className="meta warn">{b.installHint}</p>
                  ) : null}
                  {b.error ? <p className="meta warn">{b.error}</p> : null}
                </li>
              ))}
            </ul>
            <p className="host-title">download binary</p>
            <p className="meta">
              Known-good pins (sha256-verified). Skips when CTRL_LLAMA_BIN /
              CTRL_LITERT_LM_BIN already points at a file. No silent background
              fetch.
            </p>
            <div className="host-row">
              <select
                className="host-input host-input-narrow"
                value={binDownloadId}
                onChange={(e) =>
                  setBinDownloadId(
                    e.target.value === 'litert-lm' ? 'litert-lm' : 'llama'
                  )
                }
              >
                <option value="llama">llama</option>
                <option value="litert-lm">litert-lm</option>
              </select>
              <button
                type="button"
                className="ghost-btn"
                onClick={() => {
                  void (async () => {
                    try {
                      setError(null);
                      setDownloadProgress({
                        id: binDownloadId,
                        downloaded: 0,
                      });
                      const result =
                        await window.ctrlDesktop?.downloadPinnedLocalBackendBin(
                          binDownloadId
                        );
                      await refreshLocalBackends();
                      if (result?.skipped) {
                        setDownloadProgress({
                          id: binDownloadId,
                          downloaded: 0,
                          percent: 100,
                          done: true,
                        });
                      }
                    } catch (err) {
                      setError(
                        err instanceof Error ? err.message : String(err)
                      );
                      setDownloadProgress(null);
                    }
                  })();
                }}
              >
                download known-good
              </button>
            </div>
            <div className="host-row">
              <input
                className="host-input"
                value={binDownloadUrl}
                onChange={(e) => setBinDownloadUrl(e.target.value)}
                placeholder="or paste a custom binary URL"
              />
              <button
                type="button"
                className="ghost-btn"
                disabled={!binDownloadUrl.trim()}
                onClick={() => {
                  void (async () => {
                    try {
                      setDownloadProgress({
                        id: binDownloadId,
                        downloaded: 0,
                      });
                      await window.ctrlDesktop?.downloadLocalBackendBin(
                        binDownloadId,
                        binDownloadUrl.trim()
                      );
                      await refreshLocalBackends();
                    } catch (err) {
                      setError(
                        err instanceof Error ? err.message : String(err)
                      );
                      setDownloadProgress(null);
                    }
                  })();
                }}
              >
                download URL
              </button>
            </div>
            {downloadProgress && downloadProgress.id === binDownloadId ? (
              <p className="meta">
                {downloadProgress.done
                  ? 'download done'
                  : downloadProgress.percent !== undefined
                    ? `${downloadProgress.percent}% (${Math.round(downloadProgress.downloaded / 1024 / 1024)} MB)`
                    : `${Math.round(downloadProgress.downloaded / 1024 / 1024)} MB downloaded`}
              </p>
            ) : null}
          </section>
        </aside>
      ) : null}

      {providersOpen ? (
        <aside className="host-panel knowledge-panel">
          <p className="host-title">providers</p>
          <p className="meta">
            active · {providerStatus?.active ?? '…'}
            {providerStatus?.model ? ` · model ${providerStatus.model}` : ''}
          </p>
          <div className="host-row">
            <input
              className="host-input"
              placeholder="API key (zen / kilo / openai)"
              type="password"
              value={providerKeyDraft}
              onChange={(e) => setProviderKeyDraft(e.target.value)}
            />
            <input
              className="host-input"
              placeholder="model id"
              value={providerModelDraft}
              onChange={(e) => setProviderModelDraft(e.target.value)}
            />
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                void refreshProviders();
              }}
            >
              refresh
            </button>
          </div>
          <ul className="knowledge-list">
            {(providerStatus?.providers ?? []).map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className="ghost-btn"
                  disabled={!p.available && p.id !== 'mock'}
                  onClick={() => {
                    void selectProvider(p.id);
                  }}
                >
                  {p.id === providerStatus?.active ? '●' : '○'} {p.label}
                </button>{' '}
                <span className="meta">
                  {p.kind}
                  {p.configured ? ' · configured' : ' · needs key'}
                  {p.unavailableReason ? ` · ${p.unavailableReason}` : ''}
                </span>
              </li>
            ))}
          </ul>
          <p className="host-title">model browser</p>
          <p className="meta">
            Models from the active OpenAI-compatible endpoint
            {providerStatus?.active ? ` (${providerStatus.active})` : ''}.
          </p>
          <div className="host-row">
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                void refreshModels();
              }}
            >
              refresh models
            </button>
          </div>
          <ul className="knowledge-list">
            {modelItems.length === 0 ? (
              <li className="meta">no models listed — start a local backend</li>
            ) : (
              modelItems.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={() => {
                      void (async () => {
                        setProviderModelDraft(m.id);
                        const provider = await updateProviderConfig(
                          gatewayUrl,
                          { model: m.id }
                        );
                        setProviderStatus(provider);
                      })();
                    }}
                  >
                    {providerStatus?.model === m.id ? '●' : '○'}{' '}
                    {m.displayName ?? m.id}
                  </button>
                </li>
              ))
            )}
          </ul>
          <p className="meta">
            zen → opencode.ai/zen · kilo → ai-gateway.kilo.ai · llama → :8080 ·
            litert → litert-lm :9379 (PC) / on-device (phone)
          </p>

          <p className="host-title">HF model catalog</p>
          <p className="meta">
            Pick a quant, download the GGUF into userData/models/, then Host →
            local models → Start llama. Selected file is passed as -m.
          </p>
          <div className="host-row">
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                void refreshHfModels();
                void refreshLocalModels();
              }}
            >
              refresh catalog
            </button>
          </div>
          <ul className="knowledge-list">
            {hfModels.length === 0 ? (
              <li className="meta">no catalog entries</li>
            ) : (
              hfModels.map((m: HfModelCatalogEntry) => {
                const quantId =
                  hfQuantByModelId[m.id] ??
                  m.defaultQuant ??
                  m.quantizations?.[0]?.id;
                const quant = resolveHfCatalogQuant(m, quantId);
                const filename = quant?.filename ?? m.filename;
                const downloadUrl = quant?.downloadUrl ?? m.downloadUrl;
                const sizeGb = quant?.sizeGb ?? m.sizeGb;
                const downloadId = `${m.id}:${quant?.id ?? 'default'}`;
                const onDisk =
                  Boolean(filename) && localModelFiles.includes(filename!);
                const selected =
                  Boolean(filename) && selectedModelFilename === filename;
                const progressForRow =
                  downloadProgress && downloadProgress.id === downloadId
                    ? downloadProgress
                    : null;
                const quantOptions = m.quantizations ?? [];
                return (
                  <li key={m.id}>
                    <div>
                      <strong>{m.name}</strong>
                      <br />
                      <span className="meta">
                        {m.id}
                        {sizeGb ? ` · ${sizeGb} GB` : ''}
                        {(m.tags?.length ?? 0) > 0
                          ? ` · ${(m.tags ?? []).join(', ')}`
                          : ''}
                        {onDisk ? ' · on disk' : ''}
                        {selected ? ' · selected' : ''}
                      </span>
                      <br />
                      <span className="meta">{m.description}</span>
                      {filename ? (
                        <>
                          <br />
                          <span className="meta">{filename}</span>
                        </>
                      ) : null}
                      {progressForRow ? (
                        <>
                          <br />
                          <span className="meta">
                            {progressForRow.done
                              ? 'download complete'
                              : progressForRow.percent !== undefined
                                ? `${progressForRow.percent}% (${Math.round(progressForRow.downloaded / 1024 / 1024)} MB)`
                                : `${Math.round(progressForRow.downloaded / 1024 / 1024)} MB downloaded`}
                          </span>
                        </>
                      ) : null}
                      <div className="host-row">
                        {quantOptions.length > 0 ? (
                          <label className="meta">
                            quant{' '}
                            <select
                              className="host-input host-input-narrow"
                              value={quant?.id ?? ''}
                              disabled={Boolean(
                                progressForRow && !progressForRow.done
                              )}
                              onChange={(event) => {
                                const nextQuant = event.target.value;
                                setHfQuantByModelId((prev) => ({
                                  ...prev,
                                  [m.id]: nextQuant,
                                }));
                              }}
                            >
                              {quantOptions.map((q) => (
                                <option key={q.id} value={q.id}>
                                  {q.id}
                                  {q.sizeGb ? ` · ${q.sizeGb} GB` : ''}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : null}
                        <button
                          type="button"
                          className="ghost-btn"
                          disabled={
                            !downloadUrl ||
                            !filename ||
                            Boolean(progressForRow && !progressForRow.done)
                          }
                          onClick={() => {
                            void (async () => {
                              if (!downloadUrl || !filename) {
                                return;
                              }
                              try {
                                setError(null);
                                await window.ctrlDesktop?.downloadLocalModel(
                                  downloadId,
                                  downloadUrl,
                                  filename
                                );
                                await refreshLocalModels();
                                await refreshLocalBackends();
                              } catch (err) {
                                setError(
                                  err instanceof Error
                                    ? err.message
                                    : String(err)
                                );
                              }
                            })();
                          }}
                        >
                          {onDisk ? 'use / re-check' : 'download'}
                        </button>
                        {onDisk && !selected ? (
                          <button
                            type="button"
                            className="ghost-btn"
                            onClick={() => {
                              void (async () => {
                                if (!filename) {
                                  return;
                                }
                                try {
                                  await window.ctrlDesktop?.selectLocalModel(
                                    filename
                                  );
                                  await refreshLocalModels();
                                  await refreshLocalBackends();
                                  setError(null);
                                } catch (err) {
                                  setError(
                                    err instanceof Error
                                      ? err.message
                                      : String(err)
                                  );
                                }
                              })();
                            }}
                          >
                            select
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </li>
                );
              })
            )}
          </ul>
        </aside>
      ) : null}

      {toolsOpen ? (
        <ToolsPanel
          toolItems={toolItems}
          mcpServers={mcpServers}
          skillItems={skillItems}
          mcpIdDraft={mcpIdDraft}
          mcpNameDraft={mcpNameDraft}
          mcpCommandDraft={mcpCommandDraft}
          mcpArgsDraft={mcpArgsDraft}
          setMcpIdDraft={setMcpIdDraft}
          setMcpNameDraft={setMcpNameDraft}
          setMcpCommandDraft={setMcpCommandDraft}
          setMcpArgsDraft={setMcpArgsDraft}
          skillIdDraft={skillIdDraft}
          skillNameDraft={skillNameDraft}
          skillDescriptionDraft={skillDescriptionDraft}
          skillInstructionsDraft={skillInstructionsDraft}
          skillToolsDraft={skillToolsDraft}
          skillEditingId={skillEditingId}
          setSkillIdDraft={setSkillIdDraft}
          setSkillNameDraft={setSkillNameDraft}
          setSkillDescriptionDraft={setSkillDescriptionDraft}
          setSkillInstructionsDraft={setSkillInstructionsDraft}
          setSkillToolsDraft={setSkillToolsDraft}
          onRefresh={() => {
            void refreshTools();
          }}
          onReloadMcp={() => {
            void (async () => {
              try {
                await reloadMcp(gatewayUrl);
                await refreshTools();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            })();
          }}
          onUpsertMcp={() => {
            void (async () => {
              try {
                const args = mcpArgsDraft.trim().split(/\s+/).filter(Boolean);
                await upsertMcpServer(gatewayUrl, {
                  id: mcpIdDraft.trim(),
                  name: mcpNameDraft.trim() || mcpIdDraft.trim(),
                  command: mcpCommandDraft.trim(),
                  args,
                });
                await refreshTools();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            })();
          }}
          onDeleteMcp={(serverId) => {
            void (async () => {
              try {
                await deleteMcpServer(gatewayUrl, serverId);
                await refreshTools();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            })();
          }}
          onToggleSkill={(skillId, enabled) => {
            void (async () => {
              try {
                await updateSkill(gatewayUrl, skillId, { enabled });
                await refreshTools();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            })();
          }}
          onSaveSkill={() => {
            void (async () => {
              try {
                const toolNames = skillToolsDraft
                  .trim()
                  .split(/\s+/)
                  .filter(Boolean);
                if (skillEditingId) {
                  await updateSkill(gatewayUrl, skillEditingId, {
                    name: skillNameDraft.trim() || skillEditingId,
                    description: skillDescriptionDraft,
                    instructions: skillInstructionsDraft,
                    toolNames,
                  });
                } else {
                  const id = skillIdDraft.trim();
                  if (!id) {
                    setError('skill id required');
                    return;
                  }
                  await createSkill(gatewayUrl, {
                    id,
                    name: skillNameDraft.trim() || id,
                    description: skillDescriptionDraft || undefined,
                    instructions: skillInstructionsDraft || undefined,
                    toolNames: toolNames.length > 0 ? toolNames : undefined,
                    enabled: false,
                  });
                }
                setSkillIdDraft('');
                setSkillNameDraft('');
                setSkillDescriptionDraft('');
                setSkillInstructionsDraft('');
                setSkillToolsDraft('');
                setSkillEditingId(null);
                await refreshTools();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            })();
          }}
          onEditSkill={(skill) => {
            setSkillEditingId(skill.id);
            setSkillIdDraft(skill.id);
            setSkillNameDraft(skill.name);
            setSkillDescriptionDraft(skill.description);
            setSkillInstructionsDraft(skill.instructions);
            setSkillToolsDraft(skill.toolNames.join(' '));
          }}
          onCancelSkillEdit={() => {
            setSkillEditingId(null);
            setSkillIdDraft('');
            setSkillNameDraft('');
            setSkillDescriptionDraft('');
            setSkillInstructionsDraft('');
            setSkillToolsDraft('');
          }}
          onDeleteSkill={(skillId) => {
            void (async () => {
              try {
                await deleteSkill(gatewayUrl, skillId);
                if (skillEditingId === skillId) {
                  setSkillEditingId(null);
                  setSkillIdDraft('');
                  setSkillNameDraft('');
                  setSkillDescriptionDraft('');
                  setSkillInstructionsDraft('');
                  setSkillToolsDraft('');
                }
                await refreshTools();
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err));
              }
            })();
          }}
        />
      ) : null}

      {channelsOpen ? (
        <ChannelsPanel
          workspaceReady={Boolean(workspace)}
          channelKind={channelKind}
          channelName={channelName}
          channelBotToken={channelBotToken}
          channelAppToken={channelAppToken}
          channelTestRecipient={channelTestRecipient}
          channelItems={channelItems}
          setChannelKind={setChannelKind}
          setChannelName={setChannelName}
          setChannelBotToken={setChannelBotToken}
          setChannelAppToken={setChannelAppToken}
          setChannelTestRecipient={setChannelTestRecipient}
          onCreateChannel={() => {
            void onCreateChannel();
          }}
          onTestChannel={(ch) => {
            void onTestChannel(ch);
          }}
          onRemoveChannel={(id) => {
            void onRemoveChannel(id);
          }}
        />
      ) : null}

      {backupsOpen ? (
        <BackupsPanel
          backupLabel={backupLabel}
          backupPassphrase={backupPassphrase}
          backupItems={backupItems}
          setBackupLabel={setBackupLabel}
          setBackupPassphrase={setBackupPassphrase}
          onCreateBackup={() => {
            void onCreateBackup();
          }}
          onRefresh={() => {
            void refreshBackups();
          }}
          onRestoreBackup={(id, encrypted) => {
            void onRestoreBackup(id, encrypted);
          }}
        />
      ) : null}

      {knowledgeOpen ? (
        <aside className="host-panel knowledge-panel">
          <p className="host-title">personal knowledge</p>
          <div className="host-row">
            <input
              className="host-input"
              value={knowledgeFilename}
              onChange={(e) => setKnowledgeFilename(e.target.value)}
              placeholder="filename.md"
            />
          </div>
          <textarea
            className="knowledge-draft"
            rows={4}
            value={knowledgeDraft}
            onChange={(e) => setKnowledgeDraft(e.target.value)}
            placeholder="Paste notes to ingest (text/markdown)…"
          />
          <div className="host-row">
            <button
              type="button"
              className="demo-btn"
              onClick={() => {
                void onIngestNote();
              }}
              disabled={!workspace || knowledgeDraft.trim().length === 0}
            >
              ingest
            </button>
          </div>
          <div className="host-row">
            <input
              className="host-input"
              value={knowledgeQuery}
              onChange={(e) => setKnowledgeQuery(e.target.value)}
              placeholder="search query…"
            />
            <select
              className="host-input"
              value={knowledgeMode}
              onChange={(e) =>
                setKnowledgeMode(toKnowledgeSearchMode(e.target.value))
              }
            >
              <option value="hybrid">hybrid</option>
              <option value="vector">vector</option>
              <option value="fts">fts</option>
            </select>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                void refreshKnowledge();
              }}
            >
              search / inspect
            </button>
          </div>
          <div className="host-row">
            <span className="meta">
              {embeddingStatus
                ? `${
                    embeddingStatus.enabled
                      ? `${embeddingStatus.provider}/${embeddingStatus.model} · ${embeddingStatus.indexedChunks}/${embeddingStatus.totalChunks} indexed`
                      : 'embeddings off (fts only)'
                  } · ${
                    embeddingStatus.rerank?.enabled
                      ? `rerank ${embeddingStatus.rerank.provider}/${embeddingStatus.rerank.model}`
                      : 'rerank off'
                  }`
                : 'embeddings unknown'}
            </span>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => {
                void onReindexKnowledge();
              }}
              disabled={!workspace || !embeddingStatus?.enabled}
            >
              reindex vectors
            </button>
          </div>
          {knowledgeHits.length > 0 ? (
            <ul className="knowledge-list">
              {knowledgeHits.map((hit) => (
                <li key={hit.chunkId}>
                  <code>{hit.filename}</code>{' '}
                  {hit.score !== undefined ? (
                    <span className="meta">
                      [{hit.source ?? 'hit'} {hit.score.toFixed(3)}]
                    </span>
                  ) : null}{' '}
                  — {hit.snippet}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="host-title">memory review</p>
          <ul className="knowledge-list">
            {memoryItems.map((item) => (
              <li key={item.id}>
                <span className="meta">
                  [{item.status}] {item.kind}
                  {item.pinned ? ' ★' : ''}
                </span>{' '}
                {item.content.slice(0, 160)}
                <div className="host-row">
                  {item.status === 'pending_review' ? (
                    <button
                      type="button"
                      className="ghost-btn"
                      onClick={() => {
                        void updateMemory(gatewayUrl, item.id, {
                          status: 'active',
                          pinned: true,
                        }).then(() => refreshKnowledge());
                      }}
                    >
                      approve + pin
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="ghost-btn"
                    onClick={() => {
                      void updateMemory(gatewayUrl, item.id, {
                        status: 'archived',
                      }).then(() => refreshKnowledge());
                    }}
                  >
                    archive
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {contextPreview ? (
            <>
              <p className="host-title">context inspector</p>
              {contextTokenEstimate !== null ? (
                <p className="meta">
                  ~{contextTokenEstimate} tokens (estimate)
                </p>
              ) : null}
              {contextTokenEstimate !== null ? (
                <p className="meta">
                  ~{contextTokenEstimate} tokens (estimate)
                </p>
              ) : null}
              <pre className="context-preview">{contextPreview}</pre>
            </>
          ) : null}
        </aside>
      ) : null}

      {!firstRunDismissed ? (
        <section className="first-run">
          <p className="host-title">first run setup</p>
          <p className="meta">
            Windows firewall: allow TCP 7331 for gateway pairing. Local models:
            point CTRL_LLAMA_BIN at llama.cpp&apos;s llama-server (not the
            Python uv tool). litert-lm via CTRL_LITERT_LM_BIN is optional.
          </p>
          <button
            type="button"
            className="ghost-btn"
            onClick={() => {
              try {
                localStorage.setItem('ctrl.firstRunDismissed', '1');
              } catch {
                // ignore
              }
              setFirstRunDismissed(true);
            }}
          >
            dismiss
          </button>
        </section>
      ) : null}

      <section className="chat">
        {messages.map((m) => (
          <article key={m.id} className={`bubble ${m.role}`}>
            <span className="role">{m.role}</span>
            {m.role === 'assistant' ? (
              <Markdown text={m.content} />
            ) : (
              <p className="plain">{m.content}</p>
            )}
          </article>
        ))}
        {streaming ? (
          <article className="bubble assistant streaming">
            <span className="role">assistant</span>
            <Markdown text={streaming} />
          </article>
        ) : null}
        <div ref={bottomRef} />
      </section>

      {toolStatus ? <p className="meta tool-status">{toolStatus}</p> : null}
      {error ? (
        <div className="error-banner">
          <p className="error">{error}</p>
          <button
            type="button"
            className="ghost-btn"
            onClick={() => {
              void navigator.clipboard.writeText(error);
            }}
          >
            copy error
          </button>
        </div>
      ) : null}

      {pendingApproval ? (
        <aside className="approval">
          <p className="approval-title">
            approve tool <code>{pendingApproval.call.name}</code> [
            {pendingApproval.risk}]
            {pendingApproval.source === 'channel'
              ? ` · channel${pendingApproval.channelId ? ` ${pendingApproval.channelId}` : ''}`
              : ''}
          </p>
          <pre className="approval-args">
            {JSON.stringify(pendingApproval.call.arguments, null, 2)}
          </pre>
          <div className="approval-actions">
            <button
              type="button"
              className="demo-btn"
              onClick={() => decide('approved')}
            >
              approve
            </button>
            <button
              type="button"
              className="ghost-btn"
              onClick={() => decide('denied')}
            >
              deny
            </button>
          </div>
        </aside>
      ) : null}

      <footer className="composer">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          placeholder="Message… or /tool fs_list .  ·  /tool shell echo hi"
          rows={3}
          disabled={status !== 'running' || !conversation}
        />
        {busy ? (
          <button type="button" className="demo-btn" onClick={stop}>
            stop
          </button>
        ) : (
          <button
            type="button"
            className="demo-btn"
            onClick={send}
            disabled={
              status !== 'running' || !conversation || draft.trim().length === 0
            }
          >
            send
          </button>
        )}
      </footer>
    </div>
  );
}
