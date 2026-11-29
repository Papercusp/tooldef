/**
 * EI-10358: a principal-gated (legacy) `defineTool` handler previously received
 * a `legacyCtx` narrowed to `{ principal, tx, log, contextTier? }` —
 * `registerLegacyAsProjected` silently dropped `role`/`uiClientId` even though
 * the outer `UnifiedToolContext` (populated by the host's MCP dispatch layer)
 * already carried both. That gap is exactly why `memory:remember` could not
 * attribute a write to a real session — `ctx.principal` alone collapses every
 * su session to the single shared `system:superuser` principal.
 *
 * This test pins the fix at the framework level: `role` and `uiClientId`
 * thread from the outer ctx into the handler's `legacyCtx`, and are absent
 * (not `undefined`-valued keys) when the outer ctx doesn't carry them.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineTool } from './define-tool';
import { dispatchProjectedTool, type DispatchProjectedDeps } from './dispatch-projected';
import { _resetProjectionRegistryForTests, lookupByMcpName, type UnifiedToolContext } from './tool-projection';
import type { ToolContext } from './types';

// These assertions inspect the negotiated operation payload, including its metadata.
const DEPS: DispatchProjectedDeps = { batchResponseVersion: 'operation-v0' };

const ctx = (over: Partial<UnifiedToolContext> = {}): UnifiedToolContext => ({
  log: vi.fn(),
  signal: new AbortController().signal,
  progress: vi.fn(),
  emit: vi.fn(),
  workspaceId: 'default',
  runId: 'r',
  transport: 'mcp',
  principal: { slug: 'system:superuser', workspaceId: 'default', capabilities: new Set(['test:read']) },
  tx: {},
  ...over,
});

afterEach(() => _resetProjectionRegistryForTests());

describe.each(['legacy', 'role'] as const)('canonical data error metadata — %s wrapper', (wrapper) => {
  it.each([true, false, undefined])('preserves isError=%s through dispatch and invocation recording', async (isError) => {
    const data = { message: 'fixture' };
    const definition = {
      name: `test:canonical-error-${wrapper}`,
      capability: 'test:read', description: 'fixture', args: z.object({}),
      async handler() { return { data, ...(isError === undefined ? {} : { isError }) }; },
    };
    if (wrapper === 'legacy') defineTool(definition);
    else defineTool({ ...definition, requirePrincipal: false, agentRoles: ['operator'] });
    const recordInvocation = vi.fn();
    const result = await dispatchProjectedTool(
      lookupByMcpName(definition.name)!, definition.name, {},
      ctx({ role: 'operator', requestedFormat: 'json', requestedStructured: true,
        gateBypass: { role: true, capability: true, quota: true } }),
      { ...DEPS, recordInvocation },
    );
    expect(result.ok).toBe(true);
    expect(result.result?.structuredContent).toEqual(data);
    if (isError === undefined) expect(result.result).not.toHaveProperty('isError');
    else expect(result.result?.isError).toBe(isError);
    expect(recordInvocation).toHaveBeenCalledWith(expect.objectContaining({
      status: isError === true ? 'refused' : 'ok',
    }));
  });
});

describe.each(['legacy', 'role'] as const)('batch row payload shaping — %s wrapper', (wrapper) => {
  it.each(['trimmed', 'standard', 'full'] as const)('matches the operation row for the %s tier', async tier => {
    const name = `test:shaped-batch-${wrapper}-${tier}`;
    type Row = { id: string; detail?: string };
    const rowsOf = (data: unknown) => (data as { results?: Row[] }).results;
    const shape = vi.fn((data: unknown) => {
      const rows = rowsOf(data);
      return rows ? { results: rows.map(({ id }) => ({ id })) } : data;
    });
    const definition = {
      name, capability: 'test:read', effect: 'read' as const, description: 'Read one fixture row.',
      args: z.object({ id: z.string() }),
      shape: { trimmed: shape, standard: shape },
      batch: {
        result(response: import('./types').ToolResponse | import('./wire').ToolResult) {
          if (!('data' in response)) throw new Error('Expected a row envelope');
          return { ...response, data: rowsOf(response.data)![0] };
        },
      },
      async handler({ id }: { id: string }) { return { data: { results: [{ id, detail: 'full fixture detail' }] } }; },
    };
    if (wrapper === 'legacy') defineTool(definition);
    else defineTool({ ...definition, requirePrincipal: false, agentRoles: ['operator'] });
    const tool = lookupByMcpName(name)!;
    const context = ctx({ role: 'operator', requestedFormat: 'json', contextTier: tier });
    const legacy = await dispatchProjectedTool(tool, name, { id: 'one' }, context, DEPS);
    const canonical = await dispatchProjectedTool(tool, name, {
      _batch: 1, items: [{ itemId: 'first', args: { id: 'one' } }],
    }, context, { batchResponseVersion: 'batch-v1' });
    expect(legacy.ok).toBe(true);
    expect(canonical.ok).toBe(true);
    const legacyBody = JSON.parse((legacy.result!.content[0] as { text: string }).text);
    const batch = canonical.result!.structuredContent as unknown as import('./batch').BatchResult;
    expect(batch.results[0]).toMatchObject({ itemId: 'first', status: 'completed' });
    const row = JSON.parse((batch.results[0].output!.content[0] as { text: string }).text);
    expect(row).toEqual(legacyBody.results[0]);
    expect(row).toEqual(tier === 'full' ? { id: 'one', detail: 'full fixture detail' } : { id: 'one' });
    if (tier !== 'full') {
      expect(shape).toHaveBeenCalledTimes(2);
      expect(shape.mock.calls.every(([data]) => Array.isArray(rowsOf(data)))).toBe(true);
    }
  });
});

describe('MCP streaming exposure', () => {
  it('preserves explicit streaming metadata for legacy and role-gated defineTool calls', () => {
    defineTool({
      name: 'test:legacy-streaming-exposure',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      expose: { mcp: { name: 'test:legacy-streaming-exposure', streaming: true } },
      async handler() {
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
    defineTool({
      name: 'test:role-streaming-exposure',
      capability: 'test:read',
      requirePrincipal: false,
      agentRoles: ['operator'],
      description: 'fixture',
      args: z.object({}),
      expose: { mcp: { name: 'test:role-streaming-exposure', streaming: true } },
      async handler() {
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    expect(lookupByMcpName('test:legacy-streaming-exposure')?.expose.mcp)
      .toMatchObject({ name: 'test:legacy-streaming-exposure', streaming: true });
    expect(lookupByMcpName('test:role-streaming-exposure')?.expose.mcp)
      .toMatchObject({ name: 'test:role-streaming-exposure', streaming: true });
  });
});

describe('registerLegacyAsProjected — role/uiClientId threading (EI-10358)', () => {
  it('forwards scope and verified caller metadata through the real dispatch path', async () => {
    let received: ToolContext | undefined;
    defineTool({
      name: 'test:legacy-ctx-scope',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-scope')!,
      'test:legacy-ctx-scope',
      {},
      ctx({ workspaceId: 'ws-2', harnessSlug: 'side', isSuperuser: true,
        isPowerUser: true, sigVerifiedSpawn: true, runId: 'run-2' }),
      DEPS,
    );

    expect(received).toMatchObject({ workspaceId: 'ws-2', harnessSlug: 'side',
      isSuperuser: true, isPowerUser: true, sigVerifiedSpawn: true, runId: 'run-2' });
  });

  it('threads role + uiClientId from the outer ctx into the handler legacyCtx', async () => {
    let received: (ToolContext & { role?: string; uiClientId?: string | null }) | undefined;
    defineTool({
      name: 'test:legacy-ctx-identity',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx as typeof received;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-identity')!,
      'test:legacy-ctx-identity',
      {},
      ctx({ role: 'worker', uiClientId: 'su-abc123' }),
      DEPS,
    );

    expect(received?.role).toBe('worker');
    expect(received?.uiClientId).toBe('su-abc123');
  });

  it('threads the host source projection into the legacy handler context', async () => {
    const sourceProjection = { pick: ['results[].workItem.state'] };
    let received: ToolContext | undefined;
    defineTool({
      name: 'test:legacy-ctx-source-projection',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-source-projection')!,
      'test:legacy-ctx-source-projection',
      {},
      ctx({ sourceProjection }),
      DEPS,
    );

    expect(received?.sourceProjection).toEqual(sourceProjection);
  });

  it('threads the host source projection into the payload shaper context', async () => {
    const sourceProjection = { pick: ['results[].workItem.state'] };
    let shapedProjection: unknown;
    defineTool({
      name: 'test:legacy-ctx-shaped-source-projection',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      shape: {
        trimmed: (data, shaperCtx) => {
          shapedProjection = shaperCtx.sourceProjection;
          return data;
        },
      },
      async handler() {
        return { data: { results: [{ workItem: { state: 'open' } }] } };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-shaped-source-projection')!,
      'test:legacy-ctx-shaped-source-projection',
      {},
      ctx({ sourceProjection, contextTier: 'trimmed' }),
      DEPS,
    );

    expect(shapedProjection).toEqual(sourceProjection);
  });

  it('omits role/uiClientId (not undefined-valued keys) when the outer ctx carries neither', async () => {
    let received: (ToolContext & { role?: string; uiClientId?: string | null }) | undefined;
    defineTool({
      name: 'test:legacy-ctx-no-identity',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx as typeof received;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-no-identity')!,
      'test:legacy-ctx-no-identity',
      {},
      ctx(),
      DEPS,
    );

    expect(received?.role).toBeUndefined();
    expect(received?.uiClientId).toBeUndefined();
    expect(received && 'role' in received).toBe(false);
    expect(received && 'uiClientId' in received).toBe(false);
  });
});

describe('registerLegacyAsProjected — explicit workspace transaction contract (EI-18808330244321407)', () => {
  it('omits tx from a default transaction-free handler context without touching the guard getter', async () => {
    let received: ToolContext | undefined;
    defineTool({
      name: 'test:legacy-ctx-no-workspace-tx',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    const result = await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-no-workspace-tx')!,
      'test:legacy-ctx-no-workspace-tx',
      {},
      ctx({ tx: { marker: 'must-stay-hidden' } }),
      DEPS,
    );

    expect(result.ok).toBe(true);
    expect(received && 'tx' in received).toBe(false);
  });

  it('passes the real bound tx only to a declared consumer', async () => {
    const workspaceTx = { marker: 'bound-workspace-tx' };
    let receivedTx: unknown;
    defineTool({
      name: 'test:legacy-ctx-needs-workspace-tx',
      capability: 'test:read',
      description: 'fixture',
      needsWorkspaceTx: true,
      args: z.object({}),
      async handler(_args, handlerCtx) {
        receivedTx = handlerCtx.tx;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    const result = await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-needs-workspace-tx')!,
      'test:legacy-ctx-needs-workspace-tx',
      {},
      ctx({ tx: workspaceTx }),
      DEPS,
    );

    expect(result.ok).toBe(true);
    expect(receivedTx).toBe(workspaceTx);
  });

  it('rejects a declared consumer when the host bound no workspace tx', async () => {
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
    defineTool({
      name: 'test:legacy-ctx-missing-workspace-tx',
      capability: 'test:read',
      description: 'fixture',
      needsWorkspaceTx: true,
      args: z.object({}),
      handler,
    });

    const result = await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-missing-workspace-tx')!,
      'test:legacy-ctx-missing-workspace-tx',
      {},
      ctx({ tx: undefined }),
      DEPS,
    );

    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('requires a workspace-scoped call');
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('payloadTier override threading for raw ToolResult handlers', () => {
  it('keeps an explicit full override distinct in the legacy handler context', async () => {
    let received: (ToolContext & { contextTier?: string }) | undefined;
    defineTool({
      name: 'test:legacy-ctx-payload-tier',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx as typeof received;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-payload-tier')!,
      'test:legacy-ctx-payload-tier',
      { payloadTier: 'full' },
      ctx({ contextTier: 'trimmed' }),
      DEPS,
    );

    expect(received?.contextTier).toBe('full');
    expect(received?.payloadTierOverride).toBe('full');
  });

  it('keeps an explicit full override distinct in the role-gated handler context', async () => {
    let received: UnifiedToolContext | undefined;
    defineTool({
      name: 'test:role-ctx-payload-tier',
      capability: 'test:read',
      description: 'fixture',
      requirePrincipal: false as const,
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:role-ctx-payload-tier')!,
      'test:role-ctx-payload-tier',
      { payloadTier: 'full' },
      ctx({ contextTier: 'trimmed' }),
      DEPS,
    );

    expect(received?.contextTier).toBe('full');
    expect(received?.payloadTierOverride).toBe('full');
  });

  it('passes the resolved tier to post-handler serialization for raw ToolResults', async () => {
    let observedScope: string | undefined;
    const payload = {
      ok: true,
      results: Array.from({ length: 12 }, (_, i) => ({
        id: `row-${i}`,
        summary: 'serialization context must honor the explicit full override',
      })),
      counts: { ok: 12, failed: 0 },
    };
    defineTool({
      name: 'test:role-raw-payload-tier-serialization',
      capability: 'test:read',
      description: 'fixture',
      requirePrincipal: false as const,
      args: z.object({}),
      async handler() {
        return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
      },
      delta: {
        scope: (_args, deltaCtx) => {
          observedScope = (deltaCtx as UnifiedToolContext).contextTier ?? 'missing';
          return observedScope;
        },
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:role-raw-payload-tier-serialization')!,
      'test:role-raw-payload-tier-serialization',
      { payloadTier: 'full' },
      ctx({ contextTier: 'trimmed', requestedDelta: 'auto' }),
      DEPS,
    );

    expect(observedScope).toBe('full');
  });
});

/**
 * WI-4549 — the SAME allowlist, its third victim.
 *
 * A compound stamps `telemetrySurface` on the inner ctx (`inProcessCall(ctx, {
 * telemetrySurface: 'orient' })`) so its folded sub-call self-identifies: coord:orient's
 * memory:search fold should record recall telemetry under 'orient' instead of blending
 * into generic 'search'. memory:search is PRINCIPAL-gated, so it lands in this legacy
 * shim — which dropped the stamp. Live consequence: `orient` had ZERO rows in
 * memory_recall_stats for weeks while demonstrably folding recall on every call, so
 * per-entry-point recall quality was unmeasurable — the exact thing the stamp exists for.
 *
 * WHY IT SHIPPED GREEN: the unit test for this feature called
 * `search.handler(input, { telemetrySurface: 'orient' })` DIRECTLY. That proves the
 * handler READS the field; it can never prove dispatch DELIVERS it. A ctx-borne field
 * has two halves and the test only pinned one. These cases pin the other half — the
 * delivery — by driving the real `dispatchProjectedTool` path.
 */
