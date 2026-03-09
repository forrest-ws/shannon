// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import { runClaudePrompt } from '../claude-executor.js';

import type { ClaudePromptResult } from '../claude-executor.js';
import type { AiExecutor, ExecutorRunInput } from './types.js';

export function createClaudeExecutor(): AiExecutor {
  return {
    provider: 'claude',
    capabilities: {
      supportsMcpTooling: true,
      supportsStreamingEvents: true,
      pipelineReady: true,
    },
    runPrompt: runWithClaudeExecutor,
  };
}

async function runWithClaudeExecutor(input: ExecutorRunInput): Promise<ClaudePromptResult> {
  return runClaudePrompt(
    input.prompt,
    input.sourceDir,
    input.context ?? '',
    input.description ?? 'Claude analysis',
    input.agentName ?? null,
    input.auditSession ?? null,
    input.logger,
    input.modelTier ?? 'medium',
    { executorLabel: 'Claude executor' }
  );
}
