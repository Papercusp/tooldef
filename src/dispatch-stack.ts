/**
 * Named, ordered, replaceable dispatch pipeline.
 *
 * The dispatcher's pre-handler gates (role, capability, quota), context
 * decorators (timeout, idle watchdog, replay buffer, ctx.emit/progress/
 * askUser/publishState/metadata wrappers), and handler-invoke step are
 * each one entry in a typed stack.
 *
 * The stack ordering is load-bearing (e.g. timeout must arm before
 * idle-watchdog because idle-watchdog races against the same
 * AbortController). The default order is exported as a constant and is
 * what production uses. Hosts can derive a customized stack by replacing
 * a step by name (`withReplacedStep`); inserting / removing steps is
 * intentionally not supported in v1 — the stack invariants are tighter
 * than that.
 *
 * Telemetry sits outside the stack: it runs in the orchestrator's
 * finally block with the final result, on every termination (gate
 * denial, success, error, timeout). Surfaces as `recordTelemetry()` here
 * so it stays co-located with the steps it observes.
 */

import type { ToolResult } from './wire';
import { decode, isResultFormat } from '@papercusp/result-encoding';
import { applySeeAlso } from './see-also';
import { applyDenominator } from './denominator';
import { applyResultAnnotator } from './result-annotator';
import type { AgentRole } from './host-types';
import {
  PROJECTED_TOOL_REGISTRY_SOURCE,
  toolDeclaresGate,
  type AbortCompletionReceipt,
  type ProjectedTool,
  type PreparedToolInvocation,
  type UnifiedToolContext,
} from './tool-projection';
import {
  openBuffer as openReplayBuffer,
  type ReplayBufferWriter,
} from './replay-buffer';
import {
  cancelPendingCardsForRun,
  registerCard,
  registerPreparedCard,
} from './card-correlator';
import { openRun, closeRun, setToolState } from './state-channel';
import type { CardResponse, CardSpec } from './types';
import { validateSync, formatIssues, type StandardSchemaV1 } from './standard-schema';
import { isLateCompletionSafeRead, tierFor } from './capability-tiers';
import {
  collectEntityRefs,
  formatEntityRefViolations,
  resolveEntityRefs,
} from './entity-ref';
import {
  PASS_THROUGH,
  HarnessRequiredError,
  InvalidInputError,
  UnauthorizedToolError,
  defaultComputeQuotaWindow,
  type CapabilityEnvelopeVerdict,
  type DispatchAuthorization,
  type DispatchProjectedDeps,
  type DispatchProjectedErrorCode,
  type DispatchProjectedResult,
} from './dispatch-types';
import {
  appliedExecutionRevision,
  evaluateKernelEnforcement,
  isKernelDenied,
  type KernelBoundary,
  type KernelEnforcementPort,
  type KernelEnforcementResult,
  type KernelExecutionRevision,
  type KernelOwnershipRequirement,
} from './kernel-enforcement';
import { evaluateDataCondition } from '@papercusp/rules';
import type { ToolPreInvokeEvent, ToolRequireSpec } from './requires';
import { applyWorkspaceTxContract } from './workspace-tx';
import { createPhaseTracker, trackPhase, type PhaseInterval, type PhaseTracker } from './phase-tracker';
import { prepareDispatchPremises } from './dispatch-premises';
import { dispatchWithToolExecution, selectToolExecution, type ToolExecutionReceipt, type ToolExecutionRefusal } from './execution-contract';
import { type BatchItemResult, type BatchResult, type NativeBatchResult } from './batch';
import { standardValidate } from './standard-schema';
import { formatOptsFromCtx, serializeToolResponse } from './serialize-result';

/* ─── Step names ─────────────────────────────────────────────────────── */

export type DispatchStepName =
  | 'kernel-preflight'
  | 'default-deny'
  | 'role-allowlist'
  | 'capability-check'
  | 'capability-envelope'
  | 'role-requirement'
  | 'harness-check'
  | 'quota'
  | 'authorize'
  | 'preconditions'
  | 'entity-check'
  | 'premises'
  | 'timeout'
  | 'idle-watchdog'
  | 'replay-buffer'
  | 'ctx-bindings'
  | 'kernel-enforce'
  | 'invoke';

/* ─── Per-call mutable state ─────────────────────────────────────────── */

/**
 * Mutable state that flows between steps. Read-only fields are set at
 * init; mutable fields are written by specific steps (named in each
 * field's comment). Keeping this typed lets a future step author see
 * which prior steps they depend on without having to read the code.
 */
export interface DispatchExecution {
  // ─── set at init, never mutated ─────────────────────────────────────
  readonly tool: ProjectedTool;
  readonly toolName: string;
  readonly input: unknown;
  /** Framework-owned evidence; handler metadata cannot overwrite it. */
  readonly premises: ReturnType<typeof prepareDispatchPremises> & { irreversible?: boolean; resolutions?: unknown[] };
  /** Original ctx as received by the dispatcher. */
  readonly ctx: UnifiedToolContext;
  readonly deps: DispatchProjectedDeps;
  /**
   * Per-call correlation id handed to BOTH `onDispatchStart` and
   * `recordInvocation`, so a host can open in-flight state at start and close
   * that exact entry at settle. See `DispatchStartEvent['callId']` for why no
   * existing ctx field can serve (they are all session-scoped).
   */
  readonly callId: string;
  /** Set only after the mandatory observer has committed the original invocation. */
  invocationRef?: string;
  readonly startedAt: number;
  /** Quota/telemetry window key, or null when ctx has no run/chunk to scope to. */
  readonly windowKey: string | null;
  /** Quota ceiling within the window, or null when the call is unlimited. */
  readonly quotaLimit: number | null;
  quotaReservation?: { settle(outcome: 'commit' | 'release'): Promise<void> };
  quotaConsumed?: boolean;
  quotaAdmissionPending?: boolean;
  /** Preflight observes capacity without creating a live invocation claim. */
  preflightOnly?: boolean;

  // ─── written by 'timeout' step ──────────────────────────────────────
  abort: AbortController;
  abortSource: 'dispatcher-timeout' | 'idle-timeout' | 'parent-signal' | null;
  timeoutSec: number;

  // ─── written by 'idle-watchdog' step ────────────────────────────────
  idleSec: number;
  lastEmitMs: number;
  idleTimer: ReturnType<typeof setInterval> | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  removeParentAbortListener: (() => void) | null;

  // ─── written by 'replay-buffer' step ────────────────────────────────
  bufferWriter: ReplayBufferWriter | null;

  // ─── written by 'ctx-bindings' step ─────────────────────────────────
  /** Bumped on every wrappedEmit call. Surfaced in telemetry. */
  eventCount: number;
  /** Per-call metadata accumulator. Most recent ctx.metadata() wins. */
  metadataJson: Record<string, unknown> | null;
  /** Per-call handler phase tracker exposed as ctx.phases; persisted as handlerPhases. */
  phaseTracker: PhaseTracker | null;
  /** ctx with emit/progress/askUser/publishState/metadata wrappers applied. */
  handlerCtx: UnifiedToolContext;

  // ─── written by 'capability-envelope' step ──────────────────────────
  /** The capability-envelope verdict (B-06), threaded into the postInvoke event. Null until set. */
  envelopeVerdict: CapabilityEnvelopeVerdict | null;
  /** Best-effort nested timings for the capability-envelope gate, persisted on every outcome. */
  capabilityEnvelopeSubphases: PhaseInterval[] | null;

  // ─── written by 'authorize', read only at the host invocation seam ────
  authorization: DispatchAuthorization;

  // ─── written by the P-041 kernel steps ──────────────────────────────
  /** Host decision observed before any dispatch decorators/side effects. */
  kernelPreflight: KernelEnforcementResult | null;
  /** Host decision observed immediately before invoke crosses the boundary. */
  kernelEnforcement: KernelEnforcementResult | null;
  /**
   * Snapshot of the in-flight enforce resolver's measurements, registered through
   * `KernelEnforcementRequest.registerPartialAudit` (WI-6554700010049383). Read only
   * when the deadline aborts admission before the resolver returns.
   */
  kernelEnforcePartialAudit?: (() => Readonly<Record<string, unknown>> | null) | null;
  /** Actual applied revision, suitable for handler/event/telemetry attribution. */
  executionRevision: KernelExecutionRevision | null;

  // ─── written by 'invoke' step ───────────────────────────────────────
  handlerResult: ToolResult | null;
  /** Created by the parent coordinator, never accepted from caller context. */
  nativeBatch?: { itemId: string; coordinator: NativeBatchCoordinator };
}

/**
 * Per-call id source for `DispatchExecution.callId`.
 *
 * A process-local counter behind a random prefix, deliberately NOT a UUID: the
 * consumer is an in-process in-flight registry keyed per call, so uniqueness
 * WITHIN a process is the whole requirement, and this costs a string concat on
 * a hot path where `randomUUID()` would cost entropy. The prefix keeps two
 * processes' ids distinct if one is ever persisted or compared across a port.
 */
let callSeq = 0;
const CALL_ID_PREFIX = Math.random().toString(36).slice(2, 8);
/**
 * A dispatch step shorter than this is not recorded as a `dispatch:<step>` phase. Most
 * gates finish in microseconds; recording all ~16 per call would roughly double the
 * handlerPhases payload on every tool_invocations row while attributing no time.
 */
export const DISPATCH_PHASE_MIN_MS = 1;
function nextCallId(): string {
  callSeq += 1;
  return `${CALL_ID_PREFIX}-${callSeq.toString(36)}`;
}

function initExecution(
  tool: ProjectedTool,
  toolName: string,
  input: unknown,
  ctx: UnifiedToolContext,
  deps: DispatchProjectedDeps,
): DispatchExecution {
  const premises = prepareDispatchPremises(input, toolName);
  input = premises.input;
  // EI-18808330244321407: enforce the tx contract before ANY gate or
  // authorizer can observe ctx. The final handler-decorator spread below
  // reapplies the guard because its getter is deliberately non-enumerable.
  const contractCtx = applyWorkspaceTxContract(tool, toolName, ctx);
  // Resolve the quota window + ceiling once, up front: the window key feeds
  // both the quota gate and telemetry, so it must be computed for every call
  // (not just quota'd ones). `roleQuota` is the tool's entry for this role.
  const roleQuota = contractCtx.role ? tool.rolesQuota?.[contractCtx.role] : undefined;
  const { key: windowKey, limit: quotaLimit } = (
    deps.computeQuotaWindow ?? defaultComputeQuotaWindow
  )(contractCtx, roleQuota, toolName, input);
  return {
    tool,
    toolName,
    input,
    premises,
    ctx: contractCtx,
    deps,
    callId: nextCallId(),
    startedAt: Date.now(),
    windowKey,
    quotaLimit,
    abort: new AbortController(),
    abortSource: null,
    timeoutSec: 0,
    idleSec: 0,
    lastEmitMs: 0,
    idleTimer: null,
    timeoutTimer: null,
    removeParentAbortListener: null,
    bufferWriter: null,
    eventCount: 0,
    metadataJson: null,
    phaseTracker: null,
    handlerCtx: contractCtx,
    handlerResult: null,
    envelopeVerdict: null,
    capabilityEnvelopeSubphases: null,
    authorization: Object.freeze({ status: 'absent' }),
    kernelPreflight: null,
    kernelEnforcement: null,
    executionRevision: null,
  };
}

/* ─── Step contract ──────────────────────────────────────────────────── */

/**
 * A dispatch step. Returns:
 *   - `DispatchProjectedResult` to short-circuit the pipeline (gate
 *     denied, handler returned, handler errored, etc). Subsequent
 *     steps are skipped; telemetry runs on the returned result.
 *   - `null` to continue to the next step.
 */
export interface DispatchStep {
  name: DispatchStepName;
  run(exec: DispatchExecution): Promise<DispatchProjectedResult | null>;
}

/* ─── Steps ──────────────────────────────────────────────────────────── */

function kernelPort(exec: DispatchExecution): KernelEnforcementPort | undefined {
  return exec.deps.kernelEnforcement ?? exec.deps.kernelPolicy;
}

function kernelBoundaryFor(ctx: UnifiedToolContext): KernelBoundary {
  return ctx.kernelBoundary ?? ctx.dispatchBoundary ?? (ctx.reactionCause
    ? 'reaction'
    : ctx.codeMode || ctx.telemetrySurface === 'tools:invoke'
      ? 'indirect-dispatch'
      : 'dispatch');
}

function kernelRequestedRevision(ctx: UnifiedToolContext): KernelExecutionRevision | null {
  return ctx.requestedExecutionRevision ?? ctx.kernelState?.requestedRevision ?? null;
}

function kernelAppliedRevision(ctx: UnifiedToolContext): KernelExecutionRevision | null {
  return ctx.appliedExecutionRevision ?? ctx.kernelState?.appliedRevision ?? ctx.kernelState?.activation?.applied ?? null;
}

function kernelOwnership(ctx: UnifiedToolContext): KernelOwnershipRequirement | undefined {
  return ctx.kernelOwnership ?? ctx.kernelState?.ownership;
}

function kernelRequest(
  exec: DispatchExecution,
  phase: 'preflight' | 'enforce',
  ctx: UnifiedToolContext = exec.ctx,
): Parameters<KernelEnforcementPort>[0] {
  return {
    phase,
    boundary: kernelBoundaryFor(ctx),
    toolName: exec.toolName,
    capabilities: exec.tool.capabilities,
    args: exec.input,
    ctx: exec.timeoutSec === 0 || ctx.signal === exec.abort.signal ? ctx : applyWorkspaceTxContract(exec.tool, exec.toolName, {
      ...ctx,
      signal: exec.abort.signal,
    }),
    callId: exec.callId,
    appliedRevision: kernelAppliedRevision(ctx),
    requestedRevision: kernelRequestedRevision(ctx),
    ownership: kernelOwnership(ctx),
    operation: exec.toolName,
  };
}

function kernelDenial(
  exec: DispatchExecution,
  phase: 'preflight' | 'enforce',
  decision: KernelEnforcementResult,
): DispatchProjectedResult {
  const detail = decision.reason || decision.code || 'policy denied the operation';
  return {
    ok: false,
    error: {
      // Keep the established public authorization error code while preserving
      // the kernel-specific reason in structured metadata. Existing transports
      // therefore remain compatible, and operators can still distinguish a
      // stale/revoked kernel denial from a tool-level authorize denial.
      code: 'authorization_denied' as DispatchProjectedErrorCode,
      message: `Kernel ${phase} denied tool "${exec.toolName}": ${detail}`,
      meta: {
        tool: exec.toolName,
        kernelPhase: phase,
        kernelCode: decision.code ?? null,
        kernelDecision: decision,
      },
    },
  };
}

/**
 * P-041 preflight. This is intentionally the first stack entry: a host can
 * validate ownership, activation and revocation before any other gate or
 * decorator gets a chance to touch mutable state. An unwired port is a true
 * no-op, preserving the generic package's old behavior.
 */
const kernelPreflightStep: DispatchStep = {
  name: 'kernel-preflight',
  async run(exec) {
    const port = kernelPort(exec);
    if (!port) return null;
    const decision = await evaluateKernelEnforcement(port, kernelRequest(exec, 'preflight'));
    if (exec.abort.signal.aborted) return admissionAbortResult(exec, 'kernel-preflight');
    exec.kernelPreflight = decision;
    if (isKernelDenied(decision)) return kernelDenial(exec, 'preflight', decision);
    return null;
  },
};

/**
 * Default-deny gate (RFC tooldef-auth Phase 3, decision D1). Runs after kernel preflight.
 *
 * Opt-in via `deps.defaultDeny` (off = the legacy allow-by-omission posture, no behavior
 * change). When on, a tool that declares NO gate — no capabilities, no agent `roles`, no
 * `requireRoles`, no `authorize` — is denied as `ungated` UNLESS it sets `public: true`
 * (the explicit `[AllowAnonymous]` equivalent). This is the fail-closed "forgot to gate ⇒
 * deny" baseline the §8 audit (D1) committed to. NOT bypassable: an ungated tool is a
 * declaration gap regardless of caller — the fix is to declare a gate or mark it public.
 * `defineTool` requires `capability`, so first-party tools are never ungated; the targets
 * are plugin / direct registrations.
 */
