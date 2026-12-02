import { z } from 'zod';

/**
 * Embedding backends.
 * - `off`  – no vectors (FTS only)
 * - `hash` – deterministic local feature hashing (offline default, no secrets)
 * - `openai` / `llama` / `litert` – OpenAI-compatible `/embeddings` endpoints
 */
export const embeddingProviderIdSchema = z.enum([
  'off',
  'hash',
  'openai',
  'llama',
  'litert',
]);

export type EmbeddingProviderId = z.infer<typeof embeddingProviderIdSchema>;

export const embeddingConfigSchema = z.object({
  provider: embeddingProviderIdSchema.default('hash'),
  model: z.string().min(1).default('local-hash'),
  /** Nominal dimensions; OpenAI-compatible endpoints may return a different size. */
  dims: z.number().int().min(32).max(8192).default(384),
  baseUrl: z.string().url().optional(),
});

export type EmbeddingConfig = z.infer<typeof embeddingConfigSchema>;

/**
 * Cross-encoder rerank backends (second stage after RRF / vector retrieval).
 * - `off`    – no rerank (default; keeps retrieval order)
 * - `llama`  – llama-server-compatible `/v1/rerank`
 * - `litert` – litert-lm-compatible `/v1/rerank`
 * - `http`   – arbitrary Cohere-style host (`CTRL_RERANK_BASE_URL` required)
 */
export const rerankProviderIdSchema = z.enum([
  'off',
  'llama',
  'litert',
  'http',
]);

export type RerankProviderId = z.infer<typeof rerankProviderIdSchema>;

export const rerankStatusSchema = z.object({
  enabled: z.boolean(),
  provider: rerankProviderIdSchema,
  model: z.string(),
});

export type RerankStatus = z.infer<typeof rerankStatusSchema>;

export const embeddingStatusSchema = z.object({
  provider: embeddingProviderIdSchema,
  model: z.string(),
  /** 0 when embeddings are disabled. */
  dims: z.number().int().nonnegative(),
  enabled: z.boolean(),
  indexedChunks: z.number().int().nonnegative(),
  totalChunks: z.number().int().nonnegative(),
  hint: z.string().optional(),
  /** Second-stage cross-encoder status (default off). */
  rerank: rerankStatusSchema.optional(),
});

export type EmbeddingStatus = z.infer<typeof embeddingStatusSchema>;

export type EmbeddingContext = {
  signal?: AbortSignal;
};

/** Minimal embedding contract shared by gateway, knowledge and clients. */
export interface Embedder {
  readonly id: EmbeddingProviderId;
  readonly model: string;
  /** Nominal dimensions. Stored vectors may differ for remote providers. */
  readonly dims: number;
  embed(texts: string[], ctx?: EmbeddingContext): Promise<number[][]>;
}

export type RerankResult = {
  /** Index into the documents array passed to `rerank`. */
  index: number;
  /** Higher is better. */
  score: number;
};

export type RerankContext = {
  signal?: AbortSignal;
  /** Max results to return (defaults to documents.length). */
  topN?: number;
};

/** Cross-encoder rerank contract for knowledge second-stage ranking. */
export interface Reranker {
  readonly id: Exclude<RerankProviderId, 'off'>;
  readonly model: string;
  rerank(
    query: string,
    documents: string[],
    ctx?: RerankContext
  ): Promise<RerankResult[]>;
}
