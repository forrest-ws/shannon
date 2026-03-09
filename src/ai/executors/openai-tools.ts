// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import { createHmac } from 'crypto';
import { execFile as execFileCb } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import { promisify } from 'util';

import OpenAI from 'openai';

import { PentestError } from '../../services/error-handling.js';
import { ErrorCode } from '../../types/errors.js';
import type { ActivityLogger } from '../../types/activity-logger.js';
import { createOpenAiBrowserRuntime } from './openai-browser.js';

const execFile = promisify(execFileCb);
const MAX_TOOL_OUTPUT_CHARS = 60_000;

const DELIVERABLE_FILENAMES = Object.freeze({
  CODE_ANALYSIS: 'code_analysis_deliverable.md',
  RECON: 'recon_deliverable.md',
  INJECTION_ANALYSIS: 'injection_analysis_deliverable.md',
  INJECTION_QUEUE: 'injection_exploitation_queue.json',
  XSS_ANALYSIS: 'xss_analysis_deliverable.md',
  XSS_QUEUE: 'xss_exploitation_queue.json',
  AUTH_ANALYSIS: 'auth_analysis_deliverable.md',
  AUTH_QUEUE: 'auth_exploitation_queue.json',
  AUTHZ_ANALYSIS: 'authz_analysis_deliverable.md',
  AUTHZ_QUEUE: 'authz_exploitation_queue.json',
  SSRF_ANALYSIS: 'ssrf_analysis_deliverable.md',
  SSRF_QUEUE: 'ssrf_exploitation_queue.json',
  INJECTION_EVIDENCE: 'injection_exploitation_evidence.md',
  XSS_EVIDENCE: 'xss_exploitation_evidence.md',
  AUTH_EVIDENCE: 'auth_exploitation_evidence.md',
  AUTHZ_EVIDENCE: 'authz_exploitation_evidence.md',
  SSRF_EVIDENCE: 'ssrf_exploitation_evidence.md',
} as const);

const QUEUE_TYPES = new Set<string>([
  'INJECTION_QUEUE',
  'XSS_QUEUE',
  'AUTH_QUEUE',
  'AUTHZ_QUEUE',
  'SSRF_QUEUE',
]);

interface ToolTodo {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
}

interface OpenAiToolContext {
  sourceDir: string;
  logger: ActivityLogger;
  runSubtask: (description: string, prompt: string) => Promise<string>;
  allowTaskTool?: boolean;
}

export interface OpenAiToolRuntime {
  readonly tools: OpenAI.Chat.ChatCompletionTool[];
  executeToolCall(name: string, rawArguments: string | undefined): Promise<string>;
  dispose(): Promise<void>;
}

interface BashArgs {
  command: string;
  timeout_ms?: number;
}

interface ReadArgs {
  file_path: string;
  offset?: number;
  limit?: number;
}

interface WriteArgs {
  file_path: string;
  content: string;
}

interface GlobArgs {
  glob_pattern: string;
  target_directory?: string;
}

interface GrepArgs {
  pattern: string;
  path?: string;
  glob?: string;
  head_limit?: number;
}

interface TodoWriteArgs {
  merge: boolean;
  todos: ToolTodo[];
}

interface TaskArgs {
  description: string;
  prompt: string;
}

interface SaveDeliverableArgs {
  deliverable_type: string;
  content?: string;
  file_path?: string;
}

interface GenerateTotpArgs {
  secret: string;
}

interface ToolResultShape {
  ok: boolean;
  data?: unknown;
  error?: string;
}

