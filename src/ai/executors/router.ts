// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import { runClaudePrompt } from '../claude-executor.js';
import { PentestError } from '../../services/error-handling.js';
import { ErrorCode } from '../../types/errors.js';

import type { ClaudePromptResult } from '../claude-executor.js';
import type { AiExecutor, ExecutorRunInput } from './types.js';

export function createRouterExecutor(): AiExecutor {
  return {
    provider: 'router',
    capabilities: {
      supportsMcpTooling: true,
      supportsStreamingEvents: true,
      pipelineReady: true,
    },
    runPrompt: runWithRouterExecutor,
  };
}

async function runWithRouterExecutor(input: ExecutorRunInput): Promise<ClaudePromptResult> {
  if (!process.env.ANTHROPIC_BASE_URL) {
    throw new PentestError(
      'Router executor requires ANTHROPIC_BASE_URL. Set ROUTER=true (or configure ANTHROPIC_BASE_URL manually).',
      'config',
      false,
      {},
      ErrorCode.AUTH_FAILED
    );
  }

  return runClaudePrompt(
    input.prompt,
    input.sourceDir,
    input.context ?? '',
    input.description ?? 'Router analysis',
    input.agentName ?? null,
    input.auditSession ?? null,
    input.logger,
    input.modelTier ?? 'medium',
    { executorLabel: 'Router executor' }
  );
}
