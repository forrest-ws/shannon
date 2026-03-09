// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import OpenAI from 'openai';

import { PentestError, isRetryableError } from '../../services/error-handling.js';
import { ErrorCode } from '../../types/errors.js';
import { Timer } from '../../utils/metrics.js';

import { resolveOpenAiModel } from './openai-models.js';
import { createOpenAiToolRuntime } from './openai-tools.js';
import { createAuditLogger } from '../audit-logger.js';
import { createProgressManager } from '../progress-manager.js';
import {
  detectExecutionContext,
  formatAssistantOutput,
  formatCompletionMessage,
  formatErrorOutput,
  formatToolResultOutput,
  formatToolUseOutput,
} from '../output-formatters.js';
import type { ClaudePromptResult } from '../claude-executor.js';
import type { AiExecutor, ExecutorRunInput } from './types.js';

declare global {
  var SHANNON_DISABLE_LOADER: boolean | undefined;
}

const DEFAULT_OPENAI_MAX_TURNS = 200;
const DEFAULT_OPENAI_MAX_OUTPUT_TOKENS = 16_384;
const DEFAULT_OPENAI_SUBTASK_MAX_TURNS = 60;

export function createOpenAiExecutor(): AiExecutor {
  return {
    provider: 'openai',
    capabilities: {
      supportsMcpTooling: true,
      supportsStreamingEvents: false,
      pipelineReady: true,
    },
    runPrompt: runWithOpenAiExecutor,
  };
}

async function runWithOpenAiExecutor(input: ExecutorRunInput): Promise<ClaudePromptResult> {
  const apiKey = requireOpenAiApiKey();
  const model = resolveOpenAiModel(input.modelTier ?? 'medium');
  const maxTurns = resolveOpenAiMaxTurns();
  const maxCompletionTokens = resolveOpenAiMaxOutputTokens();
  const description = input.description ?? 'OpenAI analysis';
  const fullPrompt = buildFullPrompt(input.prompt, input.context);
  const timer = new Timer(`openai-${description.toLowerCase().replace(/\s+/g, '-')}`);
  const execContext = detectExecutionContext(description);
  const progress = createProgressManager(
    { description, useCleanOutput: execContext.useCleanOutput },
    global.SHANNON_DISABLE_LOADER ?? false
  );
  const auditLogger = createAuditLogger(input.auditSession ?? null);
  const client = createOpenAiClient(apiKey);

  const toolRuntime = createOpenAiToolRuntime({
    sourceDir: input.sourceDir,
    logger: input.logger,
    runSubtask: async (subDescription: string, subPrompt: string): Promise<string> => {
      return runOpenAiSubtask(
        client,
        model,
        subDescription,
        subPrompt,
        maxCompletionTokens,
        input.sourceDir,
        input.logger
      );
    },
  });

  const systemPrompt = [
    'You are Shannon OpenAI executor.',
    'Use tools to inspect repository files, run commands, and produce deliverables.',
    'When asked to save outputs, call save_deliverable.',
    'Be concise and factual.',
  ].join(' ');

  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: fullPrompt },
  ];

  let turnCount = 0;
  let resultText: string | null = null;
  let modelUsed: string | undefined = model;

  input.logger.info(`Running OpenAI executor: ${description}...`);
  progress.start();

  try {
    for (let iteration = 0; iteration < maxTurns; iteration++) {
      const completion = await client.chat.completions.create({
        model,
        messages,
        tools: toolRuntime.tools,
        tool_choice: 'auto',
        max_completion_tokens: maxCompletionTokens,
      });

      const choice = completion.choices[0];
      if (!choice) {
        throw new PentestError(
          'OpenAI returned no choices',
          'network',
          true,
          {},
          ErrorCode.AGENT_EXECUTION_FAILED
        );
      }

      modelUsed = completion.model || modelUsed;
      const assistantMessage = choice.message;
      const assistantContent = extractAssistantContent(assistantMessage.content);
      const toolCalls = assistantMessage.tool_calls ?? [];

      if (assistantContent.trim().length > 0) {
        turnCount++;
        await auditLogger.logLlmResponse(turnCount, assistantContent);
        progress.stop();
        outputLines(formatAssistantOutput(assistantContent, execContext, turnCount, description));
        progress.start();
      }

      if (toolCalls.length === 0) {
        resultText = assistantContent;
        break;
      }

      messages.push({
        role: 'assistant',
        content: assistantContent || '',
        tool_calls: toolCalls,
      });

      for (const toolCall of toolCalls) {
        if (!isFunctionToolCall(toolCall)) {
          const unsupportedResult = JSON.stringify({
            ok: false,
            error: `Unsupported tool call type: ${toolCall.type}`,
          });
          await auditLogger.logToolEnd(unsupportedResult);
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: unsupportedResult,
          });
          continue;
        }

        const parsedArgs = parseToolArgsForLogging(toolCall.function.arguments);
        progress.stop();
        outputLines(formatToolUseOutput(toolCall.function.name, parsedArgs));
        progress.start();
        await auditLogger.logToolStart(toolCall.function.name, parsedArgs);

        const toolResult = await toolRuntime.executeToolCall(
          toolCall.function.name,
          toolCall.function.arguments
        );
        await auditLogger.logToolEnd(toolResult);
        progress.stop();
        outputLines(formatToolResultOutput(toolResult));
        progress.start();

        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toolResult,
        });
      }
    }

    if (resultText == null) {
      throw new PentestError(
        `OpenAI executor hit max turns (${maxTurns}) before producing a final result`,
        'validation',
        false,
        { maxTurns },
        ErrorCode.AGENT_EXECUTION_FAILED
      );
    }

    const duration = timer.stop();
    progress.finish(formatCompletionMessage(execContext, description, turnCount, duration));
    return {
      result: resultText,
      success: true,
      duration,
      turns: turnCount,
      cost: 0,
      model: modelUsed,
      partialCost: 0,
      apiErrorDetected: false,
    };
  } catch (error) {
    const duration = timer.stop();
    const err = toError(error);
    await auditLogger.logError(err, duration, turnCount);
    progress.stop();
    outputLines(
      formatErrorOutput(
        err as Error & { code?: string; status?: number },
        execContext,
        description,
        duration,
        input.sourceDir,
        isRetryableError(err)
      )
    );
    return {
      error: err.message,
      errorType: err.constructor.name,
      prompt: fullPrompt.slice(0, 100) + '...',
      success: false,
      duration,
      cost: 0,
      retryable: isRetryableError(err),
    };
  } finally {
    await toolRuntime.dispose();
  }
}

