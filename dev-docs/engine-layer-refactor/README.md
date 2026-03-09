# Engine Layer Refactor Tracker

## Goal

Introduce a provider-aware AI execution layer so Shannon can run different executors with provider-specific schemas and capabilities, instead of hard-coding a single Claude execution path.

## Scope

- Add an executor registry and provider selection mechanism.
- Keep the current Claude execution path as one executor.
- Add a dedicated router executor path as a second selectable executor.
- Wire agent execution through the selected executor.
- Validate provider configuration during preflight.
- Document migration steps for future executors (OpenAI, Gemini, others).

## Provider Model

- `claude`: Direct Claude SDK execution path.
- `router`: Execution via router mode (`ANTHROPIC_BASE_URL` + `ROUTER_DEFAULT`).
- `openai`: OpenAI executor with native chat-completions tool loop.

Provider is selected through:

- `SHANNON_AI_PROVIDER` (`claude`, `router`, or `openai`)
- Legacy compatibility: if `SHANNON_AI_PROVIDER` is unset and `ANTHROPIC_BASE_URL` is set, provider resolves to `router`.

## Milestones

- [x] Create executor abstraction types.
- [x] Add executor registry.
- [x] Add `claude` executor implementation.
- [x] Add `router` executor implementation.
- [x] Route `AgentExecutionService` through selected executor.
- [x] Add provider selection + preflight validation for provider config.
- [x] Surface provider selection in runtime config (`.env.example`, `docker-compose.yml`, `shannon` CLI option).
- [x] Add OpenAI executor with provider-specific model-tier mapping.
- [x] Add executor capability contracts (tool-call schema support and pipeline readiness).
- [x] Enable OpenAI executor for pipeline runs using a native tool loop.
- [ ] Add native Gemini executor scaffold.
- [ ] Split provider-specific preflight checks into per-executor validators.

## Next Technical Steps

1. Add `GeminiExecutor` scaffold with provider-native client wiring.
2. Define a normalized event stream contract (`assistant`, `tool_use`, `tool_result`, `result`, `error`) for all executors.
3. Move message parsing from Claude-specific handlers to executor-owned adapters.
4. Expand native OpenAI toolset (browser automation parity, richer subagent/task orchestration).
5. Add integration tests that execute the same pipeline step across at least two executors.
