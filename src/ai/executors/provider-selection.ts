// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import { PentestError } from '../../services/error-handling.js';
import { ErrorCode } from '../../types/errors.js';

import type { AiProvider } from './types.js';

const SUPPORTED_PROVIDERS: readonly AiProvider[] = ['claude', 'router', 'openai'];

/**
 * Resolve which AI provider executor should run.
 *
 * Priority:
 * 1. SHANNON_AI_PROVIDER (explicit user choice)
 * 2. Legacy auto-detection: ANTHROPIC_BASE_URL implies router mode
 * 3. Default: claude
 */
export function resolveAiProvider(): AiProvider {
  const configuredProvider = process.env.SHANNON_AI_PROVIDER?.trim().toLowerCase();

  if (configuredProvider) {
    if (isSupportedProvider(configuredProvider)) {
      return configuredProvider;
    }

    throw new PentestError(
      `Unsupported SHANNON_AI_PROVIDER: "${configuredProvider}". Supported values: ${SUPPORTED_PROVIDERS.join(', ')}`,
      'config',
      false,
      { configuredProvider, supportedProviders: SUPPORTED_PROVIDERS },
      ErrorCode.CONFIG_VALIDATION_FAILED
    );
  }

  if (process.env.ANTHROPIC_BASE_URL) {
    return 'router';
  }

  return 'claude';
}

export function isSupportedProvider(value: string): value is AiProvider {
  return SUPPORTED_PROVIDERS.includes(value as AiProvider);
}