function requireOpenAiApiKey(): string {
  const apiKey = process.env.OPENAI_API_KEY;
  if (apiKey && apiKey.trim().length > 0) {
    return apiKey;
  }

  throw new PentestError(
    'OpenAI executor requires OPENAI_API_KEY in .env.',
    'config',
    false,
    {},
    ErrorCode.AUTH_FAILED
  );
}

function createOpenAiClient(apiKey: string): OpenAI {
  const baseUrl = process.env.OPENAI_BASE_URL;
  if (baseUrl && baseUrl.trim().length > 0) {
    return new OpenAI({ apiKey, baseURL: baseUrl });
  }

  return new OpenAI({ apiKey });
}

function resolveOpenAiMaxTurns(): number {
  const configured = process.env.OPENAI_MAX_TURNS;
  if (!configured) {
    return DEFAULT_OPENAI_MAX_TURNS;
  }

  const parsed = Number(configured);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_OPENAI_MAX_TURNS;
  }

  return Math.min(Math.floor(parsed), 2_000);
}

function resolveOpenAiSubtaskMaxTurns(): number {
  const configured = process.env.OPENAI_SUBTASK_MAX_TURNS;
  if (!configured) {
    return DEFAULT_OPENAI_SUBTASK_MAX_TURNS;
  }

  const parsed = Number(configured);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_OPENAI_SUBTASK_MAX_TURNS;
  }

  return Math.min(Math.floor(parsed), 500);
}

