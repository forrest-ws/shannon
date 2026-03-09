// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import fs from 'fs/promises';
import path from 'path';

import OpenAI from 'openai';
import { chromium, type Browser, type BrowserContext, type Dialog, type Page } from 'playwright-core';

import type { ActivityLogger } from '../../types/activity-logger.js';

interface BrowserToolContext {
  sourceDir: string;
  logger: ActivityLogger;
}

interface BrowserLogEntry {
  timestamp: string;
  message: string;
}

interface NetworkLogEntry {
  timestamp: string;
  method: string;
  url: string;
  status?: number;
}

interface DialogAction {
  accept: boolean;
  promptText?: string;
}

interface BrowserToolResult {
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface OpenAiBrowserRuntime {
  readonly tools: OpenAI.Chat.ChatCompletionTool[];
  canHandle(name: string): boolean;
  execute(name: string, rawArguments: string | undefined): Promise<string>;
  dispose(): Promise<void>;
}

type BrowserActionName =
  | 'browser_navigate'
  | 'browser_navigate_back'
  | 'browser_snapshot'
  | 'browser_take_screenshot'
  | 'browser_click'
  | 'browser_hover'
  | 'browser_type'
  | 'browser_press_key'
  | 'browser_wait_for'
  | 'browser_evaluate'
  | 'browser_tabs'
  | 'browser_console_messages'
  | 'browser_network_requests'
  | 'browser_handle_dialog'
  | 'browser_select_option'
  | 'browser_fill_form'
  | 'browser_file_upload'
  | 'browser_scroll';

interface BrowserElementInput {
  ref?: number;
  element?: string;
  selector?: string;
}

interface BrowserSnapshotItem {
  ref: number;
  tag: string;
  selector: string;
  text: string;
  id: string;
  name: string;
  placeholder: string;
}

const TOOL_PREFIXES = ['', 'mcp__playwright__', 'mcp__playwright-agent1__', 'mcp__playwright-agent2__', 'mcp__playwright-agent3__', 'mcp__playwright-agent4__', 'mcp__playwright-agent5__'];

const BROWSER_ACTION_SCHEMAS: Record<BrowserActionName, { description: string; parameters: Record<string, unknown> }> = {
  browser_navigate: {
    description: 'Navigate browser to URL.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  },
  browser_navigate_back: {
    description: 'Navigate browser back.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  browser_snapshot: {
    description: 'Capture page snapshot with interactive elements.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  browser_take_screenshot: {
    description: 'Capture screenshot to file.',
    parameters: {
      type: 'object',
      properties: {
        filename: { type: 'string' },
        fullPage: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  browser_click: {
    description: 'Click element by selector, text, or snapshot ref.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number' },
        element: { type: 'string' },
        selector: { type: 'string' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
      },
      additionalProperties: false,
    },
  },
  browser_hover: {
    description: 'Hover on an element.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number' },
        element: { type: 'string' },
        selector: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  browser_type: {
    description: 'Type or fill text into an element.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number' },
        element: { type: 'string' },
        selector: { type: 'string' },
        text: { type: 'string' },
        submit: { type: 'boolean' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  browser_press_key: {
    description: 'Press keyboard key on active page.',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string' },
      },
      required: ['key'],
      additionalProperties: false,
    },
  },
  browser_wait_for: {
    description: 'Wait for text or timeout.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        timeout_ms: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  browser_evaluate: {
    description: 'Evaluate JavaScript in page context.',
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string' },
        script: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  browser_tabs: {
    description: 'List/select/new/close browser tabs.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'select', 'new', 'close'] },
        index: { type: 'number' },
        url: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  browser_console_messages: {
    description: 'Get recent browser console messages.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  browser_network_requests: {
    description: 'Get recent browser network requests.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  browser_handle_dialog: {
    description: 'Configure next dialog behavior.',
    parameters: {
      type: 'object',
      properties: {
        accept: { type: 'boolean' },
        promptText: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  browser_select_option: {
    description: 'Select option in <select> element.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number' },
        element: { type: 'string' },
        selector: { type: 'string' },
        value: { type: 'string' },
      },
      required: ['value'],
      additionalProperties: false,
    },
  },
  browser_fill_form: {
    description: 'Fill multiple form fields.',
    parameters: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              ref: { type: 'number' },
              element: { type: 'string' },
              selector: { type: 'string' },
              text: { type: 'string' },
              value: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
      },
      required: ['fields'],
      additionalProperties: false,
    },
  },
  browser_file_upload: {
    description: 'Upload file(s) to an input[type=file].',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'number' },
        element: { type: 'string' },
        selector: { type: 'string' },
        paths: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      required: ['paths'],
      additionalProperties: false,
    },
  },
  browser_scroll: {
    description: 'Scroll page or element into view.',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        scrollIntoView: { type: 'boolean' },
        ref: { type: 'number' },
        element: { type: 'string' },
        selector: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
};

class OpenAiBrowserRuntimeImpl implements OpenAiBrowserRuntime {
  readonly tools: OpenAI.Chat.ChatCompletionTool[];
  private readonly sourceDir: string;
  private readonly logger: ActivityLogger;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private pages: Page[] = [];
  private currentPageIndex = -1;
  private nextRefId = 1;
  private readonly refSelectors = new Map<number, string>();
  private readonly consoleMessages: BrowserLogEntry[] = [];
  private readonly networkLogs: NetworkLogEntry[] = [];
  private pendingDialogAction: DialogAction | null = null;

