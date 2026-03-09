# LLMDFA-Inspired Engine Integration Plan (Parked)

## Status

- `state`: Planned only
- `implementation`: Not started
- `owner`: Unassigned
- `note`: This document is a design and execution plan only. No code work from this plan should begin until explicitly approved.

## Goal

Add an LLMDFA-inspired data flow analysis engine to Shannon Pro-style workflows so vulnerability specialists receive high-signal source-to-sink traces (with context and confidence) before exploitation.

## Hard Constraints

- Do not copy LLMDFA source code directly.
- Use clean-room reimplementation only.
- Keep Shannon Lite behavior stable by feature-gating the data flow engine.
- No fallback behavior that silently bypasses required analysis when feature is enabled.

## Scope (MVP)

- Languages: TypeScript and JavaScript
- Vulnerability classes: Injection, XSS, SSRF
- Output: machine-readable per-class data flow artifacts consumed by vuln agents

## Out of Scope (MVP)

- Multi-language support beyond JS/TS
- Full SMT-backed path solving parity with LLMDFA
- End-to-end replacement of existing agent logic

## Proposed New Configuration Surface

### Files to Modify

- `src/types/config.ts`
  - Add:
    - `dataflow?: DataflowConfig`
    - `DataflowConfig` interface
  - Suggested fields:
    - `enabled: boolean`
    - `mode: 'deterministic' | 'hybrid'`
    - `classes: Array<'injection' | 'xss' | 'ssrf'>`
    - `max_files?: number`
    - `max_traces_per_class?: number`
    - `fail_on_analysis_error?: boolean`

- `configs/config-schema.json`
  - Add `dataflow` schema block and validation rules.

- `.env.example`
  - Add optional env toggles for defaults/overrides if needed (only if config-level control is insufficient).

## Engine Architecture (New Modules)

Create a new top-level engine package:

- `src/dataflow/types.ts`
  - Shared types: `DfNode`, `DfEdge`, `DfTrace`, `DfArtifact`, `DfClass`, `DfConfidence`.

- `src/dataflow/specs/types.ts`
  - Spec shape definitions for sources/sinks/sanitizers.

- `src/dataflow/specs/injection.json`
- `src/dataflow/specs/xss.json`
- `src/dataflow/specs/ssrf.json`
  - Class-specific source/sink/sanitizer rules.

- `src/dataflow/index.ts`
  - Main orchestration entrypoint for engine execution.

- `src/dataflow/repo-index.ts`
  - Repo file discovery/filtering and analysis bounds.

- `src/dataflow/adapters/ts-parser.ts`
  - JS/TS AST extraction for functions, calls, params, returns.

- `src/dataflow/callgraph.ts`
  - Interprocedural call graph construction and lookups.

- `src/dataflow/propagation.ts`
  - Intra-procedural taint/flow propagation.

- `src/dataflow/reachability.ts`
  - Interprocedural trace expansion with context tracking.

- `src/dataflow/validation.ts`
  - Path sanity checks and confidence scoring.

- `src/dataflow/serializer.ts`
  - Persist normalized artifacts to deliverables.

- `src/dataflow/cache.ts`
  - Hash-based cache to avoid re-analysis churn.

## Service Layer Integration

### Files to Add

- `src/services/dataflow-analysis.ts`
  - Service boundary for Temporal activities.
  - Inputs: repo path, config, logger.
  - Outputs: class artifacts + summary context blocks.

### Files to Modify

- `src/services/container.ts`
  - Register `DataflowAnalysisService` in DI container.

- `src/services/index.ts`
  - Export service and related types.

- `src/services/agent-execution.ts`
  - Populate `context` with data flow summary slices for vuln agents.
  - Ensure context injection is class-specific and size-bounded.

## Temporal Workflow Integration

### Files to Modify

- `src/temporal/shared.ts`
  - Add workflow state fields for data flow phase metrics/artifact references.

- `src/temporal/activities.ts`
  - Add activity:
    - `runDataflowAnalysis(input: ActivityInput): Promise<DataflowMetrics>`
  - Add activity wrapper error classification and heartbeat behavior.

- `src/temporal/workflows.ts`
  - Insert gated phase between recon and parallel vuln phase.
  - Behavior:
    - if `dataflow.enabled = false`: skip
    - if enabled and fails:
      - fail workflow if `fail_on_analysis_error = true`
      - otherwise fail fast for phase and stop (no silent bypass)

## Deliverables and Queue Handoff

### Files to Modify

- `mcp-server/src/types/deliverables.ts`
  - Add optional new deliverable types for data flow artifacts if required by save tooling.