const defaultDenyStep: DispatchStep = {
  name: 'default-deny',
  async run(exec) {
    const { tool, toolName, deps } = exec;
    if (!deps.defaultDeny || tool.public) return null;
    if (toolDeclaresGate(tool)) return null;
    return {
      ok: false,
      error: {
        code: 'ungated' as DispatchProjectedErrorCode,
        message: `Tool "${toolName}" declares no auth gate (capability/roles/requireRoles/authorize) and is not marked public; denied under default-deny`,
        meta: { tool: toolName },
      },
    };
  },
};

const roleAllowlistStep: DispatchStep = {
  name: 'role-allowlist',
  async run(exec) {
    const { tool, ctx, toolName, deps } = exec;
    if (!tool.agentRoles || !ctx.role || ctx.gateBypass?.role) return null;
    if (tool.agentRoles.includes(ctx.role as AgentRole)) return null;
    try {
      const baseRole = await deps.resolveRoleForAllowlist?.(ctx);
      if (baseRole && tool.agentRoles.includes(baseRole as AgentRole)) return null;
    } catch {
      // An unavailable declaration is not permission. Keep the actual caller's
      // role and its normal denial; all other gates still use the original ctx.
    }
    // The allowed-roles list says what WOULD be permitted, never where to get it —
    // so the caller is left to guess which surface carries one of those roles. Let
    // the host name the remedy, on the same seam the capability denial already uses.
    let hint: string | undefined;
    try {
      hint = deps.authorizationFailureHint?.({
        toolName,
        deniedRole: String(ctx.role),
        allowedRoles: tool.agentRoles,
        ctx,
      });
    } catch {
      hint = undefined; // a hint must never change the refusal it decorates
    }
    const denial = `Role "${ctx.role}" cannot call tool "${toolName}" (allowed roles: ${tool.agentRoles.join(', ')})`;
    return {
      ok: false,
      error: {
        code: 'role_not_allowed' as DispatchProjectedErrorCode,
        message: hint ? `${denial} — ${hint}` : denial,
      },
    };
  },
};

const capabilityCheckStep: DispatchStep = {
  name: 'capability-check',
  async run(exec) {
    const { tool, ctx, toolName, deps } = exec;
    const allowedTools = ctx.principal?.allowedTools;
    if (allowedTools !== undefined && !allowedTools.has(toolName)) {
      return {
        ok: false,
        error: {
          code: 'authorization_denied' as DispatchProjectedErrorCode,
          message:
            `Principal "${ctx.principal!.slug}" is not allowed to call tool "${toolName}" ` +
            '(not in its exact MCP tool allowlist)',
          meta: { tool: toolName, principal: ctx.principal!.slug, reason: 'tool_not_in_allowlist' },
        },
      };
    }
    if (!ctx.principal || ctx.gateBypass?.capability || tool.capabilities.length === 0) return null;
    for (const cap of tool.capabilities) {
      if (
        !ctx.principal.capabilities.has(cap) &&
        !ctx.principal.capabilities.has('*')
      ) {
        let hint: string | undefined;
        try {
          hint = deps.authorizationFailureHint?.({ toolName, missingCapability: cap, ctx });
        } catch {
          // Host guidance is advisory; never turn an authorization denial into
          // a handler failure because its formatter threw.
        }
        return {
          ok: false,
          error: {
            code: 'missing_capability' as DispatchProjectedErrorCode,
            message:
              `Principal "${ctx.principal.slug}" lacks capability "${cap}" (tool: ${toolName})` +
              (hint ? ` — ${hint}` : ''),
            meta: { tool: toolName, principal: ctx.principal.slug, missing: cap },
          },
        };
      }
    }
    return null;
  },
};

/**
 * Capability-envelope gate (agent-capability-confinement-2026-06-13 B-06 / P-012). The
 * cheap, static, per-role "may this caller do X at all" gate for the autonomous fleet —
 * the *capability gate* of the two-gate split (D-003), distinct from the Queen's rich
 * autonomy/decision gate. Pure mechanism: ALL policy (per-role allowlist, protected set,
 * SU/non-fleet exemptions, enforce-vs-observe) lives behind the host's
 * `deps.checkCapabilityEnvelope` port; this step only acts on the returned verdict.
 *
 * No-op when the port is unwired (behavior-neutral). FAIL-OPEN on an evaluator throw (the
 * OS sandbox is the containment backstop, D-006 — a bug here must not wedge the fleet).
 * The verdict is stashed on `exec.envelopeVerdict` and threaded into the postInvoke event
 * so the decision-ledger emit (P-011) records the action's posture. Runs right after
 * `capability-check` (both are cheap capability gates) and before the costlier
 * authorize/precondition gates.
 */
const capabilityEnvelopeStep: DispatchStep = {
  name: 'capability-envelope',
  async run(exec) {
    const { tool, toolName, input, ctx, deps } = exec;
    const port = deps.checkCapabilityEnvelope;
    if (!port) return null; // no policy wired ⇒ no-op (behavior-neutral)
    let verdict: CapabilityEnvelopeVerdict | null;
    const phaseStartIndex = exec.phaseTracker?.intervals().length ?? 0;
    try {
      verdict = await port({ toolName, capabilities: tool.capabilities, ctx, args: input,
        phases: exec.phaseTracker ?? undefined });
    } catch (err) {
      try {
        deps.observeFallback?.('capability-envelope', {
          eligible: 1, applied: 0, reason: 'evaluator-threw',
        }, ctx);
      } catch { /* An observation failure must not change the existing policy result. */ }
      // FAIL-OPEN (D-006): an evaluator bug must never wedge the fleet; the OS sandbox is the
      // containment backstop. Matches the quota gate's fail-open-on-error posture.
      // eslint-disable-next-line no-console
      console.warn(
        `[capability-envelope] evaluator threw for "${toolName}" (failing open): ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      // Keep these framework-owned timings even when a gate refuses before the
      // handler. A refused dispatch intentionally has no handlerPhases record.
      exec.capabilityEnvelopeSubphases = (exec.phaseTracker?.intervals().slice(phaseStartIndex) ?? [])
        .filter((interval) => interval.phase.startsWith('capability-envelope.'));
    }
    if (!verdict) return null;
    if (verdict.applied) {
      try {
        deps.observeFallback?.('capability-envelope', {
          eligible: 1, applied: 1, reason: 'applied',
        }, ctx);
      } catch { /* An observation failure must not change the existing policy result. */ }
    }
    exec.envelopeVerdict = verdict; // threaded into PostInvokeEvent for the decision-ledger emit
    if (verdict.decision === 'deny') {
      return {
        ok: false,
        error: {
          code: 'capability_denied' as DispatchProjectedErrorCode,
          message:
            verdict.reason ??
            `Tool "${toolName}" is outside role "${ctx.role ?? '(none)'}" capability envelope`,
          meta: { tool: toolName, role: ctx.role ?? null },
        },
      };
    }
    return null; // 'allow' | 'observe' ⇒ continue
  },
};

/**
 * RBAC role-requirement gate (RFC tooldef-auth Phase 2).
 *
 * A tool declaring `requireRoles` is callable only by a principal whose `roles` include
 * at least ONE of them (any-of) — the declarative, typed replacement for ad-hoc
 * `requireAdminKey`/`requireStaff` checks. Additive (a tool with no `requireRoles` is
 * unaffected). Fail-closed: an anonymous call (no principal) is DENIED, since a role
 * requirement can't be satisfied without an identity. Bypassed by `GateBypass.role` (a
 * superuser passes RBAC role gates as it passes the agent-role allowlist). Audited like
 * the other gates (gate:'role').
 */
const roleRequirementStep: DispatchStep = {
  name: 'role-requirement',
  async run(exec) {
    const { tool, ctx, toolName, deps } = exec;
    const required = tool.requireRoles;
    if (!required || required.length === 0 || ctx.gateBypass?.role) return null;
    const have = ctx.principal?.roles;
    if (have && required.some((r) => have.has(r))) return null;
    deps.auditAuth?.({
      ts: Date.now(),
      principal: ctx.principal ? { slug: ctx.principal.slug, workspaceId: ctx.principal.workspaceId } : null,
      tool: toolName,
      action: toolName,
      decision: 'deny',
      gate: 'role',
      reason: `requires one of role(s): ${required.join(', ')}`,
    });
    return {
      ok: false,
      error: {
        code: 'missing_role' as DispatchProjectedErrorCode,
        message: `Principal ${ctx.principal ? `"${ctx.principal.slug}"` : '(anonymous)'} lacks a required role for tool "${toolName}" (needs one of: ${required.join(', ')})`,
        meta: { tool: toolName, required, principal: ctx.principal?.slug ?? null },
      },
    };
  },
};

/**
 * Harness-required gate (su-prompt-audit-fixes P-020 / D-007).
 *
 * A tool declaring `harness: 'required'` (a CTX-ONLY harness-scoped tool —
 * one with no slug arg, so `ctx.harnessSlug` is its only harness source)
 * gets a UNIFORM `harness_required` error when no harness is resolvable —
 * i.e. `ctx.harnessSlug` is unset or the `'*'` wildcard (the superuser
 * "no harness picked" sentinel). This replaces the old per-handler grab-bag
 * (harness_not_registered / require-slug / primary-fallback / stub) with one
 * self-documenting message. Tools that accept an explicit slug self-resolve
 * and stay `'optional'`; the gate is a no-op for them.
 *
 * Fails closed even for privileged callers: a missing harness is a FUNCTIONAL
 * gap (the tool can't run), not a permission one, so superuser/power don't
 * bypass it. `gateBypass.papercusp` is an explicit per-call escape hatch only.
 */
const harnessCheckStep: DispatchStep = {
  name: 'harness-check',
  async run(exec) {
    const { tool, ctx, toolName } = exec;
    if (tool.harness !== 'required' || ctx.gateBypass?.harness) return null;
    const slug = ctx.harnessSlug?.trim();
    if (slug && slug !== '*') return null;
    return {
      ok: false,
      error: {
        code: 'harness_required' as DispatchProjectedErrorCode,
        message:
          `Tool "${toolName}" requires a harness. Pass a harness slug (e.g. via ` +
          `the spawn's ?harness= / X-Papercusp-Harness), or run \`harness:list\` ` +
          `and relaunch scoped to one. For a different harness use \`cross_harness:*\`.`,
        meta: { tool: toolName },
      },
    };
  },
};

const quotaStep: DispatchStep = {
  name: 'quota',
  async run(exec) {
    const { ctx, toolName, deps, windowKey, quotaLimit } = exec;
    // The host decides quota bypass (Papercusp: superuser yes, power-user no —
    // workspace quotas apply to end users; see omp-power-user-bundle-2026-05-20
    // §4.1, encoded in papercuspGateBypass). The engine just reads the signal.
    const quotaBypass = ctx.gateBypass?.quota ?? false;
    // The window key + ceiling were resolved at init by the host's
    // `computeQuotaWindow` policy (worker→chunk, power-user→session, …);
    // this step only enforces the count against the resolved limit.
    if (!windowKey || quotaLimit == null || quotaLimit <= 0 || quotaBypass) {
      return null;
    }
    if (exec.preflightOnly) {
      try {
        const state = await deps.readQuotaState?.(toolName, ctx, windowKey);
        if (state) return state.count < quotaLimit ? null : { ok: false, error: {
          code: 'quota_exceeded', message: `Tool "${toolName}" exceeded quota (${state.count}/${quotaLimit}) in window "${windowKey}"`,
          meta: { windowKey, used: state.count, limit: quotaLimit },
        } };
      } catch { /* Refuse an unavailable observation without reserving capacity. */ }
      return { ok: false, error: { code: 'quota_admission_unavailable',
        message: 'Quota capacity could not be observed; no reservation was created.' } };
    }
    if (deps.reserveQuota) {
      exec.quotaAdmissionPending = true;
      try {
        const reservation = await deps.reserveQuota({ toolName, pluginName: exec.tool.pluginName,
          ctx, windowKey, limit: quotaLimit, callId: exec.callId, signal: exec.abort.signal });
        if (!reservation.allowed) return { ok: false, error: { code: 'quota_exceeded',
          message: `Tool "${toolName}" exceeded quota (${reservation.count}/${quotaLimit}) in window "${windowKey}"`,
          meta: { windowKey, used: reservation.count, limit: quotaLimit } } };
        let settlement: Promise<void> | undefined;
        exec.quotaReservation = { settle: outcome => settlement ??= reservation.settle(outcome) };
        exec.invocationRef = reservation.invocationRef;
        // Retain recovery identity before attempting release. The response may
        // already have returned cancellation with its stable callId join.
        if (exec.abort.signal.aborted) {
          await exec.quotaReservation.settle('release');
          return admissionAbortResult(exec, 'quota');
        }
        return null;
      } catch {
        if (exec.abort.signal.aborted) return admissionAbortResult(exec, 'quota');
        return { ok: false, error: { code: 'quota_admission_unavailable',
          message: 'Atomic quota admission is unavailable; the operation did not start.' } };
      } finally {
        exec.quotaAdmissionPending = false;
      }
    }
    return { ok: false, error: { code: 'quota_admission_unavailable',
      message: 'Atomic quota admission is required; the operation did not start.' } };
  },
};

const timeoutStep: DispatchStep = {
  name: 'timeout',
  async run(exec) {
    armDispatchDeadline(exec);
    return null;
  },
};

function armDispatchDeadline(exec: DispatchExecution): void {
  // Admission and execution share ONE wall-clock budget. In particular, an
  // awaited kernel decision must not reset the clock or enter a handler after
  // the request expired (EI-28793480247033779).
  if (exec.timeoutTimer || exec.abort.signal.aborted) return;
  exec.timeoutSec = exec.tool.timeoutSec ?? 60;
  const deadlineAtMs = Math.min(
    exec.startedAt + exec.timeoutSec * 1000,
    exec.ctx.deadlineAtMs ?? Infinity,
    exec.ctx.executionDeadlineAtMs ?? Infinity,
  );
  const remainingMs = deadlineAtMs - Date.now();
  const onDeadline = (): void => {
    const shared = exec.deps.sharedDeadline;
    if (shared?.atMs === deadlineAtMs) {
      shared.controller.abort();
      // Also stop a call whose parent listener has not yet been installed during admission.
      abortExecution(exec, 'parent-signal');
    } else {
      abortExecution(exec, 'dispatcher-timeout');
    }
  };
  if (remainingMs <= 0) {
    onDeadline();
    return;
  }
  const timer = setTimeout(onDeadline, remainingMs);
  if (typeof timer.unref === 'function') timer.unref();
  exec.timeoutTimer = timer;
  // Compose a caller-supplied signal only when one exists. Reaction runners,
  // projected-tool fixtures and other in-process callers dispatch without one
  // (the seat before 6c55b92 guarded `if (exec.ctx.signal)`); a missing parent
  // signal must never turn deadline arming into a TypeError before admission.
  const parentSignal: AbortSignal | undefined = exec.ctx.signal;
  if (!parentSignal) return;
  const abortFromParent = () => abortExecution(exec, 'parent-signal');
  if (parentSignal.aborted) abortFromParent();
  else {
    parentSignal.addEventListener('abort', abortFromParent, { once: true });
    exec.removeParentAbortListener = () => parentSignal.removeEventListener('abort', abortFromParent);
  }
}

function abortExecution(exec: DispatchExecution, source: NonNullable<DispatchExecution['abortSource']>): void {
  if (exec.abort.signal.aborted) return;
  exec.abortSource = source;
  exec.abort.abort();
}

/**
 * WI-6554700010049383: an aborted admission must say how much of the shared budget
 * was spent and, for kernel-enforce, which authority stage was still running. The
 * first capture wins: it describes the moment of abort, while the abandoned resolver
 * may keep mutating its live measurements afterwards. Persisted via `metadataJson`.
 */
function admissionAbortAudit(exec: DispatchExecution, stage: DispatchStepName): Record<string, unknown> {
  const existing = exec.metadataJson?.admissionAbort;
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) return existing as Record<string, unknown>;
  let partialAudit: Readonly<Record<string, unknown>> | null = null;
  if (stage === 'kernel-enforce' && exec.kernelEnforcePartialAudit) {
    try {
      partialAudit = exec.kernelEnforcePartialAudit();
    } catch {
      // A diagnostic snapshot must never replace the abort verdict.
    }
  }
  // Same budget armDispatchDeadline enforces: the tool timeout capped by a caller deadline.
  const budgetMs = Math.min(
    exec.timeoutSec > 0 ? exec.timeoutSec * 1000 : Infinity,
    typeof exec.ctx.deadlineAtMs === 'number' ? Math.max(0, exec.ctx.deadlineAtMs - exec.startedAt) : Infinity,
    typeof exec.ctx.executionDeadlineAtMs === 'number' ? Math.max(0, exec.ctx.executionDeadlineAtMs - exec.startedAt) : Infinity,
  );
  const audit: Record<string, unknown> = {
    schemaVersion: 'admission-abort-v1',
    stage,
    abortSource: exec.abortSource,
    elapsedMs: Math.max(0, Date.now() - exec.startedAt),
    budgetMs: Number.isFinite(budgetMs) ? budgetMs : null,
    ...(partialAudit ? { kernelEnforcePartialAudit: partialAudit } : {}),
  };
  exec.metadataJson = { ...(exec.metadataJson ?? {}), admissionAbort: audit };
  return audit;
}

