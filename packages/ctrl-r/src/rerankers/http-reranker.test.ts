import { afterEach, describe, expect, test } from 'bun:test';
import { createRerankerFromEnv, HttpReranker } from './index';

let stopServer: (() => void) | null = null;

afterEach(() => {
  stopServer?.();
  stopServer = null;
});

describe('HttpReranker', () => {
  test('posts Cohere-style body and maps relevance_score', async () => {
    let received: unknown = null;
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        expect(req.method).toBe('POST');
        expect(new URL(req.url).pathname).toBe('/v1/rerank');
        received = await req.json();
        return Response.json({
          results: [
            { index: 1, relevance_score: 0.91 },
            { index: 0, relevance_score: 0.12 },
          ],
        });
      },
    });
    stopServer = () => {
      void server.stop(true);
    };

    const reranker = new HttpReranker({
      id: 'http',
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      model: 'test-cross-encoder',
    });
    const ranked = await reranker.rerank('coolant pump', [
      'moss tank',
      'coolant pump primes reactor',
    ]);
    expect(received).toEqual({
      query: 'coolant pump',
      documents: ['moss tank', 'coolant pump primes reactor'],
      model: 'test-cross-encoder',
      top_n: 2,
    });
    expect(ranked).toEqual([
      { index: 1, score: 0.91 },
      { index: 0, score: 0.12 },
    ]);
  });

  test('non-2xx response throws', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response('nope', { status: 503 }),
    });
    stopServer = () => {
      void server.stop(true);
    };

    const reranker = new HttpReranker({
      id: 'llama',
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      model: 'local',
    });
    await expect(reranker.rerank('q', ['doc'])).rejects.toThrow(/503/);
  });
});

describe('createRerankerFromEnv', () => {
  const emptyEnv = {} as NodeJS.ProcessEnv;

  test('defaults to off', () => {
    expect(createRerankerFromEnv(emptyEnv)).toBeNull();
    expect(
      createRerankerFromEnv({ ...emptyEnv, CTRL_RERANK: 'off' })
    ).toBeNull();
  });

  test('http without base URL returns null', () => {
    expect(
      createRerankerFromEnv({ ...emptyEnv, CTRL_RERANK: 'http' })
    ).toBeNull();
  });

  test('llama resolves a default base URL', () => {
    const reranker = createRerankerFromEnv({
      ...emptyEnv,
      CTRL_RERANK: 'llama',
    });
    expect(reranker).not.toBeNull();
    expect(reranker!.id).toBe('llama');
    expect(reranker!.model).toBe('local');
  });
});
