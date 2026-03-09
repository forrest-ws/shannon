// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import { createClaudeExecutor } from './claude.js';
import { createOpenAiExecutor } from './openai.js';
import { createRouterExecutor } from './router.js';
import { resolveAiProvider } from './provider-selection.js';

import type { AiExecutor, AiProvider } from './types.js';

const EXECUTOR_REGISTRY: Readonly<Record<AiProvider, AiExecutor>> = Object.freeze({
  claude: createClaudeExecutor(),
  router: createRouterExecutor(),
  openai: createOpenAiExecutor(),
});

export function getExecutor(provider: AiProvider): AiExecutor {
  return EXECUTOR_REGISTRY[provider];
}

export function getSelectedExecutor(): AiExecutor {
  const provider = resolveAiProvider();
  return getExecutor(provider);
}