function admissionAbortResult(exec: DispatchExecution, stage: DispatchStepName): DispatchProjectedResult {
  const cancelled = exec.abortSource === 'parent-signal';
  const audit = admissionAbortAudit(exec, stage);
  return {
    ok: false,
    error: {
      code: cancelled ? 'aborted' : 'timeout',
      message: `tool "${exec.toolName}" ${cancelled ? 'was cancelled' : 'exhausted its dispatch deadline'} ` +
        `during admission (${stage}); the target handler was not entered.`,
      meta: {
        phase: 'admission', stage, handlerEntered: false, abortSource: exec.abortSource,
        elapsedMs: audit.elapsedMs, budgetMs: audit.budgetMs,
        ...(audit.kernelEnforcePartialAudit ? { kernelEnforcePartialAudit: audit.kernelEnforcePartialAudit } : {}),
        ...(exec.quotaAdmissionPending ? { quotaSettlement: {
          state: 'unconfirmed', callId: exec.callId,
          ...(exec.invocationRef ? { invocationRef: exec.invocationRef } : {}), retrySafe: false,
        } } : {}),
      },
    },
  };
}

async function runAdmissionStep(exec: DispatchExecution, step: DispatchStep): Promise<DispatchProjectedResult | null> {
  if (exec.abort.signal.aborted) return admissionAbortResult(exec, step.name);
  let onAbort!: () => void;
  const aborted = new Promise<DispatchProjectedResult>(resolve => {
    onAbort = () => resolve(admissionAbortResult(exec, step.name));
    exec.abort.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    // A late authorization resolution/rejection is observed by the race, but
    // can never resume the stack and enter the target handler after refusal.
    const pending = Promise.resolve().then(() => exec.abort.signal.aborted
      ? admissionAbortResult(exec, step.name) : step.run(exec));
    const result = await Promise.race([pending, aborted]);
    return exec.abort.signal.aborted ? admissionAbortResult(exec, step.name) : result;
  } finally {
    exec.abort.signal.removeEventListener('abort', onAbort);
  }
}

const idleWatchdogStep: DispatchStep = {
  name: 'idle-watchdog',
  async run(exec) {
    exec.idleSec = exec.tool.idleTimeoutSec ?? 0;
    exec.lastEmitMs = Date.now();
    if (exec.idleSec > 0) {
      const checkMs = Math.max(1_000, Math.floor((exec.idleSec * 1000) / 4));
      const timer = setInterval(() => {
        if (exec.abort.signal.aborted) return;
        if (Date.now() - exec.lastEmitMs > exec.idleSec * 1000) abortExecution(exec, 'idle-timeout');
      }, checkMs);
      if (typeof timer.unref === 'function') timer.unref();
      exec.idleTimer = timer;
    }
    return null;
  },
};

const replayBufferStep: DispatchStep = {
  name: 'replay-buffer',
  async run(exec) {
    const { tool, ctx, toolName } = exec;
    // State-shaped tools skip the ring buffer — their reconnect strategy
    // is "latest snapshot," not "event history."
    const replayCap = tool.state ? 0 : (tool.replayBufferSize ?? 0);
    if (replayCap > 0 && ctx.workspaceId && ctx.runId) {
      exec.bufferWriter = openReplayBuffer({
        workspaceId: ctx.workspaceId,
        toolName,
        runId: ctx.runId,
        capacity: replayCap,
        onEvict: (ev) => {
          // eslint-disable-next-line no-console
          console.warn(
            `[replay-buffer] ${toolName}/${ctx.runId}: evicted event id=${ev.id} name=${ev.name} (capacity ${replayCap})`,
          );
        },
      });
    }
    return null;
  },
};

const ctxBindingsStep: DispatchStep = {
  name: 'ctx-bindings',
  async run(exec) {
    const { ctx, tool, toolName } = exec;

    // wrappedEmit — refreshes idle deadline + pushes into replay buffer
    // + bumps eventCount. Always installed; both features are conditional
    // inside.
    const wrappedEmit = (name: string, data: unknown): void => {
      if (exec.idleSec > 0) exec.lastEmitMs = Date.now();
      exec.eventCount += 1;
      if (exec.bufferWriter) exec.bufferWriter.push({ id: exec.eventCount, name, data });
      ctx.emit(name, data);
    };
    const wrappedProgress = (pct: number | undefined, msg?: string): void => {
      wrappedEmit('progress', {
        progress: typeof pct === 'number' ? pct : 0,
        total: 100,
        ...(msg ? { message: msg } : {}),
      });
    };

    // askUser — installed only when the caller explicitly proves it has an
    // interactive card responder, in addition to the workspace/run identity
    // needed for card-correlator cleanup. WorkspaceId + runId alone are also
    // present on headless/MCP/non-chat calls and must not make those callers
    // wait for a responder that does not exist.
    let askUser: UnifiedToolContext['askUser'] | undefined;
    if (ctx.interactiveCardCapability && ctx.workspaceId && ctx.runId) {
      const wsId = ctx.workspaceId;
      const runId = ctx.runId;
      openRun({ workspaceId: wsId, runId });
      askUser = async <TSchema extends StandardSchemaV1>(
        spec: CardSpec<TSchema>,
      ): Promise<CardResponse<TSchema>> => {
        const { correlationId, result } = spec.beforeCard
          ? await registerPreparedCard({ workspaceId: wsId, runId, spec, signal: exec.abort.signal })
          : registerCard({ workspaceId: wsId, runId, spec });
        // Surface the freshly-minted id so a caller can link an external
        // durable record (Phase D). Skip an idempotency-cache hit (no card was
        // registered — correlationId is the 'idempotent' sentinel).
        if (spec.onCard && correlationId !== 'idempotent' && correlationId !== 'cancelled') {
          try {
            spec.onCard({ correlationId, runId, workspaceId: wsId });
          } catch {
            /* onCard must never break the card flow */
          }
        }
        if (spec.commitResponse) {
          const onAbort = () => cancelPendingCardsForRun(runId, 'abort');
          exec.abort.signal.addEventListener('abort', onAbort);
          if (exec.abort.signal.aborted) onAbort();
          try { return await result; }
          finally { exec.abort.signal.removeEventListener('abort', onAbort); }
        }
        return await new Promise<CardResponse<TSchema>>((resolve) => {
          const onAbort = () => {
            exec.abort.signal.removeEventListener('abort', onAbort);
            resolve({ action: 'cancel' } as CardResponse<TSchema>);
          };
          if (exec.abort.signal.aborted) return onAbort();
          exec.abort.signal.addEventListener('abort', onAbort);
          void result.then((r) => {
            exec.abort.signal.removeEventListener('abort', onAbort);
            resolve(r);
          });
        });
      };
    }

    // publishState — installed only when (a) tool declared `state` and
    // (b) ctx has a workspaceId + runId.
    let publishState: UnifiedToolContext['publishState'] | undefined;
    if (tool.state && ctx.workspaceId && ctx.runId) {
      const stateSchema = tool.state;
      const runIdLocal = ctx.runId;
      publishState = (snapshot: unknown) => {
        if (Array.isArray(snapshot)) {
          throw new Error(
            'ctx.publishState v1 is snapshot-only; pass a full state object, not a JSON-Patch array',
          );
        }
        // Validate synchronously — publishState is fire-and-forget (tools call
        // it without await), so an async validator can't be supported here.
        const parsed = validateSync(stateSchema, snapshot);
        if (!parsed.ok) {
          throw new Error(
            `ctx.publishState: snapshot does not match tool.state schema: ${formatIssues(parsed.issues)}`,
          );
        }
        setToolState(runIdLocal, parsed.value);
      };
    }

    // metadata — overwrite-not-merge semantics, last write wins.
    const metadataCallback = (data: Record<string, unknown>): void => {
      exec.metadataJson = { ...data };
    };
    // One tracker per call; the dispatch-stack finally folds it into telemetry. The stack
    // runner creates it at dispatch entry (so pre-handler steps are attributed); a direct
    // step run without the runner still gets one here.
    exec.phaseTracker ??= createPhaseTracker();

    exec.handlerCtx = applyWorkspaceTxContract(tool, toolName, {
      ...ctx,
      dispatchCallId: exec.callId,
      signal: exec.abort.signal,
      emit: wrappedEmit,
      progress: wrappedProgress,
      metadata: metadataCallback,
      phases: exec.phaseTracker,
      ...(askUser ? { askUser } : {}),
      ...(publishState ? { publishState } : {}),
    });

    return null;
  },
};

/**
 * P-041 final enforcement.  This is deliberately after all decorators have
 * prepared the handler context and immediately before `invoke`; a revocation
 * or permission reduction observed while a call was being prepared therefore
 * cannot be bypassed by a stale preflight result.
 */
const kernelEnforceStep: DispatchStep = {
  name: 'kernel-enforce',
  async run(exec) {
    const port = kernelPort(exec);
    if (!port) return null;
    const decision = await evaluateKernelEnforcement(port, {
      ...kernelRequest(exec, 'enforce', exec.handlerCtx),
      registerPartialAudit: (snapshot) => { exec.kernelEnforcePartialAudit = snapshot; },
    });
    if (exec.abort.signal.aborted) return admissionAbortResult(exec, 'kernel-enforce');
    exec.kernelEnforcement = decision;
    if (isKernelDenied(decision)) return kernelDenial(exec, 'enforce', decision);

    // Only an explicitly applied enforce-phase revision is execution truth.
    // Desired/prepared values remain visible to the host result but can never
    // be stamped onto the handler context or telemetry as "what ran".
    exec.executionRevision = appliedExecutionRevision(decision, 'enforce');
    // The spread below is the LAST decorator spread before `invoke`, so it must
    // reapply the workspace-tx contract: `applyWorkspaceTxContract` installs
    // `tx` as a deliberately NON-ENUMERABLE getter, and object spread copies
    // only enumerable own properties — so spreading without reapplying DROPS
    // the guard entirely and `ctx.tx` then reads `undefined` in the handler
    // instead of throwing WorkspaceTxNotDeclaredError. That is fail-open: an
    // undeclared `ctx.tx` access stops being a loud contract error everywhere.
    exec.handlerCtx = applyWorkspaceTxContract(exec.tool, exec.toolName, {
      ...exec.handlerCtx,
      kernelPreflight: exec.kernelPreflight,
      kernelEnforcement: decision,
      executionRevision: exec.executionRevision,
      ...(exec.executionRevision ? { appliedExecutionRevision: exec.executionRevision } : {}),
    });
    return null;
  },
};

type SettledThrownValue =
  | { kind: 'value'; value: unknown }
  | { kind: 'aborted' };

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
}

/**
 * A handler may accidentally throw an async value directly. Preserve the useful
 * rejection reason instead of stringifying the Promise as `[object Promise]`.
 * Settlement is bounded by the dispatch signal so a never-settling thrown
 * Promise cannot outlive the tool's normal timeout/abort contract.
 */
