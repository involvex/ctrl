import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Embedder, Reranker } from '@involvex/ctrl-s';
import { KnowledgeStore, Store, openDatabase } from '@involvex/ctrl-z';
import { reindexWorkspaceVectors } from './embed';
import {
  buildSnippet,
  clearKnowledgeIndexCache,
  cosineSimilarity,
  searchKnowledgeHybrid,
} from './search';

const VOCAB = ['coolant', 'pump', 'reactor', 'moss', 'tank'];

function vectorFor(text: string): number[] {
  const lower = text.toLowerCase();
  return VOCAB.map((word) => (lower.includes(word) ? 1 : 0));
}

const embedder: Embedder = {
  id: 'hash',
  model: 'test-keywords',
  dims: VOCAB.length,
  embed: (texts) => Promise.resolve(texts.map(vectorFor)),
};

const CHUNK_A = 'The coolant pump primes the reactor before ignition.';
const CHUNK_B = 'Moss grows inside the recovery tank.';

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  clearKnowledgeIndexCache();
});

function fixture(): {
  knowledge: KnowledgeStore;
  workspaceId: string;
  attachmentId: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), 'ctrl-k-search-'));
  const db = openDatabase(path.join(root, 'app.db'));
  const store = new Store(db);
  const knowledge = new KnowledgeStore(db, path.join(root, 'blobs'));
  const workspace = store.createWorkspace('search-ws');
  const attachment = knowledge.createAttachment(
    workspace.id,
    { filename: 'manual.md', mimeType: 'text/markdown' },
    new TextEncoder().encode('x')
  );
  const chunks = knowledge.replaceChunks(
    attachment.id,
    workspace.id,
    attachment.filename,
    [CHUNK_A, CHUNK_B]
  );
  knowledge.markAttachmentReady(attachment.id, chunks.length);
  cleanup = () => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  };
  return {
    knowledge,
    workspaceId: workspace.id,
    attachmentId: attachment.id,
  };
}

describe('cosineSimilarity', () => {
  test('identical, orthogonal and zero vectors', () => {
    expect(
      cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([1, 0]))
    ).toBeCloseTo(1);
    expect(
      cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([0, 1]))
    ).toBeCloseTo(0);
    expect(
      cosineSimilarity(Float32Array.from([0, 0]), Float32Array.from([1, 1]))
    ).toBe(0);
  });
});

describe('buildSnippet', () => {
  test('centers on the first matching query term', () => {
    const content = `${'filler '.repeat(60)}coolant pump ${'tail '.repeat(60)}`;
    const snippet = buildSnippet(content, 'pump');
    expect(snippet).toContain('coolant');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
  });

  test('returns the whole chunk when it is short', () => {
    expect(buildSnippet(CHUNK_A, 'coolant')).toBe(CHUNK_A);
  });
});

describe('searchKnowledgeHybrid', () => {
  test('reindexes chunks into vectors, then skips them on a second pass', async () => {
    const { knowledge, workspaceId } = fixture();

    const first = await reindexWorkspaceVectors(
      knowledge,
      embedder,
      workspaceId
    );
    expect(first.indexed).toBe(2);
    expect(first.totalChunks).toBe(2);
    expect(first.indexedChunks).toBe(2);

    const second = await reindexWorkspaceVectors(
      knowledge,
      embedder,
      workspaceId
    );
    expect(second.indexed).toBe(0);
    expect(second.skipped).toBe(0);
  });

  test('vector search returns semantically related results', async () => {
    const { knowledge, workspaceId } = fixture();
    await reindexWorkspaceVectors(knowledge, embedder, workspaceId);

    const results = await searchKnowledgeHybrid(
      knowledge,
      embedder,
      workspaceId,
      'coolant',
      { mode: 'vector', limit: 10 }
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.source).toBe('vector');
    expect(results[0]!.score).toBeGreaterThan(0);
  });

  test('hybrid search fuses FTS and vector results', async () => {
    const { knowledge, workspaceId } = fixture();
    await reindexWorkspaceVectors(knowledge, embedder, workspaceId);

    const results = await searchKnowledgeHybrid(
      knowledge,
      embedder,
      workspaceId,
      'pump',
      { mode: 'hybrid', limit: 10 }
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.source).toBe('hybrid');
  });

  test('vector mode returns nothing before chunks are embedded', async () => {
    const { knowledge, workspaceId } = fixture();
    const hits = await searchKnowledgeHybrid(
      knowledge,
      embedder,
      workspaceId,
      'coolant',
      { mode: 'vector' }
    );
    expect(hits).toEqual([]);
  });

  test('stub reranker can flip the top vector hit', async () => {
    const { knowledge, workspaceId } = fixture();
    await reindexWorkspaceVectors(knowledge, embedder, workspaceId);

    // Query spans both chunks so the candidate window has ≥2 hits.
    const baseline = await searchKnowledgeHybrid(
      knowledge,
      embedder,
      workspaceId,
      'coolant moss',
      { mode: 'vector', limit: 10, reranker: null }
    );
    expect(baseline.length).toBeGreaterThan(1);
    const baselineTop = baseline[0]!.chunkId;

    const flip: Reranker = {
      id: 'http',
      model: 'stub-flip',
      rerank: (_query, documents) => {
        // Prefer later documents (higher index) so the baseline top is displaced.
        const ranked: Array<{ index: number; score: number }> = [];
        for (let index = documents.length - 1; index >= 0; index -= 1) {
          ranked.push({ index, score: index });
        }
        return Promise.resolve(ranked);
      },
    };

    const flipped = await searchKnowledgeHybrid(
      knowledge,
      embedder,
      workspaceId,
      'coolant moss',
      { mode: 'vector', limit: 10, reranker: flip }
    );
    expect(flipped.length).toBeGreaterThan(0);
    expect(flipped[0]!.chunkId).not.toBe(baselineTop);
    expect(flipped[0]!.rerankScore).toBeDefined();
    expect(flipped[0]!.source).toBe('vector');
  });

  test('throwing reranker keeps prior hybrid order', async () => {
    const { knowledge, workspaceId } = fixture();
    await reindexWorkspaceVectors(knowledge, embedder, workspaceId);

    const baseline = await searchKnowledgeHybrid(
      knowledge,
      embedder,
      workspaceId,
      'pump',
      { mode: 'hybrid', limit: 10 }
    );

    const boom: Reranker = {
      id: 'llama',
      model: 'stub-boom',
      rerank: () => Promise.reject(new Error('rerank offline')),
    };

    const degraded = await searchKnowledgeHybrid(
      knowledge,
      embedder,
      workspaceId,
      'pump',
      { mode: 'hybrid', limit: 10, reranker: boom }
    );
    expect(degraded.map((h) => h.chunkId)).toEqual(
      baseline.map((h) => h.chunkId)
    );
    expect(degraded.every((h) => h.rerankScore === undefined)).toBe(true);
  });

  test('explicit fts mode never calls the reranker', async () => {
    const { knowledge, workspaceId } = fixture();
    let called = 0;
    const spy: Reranker = {
      id: 'http',
      model: 'spy',
      rerank: () => {
        called += 1;
        return Promise.resolve([]);
      },
    };
    const hits = await searchKnowledgeHybrid(
      knowledge,
      embedder,
      workspaceId,
      'coolant',
      { mode: 'fts', limit: 5, reranker: spy }
    );
    expect(hits.length).toBeGreaterThan(0);
    expect(called).toBe(0);
  });
});