function resolveOpenAiMaxOutputTokens(): number {
  const configured = process.env.OPENAI_MAX_OUTPUT_TOKENS;
  if (!configured) {
    return DEFAULT_OPENAI_MAX_OUTPUT_TOKENS;
  }

  const parsed = Number(configured);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_OPENAI_MAX_OUTPUT_TOKENS;
  }

  return Math.min(Math.floor(parsed), 100_000);
}

function buildFullPrompt(prompt: string, context?: string): string {
  if (context && context.trim()) {
    return `${context}\n\n${prompt}`;
  }

  return prompt;
}

function extractAssistantContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') {
        chunks.push(part);
        continue;
      }

      if (part && typeof part === 'object') {
        const text = (part as { text?: unknown }).text;
        if (typeof text === 'string') {
          chunks.push(text);
        }
      }
    }
    return chunks.join('\n');
  }

  if (content == null) {
    return '';
  }

  return String(content);
}

function parseToolArgsForLogging(rawArgs: string | undefined): Record<string, unknown> {
  if (!rawArgs || rawArgs.trim().length === 0) {
    return {};
  }

  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { raw_arguments: rawArgs };
  } catch {
    return { raw_arguments: rawArgs };
  }
}

function isFunctionToolCall(
  toolCall: OpenAI.Chat.ChatCompletionMessageToolCall
): toolCall is OpenAI.Chat.ChatCompletionMessageFunctionToolCall {
  return toolCall.type === 'function';
}

async function runOpenAiSubtask(
  client: OpenAI,
  model: string,
  description: string,
  prompt: string,
  maxCompletionTokens: number,
  sourceDir: string,
  logger: ExecutorRunInput['logger']
): Promise<string> {
  const maxTurns = resolveOpenAiSubtaskMaxTurns();
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    {
      role: 'system',
      content: 'You are a focused Shannon security subagent. Use tools as needed and return concise, actionable findings.',
    },
    {
      role: 'user',
      content: `Subtask: ${description}\n\n${prompt}`,
    },
  ];

  const toolRuntime = createOpenAiToolRuntime({
    sourceDir,
    logger,
    allowTaskTool: false,
    runSubtask: async (): Promise<string> => {
      throw new PentestError(
        'Nested Task calls are disabled in OpenAI subtask runtime.',
        'validation',
        false,
        {},
        ErrorCode.AGENT_EXECUTION_FAILED
      );
    },
  });

  try {
    for (let iteration = 0; iteration < maxTurns; iteration++) {
      const completion = await client.chat.completions.create({
        model,
        messages,
        tools: toolRuntime.tools,
        tool_choice: 'auto',
        max_completion_tokens: Math.min(maxCompletionTokens, 4_096),
      });

      const choice = completion.choices[0];
      if (!choice) {
        throw new PentestError(
          'OpenAI subtask returned no choices',
          'network',
          true,
          {},
          ErrorCode.AGENT_EXECUTION_FAILED
        );
      }

      const assistantMessage = choice.message;
      const assistantContent = extractAssistantContent(assistantMessage.content);
      const toolCalls = assistantMessage.tool_calls ?? [];

      if (toolCalls.length === 0) {
        return assistantContent;
      }

      messages.push({
        role: 'assistant',
        content: assistantContent || '',
        tool_calls: toolCalls,
      });

      for (const toolCall of toolCalls) {
        if (!isFunctionToolCall(toolCall)) {
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: JSON.stringify({
              ok: false,
              error: `Unsupported tool call type: ${toolCall.type}`,
            }),
          });
          continue;
        }

        const toolResult = await toolRuntime.executeToolCall(
          toolCall.function.name,
          toolCall.function.arguments
        );
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: toolResult,
        });
      }
    }

    throw new PentestError(
      `OpenAI subtask hit max turns (${maxTurns}) before producing a final result`,
      'validation',
      false,
      { maxTurns, description },
      ErrorCode.AGENT_EXECUTION_FAILED
    );
  } finally {
    await toolRuntime.dispose();
  }
}

function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }

  return new Error(String(error));
}

function outputLines(lines: string[]): void {
  for (const line of lines) {
    console.log(line);
  }
}