const TOOL_DEFINITIONS: ReadonlyArray<OpenAI.Chat.ChatCompletionTool> = [
  {
    type: 'function',
    function: {
      name: 'Bash',
      description: 'Run a shell command in the repository working directory.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout_ms: { type: 'number' },
        },
        required: ['command'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Read',
      description: 'Read a file with optional line offset/limit.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          offset: { type: 'number' },
          limit: { type: 'number' },
        },
        required: ['file_path'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Write',
      description: 'Write full file contents, creating parent directories as needed.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['file_path', 'content'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Glob',
      description: 'Find files matching a glob pattern.',
      parameters: {
        type: 'object',
        properties: {
          glob_pattern: { type: 'string' },
          target_directory: { type: 'string' },
        },
        required: ['glob_pattern'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Grep',
      description: 'Search file contents using ripgrep.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
          glob: { type: 'string' },
          head_limit: { type: 'number' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'TodoWrite',
      description: 'Track and update a working todo list.',
      parameters: {
        type: 'object',
        properties: {
          merge: { type: 'boolean' },
          todos: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                content: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] },
              },
              required: ['id', 'content', 'status'],
              additionalProperties: false,
            },
          },
        },
        required: ['merge', 'todos'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'Task',
      description: 'Run a focused sub-task and return the result.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string' },
          prompt: { type: 'string' },
        },
        required: ['description', 'prompt'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_deliverable',
      description: 'Save a deliverable file with deliverable_type mapping.',
      parameters: {
        type: 'object',
        properties: {
          deliverable_type: { type: 'string' },
          content: { type: 'string' },
          file_path: { type: 'string' },
        },
        required: ['deliverable_type'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'mcp__shannon-helper__save_deliverable',
      description: 'Alias for save_deliverable.',
      parameters: {
        type: 'object',
        properties: {
          deliverable_type: { type: 'string' },
          content: { type: 'string' },
          file_path: { type: 'string' },
        },
        required: ['deliverable_type'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_totp',
      description: 'Generate a 6-digit TOTP code from base32 secret.',
      parameters: {
        type: 'object',
        properties: {
          secret: { type: 'string' },
        },
        required: ['secret'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'mcp__shannon-helper__generate_totp',
      description: 'Alias for generate_totp.',
      parameters: {
        type: 'object',
        properties: {
          secret: { type: 'string' },
        },
        required: ['secret'],
        additionalProperties: false,
      },
    },
  },
];

class OpenAiToolRuntimeImpl implements OpenAiToolRuntime {
  readonly tools: OpenAI.Chat.ChatCompletionTool[];
  private readonly sourceDir: string;
  private readonly logger: ActivityLogger;
  private readonly runSubtask: (description: string, prompt: string) => Promise<string>;
  private readonly allowTaskTool: boolean;
  private readonly browserRuntime: ReturnType<typeof createOpenAiBrowserRuntime>;
  private todos: ToolTodo[] = [];

  constructor(context: OpenAiToolContext) {
    this.browserRuntime = createOpenAiBrowserRuntime({
      sourceDir: context.sourceDir,
      logger: context.logger,
    });
    this.allowTaskTool = context.allowTaskTool !== false;
    this.tools = this.buildToolDefinitions();
    this.sourceDir = path.resolve(context.sourceDir);
    this.logger = context.logger;
    this.runSubtask = context.runSubtask;
  }

  async executeToolCall(name: string, rawArguments: string | undefined): Promise<string> {
    try {
      if (this.browserRuntime.canHandle(name)) {
        return this.browserRuntime.execute(name, rawArguments);
      }
      const args = parseToolArguments(rawArguments);
      switch (name) {
        case 'Bash':
          return this.stringifyResult(await this.runBash(args as unknown as BashArgs));
        case 'Read':
          return this.stringifyResult(await this.readFile(args as unknown as ReadArgs));
        case 'Write':
          return this.stringifyResult(await this.writeFile(args as unknown as WriteArgs));
        case 'Glob':
          return this.stringifyResult(await this.globFiles(args as unknown as GlobArgs));
        case 'Grep':
          return this.stringifyResult(await this.grepFiles(args as unknown as GrepArgs));
        case 'TodoWrite':
          return this.stringifyResult(this.writeTodos(args as unknown as TodoWriteArgs));
        case 'Task':
          if (!this.allowTaskTool) {
            return this.stringifyResult({
              ok: false,
              error: 'Task tool is disabled in this runtime',
            });
          }
          return this.stringifyResult(await this.runTask(args as unknown as TaskArgs));
        case 'save_deliverable':
        case 'mcp__shannon-helper__save_deliverable':
          return this.stringifyResult(await this.saveDeliverable(args as unknown as SaveDeliverableArgs));
        case 'generate_totp':
        case 'mcp__shannon-helper__generate_totp':
          return this.stringifyResult(this.generateTotp(args as unknown as GenerateTotpArgs));
        default:
          return this.stringifyResult({
            ok: false,
            error: `Unknown tool: ${name}`,
          });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Tool execution error (${name}): ${message}`);
      return this.stringifyResult({ ok: false, error: message });
    }
  }

  async dispose(): Promise<void> {
    await this.browserRuntime.dispose();
  }

  private buildToolDefinitions(): OpenAI.Chat.ChatCompletionTool[] {
    const definitions = [...TOOL_DEFINITIONS, ...this.browserRuntime.tools];
    if (this.allowTaskTool) {
      return definitions;
    }

    return definitions.filter((tool) => {
      if (tool.type !== 'function') {
        return true;
      }

      return tool.function.name !== 'Task';
    });
  }

  private async runBash(args: BashArgs): Promise<ToolResultShape> {
    if (!args.command || typeof args.command !== 'string') {
      return { ok: false, error: 'Bash requires command:string' };
    }

    const timeout = sanitizeTimeout(args.timeout_ms);
    try {
      const result = await execFile('bash', ['-lc', args.command], {
        cwd: this.sourceDir,
        timeout,
        maxBuffer: 10 * 1024 * 1024,
      });

      return {
        ok: true,
        data: {
          exit_code: 0,
          stdout: truncateText(result.stdout || ''),
          stderr: truncateText(result.stderr || ''),
        },
      };
    } catch (error) {
      const execError = error as {
        code?: number | string;
        stdout?: string;
        stderr?: string;
        message: string;
      };
      return {
        ok: false,
        data: {
          exit_code: execError.code ?? 1,
          stdout: truncateText(execError.stdout || ''),
          stderr: truncateText(execError.stderr || ''),
        },
        error: execError.message,
      };
    }
  }

  private async readFile(args: ReadArgs): Promise<ToolResultShape> {
    if (!args.file_path || typeof args.file_path !== 'string') {
      return { ok: false, error: 'Read requires file_path:string' };
    }

    const resolved = resolvePath(this.sourceDir, args.file_path);
    const content = await fs.readFile(resolved, 'utf8');
    if (content.length === 0) {
      return { ok: true, data: 'File is empty.' };
    }

    const lines = content.split('\n');
    const window = sliceLineWindow(lines, args.offset, args.limit);
    const rendered = window.lines
      .map((line: string, index: number) => `${window.start + index + 1}|${line}`)
      .join('\n');
    return { ok: true, data: truncateText(rendered) };
  }

  private async writeFile(args: WriteArgs): Promise<ToolResultShape> {
    if (!args.file_path || typeof args.file_path !== 'string') {
      return { ok: false, error: 'Write requires file_path:string' };
    }
    if (typeof args.content !== 'string') {
      return { ok: false, error: 'Write requires content:string' };
    }

    const resolved = resolvePath(this.sourceDir, args.file_path);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    await fs.writeFile(resolved, args.content, 'utf8');
    return { ok: true, data: `Wrote ${args.content.length} bytes to ${resolved}` };
  }

  private async globFiles(args: GlobArgs): Promise<ToolResultShape> {
    if (!args.glob_pattern || typeof args.glob_pattern !== 'string') {
      return { ok: false, error: 'Glob requires glob_pattern:string' };
    }

    const normalizedPattern = args.glob_pattern.startsWith('**/')
      ? args.glob_pattern
      : `**/${args.glob_pattern}`;

    const targetDir = args.target_directory
      ? resolvePath(this.sourceDir, args.target_directory)
      : this.sourceDir;

    try {
      const result = await execFile('rg', ['--files', '--glob', normalizedPattern, targetDir], {
        cwd: this.sourceDir,
        maxBuffer: 10 * 1024 * 1024,
      });

      const files = result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      return { ok: true, data: files };
    } catch (error) {
      const execError = error as { code?: number; stderr?: string; message: string };
      if (execError.code === 1) {
        return { ok: true, data: [] };
      }
      return { ok: false, error: execError.stderr || execError.message };
    }
  }

  private async grepFiles(args: GrepArgs): Promise<ToolResultShape> {
    if (!args.pattern || typeof args.pattern !== 'string') {
      return { ok: false, error: 'Grep requires pattern:string' };
    }

    const searchPath = args.path ? resolvePath(this.sourceDir, args.path) : this.sourceDir;
    const rgArgs = ['-n', args.pattern];
    if (args.glob) {
      rgArgs.push('--glob', args.glob);
    }
    rgArgs.push(searchPath);

    try {
      const result = await execFile('rg', rgArgs, {
        cwd: this.sourceDir,
        maxBuffer: 10 * 1024 * 1024,
      });
      const lines = result.stdout
        .split('\n')
        .filter((line) => line.trim().length > 0);
      const headLimit = sanitizeHeadLimit(args.head_limit);
      const sliced = headLimit ? lines.slice(0, headLimit) : lines;
      return { ok: true, data: truncateText(sliced.join('\n')) };
    } catch (error) {
      const execError = error as { code?: number; stdout?: string; stderr?: string; message: string };
      if (execError.code === 1) {
        return { ok: true, data: '' };
      }
      return {
        ok: false,
        error: execError.stderr || execError.message,
        data: truncateText(execError.stdout || ''),
      };
    }
  }

  private writeTodos(args: TodoWriteArgs): ToolResultShape {
    if (!Array.isArray(args.todos)) {
      return { ok: false, error: 'TodoWrite requires todos:array' };
    }

    if (args.merge) {
      const byId = new Map(this.todos.map((todo) => [todo.id, todo]));
      for (const todo of args.todos) {
        byId.set(todo.id, todo);
      }
      this.todos = [...byId.values()];
    } else {
      this.todos = [...args.todos];
    }

    return {
      ok: true,
      data: {
        total: this.todos.length,
        in_progress: this.todos.filter((todo) => todo.status === 'in_progress').length,
        completed: this.todos.filter((todo) => todo.status === 'completed').length,
      },
    };
  }

  private async runTask(args: TaskArgs): Promise<ToolResultShape> {
    if (!args.prompt || typeof args.prompt !== 'string') {
      return { ok: false, error: 'Task requires prompt:string' };
    }

    const description = typeof args.description === 'string' ? args.description : 'Subtask';
    const result = await this.runSubtask(description, args.prompt);
    return {
      ok: true,
      data: truncateText(result),
    };
  }

  private async saveDeliverable(args: SaveDeliverableArgs): Promise<ToolResultShape> {
    const deliverableType = args.deliverable_type;
    const filename = DELIVERABLE_FILENAMES[deliverableType as keyof typeof DELIVERABLE_FILENAMES];
    if (!filename) {
      return { ok: false, error: `Unknown deliverable_type: ${deliverableType}` };
    }

    const deliverablesDir = path.join(this.sourceDir, 'deliverables');
    await fs.mkdir(deliverablesDir, { recursive: true });

    let content = args.content;
    if (!content) {
      if (!args.file_path) {
        return { ok: false, error: 'Either content or file_path is required' };
      }
      const sourcePath = resolveDeliverableInputPath(this.sourceDir, deliverablesDir, args.file_path);
      content = await fs.readFile(sourcePath, 'utf8');
    }

    if (QUEUE_TYPES.has(deliverableType)) {
      const parsed = JSON.parse(content);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { vulnerabilities?: unknown }).vulnerabilities)) {
        return {
          ok: false,
          error: 'Queue deliverable must be JSON object with vulnerabilities array',
        };
      }
    }

    const targetPath = path.join(deliverablesDir, filename);
    await fs.writeFile(targetPath, content, 'utf8');

    return {
      ok: true,
      data: {
        deliverable_type: deliverableType,
        filepath: targetPath,
      },
    };
  }

  private generateTotp(args: GenerateTotpArgs): ToolResultShape {
    if (!args.secret || typeof args.secret !== 'string') {
      return { ok: false, error: 'generate_totp requires secret:string' };
    }

    const normalizedSecret = args.secret.replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z2-7]+=*$/.test(normalizedSecret)) {
      return { ok: false, error: 'Secret must be base32 encoded' };
    }

    const secretBytes = decodeBase32(normalizedSecret);
    const timeStep = 30;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const counter = Math.floor(nowSeconds / timeStep);
    const counterBuffer = Buffer.alloc(8);
    counterBuffer.writeBigUInt64BE(BigInt(counter));
    const digest = createHmac('sha1', secretBytes).update(counterBuffer).digest();
    const offset = digest[digest.length - 1]! & 0x0f;
    const code =
      ((digest[offset]! & 0x7f) << 24) |
      ((digest[offset + 1]! & 0xff) << 16) |
      ((digest[offset + 2]! & 0xff) << 8) |
      (digest[offset + 3]! & 0xff);
    const totpCode = String(code % 1_000_000).padStart(6, '0');

    return {
      ok: true,
      data: {
        totpCode,
        expiresIn: timeStep - (nowSeconds % timeStep),
        timestamp: new Date().toISOString(),
      },
    };
  }

  private stringifyResult(result: ToolResultShape): string {
    return truncateText(JSON.stringify(result, null, 2));
  }
}

function parseToolArguments(rawArguments: string | undefined): Record<string, unknown> {
  if (!rawArguments || rawArguments.trim().length === 0) {
    return {};
  }

  const parsed = JSON.parse(rawArguments);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PentestError(
      'Tool arguments must be a JSON object',
      'config',
      false,
      {},
      ErrorCode.CONFIG_VALIDATION_FAILED
    );
  }

  return parsed as Record<string, unknown>;
}

function sanitizeTimeout(timeout: number | undefined): number {
  if (timeout == null) {
    return 30_000;
  }
  if (!Number.isFinite(timeout) || timeout <= 0) {
    return 30_000;
  }
  return Math.min(Math.floor(timeout), 300_000);
}

function sanitizeHeadLimit(limit: number | undefined): number | null {
  if (limit == null) {
    return null;
  }
  if (!Number.isFinite(limit) || limit <= 0) {
    return null;
  }
  return Math.min(Math.floor(limit), 500);
}

function truncateText(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) {
    return text;
  }

  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...[truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars]`;
}

function resolvePath(sourceDir: string, inputPath: string): string {
  const resolved = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(sourceDir, inputPath);

  if (isPathInBase(sourceDir, resolved) || isPathInBase('/tmp', resolved)) {
    return resolved;
  }

  throw new PentestError(
    `Path outside allowed roots: ${inputPath}`,
    'config',
    false,
    { inputPath },
    ErrorCode.CONFIG_VALIDATION_FAILED
  );
}

function resolveDeliverableInputPath(sourceDir: string, deliverablesDir: string, inputPath: string): string {
  const resolved = resolveDeliverableCandidatePath(sourceDir, deliverablesDir, inputPath);

  if (isPathInBase(deliverablesDir, resolved)) {
    return resolved;
  }

  throw new PentestError(
    `Deliverable path outside allowed directory: ${inputPath}`,
    'config',
    false,
    { inputPath },
    ErrorCode.CONFIG_VALIDATION_FAILED
  );
}

function resolveDeliverableCandidatePath(
  sourceDir: string,
  deliverablesDir: string,
  inputPath: string
): string {
  if (path.isAbsolute(inputPath)) {
    return path.resolve(inputPath);
  }

  const normalizedInput = inputPath.replaceAll('\\', '/').replace(/^\.\/+/, '');
  if (normalizedInput === 'deliverables' || normalizedInput.startsWith('deliverables/')) {
    return path.resolve(sourceDir, normalizedInput);
  }

  return path.resolve(deliverablesDir, inputPath);
}

function isPathInBase(basePath: string, targetPath: string): boolean {
  const normalizedBase = path.resolve(basePath);
  const normalizedTarget = path.resolve(targetPath);
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(normalizedBase + path.sep);
}

function sliceLineWindow(
  lines: string[],
  offset: number | undefined,
  limit: number | undefined
): { start: number; lines: string[] } {
  const total = lines.length;
  if (total === 0) {
    return { start: 0, lines: [] };
  }

  let start = 0;
  if (offset != null && Number.isFinite(offset)) {
    if (offset > 0) {
      start = Math.min(Math.floor(offset) - 1, total - 1);
    } else if (offset < 0) {
      start = Math.max(total + Math.floor(offset), 0);
    }
  }

  let end = total;
  if (limit != null && Number.isFinite(limit) && limit >= 0) {
    end = Math.min(start + Math.floor(limit), total);
  }

  return { start, lines: lines.slice(start, end) };
}

function decodeBase32(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of input.replace(/=+$/g, '')) {
    const value = alphabet.indexOf(char);
    if (value === -1) {
      throw new PentestError(
        `Invalid base32 character: ${char}`,
        'config',
        false,
        {},
        ErrorCode.CONFIG_VALIDATION_FAILED
      );
    }
    bits += value.toString(2).padStart(5, '0');
  }

  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

export function createOpenAiToolRuntime(context: OpenAiToolContext): OpenAiToolRuntime {
  return new OpenAiToolRuntimeImpl(context);
}