  constructor(context: BrowserToolContext) {
    this.sourceDir = path.resolve(context.sourceDir);
    this.logger = context.logger;
    this.tools = createBrowserToolDefinitions();
  }

  canHandle(name: string): boolean {
    return normalizeBrowserActionName(name) !== null;
  }

  async execute(name: string, rawArguments: string | undefined): Promise<string> {
    const action = normalizeBrowserActionName(name);
    if (!action) {
      return stringifyResult({ ok: false, error: `Unsupported browser action: ${name}` });
    }

    const args = parseArguments(rawArguments);
    try {
      const result = await this.executeAction(action, args);
      return stringifyResult(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Browser action ${action} failed: ${message}`);
      return stringifyResult({ ok: false, error: message });
    }
  }

  async dispose(): Promise<void> {
    if (this.context) {
      await this.context.close();
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
    }
    this.pages = [];
    this.currentPageIndex = -1;
    this.refSelectors.clear();
  }

  private async executeAction(
    action: BrowserActionName,
    args: Record<string, unknown>
  ): Promise<BrowserToolResult> {
    switch (action) {
      case 'browser_navigate':
        return this.navigate(args);
      case 'browser_navigate_back':
        return this.navigateBack();
      case 'browser_snapshot':
        return this.snapshot();
      case 'browser_take_screenshot':
        return this.takeScreenshot(args);
      case 'browser_click':
        return this.click(args as BrowserElementInput & { button?: string });
      case 'browser_hover':
        return this.hover(args as BrowserElementInput);
      case 'browser_type':
        return this.typeText(args as BrowserElementInput & { text?: string; submit?: boolean });
      case 'browser_press_key':
        return this.pressKey(args);
      case 'browser_wait_for':
        return this.waitFor(args);
      case 'browser_evaluate':
        return this.evaluate(args);
      case 'browser_tabs':
        return this.tabs(args);
      case 'browser_console_messages':
        return { ok: true, data: this.consoleMessages.slice(-100) };
      case 'browser_network_requests':
        return { ok: true, data: this.networkLogs.slice(-100) };
      case 'browser_handle_dialog':
        return this.handleDialog(args);
      case 'browser_select_option':
        return this.selectOption(args as BrowserElementInput & { value?: string });
      case 'browser_fill_form':
        return this.fillForm(args);
      case 'browser_file_upload':
        return this.fileUpload(args as BrowserElementInput & { paths?: unknown[] });
      case 'browser_scroll':
        return this.scroll(args as BrowserElementInput & { x?: number; y?: number; scrollIntoView?: boolean });
      default:
        return { ok: false, error: `Unhandled browser action: ${action}` };
    }
  }

  private async ensurePage(): Promise<Page> {
    if (!this.browser) {
      this.browser = await launchChromium();
    }
    if (!this.context) {
      this.context = await this.browser.newContext();
    }

    if (this.currentPageIndex >= 0 && this.pages[this.currentPageIndex]) {
      return this.pages[this.currentPageIndex]!;
    }

    const page = await this.context.newPage();
    this.attachPage(page);
    this.pages.push(page);
    this.currentPageIndex = this.pages.length - 1;
    return page;
  }

  private attachPage(page: Page): void {
    page.on('console', (msg) => {
      this.consoleMessages.push({
        timestamp: new Date().toISOString(),
        message: `[${msg.type()}] ${msg.text()}`,
      });
      this.trimConsoleMessages();
    });

    page.on('requestfinished', async (request) => {
      const response = await request.response();
      const status = response?.status();
      this.networkLogs.push({
        timestamp: new Date().toISOString(),
        method: request.method(),
        url: request.url(),
        ...(status !== undefined && { status }),
      });
      this.trimNetworkLogs();
    });

    page.on('requestfailed', (request) => {
      this.networkLogs.push({
        timestamp: new Date().toISOString(),
        method: request.method(),
        url: request.url(),
      });
      this.trimNetworkLogs();
    });

    page.on('dialog', async (dialog: Dialog) => {
      const action = this.pendingDialogAction || { accept: true };
      this.pendingDialogAction = null;
      if (action.accept) {
        await dialog.accept(action.promptText);
      } else {
        await dialog.dismiss();
      }
    });
  }

  private trimConsoleMessages(): void {
    if (this.consoleMessages.length > 300) {
      this.consoleMessages.splice(0, this.consoleMessages.length - 300);
    }
  }

  private trimNetworkLogs(): void {
    if (this.networkLogs.length > 500) {
      this.networkLogs.splice(0, this.networkLogs.length - 500);
    }
  }

  private async navigate(args: Record<string, unknown>): Promise<BrowserToolResult> {
    const url = readStringArg(args, 'url');
    if (!url) {
      return { ok: false, error: 'browser_navigate requires url:string' };
    }

    const page = await this.ensurePage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    return {
      ok: true,
      data: {
        url: page.url(),
        title: await page.title(),
      },
    };
  }

  private async navigateBack(): Promise<BrowserToolResult> {
    const page = await this.ensurePage();
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 60_000 });
    return { ok: true, data: { url: page.url(), title: await page.title() } };
  }

  private async snapshot(): Promise<BrowserToolResult> {
    const page = await this.ensurePage();
    this.refSelectors.clear();
    this.nextRefId = 1;

    const data = await page.evaluate(() => {
      function cssPath(element: any): string {
        if (element.id) {
          return `#${element.id}`;
        }
        const parts: string[] = [];
        let current: any = element;
        while (current && current.nodeType === 1 && parts.length < 6) {
          const tag = current.tagName.toLowerCase();
          const parent = current.parentElement;
          if (!parent) {
            parts.unshift(tag);
            break;
          }
          const siblings = Array.from(parent.children).filter((sib: any) => sib.tagName === current.tagName);
          if (siblings.length > 1) {
            const index = siblings.indexOf(current) + 1;
            parts.unshift(`${tag}:nth-of-type(${index})`);
          } else {
            parts.unshift(tag);
          }
          current = parent;
        }
        return parts.join(' > ');
      }

      const nodes = Array.from(
        (globalThis as any).document.querySelectorAll('a,button,input,textarea,select,[role="button"],[onclick]')
      ).slice(0, 120);

      return {
        url: (globalThis as any).window.location.href,
        title: (globalThis as any).document.title,
        elements: nodes.map((el: any) => {
          return {
            tag: el.tagName.toLowerCase(),
            selector: cssPath(el),
            text: (el.innerText || '').trim().slice(0, 140),
            id: el.id || '',
            name: el.name || '',
            placeholder: el.placeholder || '',
          };
        }),
      };
    });

