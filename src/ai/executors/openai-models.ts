// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import type { ModelTier } from '../models.js';

const DEFAULT_OPENAI_MODELS: Readonly<Record<ModelTier, string>> = {
  small: 'gpt-5-mini',
  medium: 'gpt-5.2',
  large: 'gpt-5.2',
};

/**
 * Resolve OpenAI model by tier with provider-specific env overrides.
 */
export function resolveOpenAiModel(tier: ModelTier = 'medium'): string {
  switch (tier) {
    case 'small':
      return process.env.OPENAI_SMALL_MODEL || DEFAULT_OPENAI_MODELS.small;
    case 'large':
      return process.env.OPENAI_LARGE_MODEL || DEFAULT_OPENAI_MODELS.large;
    default:
      return process.env.OPENAI_MEDIUM_MODEL || DEFAULT_OPENAI_MODELS.medium;
  }
}
