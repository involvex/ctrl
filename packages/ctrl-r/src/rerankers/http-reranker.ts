import { z } from 'zod';
import type {
  RerankContext,
  RerankProviderId,
  RerankResult,
  Reranker,
} from '@involvex/ctrl-s';

export type HttpRerankerConfig = {
  id: Exclude<RerankProviderId, 'off'>;
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Path under baseUrl; default `/rerank` when base already ends with `/v1`. */
  path?: string;
};

const rerankResponseSchema = z.object({
  results: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      relevance_score: z.number(),
    })
  ),
  error: z.object({ message: z.string().optional() }).optional(),
});

/**
 * Cohere-style `/v1/rerank` client (TEI, Jina, Cohere, llama-server forks).
 * Body: `{ query, documents, model?, top_n }`.
 * Results: `{ index, relevance_score }[]`.
 */
export class HttpReranker implements Reranker {
  readonly id: HttpRerankerConfig['id'];
  readonly model: string;
  private readonly endpoint: string;
  private readonly apiKey?: string;

  constructor(config: HttpRerankerConfig) {
    this.id = config.id;
    this.model = config.model;
    this.apiKey = config.apiKey;
    const base = config.baseUrl.replace(/\/$/, '');
    const path = config.path ?? '/rerank';
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    this.endpoint = `${base}${normalizedPath}`;
  }

  async rerank(
    query: string,
    documents: string[],
    ctx?: RerankContext
  ): Promise<RerankResult[]> {
    if (documents.length === 0) {
      return [];
    }
    const topN = ctx?.topN ?? documents.length;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        query,
        documents,
        model: this.model,
        top_n: topN,
      }),
      signal: ctx?.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `rerank failed (${res.status})${detail ? `: ${detail}` : ''}`
      );
    }
    const body = rerankResponseSchema.parse(await res.json());
    if (body.error?.message) {
      throw new Error(`rerank error: ${body.error.message}`);
    }
    return body.results.map((item) => ({
      index: item.index,
      score: item.relevance_score,
    }));
  }
}