    const snapshotItems: BrowserSnapshotItem[] = [];
    for (const element of data.elements as Array<{
      tag: string;
      selector: string;
      text: string;
      id: string;
      name: string;
      placeholder: string;
    }>) {
      const ref = this.nextRefId++;
      this.refSelectors.set(ref, element.selector);
      snapshotItems.push({
        ref,
        tag: element.tag,
        selector: element.selector,
        text: element.text,
        id: element.id,
        name: element.name,
        placeholder: element.placeholder,
      });
    }

    return {
      ok: true,
      data: {
        url: data.url,
        title: data.title,
        element_count: snapshotItems.length,
        elements: snapshotItems,
      },
    };
  }

  private async takeScreenshot(args: Record<string, unknown>): Promise<BrowserToolResult> {
    const page = await this.ensurePage();
    const filename = readStringArg(args, 'filename') || `screenshot-${Date.now()}.png`;
    const fullPage = readBooleanArg(args, 'fullPage') ?? true;
    const screenshotsDir = path.join(this.sourceDir, 'deliverables', 'screenshots');
    await fs.mkdir(screenshotsDir, { recursive: true });
    const targetPath = path.join(screenshotsDir, sanitizeFilename(filename));
    await page.screenshot({ path: targetPath, fullPage });
    return { ok: true, data: { filepath: targetPath, url: page.url() } };
  }

  private async click(args: BrowserElementInput & { button?: string }): Promise<BrowserToolResult> {
    const page = await this.ensurePage();
    const selector = this.resolveSelector(args);
    const button = readMouseButton(args.button);
    await this.locatorFor(page, selector).first().click({ button, timeout: 30_000 });
    return { ok: true, data: { clicked: selector } };
  }

  private async hover(args: BrowserElementInput): Promise<BrowserToolResult> {
    const page = await this.ensurePage();
    const selector = this.resolveSelector(args);
    await this.locatorFor(page, selector).first().hover({ timeout: 30_000 });
    return { ok: true, data: { hovered: selector } };
  }

  private async typeText(
    args: BrowserElementInput & { text?: string; submit?: boolean }
  ): Promise<BrowserToolResult> {
    const page = await this.ensurePage();
    const selector = this.resolveSelector(args);
    const text = args.text;
    if (typeof text !== 'string') {
      return { ok: false, error: 'browser_type requires text:string' };
    }

    const locator = this.locatorFor(page, selector).first();
    await locator.fill(text, { timeout: 30_000 });
    if (args.submit === true) {
      await locator.press('Enter');
    }
    return { ok: true, data: { typed: selector, text_length: text.length } };
  }

  private async pressKey(args: Record<string, unknown>): Promise<BrowserToolResult> {
    const key = readStringArg(args, 'key');
    if (!key) {
      return { ok: false, error: 'browser_press_key requires key:string' };
    }
    const page = await this.ensurePage();
    await page.keyboard.press(key);
    return { ok: true, data: { key } };
  }

  private async waitFor(args: Record<string, unknown>): Promise<BrowserToolResult> {
    const page = await this.ensurePage();
    const timeoutMs = readNumberArg(args, 'timeout_ms') ?? 5_000;
    const text = readStringArg(args, 'text');
    if (text) {
      await page.locator(`text=${text}`).first().waitFor({ timeout: timeoutMs });
      return { ok: true, data: { waited_for_text: text, timeout_ms: timeoutMs } };
    }
    await page.waitForTimeout(timeoutMs);
    return { ok: true, data: { waited_ms: timeoutMs } };
  }

  private async evaluate(args: Record<string, unknown>): Promise<BrowserToolResult> {
    const script = readStringArg(args, 'expression') || readStringArg(args, 'script');
    if (!script) {
      return { ok: false, error: 'browser_evaluate requires expression or script' };
    }

    const page = await this.ensurePage();
    const result = await page.evaluate((expression) => {
      // eslint-disable-next-line no-eval
      return eval(expression);
    }, script);
    return { ok: true, data: result };
  }

  private async tabs(args: Record<string, unknown>): Promise<BrowserToolResult> {
    const action = readStringArg(args, 'action') || 'list';
    const context = await this.ensureContext();

    if (action === 'new') {
      const page = await context.newPage();
      this.attachPage(page);
      this.pages.push(page);
      this.currentPageIndex = this.pages.length - 1;
      const url = readStringArg(args, 'url');
      if (url) {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
      }
      return { ok: true, data: { current_index: this.currentPageIndex, url: page.url() } };
    }

    if (action === 'select') {
      const index = readNumberArg(args, 'index');
      if (index == null || index < 0 || index >= this.pages.length) {
        return { ok: false, error: 'browser_tabs select requires valid index' };
      }
      this.currentPageIndex = Math.floor(index);
      return { ok: true, data: { current_index: this.currentPageIndex, url: this.pages[this.currentPageIndex]!.url() } };
    }

    if (action === 'close') {
      const indexRaw = readNumberArg(args, 'index');
      const index = indexRaw == null ? this.currentPageIndex : Math.floor(indexRaw);
      if (index < 0 || index >= this.pages.length) {
        return { ok: false, error: 'browser_tabs close requires valid index' };
      }
      const page = this.pages[index]!;
      await page.close();
      this.pages.splice(index, 1);
      if (this.pages.length === 0) {
        this.currentPageIndex = -1;
      } else {
        this.currentPageIndex = Math.min(this.currentPageIndex, this.pages.length - 1);
      }
      return { ok: true, data: { remaining_tabs: this.pages.length, current_index: this.currentPageIndex } };
    }

    return {
      ok: true,
      data: await Promise.all(this.pages.map(async (page, index) => ({
        index,
        current: index === this.currentPageIndex,
        url: page.url(),
        title: await page.title(),
      }))),
    };
  }

  private handleDialog(args: Record<string, unknown>): BrowserToolResult {
    const accept = readBooleanArg(args, 'accept');
    const promptText = readStringArg(args, 'promptText');
    this.pendingDialogAction = {
      accept: accept ?? true,
      ...(promptText ? { promptText } : {}),
    };
    return { ok: true, data: this.pendingDialogAction };
  }

  private async selectOption(
    args: BrowserElementInput & { value?: string }
  ): Promise<BrowserToolResult> {
    const value = args.value;
    if (typeof value !== 'string') {
      return { ok: false, error: 'browser_select_option requires value:string' };
    }
    const page = await this.ensurePage();
    const selector = this.resolveSelector(args);
    await this.locatorFor(page, selector).first().selectOption(value);
    return { ok: true, data: { selector, value } };
  }

  private async fillForm(args: Record<string, unknown>): Promise<BrowserToolResult> {
    const rawFields = args.fields;
    if (!Array.isArray(rawFields)) {
      return { ok: false, error: 'browser_fill_form requires fields:array' };
    }
    const page = await this.ensurePage();
    const filled: Array<{ selector: string; text_length: number }> = [];
    for (const field of rawFields) {
      if (!field || typeof field !== 'object') {
        continue;
      }
      const fieldObj = field as Record<string, unknown>;
      const selectorInput: BrowserElementInput = {
        ...(asNumber(fieldObj.ref) !== undefined && { ref: asNumber(fieldObj.ref)! }),
        ...(asString(fieldObj.element) !== undefined && { element: asString(fieldObj.element)! }),
        ...(asString(fieldObj.selector) !== undefined && { selector: asString(fieldObj.selector)! }),
      };
      const selector = this.resolveSelector(selectorInput);
      const text = asString(fieldObj.text) || asString(fieldObj.value);
      if (!text) {
        continue;
      }
      await this.locatorFor(page, selector).first().fill(text);
      filled.push({ selector, text_length: text.length });
    }
    return { ok: true, data: { filled } };
  }

  private async fileUpload(
    args: BrowserElementInput & { paths?: unknown[] }
  ): Promise<BrowserToolResult> {
    if (!Array.isArray(args.paths) || args.paths.length === 0) {
      return { ok: false, error: 'browser_file_upload requires paths:string[]' };
    }
    const selector = this.resolveSelector(args);
    const resolvedPaths = args.paths
      .map((value) => (typeof value === 'string' ? resolveLocalPath(this.sourceDir, value) : null))
      .filter((value): value is string => value != null);
    if (resolvedPaths.length === 0) {
      return { ok: false, error: 'browser_file_upload paths must contain valid strings' };
    }
    const page = await this.ensurePage();
    await this.locatorFor(page, selector).first().setInputFiles(resolvedPaths);
    return { ok: true, data: { selector, files: resolvedPaths } };
  }

  private async scroll(
    args: BrowserElementInput & { x?: number; y?: number; scrollIntoView?: boolean }
  ): Promise<BrowserToolResult> {
    const page = await this.ensurePage();
    if (args.scrollIntoView === true) {
      const selector = this.resolveSelector(args);
      await this.locatorFor(page, selector).first().scrollIntoViewIfNeeded();
      return { ok: true, data: { selector, mode: 'into_view' } };
    }

    const x = typeof args.x === 'number' ? args.x : 0;
    const y = typeof args.y === 'number' ? args.y : 600;
    await page.mouse.wheel(x, y);
    return { ok: true, data: { x, y } };
  }

  private resolveSelector(input: BrowserElementInput): string {
    if (input.selector && input.selector.trim()) {
      return input.selector.trim();
    }
    if (typeof input.ref === 'number') {
      const selector = this.refSelectors.get(Math.floor(input.ref));
      if (selector) {
        return selector;
      }
    }
    if (input.element && input.element.trim()) {
      const raw = input.element.trim();
      if (raw.startsWith('ref:')) {
        const value = Number(raw.slice(4));
        const selector = this.refSelectors.get(Math.floor(value));
        if (selector) {
          return selector;
        }
      }
      if (looksLikeSelector(raw)) {
        return raw;
      }
      return `text=${raw}`;
    }

    throw new Error('Element reference missing. Provide selector, ref, or element.');
  }

  private locatorFor(page: Page, selector: string) {
    if (selector.startsWith('/')) {
      return page.locator(`xpath=${selector}`);
    }
    return page.locator(selector);
  }

  private async ensureContext(): Promise<BrowserContext> {
    await this.ensurePage();
    return this.context!;
  }
}