- `src/session-manager.ts`
  - If introducing strict validator checks for data flow artifacts before vuln agents, update `AGENT_VALIDATORS`.

- `src/services/queue-validation.ts`
  - No functional change required for MVP unless queue schema receives new optional dataflow metadata.

### Artifact Files (Generated at Runtime)

- `deliverables/dataflow_injection.json`
- `deliverables/dataflow_xss.json`
- `deliverables/dataflow_ssrf.json`
- Optional compact summary:
  - `deliverables/dataflow_summary.md`

## Prompt Contract Updates

### Files to Modify

- `prompts/vuln-injection.txt`
- `prompts/vuln-xss.txt`
- `prompts/vuln-ssrf.txt`

Changes:

- Add explicit section for consumed data flow artifact format.
- Require agents to prioritize artifact-backed paths first.
- Keep existing methodology sections intact; this is an input-quality upgrade, not role replacement.

## Executor / Provider Considerations

### Files to Review/Adjust (if needed)

- `src/ai/executors/types.ts`
- `src/ai/executors/registry.ts`
- `src/ai/executors/openai.ts`
- `src/ai/claude-executor.ts`

Notes:

- No provider-specific behavior should be required for deterministic engine path.
- If hybrid LLM classification is enabled, ensure behavior and budget controls are provider-agnostic.

## Testing Plan

### Files to Add

- `src/dataflow/__tests__/spec-loader.test.ts`
- `src/dataflow/__tests__/propagation.test.ts`
- `src/dataflow/__tests__/reachability.test.ts`
- `src/dataflow/__tests__/validation.test.ts`
- `src/services/__tests__/dataflow-analysis.test.ts`
- `src/temporal/__tests__/workflow-dataflow-phase.test.ts`

### Test Coverage Targets

- Correct source/sink extraction for all 3 classes.
- Stable trace generation across common framework patterns.
- Deterministic output under fixed repo and config.
- Workflow behavior under:
  - dataflow enabled/disabled
  - engine failure with strict mode on/off

## Phased Execution Checklist

## Phase 0 - Gate and Design Finalization

- [ ] Legal clean-room signoff recorded.
- [ ] Final MVP class/language scope locked.
- [ ] Config contract finalized.

## Phase 1 - Core Engine Skeleton

- [ ] Add `src/dataflow/` core modules and types.
- [ ] Implement repo indexing and AST adapter for JS/TS.
- [ ] Build initial callgraph and propagation primitives.

## Phase 2 - Spec and Rule Pipeline

- [ ] Add spec files for injection/xss/ssrf.
- [ ] Implement source/sink/sanitizer extraction from specs.
- [ ] Validate spec load and schema correctness in tests.

## Phase 3 - Trace Generation and Validation

- [ ] Implement interprocedural trace building.
- [ ] Add confidence scoring and deduplication.
- [ ] Emit stable JSON artifacts.

## Phase 4 - Service and Workflow Wiring

- [ ] Add `DataflowAnalysisService`.
- [ ] Register in container and service exports.
- [ ] Add Temporal activity and workflow phase integration.

## Phase 5 - Prompt and Agent Context Integration

- [ ] Update vuln prompts to consume artifacts.
- [ ] Inject bounded context in `AgentExecutionService`.
- [ ] Validate agent behavior against artifact-driven prioritization.

## Phase 6 - Hardening and Metrics

- [ ] Add runtime metrics (duration, traces, coverage).
- [ ] Add cache behavior and invalidation controls.
- [ ] Run end-to-end regression against representative repos.

## Acceptance Criteria (MVP)

- Data flow phase produces class-specific artifacts for JS/TS targets.
- Vulnerability agents consume data flow context before generating queues.
- No regression to existing pipeline when `dataflow.enabled = false`.
- Workflow fails deterministically on engine failure when strict mode is enabled.
- All new tests pass and core workflows remain stable.

## Estimated Timeline

- MVP: 5-7 weeks
- Extended parity (more languages + deeper feasibility checks): 8-12 weeks

## Risks and Mitigations

- Performance on large monorepos
  - Mitigation: file caps, caching, package-boundary pruning.
- Framework-specific sink diversity
  - Mitigation: spec-driven sink sets with iterative expansion.
- Context bloat in agent prompts
  - Mitigation: compact summaries + top-N prioritized traces.

## Deferred Follow-Ups (Post-MVP)

- Multi-language adapters (Python, Java)
- Optional SMT-backed feasibility mode
- Cross-run artifact reuse for CI
- Rich artifact diffing between commits
