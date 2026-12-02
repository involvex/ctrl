import type {
  ProviderConfig,
  RerankProviderId,
  Reranker,
} from '@involvex/ctrl-s';
import { HttpReranker } from './http-reranker';

export { HttpReranker, type HttpRerankerConfig } from './http-reranker';

const DEFAULT_MODEL = 'local';

function normalizeProvider(raw: string | undefined): RerankProviderId {
  const value = (raw ?? 'off').toLowerCase();
  switch (value) {
    case 'llama':
    case 'litert':
    case 'http':
      return value;
    case 'off':
    case 'none':
    case 'disabled':
    case '':
      return 'off';
    default:
      return 'off';
  }
}

/**
 * Resolve the gateway cross-encoder reranker from env.
 *
 * - `CTRL_RERANK` unset / `off` → null (keep retrieval order)
 * - `CTRL_RERANK=llama`         → llama-server `/v1/rerank` (default :8080/v1)
 * - `CTRL_RERANK=litert`        → litert-lm `/v1/rerank` (default :9379/v1)
 * - `CTRL_RERANK=http`          → `CTRL_RERANK_BASE_URL` required (TEI / Jina / Cohere)
 *
 * Also: `CTRL_RERANK_MODEL`, `CTRL_RERANK_API_KEY`, `CTRL_RERANK_PATH` (default `/rerank`).
 */
export function createRerankerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  providerConfig?: ProviderConfig
): Reranker | null {
  const provider = normalizeProvider(env['CTRL_RERANK']);
  if (provider === 'off') {
    return null;
  }

  const model = env['CTRL_RERANK_MODEL'] ?? DEFAULT_MODEL;
  const apiKey = env['CTRL_RERANK_API_KEY'];
  const path = env['CTRL_RERANK_PATH'];
  const baseUrl = resolveBaseUrl(provider, env, providerConfig);

  if (!baseUrl) {
    process.stderr.write(
      `[ctrl-r] CTRL_RERANK=${provider} without a base URL — rerank disabled\n`
    );
    return null;
  }

  return new HttpReranker({
    id: provider,
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    ...(path ? { path } : {}),
  });
}

function resolveBaseUrl(
  provider: Exclude<RerankProviderId, 'off'>,
  env: NodeJS.ProcessEnv,
  providerConfig?: ProviderConfig
): string | null {
  const explicit = env['CTRL_RERANK_BASE_URL'];
  if (explicit) {
    return explicit;
  }
  if (provider === 'http') {
    return null;
  }
  if (provider === 'llama') {
    return (
      env['CTRL_LLAMA_BASE_URL'] ??
      env['CTRL_OPENAI_BASE_URL'] ??
      providerConfig?.llama.baseUrl ??
      'http://127.0.0.1:8080/v1'
    );
  }
  return (
    env['CTRL_LITERT_LM_BASE_URL'] ??
    providerConfig?.litert.baseUrl ??
    'http://127.0.0.1:9379/v1'
  );
}