async function settleThrownValue(value: unknown, signal: AbortSignal): Promise<SettledThrownValue> {
  if (!isThenable(value)) return { kind: 'value', value };
  if (signal.aborted) return { kind: 'aborted' };

  const settled = Promise.resolve(value).then(
    (resolved) => ({ kind: 'value' as const, value: resolved }),
    (rejected) => ({ kind: 'value' as const, value: rejected }),
  );

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<SettledThrownValue>((resolve) => {
    onAbort = () => resolve({ kind: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
    // Close the gap between the first signal.aborted check and listener setup.
    if (signal.aborted) onAbort();
  });

  try {
    return await Promise.race([settled, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

const invokeStep: DispatchStep = {
  name: 'invoke',
  async run(exec) {
    if (exec.abort.signal.aborted) return admissionAbortResult(exec, 'invoke');
    const { tool, toolName, input, handlerCtx, deps } = exec;
    let observationFailure: DispatchProjectedResult | undefined;
    try {
      let invocation: Promise<ToolResult> | undefined;
      const invoke = (): Promise<ToolResult> => invocation ??= Promise.resolve().then(async () => {
        if (deps.overrideTool) {
          exec.quotaConsumed = true;
          const ov = await deps.overrideTool(toolName, input, handlerCtx);
          if (ov !== PASS_THROUGH) { exec.quotaConsumed = true; return ov as ToolResult; }
        }
        const adaptBatchResult = tool.batch?.result !== undefined && deps.batchResponseVersion !== 'operation-v0';
        const validateLegacyResult = deps.batchResponseVersion === 'operation-v0' ? tool.batch?.legacy?.validateResult : undefined;
        if (tool.prepareInvocation && (exec.nativeBatch || adaptBatchResult || validateLegacyResult)) {
          exec.quotaConsumed = true;
          const prepared = await tool.prepareInvocation(input, handlerCtx);
          const response = exec.nativeBatch
            ? await exec.nativeBatch.coordinator.arrive(exec.nativeBatch.itemId, exec, prepared)
            : await prepared.invoke();
          validateLegacyResult?.(response, prepared.args);
          return prepared.finalize(response, adaptBatchResult);
        }
        exec.quotaConsumed = true;
        return tool.fn(input, handlerCtx);
      });
      const nowMs = Date.now();
      const transportDeadline = handlerCtx.transportResponseDeadlineAtMs === undefined
        ? handlerCtx.deadlineAtMs : handlerCtx.transportResponseDeadlineAtMs;
      const budgets = {
        nowMs,
        executionDeadlineMs: Math.min(exec.startedAt + (tool.timeoutSec ?? 60) * 1000,
          handlerCtx.executionDeadlineAtMs ?? Infinity),
        transportResponseBudgetMs: transportDeadline == null ? null : Math.max(0, transportDeadline - nowMs),
        requestAborted: exec.abort.signal.aborted,
      };
      const request = handlerCtx.toolExecution ?? {};
      const selection = selectToolExecution(tool.execution, request, budgets);
      const refusalResult = (refusal: ToolExecutionRefusal): DispatchProjectedResult => ({ ok: false, error: {
        code: refusal.error, message: refusal.reason, meta: { supportedModes: refusal.supportedModes },
      } });
      if (!selection.ok) return refusalResult(selection);
      let executionRefusal: ToolExecutionRefusal | undefined;
      let receipt: ToolExecutionReceipt | undefined;
      let execution: Promise<ToolResult> | undefined;
      let invocationRef: string | undefined;
      const observationUnavailable = (): ToolResult => {
        observationFailure = { ok: false, error: {
          code: 'execution_observation_unavailable',
          message: invocationRef
            ? 'Invocation settlement could not be persisted; inspect the original invocation before retrying'
            : 'Original invocation could not be persisted; execution was not admitted',
          meta: invocationRef ? { invocationRef, outcome: 'unknown', retrySafe: false }
            : { outcome: 'not-admitted', retrySafe: true },
        } };
        return { isError: true, content: [] };
      };
      // Runtime admission is INSIDE the host-authorized invocation. A host refusal
      // must not call the adapter, even when that adapter admits before invoking fn.
      const execute = (): Promise<ToolResult> => execution ??= Promise.resolve().then(async () => {
        const original = { toolName, pluginName: tool.pluginName, ctx: handlerCtx,
          callId: exec.callId, selection,
          ...(exec.invocationRef ? { invocationRef: exec.invocationRef } : {}) };
        const observer = deps.invocationObserver;
        if (observer) {
          try {
            const ref = await trackPhase(handlerCtx.phases, 'invoke.observer-begin', () => observer.begin(original));
            if (typeof ref !== 'string' || !ref.trim()) return observationUnavailable();
            invocationRef = ref;
            exec.invocationRef = ref;
          } catch { return observationUnavailable(); }
        }
        let observedResult: ToolResult | null = null;
        let observedError: unknown = null;
        try {
          const dispatchExecution = () => dispatchWithToolExecution(tool.execution, request, {
            ...budgets, requestAborted: exec.abort.signal.aborted,
          }, {
            ownerId: handlerCtx.uiClientId ?? handlerCtx.principal?.slug ?? handlerCtx.spawnId ?? handlerCtx.runId,
            inline: invoke,
            adapter: deps.executionAdapter?.({ tool, toolName, input, ctx: handlerCtx, invoke }),
          });
          // The host phase encloses observation, runtime admission and the handler.
          // Retain their intervals on the existing tracker so overlapping wall time
          // is unioned, and a slow observer cannot masquerade as handler latency.
          const dispatched = observer || deps.aroundInvoke
            ? await trackPhase(handlerCtx.phases, 'invoke.execution', dispatchExecution)
            : await dispatchExecution();
          if (!dispatched.ok) {
            executionRefusal = dispatched;
            return { isError: true, content: [{ type: 'text', text: dispatched.reason }] };
          }
          receipt = dispatched.receipt;
          observedResult = receipt ? { ...dispatched.result,
            _meta: { ...dispatched.result._meta, toolExecution: receipt } } : dispatched.result;
          return invocationRef ? { ...observedResult,
            _meta: { ...observedResult._meta, toolInvocationRef: invocationRef } } : observedResult;
        } catch (error) {
          observedError = error;
          throw error;
        } finally {
          const settledInvocationRef = invocationRef;
          if (settledInvocationRef && observer) {
            try { await trackPhase(handlerCtx.phases, 'invoke.observer-settle', () => observer.settle({ ...original, invocationRef: settledInvocationRef,
              result: observedResult, receipt: receipt ?? null,
              error: observedError, refusal: executionRefusal ?? null })); }
            catch { observationUnavailable(); }
          }
        }
      });
      const aroundInvoke = deps.aroundInvoke;
      let result = aroundInvoke
        ? await trackPhase(handlerCtx.phases, 'invoke.host-wrapper', () => aroundInvoke({ tool, toolName, input, ctx: handlerCtx, callId: exec.callId,
          authorization: exec.authorization, invoke: execute }))
        : await execute();
      if (observationFailure) return observationFailure;
      if (executionRefusal) return refusalResult(executionRefusal);
      if (selection.lifecycle === 'independent' && !receipt && !result.isError) return refusalResult({
        ok: false, error: 'execution_receipt_invalid', reason: 'The host returned without an independently owned admission receipt',
        supportedModes: ['sync', 'async', 'auto'],
      });
      // guidance.seeAlso — result-aware cross-link pointers rendered uniformly
      // into the envelope (_meta._seeAlso + a one-line "See also:" text block).
      // Self-gates (unchanged result) when the tool declares none / emits none /
      // errored; never fails the underlying tool call.
      result = applySeeAlso(result, exec.tool.guidance?.seeAlso, input, handlerCtx);
      // guidance.denominator — the base-rate stamp (EI-19375528138828761): what
      // this result MATCHED against the population it was drawn from, so a
      // filtered slice cannot be read as a census. Authored per-tool because
      // only the tool knows what it queried FROM; rendered here so every tool
      // spells it identically. Same self-gating/never-throw contract as seeAlso.
      result = applyDenominator(result, exec.tool.guidance?.denominator, input, handlerCtx);
      // Host ambient annotator (agent-managed-compaction P-013): the host may append a
      // banded context-usage gauge to EVERY result so a heads-down session that never
      // calls a coord tool still sees its usage. Default no-op; never throws.
      result = applyResultAnnotator(result, handlerCtx);
      // ok-on-abort race: the timeout/idle watchdog (or the caller's signal) fired
      // mid-handler, but the handler returned normally without observing
      // ctx.signal.aborted.
      //   - MUTATION (tier != 'low'): the abort stays AUTHORITATIVE — never report
      //     success for a possibly-cancelled write (the caller may have given up or
      //     re-dispatched). Surfaces as a timeout error.
      //   - IDEMPOTENT READ (tier 'low'): the completed result is valid +
      //     side-effect-free, so RETURN it. Discarding it wastes the read AND —
      //     under load, when wall-clock exceeds the timeout even for a CHEAP handler
      //     — floods the improvement-watchdog with false "tool errored" timeouts
      //     (the repeated-tool-error cluster: plans:list / plans:search /
      //     coord:inbox / activity:recent — EI-98/99/105/174/175). The 'low' tier IS
      //     the safety line: per the capability table it's an idempotent read /
      //     low-stakes call, never a governed mutation — so a completed one is safe
      //     to surface even past the deadline.
      if (exec.abort.signal.aborted && !(receipt && !receipt.terminal)) {
        // A handler may have cooperatively completed with an explicit failure after the
        // dispatcher was aborted. Preserve that result: capability:bash uses structuredContent
        // to report a child that was killed/timed out, and replacing it with the dispatcher's
        // generic timeout loses the definitive child state and makes code:run classify it as
        // uncertain. This does not weaken write safety: an explicit failure is never surfaced as
        // a success, while an apparent success below remains abort-authoritative for non-low
        // tools. MCP's isError is the equivalent failure signal for handlers without structured
        // content.
        const handlerReportedFailure =
          result.isError === true ||
          (result.structuredContent !== null &&
            typeof result.structuredContent === 'object' &&
            !Array.isArray(result.structuredContent) &&
            (result.structuredContent as { ok?: unknown }).ok === false) ||
          hasExplicitFailurePayload(result);
        // Effective tier from the tool's capabilities (host-registered resolver via
        // tierFor; defaults to 'low'). Low-tier READ ⟺ ≥1 declared capability AND
        // every one resolves to 'low' (the effective tier is the max). No declared
        // capability ⇒ treat as non-low (don't assume an ungated utility is a safe
        // read). `ProjectedTool` carries `capabilities`, not a precomputed `tier`.
        const caps = exec.tool.capabilities;
        // Host late-completion READ seam (WI-10004577): tier is a poor read signal (the host table
        // falls back to 'medium' for ~160 `*:read` tools, and tier also drives auth/watchdog), so
        // the host classifies safe-to-surface-late reads independently. Engine default: false.
        const isLowTierRead =
          (caps.length > 0 && caps.every((c) => tierFor(c) === 'low')) ||
          isLateCompletionSafeRead({ name: toolName, capabilities: caps, effect: exec.tool.effect });
        // Idempotent-completion opt-in (backend-reliability-100pct-2026-07-03 W6/P-007): a
        // MUTATION the tool DECLARES idempotent whose handler RAN TO COMPLETION is safe to
        // surface past the deadline — the write committed (the handler returned a result),
        // and re-applying an idempotent write can never double-effect, so reporting the
        // TRUTHFUL success (instead of a spurious `timeout`) is correct AND stops the agent
        // re-dispatching a write that already landed. This is the 280 `plans:set-status`
        // false-timeout fix: writes that COMMITTED but returned `timeout` because wall-clock
        // beat the deadline under load. Absent/false ⇒ the abort stays authoritative (below),
        // unchanged for every tool that has not opted in.
        const isIdempotentCompletion = exec.tool.idempotent === true;
        let attemptReceipt: AbortCompletionReceipt | null = null;
        if (exec.tool.abortCompletionReceipt) {
          try {
            attemptReceipt =
              exec.tool.abortCompletionReceipt(input, result, {
                callId: exec.callId,
                toolName,
              }) ?? null;
          } catch (error) {
            attemptReceipt = {
              status: 'recovery-incomplete',
              reason: `receipt resolver threw: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }
        const hasAuthoritativeAttemptReceipt =
          attemptReceipt?.status === 'recorded' || attemptReceipt?.status === 'not-recorded';
        if (!handlerReportedFailure && !isLowTierRead && !isIdempotentCompletion && !hasAuthoritativeAttemptReceipt) {
          const receipt = attemptReceipt ?? {
            status: 'recovery-incomplete' as const,
            reason: 'handler completed after abort without an authoritative attempt receipt',
          };
          // A parent-signal abort is not a timeout, so it gets its own code, but the handler
          // still RETURNED: a non-idempotent write may have committed. The receipt is the
          // caller's only signal not to blindly retry it, so both branches must carry it
          // (WI-10006764 — the parent-signal branch once returned without it).
          if (exec.abortSource === 'parent-signal') {
            return {
              ok: false,
              error: {
                code: 'aborted',
                message: `tool "${toolName}" was aborted by its parent signal after the handler returned`,
                meta: {
                  abortSource: 'parent-signal',
                  abortCompletionReceipt: {
                    ...receipt,
                    attemptId: exec.callId,
                  },
                },
              },
            };
          }
          return {
            ok: false,
            error: {
              code: 'timeout',
              message: `tool "${toolName}" exceeded timeout of ${exec.timeoutSec}s (handler returned but signal had aborted); outcome is unknown and the effect may have committed. Check the operation's current state before retrying.`,
              meta: {
                abortCompletionReceipt: {
                  ...receipt,
                  attemptId: exec.callId,
                },
              },
            },
          };
        }
        if (attemptReceipt) {
          result = {
            ...result,
            _meta: {
              ...result._meta,
              abortCompletionReceipt: {
                ...attemptReceipt,
                attemptId: exec.callId,
              },
            },
          };
        }
        // Completed read — OR completed idempotent mutation — despite the abort: return it
        // directly. Skip the outputRef chunk-emit below — the stream is already aborted so
        // the client can't receive it (and emitting could re-throw into the catch); the
        // result still carries outputRef for a later fetch.
        exec.handlerResult = result;
        return { ok: true, result };
      }
      // outputRef auto-emit — the framework injects a `chunk` event
      // when the handler declared outputRef on its result.
      if (result.outputRef) {
        handlerCtx.emit('chunk', {
          ref: result.outputRef,
          ...(typeof result.outputSize === 'number' ? { byteSize: result.outputSize } : {}),
        });
      }
      exec.handlerResult = result;
      return { ok: true, result };
    } catch (err) {
      if (observationFailure) return observationFailure;
      if (err instanceof NativeBatchFailure) return err.result;
      let diagnosticError = err;
      if (!exec.abort.signal.aborted) {
        const settled = await settleThrownValue(err, exec.abort.signal);
        if (settled.kind === 'value') diagnosticError = settled.value;
      }
      const isTimeout = exec.abort.signal.aborted;
      if (isTimeout) {
        if (exec.abortSource === 'parent-signal') {
          return {
            ok: false,
            error: {
              code: 'aborted',
              message: `tool "${toolName}" was aborted by its parent signal while the handler was running`,
              meta: {
                abortSource: 'parent-signal',
                ...extractDispatchErrorMetadata(diagnosticError),
              },
            },
          };
        }
        return {
          ok: false,
          error: {
            code: 'timeout',
            message: `tool "${toolName}" exceeded timeout of ${exec.timeoutSec}s`,
            ...(exec.tool.abortCompletionReceipt
              ? {
                  meta: {
                    abortCompletionReceipt: {
                      status: 'recovery-incomplete',
                      reason: 'handler threw after the dispatch signal aborted before returning a receipt',
                      attemptId: exec.callId,
                    },
                  },
                }
              : {}),
          },
        };
      }
      // Match by stable `name` as well as instanceof: when the host loads a
      // second copy of this module (tsx/vite dual-instance), a handler's
      // UnauthorizedToolError is a DIFFERENT class object and instanceof is
      // false — without the name check the clean 401/precondition codes
      // degrade to a generic handler_error 500.
      const errName = (diagnosticError as Error | null)?.name;
      if (diagnosticError instanceof UnauthorizedToolError || errName === 'UnauthorizedToolError') {
        return { ok: false, error: { code: 'unauthorized', message: (diagnosticError as Error).message } };
      }
      if (diagnosticError instanceof HarnessRequiredError || errName === 'HarnessRequiredError') {
        return { ok: false, error: { code: 'harness_required', message: (diagnosticError as Error).message } };
      }
      // Schema-validation failure thrown by defineTool's projected fn (or any
      // handler-level input check). Coding it `invalid_input` (400) instead of
      // `handler_error` (500) keeps caller mistakes out of the structural
      // tool-error telemetry class (EI-334's false-fire leg).
      if (diagnosticError instanceof InvalidInputError || errName === 'InvalidInputError') {
        const meta = extractInvalidInputErrorMetadata(diagnosticError);
        return {
          ok: false,
          error: {
            code: 'invalid_input',
            message: (diagnosticError as Error).message,
            ...(meta ? { meta } : {}),
          },
        };
      }
      const postgresMeta = extractPostgresErrorMetadata(diagnosticError);
      const dispatchMeta = extractDispatchErrorMetadata(diagnosticError);
      const handlerMeta = {
        ...(postgresMeta ?? {}),
        ...(dispatchMeta ?? {}),
      };
      return {
        ok: false,
        error: {
          code: 'handler_error',
          message: diagnosticError instanceof Error ? diagnosticError.message : String(diagnosticError),
          ...(Object.keys(handlerMeta).length > 0 ? { meta: handlerMeta } : {}),
        },
      };
    }
  },
};

const POSTGRES_SQLSTATE_RE = /^[0-9A-Z]{5}$/;
const POSTGRES_METADATA_STRING_MAX = 256;

function extractInvalidInputErrorMetadata(error: unknown): Record<string, unknown> | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const metadata = (error as { metadata?: unknown }).metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const row = metadata as Record<string, unknown>;
  if (
    row.source !== PROJECTED_TOOL_REGISTRY_SOURCE ||
    typeof row.registryRevision !== 'string' ||
    typeof row.toolName !== 'string' ||
    !Array.isArray(row.corrections)
  ) return undefined;
  return { invalidInput: metadata };
}

/**
 * Extract the stable, low-cardinality identity of a postgres-js error.
 *
 * Handler errors deliberately stay `handler_error` at the dispatch level, but
 * postgres-js exposes SQLSTATE as `code` and the violated constraint as
 * `constraint`. Keep those fields in structured telemetry so consumers do not
 * have to parse the human-facing error message. Do not copy the complete error
 * object: it may contain query text, values, or driver internals.
 */
function extractPostgresErrorMetadata(error: unknown): Record<string, unknown> | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const fields = error as Record<string, unknown>;
  const rawCode = typeof fields.code === 'string' ? fields.code.toUpperCase() : undefined;
  const sqlState = rawCode && POSTGRES_SQLSTATE_RE.test(rawCode) ? rawCode : undefined;
  const rawConstraint = fields.constraint ?? fields.constraint_name;
  const constraintName =
    typeof rawConstraint === 'string' && rawConstraint.length > 0
      ? rawConstraint.slice(0, POSTGRES_METADATA_STRING_MAX)
      : undefined;
  if (!sqlState && !constraintName) return undefined;
  return {
    postgres: {
      ...(sqlState ? { sqlState } : {}),
      ...(constraintName ? { constraintName } : {}),
    },
  };
}

/**
 * A nested MCP refusal may carry transport metadata that is the only durable
 * receipt for a write which completed after its caller's deadline. Error
 * wrappers can opt into forwarding that already-structured metadata without
 * requiring the generic dispatcher to know about the higher-level wrapper.
 */
function extractDispatchErrorMetadata(error: unknown): Record<string, unknown> | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const value = (error as { dispatchMetadata?: unknown }).dispatchMetadata;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const receipt = (value as Record<string, unknown>).abortCompletionReceipt;
  return receipt === undefined ? undefined : { abortCompletionReceipt: receipt };
}

/**
 * Resource-`authorize` gate (RFC tooldef-auth Phase 1b, decision D-F).
 *
 * Runs a tool's `authorize` hook — the fine-grained "can THIS principal act on THIS
 * resource" layer the coarse gates can't express. Additive: a tool with no `authorize`
 * is unaffected. Fail-closed (a throw denies). Sits with the other gates (before timer
 * arming) so denials stay cheap and so it composes with `GateBypass` like its siblings.
 *
 * `GateBypass.policy` (default off, and NOT implied by the role/capability/quota
 * bypasses) skips the hook — but the skip is AUDITED, never silent: break-glass best
 * practice is "policy-governed + mandatorily logged" (RFC §8 D2). Every allow, deny, and
 * bypass emits an `AuthAuditEvent` via `deps.auditAuth`.
 */
const authorizeStep: DispatchStep = {
  name: 'authorize',
  async run(exec) {
    const { tool, toolName, input, ctx, deps } = exec;
    const authorize = tool.authorize;
    if (!authorize) return null; // no resource gate on this tool

    const audit = (decision: 'allow' | 'deny', reason?: string) => {
      deps.auditAuth?.({
        ts: Date.now(),
        principal: ctx.principal
          ? { slug: ctx.principal.slug, workspaceId: ctx.principal.workspaceId }
          : null,
        tool: toolName,
        action: toolName,
        decision,
        gate: 'authorize',
        reason,
      });
    };

    const deny = (reason: string | undefined): DispatchProjectedResult => ({
      ok: false,
      error: {
        code: 'authorization_denied' as DispatchProjectedErrorCode,
        message: reason ?? `Not authorized to call tool "${toolName}"`,
        meta: { tool: toolName, principal: ctx.principal?.slug ?? null },
      },
    });

    // Audited break-glass: skip the hook, but record the bypass.
    if (ctx.gateBypass?.policy) {
      exec.authorization = Object.freeze({ status: 'bypassed' });
      audit('allow', 'gateBypass.policy');
      return null;
    }

    let decision;
    try {
      decision = await authorize({ principal: ctx.principal, input, ctx });
      if (decision?.allow === true && deps.aroundInvoke) {
        // Keep provenance outside caller/handler context and detach obligations
        // before any later step can mutate the author's original return value.
        // Hosts using this seam require data obligations; a failed snapshot is
        // an authorization denial. Hosts without the seam retain legacy values.
        const retained = structuredClone({ allow: true,
          reason: decision.reason, obligations: decision.obligations });
        exec.authorization = Object.freeze({ status: 'allowed', authorizer: authorize,
          decision: Object.freeze(retained) });
      }
    } catch (err) {
      const reason = `authorize threw: ${err instanceof Error ? err.message : String(err)}`;
      audit('deny', reason);
      return deny(reason);
    }
    if (decision?.allow !== true) {
      audit('deny', decision?.reason);
      return deny(decision?.reason);
    }
    audit('allow', decision.reason);
    return null;
  },
};

/**
 * Declarative-preconditions gate (autoloop-pot-operator-rebuild D-006) — the
 * preInvoke mirror of `emits:`. Evaluates each `requires:` spec's declarative
 * condition (a `@papercusp/rules` DataCondition over `{ tool, args, ctx,
 * state }`) and, on failure, either REJECTS (`precondition_failed`) or
 * AUTO-CORRECTS: fires the spec's corrective tool through the host's
 * injectable `deps.firePrecondition` port, re-resolves state, re-evaluates
 * ONCE, and rejects if it still fails. Auto-corrections + denials are audited
 * (gate:'precondition') — visible, never silent. Fail-closed throughout: a
 * throwing state resolver / evaluator / fire port denies the call.
 *
 * Runs AFTER `authorize` (cheap declarative checks shouldn't preempt the
 * audited auth chain, and a corrective fire must only happen for an
 * authorized caller) and BEFORE `timeout` (it's a gate — no timers/buffers
 * exist yet on the deny path).
 *
 * Safety invariants stay imperative code (D-007) — `requires:` is for
 * functional preconditions only. See `ToolRequireSpec`.
 */
const preconditionsStep: DispatchStep = {
  name: 'preconditions',
  async run(exec) {
    const { tool, toolName, input, ctx, deps } = exec;
    const requires = tool.requires;
    if (!requires || requires.length === 0) return null;

    const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const eventCtx = ctx as unknown as ToolPreInvokeEvent['ctx'];

    const audit = (decision: 'allow' | 'deny', requireId: string, reason: string) => {
      deps.auditAuth?.({
        ts: Date.now(),
        principal: ctx.principal
          ? { slug: ctx.principal.slug, workspaceId: ctx.principal.workspaceId }
          : null,
        tool: toolName,
        action: toolName,
        decision,
        gate: 'precondition',
        reason: `[require:${requireId}] ${reason}`,
      });
    };

    const deny = (requireId: string, message: string, meta?: Record<string, unknown>): DispatchProjectedResult => ({
      ok: false,
      error: {
        code: 'precondition_failed' as DispatchProjectedErrorCode,
        message,
        meta: { tool: toolName, require: requireId, ...meta },
      },
    });

    for (let i = 0; i < requires.length; i++) {
      const spec: ToolRequireSpec = requires[i];
      const requireId = spec.id ?? String(i);
      const failMessage =
        spec.error ?? `Tool "${toolName}" precondition "${requireId}" not met`;

      // Evaluate once: resolve state (fail-closed on a throw), then run the
      // declarative condition over the pre-invoke event.
      const evaluate = async (): Promise<{ holds: boolean; event: ToolPreInvokeEvent }> => {
        let state: Record<string, unknown> = {};
        if (spec.state) state = await spec.state(args, eventCtx);
        const event: ToolPreInvokeEvent = { tool: toolName, args, ctx: eventCtx, state };
        return { holds: evaluateDataCondition(spec.when, event), event };
      };

      let first;
      try {
        first = await evaluate();
      } catch (err) {
        const reason = `precondition evaluation threw: ${err instanceof Error ? err.message : String(err)}`;
        audit('deny', requireId, reason);
        return deny(requireId, `${failMessage} (${reason})`);
      }
      if (first.holds) continue;

      // Failed. Auto-correct path: fire the corrective tool, retry once.
      if (spec.fire) {
        if (!deps.firePrecondition) {
          const reason = `auto-correct fire "${spec.fire}" declared but host wired no firePrecondition port`;
          audit('deny', requireId, reason);
          return deny(requireId, `${failMessage} (${reason})`, { fire: spec.fire });
        }
        try {
          const fireArgs = spec.render ? spec.render(first.event) : {};
          await deps.firePrecondition({
            fire: spec.fire,
            args: fireArgs,
            trigger: toolName,
            requireId,
            ctx: eventCtx,
          });
        } catch (err) {
          const reason = `auto-correct fire "${spec.fire}" failed: ${err instanceof Error ? err.message : String(err)}`;
          audit('deny', requireId, reason);
          return deny(requireId, `${failMessage} (${reason})`, { fire: spec.fire });
        }
        // then: 'retry' — re-resolve state, re-evaluate once.
        let retry;
        try {
          retry = await evaluate();
        } catch (err) {
          const reason = `retry evaluation threw after auto-correct "${spec.fire}": ${err instanceof Error ? err.message : String(err)}`;
          audit('deny', requireId, reason);
          return deny(requireId, `${failMessage} (${reason})`, { fire: spec.fire });
        }
        if (retry.holds) {
          // Visible success: the call proceeds, but the correction is audited.
          audit('allow', requireId, `auto-corrected via "${spec.fire}" + retry`);
          continue;
        }
        const reason = `still failing after auto-correct "${spec.fire}"`;
        audit('deny', requireId, reason);
        return deny(requireId, `${failMessage} (${reason})`, { fire: spec.fire });
      }

      // Plain reject.
      audit('deny', requireId, 'condition not met');
      return deny(requireId, failMessage);
    }
    return null;
  },
};

/**
 * Per-tool cache of the entity-reference SITES in its args schema. The walk is
 * structural (schema-shaped, not value-shaped), so it is computed once on the
 * first call for a tool and reused for every later one — the per-call cost is
 * then just the resolver lookups, which are themselves batched per kind.
 */
const ENTITY_SITES = new WeakMap<object, ReturnType<typeof collectEntityRefs>>();

function entitySitesFor(tool: { args?: unknown }): ReturnType<typeof collectEntityRefs> {
  const key = (tool.args ?? tool) as object;
  const cached = ENTITY_SITES.get(key);
  if (cached) return cached;
  let sites: ReturnType<typeof collectEntityRefs> = [];
  try {
    sites = tool.args ? collectEntityRefs(tool.args) : [];
  } catch {
    sites = []; // a schema shape we cannot walk is simply unvalidated
  }
  ENTITY_SITES.set(key, sites);
  return sites;
}

/**
 * Referential-integrity gate for args that NAME A DURABLE ENTITY
 * (tool-arg-referential-integrity-2026-07-19 P-002 / D-001).
 *
 * An arg declared with `entityRef(kind)` must identify something that EXISTS.
 * JSON Schema cannot express that (it is deliberately I/O-free), so the check
 * lives here, where a host resolver is reachable. Values are grouped by kind
 * and each resolver is consulted ONCE per call (DataLoader-style), so the
 * common case — a host answering from a process-local `Set` — costs no queries
 * at all.
 *
 * Placement: after `preconditions`, before `timeout`. It must not run before
 * the auth gates, because the corrective message names near-matches and can
 * name the valid set — telling an UNAUTHORIZED caller which pots exist would
 * leak the entity namespace. It runs before `invoke` so a bad reference never
 * reaches a handler that would persist it.
 *
 * FAILS OPEN by construction (see resolveEntityRefs): an unregistered kind or a
 * throwing resolver yields no violations. This layer improves diagnostics and
 * catches agent-invented values; the DATABASE's foreign keys remain the
 * authoritative backstop, and an outage in the lookup path must never take down
 * every tool that happens to name an entity. `soft: true` refs warn rather than
 * reject, so a host can adopt the type broadly before its data is clean.
 */
const entityCheckStep: DispatchStep = {
  name: 'entity-check',
  async run(exec) {
    const { tool, toolName, input } = exec;
    const sites = entitySitesFor(tool as { args?: unknown });
    if (!sites.length) return null;

    let violations: Awaited<ReturnType<typeof resolveEntityRefs>>;
    try {
      violations = await resolveEntityRefs(sites, input);
    } catch {
      return null; // fail open — never the reason a tool dies
    }
    if (!violations.length) return null;

    const hard = violations.filter((v) => !v.soft);
    if (!hard.length) {
      // Soft-only ⇒ the call PROCEEDS, but it must not proceed SILENTLY: the
      // entire point of `soft` is to observe how much real traffic a kind would
      // reject before flipping it hard. A soft violation nobody can see makes
      // the staged rollout unmeasurable and the flip a guess.
      exec.ctx.log?.(
        `[entity-check] ${toolName}: ${formatEntityRefViolations(violations)} ` +
          `(soft — allowed through; this WOULD be rejected once the ref is hard)`,
      );
      return null;
    }

    return {
      ok: false,
      error: {
        code: 'invalid_input' as DispatchProjectedErrorCode,
        message: `${toolName}: ${formatEntityRefViolations(hard)}`,
        meta: {
          tool: toolName,
          violations: hard.map((v) => ({ path: v.path, kind: v.kind, value: v.value })),
        },
      },
    };
  },
};

/* ─── Default stack ──────────────────────────────────────────────────── */

/**
 * Default ordered stack the dispatcher runs. Steps execute in this order;
 * the first one to return a `DispatchProjectedResult` short-circuits.
 *
 * Ordering invariants:
 *   - `kernel-preflight` is first so ownership/activation/revocation can be
 *     checked before any other gate, decorator, or handler side effect.
 *   - All gates (role / capability / harness / quota / authorize /
 *     preconditions) come first so denials avoid buffer allocation and ctx
 *     wrappers. The orchestrator arms the shared deadline before admission.
 *     `authorize` runs last among the
 *     AUTH gates — it is the finest-grained and may touch the resource.
 *   - `preconditions` (declarative `requires:` — D-006) runs after
 *     `authorize` and before `timeout`: a corrective auto-fire must only
 *     happen for an authorized caller, and a functional precondition should
 *     not mask an auth denial.
 *   - `entity-check` (referential integrity for `entityRef` args) runs
 *     after `preconditions` and before `timeout`: its corrective message can
 *     name near-matches and the valid set, so it must never run for an
 *     unauthorized caller (that would leak the entity namespace), and it must
 *     run before `invoke` so a bad reference never reaches a handler.
 *   - `timeout` preserves the already-armed dispatch deadline; it must never
 *     grant a fresh execution budget after admission consumed part of it.
 *   - `idle-watchdog` runs after `timeout` so it composes with the same
 *     controller. It also runs before `ctx-bindings` because the wrapped
 *     emit refreshes `lastEmitMs`.
 *   - `replay-buffer` runs before `ctx-bindings` because the wrapped
 *     emit pushes into the buffer.
 *   - `ctx-bindings` is the last decorator before `kernel-enforce`.
 *   - `kernel-enforce` is immediately before `invoke`, so a changed policy
 *     cannot be hidden behind a stale preflight result.
 *   - `invoke` is always terminal.
 */
export const DEFAULT_DISPATCH_STACK: ReadonlyArray<DispatchStep> = Object.freeze([
  kernelPreflightStep,
  defaultDenyStep,
  roleAllowlistStep,
  capabilityCheckStep,
  capabilityEnvelopeStep,
  roleRequirementStep,
  harnessCheckStep,
  quotaStep,
  authorizeStep,
  preconditionsStep,
  entityCheckStep,
  {
    name: 'premises',
    async run(exec) {
      const p = exec.premises;
      if (p.error) return { ok: false, error: { code: 'invalid_input', message: p.error } };
      try {
        p.irreversible = typeof exec.tool.irreversible === 'function'
          ? exec.tool.irreversible(exec.input) : exec.tool.irreversible === true;
      } catch {
        p.irreversible = true;
      }
      if (!p.provided || p.refs.length === 0) return null;
      let rows: Awaited<ReturnType<NonNullable<DispatchProjectedDeps['resolvePremises']>>>;
      try {
        rows = await exec.deps.resolvePremises?.(p.refs, exec.ctx) ?? [];
      } catch {
        rows = [];
      }
      const resolutions = p.refs.map(ref => rows.find(row => row.ref === ref) ??
        { ref, status: 'unknown' as const, reason: 'premise resolver unavailable' });
      p.resolutions = resolutions;
      const invalid = resolutions.filter(row => row.status !== 'confirmed');
      if (p.irreversible && invalid.length) return { ok: false, error: {
        code: 'premise_unconfirmed',
        message: `Irreversible call refused: ${invalid.map(row => `${row.ref} (${row.status})`).join(', ')}`,
        meta: { premises: invalid },
      } };
      return null;
    },
  },
  timeoutStep,
  idleWatchdogStep,
  replayBufferStep,
  ctxBindingsStep,
  kernelEnforceStep,
  invokeStep,
]);

// Exhaustive by step name: adding a step requires classifying it for preflight.
// Derive gate order from the actual default stack, never maintain a second stack.
const PREFLIGHT_STEP: Record<DispatchStepName, boolean> = {
  'kernel-preflight': true, 'default-deny': true, 'role-allowlist': true,
  'capability-check': true, 'capability-envelope': true, 'role-requirement': true,
  'harness-check': true, quota: true, authorize: true, preconditions: true,
  'entity-check': true, premises: true, timeout: false, 'idle-watchdog': false,
  'replay-buffer': false, 'ctx-bindings': false, 'kernel-enforce': true, invoke: false,
};

/**
 * Re-evaluate canonical gates against the supplied ORIGINAL context, without
 * taking ownership of its run. No handler, corrective tool, timer, replay/card
 * lifecycle, invocation receipt or reaction is run. Gate audits remain enabled.
 * `allowed` is a preflight observation, never evidence of execution or a grant
 * for a later mutation (which must recheck authority).
 */
export async function preflightDispatchStack(
  tool: ProjectedTool, toolName: string, input: unknown,
  ctx: UnifiedToolContext, deps: DispatchProjectedDeps,
): Promise<{ allowed: boolean; error?: DispatchProjectedResult['error'] }> {
  const exec = initExecution(tool, toolName, input, ctx, {
    ...deps, firePrecondition: undefined,
  });
  exec.preflightOnly = true;
  for (const step of DEFAULT_DISPATCH_STACK) {
    if (!PREFLIGHT_STEP[step.name]) continue;
    const result = await step.run(exec);
    if (result) {
      // These seats normally retain their verdict through invocation telemetry.
      // A preflight owns no invocation, so preserve refusals via the existing
      // auth audit sink instead. Other gates already emit their own audit.
      if (step.name === 'kernel-preflight' || step.name === 'kernel-enforce' ||
          step.name === 'capability-envelope') {
        deps.auditAuth?.({
          ts: Date.now(),
          principal: ctx.principal
            ? { slug: ctx.principal.slug, workspaceId: ctx.principal.workspaceId } : null,
          tool: toolName, action: toolName, decision: 'deny',
          gate: step.name === 'capability-envelope' ? 'capability' : 'authorize',
          reason: `[preflight:${step.name}] ${result.error?.message ?? 'policy refused'}`,
        });
      }
      return { allowed: false, error: result.error };
    }
  }
  return { allowed: true };
}

/* ─── Customization ──────────────────────────────────────────────────── */

/**
 * Derive a stack from the default with one step replaced by name. The
 * returned array is the same length and in the same order — only the
 * named step's `run` is swapped. Hosts override e.g. quota for an
 * embedded test environment, or invoke to slip in a profiler.
 *
 * Insertion / removal is intentionally not supported in v1: the
 * ordering invariants documented on `DEFAULT_DISPATCH_STACK` are tight,
 * and a single replaceable position is the smallest knob that proves
 * the surface is real.
 */
export function withReplacedStep(
  stack: ReadonlyArray<DispatchStep>,
  name: DispatchStepName,
  replacement: DispatchStep['run'],
): ReadonlyArray<DispatchStep> {
  let found = false;
  const out = stack.map((s) => {
    if (s.name === name) {
      found = true;
      return { name, run: replacement };
    }
    return s;
  });
  if (!found) {
    throw new Error(`withReplacedStep: no step named "${name}" in stack`);
  }
  return Object.freeze(out);
}

/* ─── Telemetry (always runs in finally) ─────────────────────────────── */

/** Max chars of a refusal code persisted to the error_code column. */
const REFUSAL_CODE_MAX = 80;
/** Max chars of a self-reported refusal message persisted to error_message. */
const REFUSAL_MESSAGE_MAX = 512;
const REFUSAL_FALLBACK_CODE = 'handler_refusal';
const REFUSAL_FALLBACK_MESSAGE = 'tool returned isError=true without a structured refusal message';

/**
 * Maximum soft-failure reason retained in per-call telemetry.
 *
 * Reasons are operator-authored category labels in normal use, but the result is
 * still handler-controlled input on a hot, append-only ledger. Bounding it here
 * prevents one accidental payload/message from turning metadata_json into a
 * second result store. The watchdog hashes the bounded value for its stable key.
 */
export const SOFT_FAILURE_REASON_MAX = 512;

export interface SoftFailureOutcomeMetadata {
  resultOutcome: 'soft-failure';
  softFailureReason: string;
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Detect the explicit failure marker on a serialized ToolResponse.
 *
 * Nested code-mode dispatches request lossless JSON text rather than
 * `structuredContent`, so a handler returning `{ data: { ok: false, ... } }`
 * reaches this stack as a ToolResult whose first text item contains the
 * serialized data. Preserve that definitive failure after an abort just as we
 * preserve `isError` and structured `ok:false`; an apparent success remains
 * subject to the abort-authoritative tier/idempotency checks below.
 *
 * Structured content is authoritative. Otherwise decode only the first text
 * item's JSON or self-identifying result format; never infer failure from
 * nested fields, prose, or an arbitrary business flag such as found:false.
 */
function hasExplicitFailurePayload(result: Pick<ToolResult, 'content' | 'structuredContent'>): boolean {
  return resultOutcomeCandidate(result)?.ok === false;
}

function resultOutcomeCandidate(result: Pick<ToolResult, 'content' | 'structuredContent'>): Record<string, unknown> | null {
  const structured = objectRecord(result.structuredContent);
  if (structured) return structured;
  const firstText = result.content.find(
    (item): item is Extract<ToolResult['content'][number], { type: 'text' }> => item.type === 'text',
  );
  if (!firstText) return null;
  try {
    const marker = /^format: (\S+)\n/.exec(firstText.text);
    if (marker && isResultFormat(marker[1]) && marker[1] !== 'md') {
      return objectRecord(decode(firstText.text.slice(marker[0].length), marker[1]));
    }
    return objectRecord(JSON.parse(firstText.text));
  } catch {
    return null;
  }
}

/**
 * Extract the conventional successful-call / unsuccessful-effect outcome.
 *
 * `status` deliberately remains CALL-level: a handler that returned a valid
 * ToolResult succeeded as a call. This adds a separate, queryable EFFECT-level
 * outcome for the house `{ ok:false, reason:'category' }` convention.
 *
 * Structured content is authoritative when it is an object. Only when it is
 * absent/non-object do we parse the first JSON text item; a conflicting compact
 * text representation must never override the lossless structured result. The
 * match is intentionally narrow — exact top-level `ok === false` plus a nonblank
 * string `reason`, or a WHOLLY-failed bulk envelope (see bulkEnvelopeFailureReason)
 * — because a false positive becomes a clean, misleading health signal while an
 * unrecognized shape merely stays unclassified.
 */
export function extractSoftFailureOutcome(result: Pick<ToolResult, 'content' | 'structuredContent'>): SoftFailureOutcomeMetadata | null {
  const candidate = resultOutcomeCandidate(result);
  if (!candidate || candidate.ok !== false) return null;
  const reason = typeof candidate.reason === 'string'
    ? candidate.reason.trim()
    : typeof candidate.error === 'string'
      ? candidate.error.trim()
      : typeof candidate.message === 'string'
        ? candidate.message.trim()
        : bulkEnvelopeFailureReason(candidate);
  if (!reason) return null;
  return {
    resultOutcome: 'soft-failure',
    softFailureReason: reason.slice(0, SOFT_FAILURE_REASON_MAX),
  };
}

/**
 * The house BULK envelope — `{ ok, results: [{ ok, id, error, … }], counts }`, used by
 * work_items:claim / :get / :comment, processes:kill and every other "one failure never
 * fails the rest" verb — carries its cause PER ITEM, never as a top-level `reason`. So a
 * single-id `work_items:claim` refused `not_claimable` was written with no effect-level
 * marker at all: `status='ok'` and no `resultOutcome`, byte-identical in the ledger to a
 * claim that took (WI-10004868).
 *
 * Classified ONLY when the effect failed ENTIRELY — a non-empty `results` array in which
 * EVERY item is `ok:false` with a nonblank string `error`. A partial batch (any item
 * succeeded, or an item whose shape is not that) stays unclassified: reporting a
 * half-successful batch as a failed effect is exactly the false-positive health signal the
 * narrow match above exists to avoid. The reason is the item error codes, de-duplicated and
 * sorted, so the watchdog's stable key does not depend on item order.
 */
function bulkEnvelopeFailureReason(candidate: Record<string, unknown>): string | null {
  const results = candidate.results;
  if (!Array.isArray(results) || results.length === 0) return null;
  const codes = new Set<string>();
  for (const item of results) {
    const record = objectRecord(item);
    if (!record || record.ok !== false || typeof record.error !== 'string') return null;
    const code = record.error.trim();
    if (!code) return null;
    codes.add(code);
  }
  return [...codes].sort().join(',');
}

/**
 * Lift a self-reported refusal's own error code out of its payload.
 *
 * The house convention for `isError: true` results is a single text content whose
 * body is JSON with a string `error` field (`{"error":"similar_exists", ...}`).
 * This reads that and nothing else: any other shape yields null rather than a
 * guess, because a WRONG code on a first-class column is worse than an absent one
 * (it would group cleanly and silently mislead, which is the exact failure mode
 * this whole change exists to remove).
 */
function extractRefusalDetails(r: { content?: Array<{ text?: string; [k: string]: unknown }> }): {
  code: string | null;
  message: string | null;
} {
  const text = r.content?.[0]?.text;
  if (typeof text !== 'string' || text.length === 0) return { code: null, message: null };
  // A handler that self-reports `isError` hands back EITHER a structured JSON
  // refusal OR plain prose. Structured fields are preferred, but when there are
  // none the handler's own text is still the only statement of cause we will
  // ever get — so keep it (bounded) instead of discarding it for a generic
  // fallback that names nothing. Dropping it made every third-party MCP refusal
  // (gitnexus, repomix — which refuse in prose, not JSON) land in the ledger as
  // "tool returned isError=true without a structured refusal message", hiding
  // real, actionable causes such as "repo X is not allowed on this bridge".
  const proseMessage = text.trim().slice(0, REFUSAL_MESSAGE_MAX) || null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') {
      const fields = parsed as Record<string, unknown>;
      const code = [fields.error, fields.reason, fields.code, fields.errorCode].find(
        (value): value is string => typeof value === 'string' && value.length > 0,
      );
      const message = [fields.message, fields.errorMessage, fields.detail].find(
        (value): value is string => typeof value === 'string' && value.length > 0,
      );
      return {
        code: code ? code.slice(0, REFUSAL_CODE_MAX) : null,
        // A structured refusal carrying a code but no message field still says
        // more as its own JSON body than as the generic fallback.
        message: message ? message.slice(0, REFUSAL_MESSAGE_MAX) : proseMessage,
      };
    }
  } catch {
    /* not JSON — fall through and keep the handler's own prose, bounded */
  }
  return { code: null, message: proseMessage };
}

/**
 * Record a tool-invocation row from a completed execution + its final
 * result. Called by the orchestrator after the stack settles (success,
 * gate denial, error, timeout — all paths). Best-effort; thrown
 * recordInvocation errors are swallowed.
 */
async function recordTelemetry(
  exec: DispatchExecution,
  result: DispatchProjectedResult,
  onCommitted?: (invocationRef: string) => Promise<void>,
): Promise<void> {
  const {
    deps,
    tool,
    toolName,
    ctx,
    windowKey,
    input,
    startedAt,
    eventCount,
    callId,
    kernelPreflight,
    kernelEnforcement,
    executionRevision,
  } = exec;
  if (!deps.recordInvocation) return;
  // Gate denials (no windowKey required); successes + handler errors
  // require windowKey to match pre-refactor behavior (was guarded by
  // `if (deps.recordInvocation && windowKey)`).
  const code = result.ok ? null : result.error?.code;
  const status =
    result.ok
      ? 'ok'
      : code === 'role_not_allowed' || code === 'missing_capability' || code === 'capability_denied' || code === 'authorization_denied'
        ? 'role-not-allowed'
        : code === 'quota_exceeded'
          ? 'quota-exceeded'
          : code === 'timeout'
            ? 'timeout'
            : code === 'invalid_input'
              ? 'invalid-input'
              : 'error';
  const isGateDenial =
    !result.ok &&
    (code === 'role_not_allowed' ||
      code === 'missing_capability' ||
      code === 'capability_denied' ||
      code === 'authorization_denied' ||
      code === 'quota_exceeded');
  const isKernelDenial = kernelPreflight?.decision === 'deny' || kernelEnforcement?.decision === 'deny';
  // Declared premises and irreversible calls need evidence even when this
  // transport has no quota window (HTTP/IPC and unscoped internal calls).
  if (!onCommitted && !exec.invocationRef && !isGateDenial && !isKernelDenial && !windowKey &&
      !exec.premises.provided && !exec.premises.irreversible &&
      !deps.recordWithoutWindow?.(toolName)) return;

  // Keep the original context byte-for-byte on the legacy/no-port path. Once
  // a kernel decision exists, hand sinks the enriched context as well as the
  // dedicated fields so old consumers that inspect `input.ctx` see the same
  // applied revision as newer consumers using `input.executionRevision`.
  const attributedCtx = kernelPreflight || kernelEnforcement || executionRevision
    ? {
        ...ctx,
        kernelPreflight,
        kernelEnforcement,
        executionRevision,
        ...(executionRevision ? { appliedExecutionRevision: executionRevision } : {}),
      }
    : ctx;

  const kernelFields =
    kernelPreflight || kernelEnforcement || executionRevision
      ? {
          executionRevision,
          kernelPreflight,
          kernelEnforcement,
        }
      : {};

  const metadataJson = mergeDispatchErrorMetadata(finalizeMetadata(exec), result);

  try {
    if (result.ok && result.result) {
      const r = result.result;
      const selfReportedFailure = r.isError === true;
      // Capture the SERVED result format (json/toon/csv/tsv/md) into metadata_json so
      // compact-encoding ADOPTION is a measurable signal — `metadata_json->>'format'`
      // GROUP BY gives the toon-vs-json share per tool over time, the success metric
      // for the token-optimization rollout (definetool-usage-insights-tab P-002 / D-002).
      // It rides metadata_json (jsonb) — no DDL. Absent _meta.format ⇒ not recorded
      // (the consumer reads absent as the unmarked JSON default).
      const servedFormat = (r._meta as { format?: unknown } | undefined)?.format;
      // The negotiated freshness mode (full | not_modified), when the call went
      // through delta negotiation (agent-tool-delta-protocol-2026-06-22, P-005).
      // Captured into metadata_json so `metadata_json->>'deltaMode'` GROUP BY gives
      // the not_modified hit-rate per tool over time — the success metric for the
      // delta rollout (mirrors the `format` capture; rides jsonb, no DDL). Absent
      // _meta.delta ⇒ not recorded (the tool wasn't delta-negotiated).
      const servedDeltaMode = (r._meta as { delta?: { mode?: unknown } } | undefined)?.delta?.mode;
      let metaWithFormat = metadataJson;
      if (typeof servedFormat === 'string') {
        metaWithFormat = { ...(metaWithFormat ?? {}), format: servedFormat };
      }
      if (typeof servedDeltaMode === 'string') {
        metaWithFormat = { ...(metaWithFormat ?? {}), deltaMode: servedDeltaMode };
      }
      // EI-9130: a generic, queryable "was this response served as a delta?" breadcrumb.
      // `metadata_json->>'deltaMode'` (above) only fires for tools riding the FORMAL
      // delta protocol (_meta.delta) — a handler with its own bespoke cursor-delta shape
      // (e.g. coord:orient's fleetDelta/planEvents/fleetCatchUp cursors, which don't ride
      // `_meta.delta`) has no equivalent signal, so a delta rollout's live win can't be
      // queried uniformly across mechanisms — only inferred. Fix: normalize BOTH into one
      // boolean field. A handler that already knows it served a delta stamps it directly
      // via `ctx.metadata({ deltaServed: true })` (folded into `metadataJson` above by
      // `finalizeMetadata`) — that explicit stamp always wins. Otherwise, derive it from
      // the formal protocol's mode (anything but 'full' is a delta). Absent ⇒ no delta
      // mechanism was in play at all (never recorded as `false` — mirrors the `format` /
      // `deltaMode` absent-means-unmarked convention above).
      if ((metaWithFormat as { deltaServed?: unknown } | null)?.deltaServed === undefined) {
        const derivedDeltaServed = typeof servedDeltaMode === 'string' ? servedDeltaMode !== 'full' : undefined;
        if (derivedDeltaServed !== undefined) {
          metaWithFormat = { ...(metaWithFormat ?? {}), deltaServed: derivedDeltaServed };
        }
      }
      // EI-20219227925547855: distinguish a successful CALL from a successful
      // EFFECT without changing the long-standing meaning of status='ok'. Merge
      // after handler metadata so these framework-owned keys cannot be spoofed
      // or contradicted by ctx.metadata() on a real soft-failure result.
      const softFailure = selfReportedFailure ? null : extractSoftFailureOutcome(r);
      if (softFailure) {
        metaWithFormat = { ...(metaWithFormat ?? {}), ...softFailure };
      }
      // A handler can fail in TWO ways, and only one of them throws. Dispatch-level
      // failure (throw / gate denial) is `!result.ok` and handled in the else branch
      // below. The other is a SELF-REPORTED refusal: the handler returns normally with
      // `isError: true` on the ToolResult. That path used to be recorded as a flat
      // 'ok' with a NULL error code — indistinguishable in the ledger from a call that
      // actually did the work, which is how a refusal reads as a phantom silent write
      // loss (EI-20184794555427363; the doc comment on RecordInvocation['status']
      // carries the full case). Derive the status from the result the handler actually
      // returned, not merely from the fact that it returned.
      const refusal = selfReportedFailure ? extractRefusalDetails(r) : null;
      // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/recordTelemetry:1666becb123b4c253327:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
      await deps.recordInvocation({
        toolName,
        pluginName: tool.pluginName,
        ctx: attributedCtx,
        windowKey: windowKey ?? '',
        callId,
        invocationRef: exec.invocationRef,
        durationMs: Date.now() - startedAt,
        status: selfReportedFailure ? 'refused' : 'ok',
        // Lift the refusal's OWN code/reason onto the first-class column so a
        // consumer can group refusals without LIKE-matching a payload blob. The
        // bounded fallback keeps malformed/plain-text refusals auditable too.
        ...(selfReportedFailure
          ? {
              errorCode: refusal?.code ?? REFUSAL_FALLBACK_CODE,
              errorMessage: refusal?.message ?? REFUSAL_FALLBACK_MESSAGE,
            }
          : softFailure
            ? { errorMessage: softFailure.softFailureReason }
            : {}),
        outputSize: r.outputSize ?? new TextEncoder().encode(JSON.stringify(r.content)).byteLength,
        ...(r.outputRef ? { outputRef: r.outputRef } : {}),
        args: input,
        eventCount,
        metadataJson: metaWithFormat,
        resultSnapshot: r,
        ...kernelFields,
      });
    } else {
      // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/recordTelemetry:2eb7150519f987e8c2a6:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
      await deps.recordInvocation({
        toolName,
        pluginName: tool.pluginName,
        ctx: attributedCtx,
        windowKey: windowKey ?? '',
        callId,
        invocationRef: exec.invocationRef,
        durationMs: Date.now() - startedAt,
        status,
        ...(onCommitted ? { onCommitted } : {}),
        // Persist the dispatcher error CLASS (computed above, then historically
        // discarded) so the watchdog can tell a deterministic config bug from a
        // transient crash without LIKE-matching errorMessage (P-007 / D-009).
        errorCode: code ?? null,
        errorMessage: result.error?.message ?? '',
        args: input,
        eventCount,
        metadataJson,
        ...kernelFields,
      });
    }
  } catch {
    // best-effort
  }
}

function finalizeMetadata(exec: DispatchExecution): Record<string, unknown> | null {
  if (exec.premises.provided || exec.premises.irreversible) {
    exec.metadataJson = { ...(exec.metadataJson ?? {}), premises: {
      provided: exec.premises.provided, refs: exec.premises.refs,
      irreversible: exec.premises.irreversible ?? false,
      resolutions: exec.premises.resolutions ?? [],
      ...(exec.premises.error ? { error: exec.premises.error } : {}),
    } };
  }
  if (exec.ctx.uiClientId) {
    const base = exec.metadataJson ?? {};
    if (base.uiClientId === undefined) {
      return { ...base, uiClientId: exec.ctx.uiClientId };
    }
  }
  return exec.metadataJson;
}

/**
 * A refusal's structured `error.meta` is the only machine-readable record of WHY a
 * step refused (which tool and principal, the missing capability, the quota window,
 * an abort-completion receipt, ...). The caller receives it in the response, but only
 * the `postgres` and `invalidInput` shapes used to reach the invocation telemetry, so
 * every other refusal's reason was unrecoverable once delivered (EI-28853337421761023).
 *
 * The remaining keys are persisted under `errorMeta`, tagged with a schema id. The copy
 * is bounded by its serialized UTF-8 size. A meta past the bound is never sliced: it is
 * replaced as a whole by an explicit omission marker that names its size and keys,
 * because a truncated reason reads as a complete one. The full meta still reaches the
 * caller in the response; only the persisted copy is withheld.
 */
export const DISPATCH_ERROR_META_SCHEMA = 'dispatch-error-meta-v1';
/** Serialized UTF-8 byte bound for the persisted `errorMeta.value`, inclusive. */
export const DISPATCH_ERROR_META_MAX_BYTES = 4096;
/** An omission marker lists the meta's keys only up to this many, inclusive. */
export const DISPATCH_ERROR_META_KEYS_MAX = 32;

export type PersistedDispatchErrorMeta =
  | { schema: typeof DISPATCH_ERROR_META_SCHEMA; value: Record<string, unknown> }
  | {
      schema: typeof DISPATCH_ERROR_META_SCHEMA;
      omitted: {
        reason: 'oversize' | 'unserializable';
        /** Serialized UTF-8 size; absent when the meta could not be serialized. */
        bytes?: number;
        maxBytes: number;
        keyCount: number;
        /** Every key, present only when `keyCount <= DISPATCH_ERROR_META_KEYS_MAX`. */
        keys?: string[];
      };
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Build the persisted copy of an error meta. `persistedAtTopLevel` names the keys the
 * caller already persists in their own top-level slot, so they are not stored twice.
 * Returns `undefined` when nothing remains to persist.
 */
export function persistableDispatchErrorMeta(
  meta: Record<string, unknown>,
  persistedAtTopLevel: ReadonlyArray<string> = [],
): PersistedDispatchErrorMeta | undefined {
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || persistedAtTopLevel.includes(key)) continue;
    rest[key] = value;
  }
  const keys = Object.keys(rest);
  if (keys.length === 0) return undefined;
  const keyListing = keys.length <= DISPATCH_ERROR_META_KEYS_MAX ? { keys } : {};
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(rest);
  } catch {
    serialized = undefined;
  }
  if (serialized === undefined) {
    return {
      schema: DISPATCH_ERROR_META_SCHEMA,
      omitted: {
        reason: 'unserializable',
        maxBytes: DISPATCH_ERROR_META_MAX_BYTES,
        keyCount: keys.length,
        ...keyListing,
      },
    };
  }
  const bytes = new TextEncoder().encode(serialized).byteLength;
  if (bytes > DISPATCH_ERROR_META_MAX_BYTES) {
    return {
      schema: DISPATCH_ERROR_META_SCHEMA,
      omitted: {
        reason: 'oversize',
        bytes,
        maxBytes: DISPATCH_ERROR_META_MAX_BYTES,
        keyCount: keys.length,
        ...keyListing,
      },
    };
  }
  // Persist exactly what was measured: the serialized form, not live references.
  return { schema: DISPATCH_ERROR_META_SCHEMA, value: JSON.parse(serialized) as Record<string, unknown> };
}

