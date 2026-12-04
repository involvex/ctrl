import { describe, expect, test } from 'bun:test';
import {
  buildAgentdRunArgs,
  buildModelSidecarArgs,
  parseAgentdStatusLine,
  resolveAgentdBin,
  type LocalOpenAiSidecarConfig,
} from './local-openai-sidecar';

describe('CTRL_AGENTD_BIN helpers', () => {
  test('resolveAgentdBin is off when unset or blank', () => {
    expect(resolveAgentdBin({})).toBeNull();
    expect(resolveAgentdBin({ CTRL_AGENTD_BIN: '' })).toBeNull();
    expect(resolveAgentdBin({ CTRL_AGENTD_BIN: '  ' })).toBeNull();
  });

  test('resolveAgentdBin returns trimmed path when set', () => {
    expect(resolveAgentdBin({ CTRL_AGENTD_BIN: '  ./agentd.exe  ' })).toBe(
      './agentd.exe'
    );
  });

  test('buildModelSidecarArgs injects host/port for llama style', () => {
    const config: LocalOpenAiSidecarConfig = {
      name: 'llama-server',
      bin: 'llama-server',
      args: ['-m', 'model.gguf'],
    };
    expect(buildModelSidecarArgs(config, '127.0.0.1', 8080)).toEqual([
      '-m',
      'model.gguf',
      '--host',
      '127.0.0.1',
      '--port',
      '8080',
    ]);
  });

  test('buildModelSidecarArgs skips host/port when portArgs none', () => {
    const config: LocalOpenAiSidecarConfig = {
      name: 'litert-lm',
      bin: 'litert-lm',
      args: ['--port', '9379'],
      portArgs: 'none',
    };
    expect(buildModelSidecarArgs(config, '127.0.0.1', 9379)).toEqual([
      '--port',
      '9379',
    ]);
  });

  test('buildAgentdRunArgs flattens model argv as repeated --arg', () => {
    expect(
      buildAgentdRunArgs({
        modelBin: 'llama-server',
        modelArgs: [
          '-m',
          'model.gguf',
          '--host',
          '127.0.0.1',
          '--port',
          '8080',
        ],
        healthUrl: 'http://127.0.0.1:8080/v1/models',
        healthTimeoutMs: 30_000,
      })
    ).toEqual([
      'run',
      '--bin',
      'llama-server',
      '--arg',
      '-m',
      '--arg',
      'model.gguf',
      '--arg',
      '--host',
      '--arg',
      '127.0.0.1',
      '--arg',
      '--port',
      '--arg',
      '8080',
      '--health-url',
      'http://127.0.0.1:8080/v1/models',
      '--health-timeout-ms',
      '30000',
    ]);
  });

  test('parseAgentdStatusLine running and failed', () => {
    expect(
      parseAgentdStatusLine(
        '{"state":"running","pid":4242,"healthUrl":"http://127.0.0.1:8080/v1/models"}'
      )
    ).toEqual({
      state: 'running',
      pid: 4242,
      healthUrl: 'http://127.0.0.1:8080/v1/models',
    });
    expect(
      parseAgentdStatusLine('{"state":"failed","error":"health timed out"}')
    ).toEqual({ state: 'failed', error: 'health timed out' });
  });

  test('parseAgentdStatusLine rejects garbage', () => {
    expect(() => parseAgentdStatusLine('not-json')).toThrow(/not JSON/);
    expect(() => parseAgentdStatusLine('{"state":"running"}')).toThrow(/pid/);
  });
});
