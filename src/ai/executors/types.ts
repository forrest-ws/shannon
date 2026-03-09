// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import type { AuditSession } from '../../audit/index.js';
import type { ActivityLogger } from '../../types/activity-logger.js';
import type { ModelTier } from '../models.js';
import type { ClaudePromptResult } from '../claude-executor.js';

export type AiProvider = 'claude' | 'router' | 'openai';

export interface ExecutorCapabilities {
  supportsMcpTooling: boolean;
  supportsStreamingEvents: boolean;
  pipelineReady: boolean;
}

export interface ExecutorRunInput {
  prompt: string;
  sourceDir: string;
  context?: string;
  description?: string;
  agentName?: string | null;
  auditSession?: AuditSession | null;
  logger: ActivityLogger;
  modelTier?: ModelTier;
}

export interface AiExecutor {
  readonly provider: AiProvider;
  readonly capabilities: ExecutorCapabilities;
  runPrompt(input: ExecutorRunInput): Promise<ClaudePromptResult>;
}