function mergeDispatchErrorMetadata(
  metadataJson: Record<string, unknown> | null,
  result: DispatchProjectedResult,
): Record<string, unknown> | null {
  const errorMeta = !result.ok ? result.error?.meta : undefined;
  if (!isPlainRecord(errorMeta)) return metadataJson;
  const postgres = isPlainRecord(errorMeta.postgres) ? errorMeta.postgres : undefined;
  const invalidInput = isPlainRecord(errorMeta.invalidInput) ? errorMeta.invalidInput : undefined;
  const persistedAtTopLevel = [
    ...(postgres ? ['postgres'] : []),
    ...(invalidInput ? ['invalidInput'] : []),
  ];
  const persisted = persistableDispatchErrorMeta(errorMeta, persistedAtTopLevel);
  if (!postgres && !invalidInput && !persisted) return metadataJson;
  return {
    ...(metadataJson ?? {}),
    ...(postgres ? { postgres } : {}),
    ...(invalidInput ? { invalidInput } : {}),
    ...(persisted ? { errorMeta: persisted } : {}),
  };
}

/* ─── Orchestrator ───────────────────────────────────────────────────── */

/**
 * Drive a stack to completion. Initializes execution state, iterates
 * the stack, records telemetry, and runs cleanup. Returns the result
 * the first short-circuiting step produced — or the result `invoke`
 * returned, if no gate fired.
 */