describe('registerLegacyAsProjected — telemetrySurface threading (WI-4549)', () => {
  it("threads a compound's telemetrySurface stamp into the handler legacyCtx", async () => {
    let received: (ToolContext & { telemetrySurface?: string }) | undefined;
    defineTool({
      name: 'test:legacy-ctx-telemetry',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx as typeof received;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-telemetry')!,
      'test:legacy-ctx-telemetry',
      {},
      ctx({ telemetrySurface: 'orient' }),
      DEPS,
    );

    expect(received?.telemetrySurface).toBe('orient');
  });

  it('omits telemetrySurface when the outer ctx carries none (a DIRECT call must stay unstamped)', async () => {
    let received: (ToolContext & { telemetrySurface?: string }) | undefined;
    defineTool({
      name: 'test:legacy-ctx-no-telemetry',
      capability: 'test:read',
      description: 'fixture',
      args: z.object({}),
      async handler(_args, handlerCtx) {
        received = handlerCtx as typeof received;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });

    await dispatchProjectedTool(
      lookupByMcpName('test:legacy-ctx-no-telemetry')!,
      'test:legacy-ctx-no-telemetry',
      {},
      ctx(),
      DEPS,
    );

    // Absent, not an undefined-valued key — the consumer's `?? 'search'` fallback
    // is what makes a direct memory:search record as 'search'.
    expect(received?.telemetrySurface).toBeUndefined();
    expect(received && 'telemetrySurface' in received).toBe(false);
  });
});