async function launchChromium(): Promise<Browser> {
  const executablePath = await resolveChromiumExecutablePath();
  const isDocker = process.env.SHANNON_DOCKER === 'true';
  return chromium.launch({
    headless: true,
    ...(executablePath && { executablePath }),
    args: isDocker ? ['--no-sandbox', '--disable-dev-shm-usage'] : [],
  });
}

async function resolveChromiumExecutablePath(): Promise<string | undefined> {
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (fromEnv && (await pathExists(fromEnv))) {
    return fromEnv;
  }
  const dockerDefault = '/usr/bin/chromium-browser';
  if (await pathExists(dockerDefault)) {
    return dockerDefault;
  }
  const altDockerPath = '/usr/bin/chromium';
  if (await pathExists(altDockerPath)) {
    return altDockerPath;
  }
  return undefined;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

function createBrowserToolDefinitions(): OpenAI.Chat.ChatCompletionTool[] {
  const definitions: OpenAI.Chat.ChatCompletionTool[] = [];
  for (const [action, schema] of Object.entries(BROWSER_ACTION_SCHEMAS) as Array<[BrowserActionName, { description: string; parameters: Record<string, unknown> }]>) {
    for (const prefix of TOOL_PREFIXES) {
      definitions.push({
        type: 'function',
        function: {
          name: `${prefix}${action}`,
          description: schema.description,
          parameters: schema.parameters,
        },
      });
    }
  }
  return definitions;
}

function normalizeBrowserActionName(name: string): BrowserActionName | null {
  if (name in BROWSER_ACTION_SCHEMAS) {
    return name as BrowserActionName;
  }
  for (const prefix of TOOL_PREFIXES) {
    if (!prefix) {
      continue;
    }
    if (name.startsWith(prefix)) {
      const candidate = name.slice(prefix.length);
      if (candidate in BROWSER_ACTION_SCHEMAS) {
        return candidate as BrowserActionName;
      }
    }
  }
  return null;
}

function parseArguments(rawArguments: string | undefined): Record<string, unknown> {
  if (!rawArguments || rawArguments.trim().length === 0) {
    return {};
  }
  const parsed = JSON.parse(rawArguments);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Tool arguments must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function readStringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' ? value : undefined;
}

function readBooleanArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  return typeof value === 'boolean' ? value : undefined;
}

function readNumberArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function readMouseButton(value: string | undefined): 'left' | 'right' | 'middle' {
  if (value === 'right' || value === 'middle') {
    return value;
  }
  return 'left';
}

function stringifyResult(result: BrowserToolResult): string {
  return JSON.stringify(result, null, 2);
}

function looksLikeSelector(value: string): boolean {
  return (
    value.startsWith('#') ||
    value.startsWith('.') ||
    value.startsWith('[') ||
    value.startsWith('/') ||
    value.startsWith('text=') ||
    value.startsWith('css=') ||
    value.startsWith('xpath=')
  );
}

function sanitizeFilename(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function resolveLocalPath(sourceDir: string, candidate: string): string {
  if (path.isAbsolute(candidate)) {
    return candidate;
  }
  return path.resolve(sourceDir, candidate);
}

export function createOpenAiBrowserRuntime(context: BrowserToolContext): OpenAiBrowserRuntime {
  return new OpenAiBrowserRuntimeImpl(context);
}