export async function runDispatchStack(
  tool: ProjectedTool,
  toolName: string,
  input: unknown,
  ctx: UnifiedToolContext,
  deps: DispatchProjectedDeps,
  stack: ReadonlyArray<DispatchStep> = DEFAULT_DISPATCH_STACK,
): Promise<DispatchProjectedResult> {
  return tool.batchContract
    // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/runDispatchStack:82cd708f01135cba0d20:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
    ? runBatchDispatchStack(tool, toolName, input, ctx, deps, stack)
    // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/runDispatchStack:5db14e14e140ee6b7b04:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
    : runOperationDispatchStack(tool, toolName, input, ctx, deps, stack);
}

class NativeBatchFailure extends Error {
  constructor(readonly result: DispatchProjectedResult) {
    super(result.error?.message ?? 'Native batch item failed');
  }
}

type NativeParticipant = {
  exec: DispatchExecution;
  prepared: PreparedToolInvocation;
  resolve: (response: Awaited<ReturnType<PreparedToolInvocation['invoke']>>) => void;
  reject: (error: unknown) => void;
};

/** Wait for the known participant set, including children refused before arrival.
 * No raw handler or preflight token can enter this coordinator. */
class NativeBatchCoordinator {
  readonly protocolErrors: string[] = [];
  private readonly accounted = new Set<string>();
  private readonly waiting = new Map<string, NativeParticipant>();
  private readonly abort = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly onParentAbort = () => this.abort.abort();
  private flushing = false;

  constructor(private readonly tool: ProjectedTool, private readonly total: number,
    private readonly ctx: UnifiedToolContext, deadlineAtMs: number) {
    this.timer = setTimeout(() => this.abort.abort(), Math.max(0, deadlineAtMs - Date.now()));
    ctx.signal?.addEventListener('abort', this.onParentAbort, { once: true });
    if (ctx.signal?.aborted) this.abort.abort();
  }

  arrive(itemId: string, exec: DispatchExecution, prepared: PreparedToolInvocation) {
    const pending = new Promise<Awaited<ReturnType<PreparedToolInvocation['invoke']>>>((resolve, reject) => {
      const participant = { exec, prepared, resolve, reject };
      this.waiting.set(itemId, participant);
      this.accounted.add(itemId);
    });
    const onAbort = () => this.waiting.get(itemId)?.reject(new Error('Native batch admission cancelled'));
    exec.abort.signal.addEventListener('abort', onAbort, { once: true });
    this.abort.signal.addEventListener('abort', onAbort, { once: true });
    if (exec.abort.signal.aborted || this.abort.signal.aborted) onAbort();
    this.checkReady();
    return pending.finally(() => {
      exec.abort.signal.removeEventListener('abort', onAbort);
      this.abort.signal.removeEventListener('abort', onAbort);
    });
  }

  terminal(itemId: string) {
    this.accounted.add(itemId);
    this.checkReady();
  }

  dispose() {
    clearTimeout(this.timer);
    this.ctx.signal?.removeEventListener('abort', this.onParentAbort);
  }

  private checkReady() {
    if (this.flushing || this.accounted.size !== this.total) return;
    this.flushing = true;
    void this.flush().catch(error => {
      for (const participant of this.waiting.values()) participant.reject(error);
    });
  }

  private async flush() {
    const groups = new Map<string, Array<[string, NativeParticipant]>>();
    for (const [itemId, participant] of this.waiting) {
      const { exec, prepared } = participant;
      if (this.abort.signal.aborted || exec.abort.signal.aborted) {
        participant.reject(new Error('Native batch admission cancelled'));
        continue;
      }
      // An admission may have waited behind a slow sibling. Re-evaluate the
      // authoritative kernel at the actual native boundary, without a second
      // quota charge or a second pass through host settlement wrappers.
      const denial = await runAdmissionStep(exec, kernelEnforceStep);
      if (denial) { participant.reject(new NativeBatchFailure(denial)); continue; }
      const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(prepared.ctx);
      for (const key of ['kernelPreflight', 'kernelEnforcement', 'executionRevision', 'appliedExecutionRevision'] as const) {
        descriptors[key] = { value: exec.handlerCtx[key], enumerable: true, configurable: true, writable: true };
      }
      const ctx = Object.defineProperties(Object.create(Object.getPrototypeOf(prepared.ctx)), descriptors) as UnifiedToolContext;
      participant.prepared = { ...prepared, ctx };
      const principal = ctx.principal;
      const key = JSON.stringify([principal?.kind, principal?.slug, principal?.workspaceId,
        principal ? [...principal.capabilities].sort() : [],
        ctx.workspaceId, ctx.harnessSlug, ctx.role, exec.executionRevision]);
      const group = groups.get(key) ?? [];
      group.push([itemId, participant]);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const active = group.filter(([, { exec }]) => !exec.abort.signal.aborted);
      if (this.abort.signal.aborted || active.length === 0) {
        for (const [, participant] of group) participant.reject(new Error('Native batch admission cancelled'));
        continue;
      }
      try {
        const items = Object.freeze(active.map(([itemId, { exec, prepared }]) => Object.freeze({
          itemId, args: prepared.args, ctx: prepared.ctx, callId: exec.callId, signal: exec.abort.signal,
        })));
        for (const [, participant] of active) participant.exec.quotaConsumed = true;
        const outcomes = await this.tool.batch!.execute!(items, { signal: this.abort.signal });
        if (!Array.isArray(outcomes)) throw new Error('Native batch must return an array of keyed outcomes');
        const expected = new Set(items.map(item => item.itemId));
        const keyed = new Map<string, NativeBatchResult[]>();
        for (const outcome of outcomes) {
          if (!outcome || typeof outcome !== 'object' || !expected.has(outcome.itemId)) {
            this.protocolErrors.push('Native batch returned a foreign or invalid itemId');
            continue;
          }
          const matches = keyed.get(outcome.itemId) ?? [];
          matches.push(outcome);
          keyed.set(outcome.itemId, matches);
        }
        for (const [itemId, participant] of active) {
          const matches = keyed.get(itemId) ?? [];
          const outcome = matches[0];
          if (matches.length !== 1 || !outcome || ('response' in outcome) === ('error' in outcome)) {
            const message = 'Native batch requires exactly one response or error for itemId ' + itemId;
            this.protocolErrors.push(message);
            participant.reject(new Error(message));
          } else if ('response' in outcome) participant.resolve(outcome.response);
          else participant.reject(new NativeBatchFailure({ ok: false, error: {
            code: 'handler_error', message: 'Native batch item failed',
            meta: { nativeBatch: { error: outcome.error, ...(outcome.receipt ? { receipt: outcome.receipt } : {}) } },
          } }));
        }
      } catch (error) {
        // A strategy that has started is never replayed through singleton fn.
        for (const [, participant] of active) participant.reject(error);
      }
    }
  }
}

/** Native quota reservation, conditional writes and stream correlation are
 * separate contracts. Until provided, select the existing sequential path
 * BEFORE starting any child in those groups. */
function canUseNativeBatch(tool: ProjectedTool, toolName: string, items: readonly { args: unknown }[],
  ctx: UnifiedToolContext, deps: DispatchProjectedDeps): boolean {
  if (!tool.batch?.execute || !tool.prepareInvocation || tool.effect !== 'read' || tool.pluginInstallation ||
    tool.events || tool.eventsJsonSchema || tool.state || tool.execution?.lifecycle === 'independent') return false;
  return items.every(item => {
    try {
      const args = item.args;
      if ((tool.effectForCall?.(args) ?? tool.effect) !== 'read') return false;
      const roleQuota = ctx.role ? tool.rolesQuota?.[ctx.role] : undefined;
      const window = (deps.computeQuotaWindow ?? defaultComputeQuotaWindow)(ctx, roleQuota, toolName, args);
      return ctx.gateBypass?.quota === true || !window.key || window.limit == null || window.limit <= 0 || !!deps.reserveQuota;
    } catch { return false; }
  });
}

/** Canonical coordinator; every child still traverses the full operation stack. */
export async function runBatchDispatchStack(
  tool: ProjectedTool,
  toolName: string,
  input: unknown,
  ctx: UnifiedToolContext,
  deps: DispatchProjectedDeps,
  stack: ReadonlyArray<DispatchStep> = DEFAULT_DISPATCH_STACK,
): Promise<DispatchProjectedResult> {
  let request;
  try {
    request = await tool.batchContract!.normalize(input);
  } catch (error) {
    return { ok: false, error: { code: 'invalid_input', message: error instanceof Error ? error.message : String(error) } };
  }
  const legacyResponse = deps.batchResponseVersion === 'operation-v0';
  const legacy = tool.batch?.legacy;
  const combineResults = legacyResponse && request.source === 'legacy' && tool.effect === 'read' && !tool.effectForCall &&
    legacy && 'toOperations' in legacy ? legacy.combineResults : undefined;
  if (legacyResponse && !combineResults && request.items.length !== 1) {
    return { ok: false, error: { code: 'invalid_input',
      message: 'operation-v0 requires exactly one operation; use batch-v1 to receive every item outcome.' } };
  }
  const batchId = 'batch-' + nextCallId();
  const deadlineAtMs = Math.min(
    Date.now() + (tool.timeoutSec ?? 60) * 1000,
    ctx.deadlineAtMs ?? Infinity,
    ctx.executionDeadlineAtMs ?? Infinity,
  );
  // Resolve explicit operation adapters once, before choosing an execution
  // strategy. The quota selector and actual child gates must see the same input.
  const preparedItems = await Promise.all(request.items.map(async item => {
    try {
      let args: unknown = item.args;
      if (tool.batch?.operation) {
        const parsed = await standardValidate(tool.batch.operation, args);
        if (!parsed.ok) return { item, error: { ok: false as const, error: {
          code: 'invalid_input' as const, message: JSON.stringify(parsed.issues) } } };
        args = parsed.value;
      }
      if (tool.batch?.toHandlerArgs) args = tool.batch.toHandlerArgs(args);
      return { item, args };
    } catch (error) {
      return { item, error: { ok: false as const, error: {
        code: 'handler_error' as const, message: error instanceof Error ? error.message : String(error) } } };
    }
  }));
  const coordinator = canUseNativeBatch(tool, toolName, preparedItems.filter(item => !item.error), ctx, deps)
    ? new NativeBatchCoordinator(tool, request.items.length, ctx, deadlineAtMs) : undefined;
  const invokeItem = async ({ item, args, error }: (typeof preparedItems)[number]): Promise<DispatchProjectedResult> => {
    if (error) return error;
    if (ctx.signal?.aborted || Date.now() >= deadlineAtMs) {
      return { ok: false, error: {
        code: ctx.signal?.aborted ? 'aborted' : 'timeout', message: 'Operation did not start before cancellation or deadline.',
        meta: { handlerEntered: false, notStarted: true } } };
    }
    // Preserve context getters (including the transaction contract) without sharing
    // a mutable context object between children. All children consume one budget.
    const descriptors = Object.getOwnPropertyDescriptors(ctx);
    descriptors.deadlineAtMs = { value: deadlineAtMs, enumerable: true, configurable: true, writable: true };
    descriptors.legacyReadPosition = { value: item.legacyReadPosition, enumerable: true, configurable: true };
    if (combineResults) descriptors.requestedStructured = { value: true, enumerable: true, configurable: true };
    const childCtx = Object.defineProperties(Object.create(Object.getPrototypeOf(ctx)), descriptors) as UnifiedToolContext;
    try {
      // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/runBatchDispatchStack/invokeItem:3f5fe03d519b8065a17a:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
      return await runOperationDispatchStack(tool, toolName, args, childCtx, deps, stack,
        coordinator ? { itemId: item.itemId, coordinator } : undefined,
        legacyResponse && !combineResults ? undefined : item.itemId);
    } catch (error) {
      return { ok: false, error: { code: 'handler_error', message: error instanceof Error ? error.message : String(error) } };
    } finally {
      coordinator?.terminal(item.itemId);
    }
  };
  const results: BatchItemResult[] = [];
  try {
    const children: DispatchProjectedResult[] = [];
    if (coordinator) children.push(...await Promise.all(preparedItems.map(item =>
      // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/runBatchDispatchStack/<callback>:f14a1a8aa23ea6f684e6:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
      invokeItem(item).finally(() => coordinator.terminal(item.item.itemId)))));
    // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/runBatchDispatchStack:f14a1a8aa23ea6f684e6:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
    else for (const item of preparedItems) children.push(await invokeItem(item));
    // Negotiation is independent of request syntax and preserves original bytes.
    if (legacyResponse && !combineResults) return children[0];
    for (let index = 0; index < children.length; index++) {
      const item = request.items[index];
      const child = children[index];
      if (child.ok && child.result) {
        const failed = child.result.isError === true || objectRecord(child.result.structuredContent)?.ok === false || hasExplicitFailurePayload(child.result);
        results.push({ itemId: item.itemId, ok: !failed, status: failed ? 'failed' : 'completed', output: child.result });
      } else {
        const receipt = objectRecord(child.error?.meta)?.abortCompletionReceipt;
        const uncertain = (child.error?.code === 'timeout' || child.error?.code === 'aborted') &&
          (tool.effectForCall?.(preparedItems[index].args) ?? tool.effect) === 'write' &&
          child.error?.meta?.handlerEntered !== false && objectRecord(receipt)?.status !== 'not-recorded';
        results.push({ itemId: item.itemId, ok: false,
          status: uncertain ? 'unknown-effect' : child.error?.meta?.notStarted === true
            ? 'not-started' : child.error?.code === 'aborted' ? 'cancelled' : 'failed',
          error: child.error, ...(receipt ? { receipt } : {}) });
      }
    }
  } finally { coordinator?.dispose(); }
  if (combineResults) {
    try {
      const response = combineResults(request.items.map((item, index) => ({ ...item, outcome: results[index] })));
      const serialized = tool.serializeCombinedRead
        ? await tool.serializeCombinedRead(response, input, ctx)
        : serializeToolResponse(response, { ...formatOptsFromCtx(ctx, undefined), toolName });
      const result: ToolResult = { content: serialized.content as ToolResult['content'], _meta: serialized._meta };
      if (serialized.structuredContent !== undefined) result.structuredContent = serialized.structuredContent;
      if (serialized.isError !== undefined) result.isError = serialized.isError;
      if (coordinator?.protocolErrors.length) {
        result._meta = { ...result._meta, nativeBatch: { protocolErrors: [...coordinator.protocolErrors] } };
      }
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: { code: 'handler_error', message: error instanceof Error ? error.message : String(error) } };
    }
  }
  const succeeded = results.filter(item => item.ok).length;
  const data: BatchResult = { ok: succeeded === results.length, batchId, results,
    counts: { ok: succeeded, failed: results.length - succeeded } };
  return { ok: true, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
    ...(coordinator?.protocolErrors.length ? { _meta: { nativeBatch: { protocolErrors: [...coordinator.protocolErrors] } } } : {}),
    ...(data.ok && !coordinator?.protocolErrors.length ? {} : { isError: true }) } };
}

async function runOperationDispatchStack(
  tool: ProjectedTool,
  toolName: string,
  input: unknown,
  ctx: UnifiedToolContext,
  deps: DispatchProjectedDeps,
  stack: ReadonlyArray<DispatchStep>,
  nativeBatch?: DispatchExecution['nativeBatch'],
  batchItemId?: string,
): Promise<DispatchProjectedResult> {
  const exec = initExecution(tool, toolName, input, ctx, deps);
  exec.nativeBatch = nativeBatch;
  armDispatchDeadline(exec);
  // The per-call phase tracker starts HERE, at dispatch entry, so `handlerPhases.elapsedMs`
  // is the call's dispatch wall time and pre-handler steps land in it as `dispatch:<step>`
  // phases. Created inside ctx-bindings it began after kernel-preflight and
  // capability-envelope, and a 121 s kernel-enforce wait showed up as an unnamed gap.
  exec.phaseTracker = createPhaseTracker();
  // P-007: a 1219ms plans:get invocation contained only a 53ms body read.
  // Attribute the existing dispatch pipeline in its invocation metadata,
  // including authority waits, rather than treating handler timing as total
  // server time. These sequential wall-time intervals exclude the telemetry
  // sink itself; nested handler read intervals must not be added to them.
  const dispatchStarted = deps.recordInvocation ? performance.now() : null;
  const dispatchSteps: Array<{ name: DispatchStepName; elapsedMs: number }> = [];
  // Notify the host before any gate or handler work begins. This is deliberately
  // best-effort: a liveness marker must not be able to change dispatch behavior,
  // and it must run before a long-lived handler becomes in-flight.
  if (deps.onDispatchStart) {
    try {
      deps.onDispatchStart({
        toolName,
        pluginName: tool.pluginName,
        args: input,
        ctx,
        callId: exec.callId,
      });
    } catch {
      // Start observers are advisory and must never break their trigger.
    }
  }
  let result: DispatchProjectedResult | null = null;
  let committedInvocation: Promise<string | null> | undefined;
  let finishAnnotation: (() => void) | undefined;
  try {
    for (const step of stack) {
      const stepStarted = dispatchStarted === null ? null : performance.now();
      const stepStartedAt = Date.now();
      try {
        result = step.name === 'invoke'
          ? (exec.abort.signal.aborted ? admissionAbortResult(exec, 'invoke') : await step.run(exec))
          : await runAdmissionStep(exec, step);
      } finally {
        if (stepStarted !== null) {
          dispatchSteps.push({
            name: step.name,
            elapsedMs: Math.max(0, performance.now() - stepStarted),
          });
        }
        // Attribute measurable pre-handler time (authority evaluation, capability
        // envelope, ...) by step name. `invoke` is NOT recorded: the handler's own
        // phases attribute its time, and a catch-all phase would hide unattributed gaps.
        const stepMs = Date.now() - stepStartedAt;
        if (step.name !== 'invoke' && stepMs >= DISPATCH_PHASE_MIN_MS) {
          exec.phaseTracker?.addCompleted(`dispatch:${step.name}`, stepStartedAt, stepMs);
        }
      }
      if (result) break;
    }
    if (!result) {
      // Stack ended without producing a result — this would be a bug
      // (e.g. a custom stack missing the `invoke` step). Surface clearly.
      result = {
        ok: false,
        error: {
          code: 'handler_error',
          message: `dispatch stack completed without a result (missing 'invoke' step?)`,
        },
      };
    }
  } finally {
    const settled = result ?? {
      ok: false,
      error: { code: 'handler_error' as const, message: 'no result' },
    };
    if (dispatchStarted !== null) {
      // Framework-owned: applied after handler metadata so a handler cannot
      // spoof either record by calling ctx.metadata({ handlerPhases: … }).
      // Only a call that reached its handler carries handlerPhases. The tracker now exists
      // from dispatch entry, so a call refused by a gate could otherwise emit a record
      // holding only `dispatch:` phases; that call ran no handler and records none.
      const reachedHandler = dispatchSteps.some((step) => step.name === 'invoke');
      const handlerPhases = reachedHandler ? (exec.phaseTracker?.toMetadata() ?? null) : null;
      const {
        handlerPhases: _spoofedPhases,
        capabilityEnvelopeSubphases: _spoofedCapabilityEnvelopeSubphases,
        ...handlerMetadata
      } = exec.metadataJson ?? {};
      exec.metadataJson = {
        ...handlerMetadata,
        dispatchStages: {
          schemaVersion: 'dispatch-stages-v1',
          unit: 'ms',
          timing: 'wall-time-sequential-steps',
          elapsedMs: Math.max(0, performance.now() - dispatchStarted),
          steps: dispatchSteps,
        },
        ...(handlerPhases ? { handlerPhases } : {}),
        ...(exec.capabilityEnvelopeSubphases?.length ? {
          capabilityEnvelopeSubphases: {
            schemaVersion: 'capability-envelope-subphases-v1',
            unit: 'ms',
            timing: 'wall-time-possibly-concurrent',
            phases: exec.capabilityEnvelopeSubphases,
          },
        } : {}),
      };
    }
    // Settlement is per operation, even when native execution grouped siblings.
    // A started write consumes its slot regardless of response uncertainty.
    let quotaSettlementFailed = false;
    try { await exec.quotaReservation?.settle(exec.quotaConsumed ? 'commit' : 'release'); }
    catch { quotaSettlementFailed = true; }
    // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/runOperationDispatchStack:56581e55ce71b6f260bc:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
    let onCommitted: ((ref: string) => Promise<void>) | undefined;
    if (!settled.ok && deps.finalizeResponse && deps.recordInvocation && ctx.workspaceId && ctx.harnessSlug) {
      const annotation = new Promise<void>(resolve => { finishAnnotation = resolve; });
      committedInvocation = new Promise(resolve => { onCommitted = ref => { resolve(ref); return annotation; }; });
    }
    await recordTelemetry(exec, settled, onCommitted);
    // Event-reaction observation point (D-001). Fired AFTER telemetry, on every
    // path. Best-effort + non-blocking: the host's postInvoke matches rules and
    // SCHEDULES reactions (durable queue / fire-and-forget), it must not run a
    // reaction inline here. We deliberately do NOT await it, and swallow throws,
    // so a reaction can never delay or break its trigger.
    if (deps.postInvoke) {
      try {
        const eventCtx = exec.kernelPreflight || exec.kernelEnforcement || exec.executionRevision
          ? {
              ...ctx,
              kernelPreflight: exec.kernelPreflight,
              kernelEnforcement: exec.kernelEnforcement,
              executionRevision: exec.executionRevision,
              ...(exec.executionRevision ? { appliedExecutionRevision: exec.executionRevision } : {}),
            }
          : ctx;
        // notify-classification: {"id":"libs/generic/tooldef/src/dispatch-stack.ts#<module>/runOperationDispatchStack:ce5c20ae870fae48d713:1","classification":"durable","reason":"Unresolved callback branches reach notification roots at this exact source site. No loss-tolerance or terminal-delivery proof is established; preserve the delivery requirement through wrappers. Delivery remains unverified.","durablePath":"UNVERIFIED requirement: plan:dbos-durability-right-sizing-2026-10-21#P-009","deliveryState":"unverified"}
        deps.postInvoke({
          toolName,
          pluginName: tool.pluginName,
          args: input,
          result: settled,
          ctx: eventCtx,
          durationMs: Date.now() - exec.startedAt,
          capabilities: tool.capabilities,
          envelopeVerdict: exec.envelopeVerdict,
          kernelPreflight: exec.kernelPreflight,
          kernelEnforcement: exec.kernelEnforcement,
          executionRevision: exec.executionRevision,
        });
      } catch {
        // a reaction must never break its trigger
      }
    }
    if (exec.timeoutTimer) clearTimeout(exec.timeoutTimer);
    exec.removeParentAbortListener?.();
    if (exec.idleTimer) clearInterval(exec.idleTimer);
    if (ctx.runId) {
      cancelPendingCardsForRun(ctx.runId);
      closeRun(ctx.runId);
    }
    if (quotaSettlementFailed && result) {
      // The effect's response remains authoritative even when accounting cannot
      // settle. Keep the conservative reservation and its recovery identity;
      // throwing here would erase a completed effect and encourage a replay.
      const quotaSettlement = { state: 'unconfirmed', invocationRef: exec.invocationRef ?? exec.callId,
        retrySafe: false };
      if (result.result) result.result = { ...result.result,
        _meta: { ...result.result._meta, quotaSettlement } };
      else if (result.error) result.error = { ...result.error,
        meta: { ...result.error.meta, quotaSettlement } };
    }
  }
  if (deps.finalizeResponse) {
    try {
      const notice = await deps.finalizeResponse({ toolName, batchItemId, args: exec.input, ctx, callId: exec.callId,
        committedInvocation: committedInvocation ?? Promise.resolve(exec.invocationRef ?? null), result });
      if (notice && result.result) return { ...result, result: { ...result.result,
        content: [...result.result.content, { type: 'text', text: notice.visibleNotice }],
        _meta: { ...result.result._meta, knownIssueContext: notice.metadata } } };
      if (notice && result.error) return { ...result, error: { ...result.error,
        visibleNotice: notice.visibleNotice, meta: { ...result.error.meta, knownIssueContext: notice.metadata } } };
    } catch { /* Optional guidance cannot replace the operation's response. */ }
    finally { finishAnnotation?.(); }
  }
  return result;
}
