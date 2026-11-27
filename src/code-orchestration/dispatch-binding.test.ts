import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { encode } from '@papercusp/result-encoding';
import { unwrapToolResult } from './dispatch-binding';
import type { ToolResult } from '../wire';
import { defineTool } from '../define-tool';
import { dispatchProjectedTool } from '../dispatch-projected';
import { lookupByMcpName, _resetProjectionRegistryForTests } from '../tool-projection';

const tr = (r: Partial<ToolResult>) => r as ToolResult;

describe('unwrapToolResult (B-CX-1A dispatch binding)', () => {
  it('prefers structuredContent when present', () => {
    expect(unwrapToolResult(tr({ structuredContent: { items: [1, 2] }, content: [] }))).toEqual({
      items: [1, 2],
    });
  });

  it('preserves pagination metadata when unwrapping structured content', () => {
    const result = unwrapToolResult(tr({
      structuredContent: { ok: true, hasMore: true, entries: [] },
      _meta: { nextCursor: 'cursor-page-2' },
      content: [],
    }));

    expect(result).toEqual({
      ok: true,
      hasMore: true,
      entries: [],
      nextCursor: 'cursor-page-2',
      _meta: { nextCursor: 'cursor-page-2' },
    });
  });

  it('preserves pagination metadata when decoding JSON content', () => {
    const result = unwrapToolResult(tr({
      content: [{ type: 'text', text: '{"ok":true,"hasMore":true,"entries":[]}' }] as never,
      _meta: { nextCursor: 'cursor-page-2' },
    }));

    expect(result).toMatchObject({ ok: true, hasMore: true, nextCursor: 'cursor-page-2' });
  });

  it('parses the JSON text payload when there is no structuredContent', () => {
    expect(
      unwrapToolResult(tr({ content: [{ type: 'text', text: '{"ok":true,"n":3}' }] as never })),
    ).toEqual({ ok: true, n: 3 });
  });

  it('falls back to raw text when the payload is not JSON', () => {
    expect(unwrapToolResult(tr({ content: [{ type: 'text', text: 'hello' }] as never }))).toBe('hello');
  });

  it('decodes a projected reader result followed by the transport footer', () => {
    const body = { results: [{ id: 'WI-42', ok: true, workItem: { id: 'WI-42', state: 'open' } }] };
    const footer = '\n[projection: pick results[].id,results[].workItem → 9 of 9 lines (80% saved)]';
    const payload = { type: 'text' as const, text: JSON.stringify(body) };
    const notice = { type: 'text' as const, text: footer };

    expect(unwrapToolResult(tr({ content: [payload, notice] }))).toEqual(body);
    const next = { type: 'text' as const, text: '{"id":"WI-43"}' };
    expect(unwrapToolResult(tr({ content: [payload, next, notice] })))
      .toBe([payload.text, next.text, footer].join('\n'));
  });

  it('preserves a projected body after its advisory through the real dispatch path', async () => {
    const advisory = 'Projection inspects rendered JSON lines; the source is partial.';
    const body = '        "state": "done",';
    defineTool({
      name: 't:projection-body',
      requirePrincipal: false,
      capability: 'test:read',
      args: z.object({}),
      handler: async () => ({ content: [
        { type: 'text' as const, text: advisory },
        { type: 'text' as const, text: body },
      ] }),
    });
    try {
      const dispatched = await dispatchProjectedTool(
        lookupByMcpName('t:projection-body')!, 't:projection-body', {},
        { log: vi.fn(), signal: new AbortController().signal, progress: vi.fn(),
          emit: vi.fn(), workspaceId: 'w', runId: 'r', transport: 'mcp', codeMode: true }, { batchResponseVersion: 'operation-v0' },
      );
      expect(dispatched.ok).toBe(true);
      expect(unwrapToolResult(dispatched.result)).toBe(`${advisory}\n${body}`);
    } finally {
      _resetProjectionRegistryForTests();
    }
  });

  it('decodes JSON split across text blocks', () => {
    expect(unwrapToolResult(tr({ content: [
      { type: 'text', text: '{"ok":true,' },
      { type: 'text', text: '"n":3}' },
    ] as never }))).toEqual({ ok: true, n: 3 });
  });

  it('preserves both JSON records when distinct text blocks form an NDJSON stream', () => {
    const first = '{"first":1}';
    const second = '{"second":2}';
    expect(unwrapToolResult(tr({ content: [
      { type: 'text', text: first },
      { type: 'text', text: second },
    ] as never }))).toBe(`${first}\n${second}`);
  });

  it('decodes the JSON body after projection advisories through real dispatch', async () => {
    const advisory = '⚠ pick path(s) matched nothing: missing\n[projection: pick results[].section → 8 lines]';
    defineTool({ name: 't:projected-json', requirePrincipal: false, capability: 'test:read', args: z.object({}),
      handler: async () => ({ content: [
        { type: 'text' as const, text: advisory },
        { type: 'text' as const, text: '{"ok":true,"results":[{"section":{"body":"actual plan"}}]}' },
        { type: 'text' as const, text: 'See also: plans:items' },
      ] }) });
    try {
      const dispatched = await dispatchProjectedTool(lookupByMcpName('t:projected-json')!, 't:projected-json', {},
        { log: vi.fn(), signal: new AbortController().signal, progress: vi.fn(), emit: vi.fn(),
          workspaceId: 'w', runId: 'r', transport: 'mcp', codeMode: true }, { batchResponseVersion: 'operation-v0' });
      expect(dispatched.ok).toBe(true);
      expect(unwrapToolResult(dispatched.result)).toEqual({ ok: true, results: [{ section: { body: 'actual plan' } }] });
    } finally { _resetProjectionRegistryForTests(); }
  });

  it('decodes a compact body after a projection advisory and preserves metadata/error flags', () => {
    const body = encode({ error: 'scope_missing' }, 'toon');
    expect(unwrapToolResult(tr({ isError: true, _meta: { nextCursor: 'page-2' }, content: [
      { type: 'text', text: '[projection: pick error → 1 line]' },
      { type: 'text', text: `format: toon\n${body}` },
    ] as never }))).toMatchObject({ error: 'scope_missing', ok: false, nextCursor: 'page-2' });
  });

  it('does not select one record from NDJSON or from arbitrary prose followed by JSON', () => {
    const advisory = '[projection: pick count → 2 records]';
    const first = '{"first":1}', second = '{"second":2}';
    expect(unwrapToolResult(tr({ content: [
      { type: 'text', text: advisory }, { type: 'text', text: first }, { type: 'text', text: second },
    ] as never }))).toBe(`${advisory}\n${first}\n${second}`);
    expect(unwrapToolResult(tr({ content: [
      { type: 'text', text: 'Opaque output must survive.' }, { type: 'text', text: first },
    ] as never }))).toBe(`Opaque output must survive.\n${first}`);
  });

  it('returns undefined for a missing result', () => {
    expect(unwrapToolResult(undefined)).toBeUndefined();
  });

  // EI-7689: a compact (non-JSON) tool response self-identifies with a leading
  // `format: <fmt>\n` marker (serialize-result.ts) instead of carrying
  // structuredContent. Before the fix, JSON.parse always threw on this (TOON/CSV/TSV
  // aren't JSON) and the raw marker+encoded STRING was handed to the script as
  // `result` — a script's `if (result.ok)` truthiness check then silently lied,
  // because a non-empty string is truthy regardless of the ok value encoded inside.
  it('decodes a format:toon-marked payload back into the real structured object (not a raw string)', () => {
    const value = { ok: false, error: { code: 'similar_exists', message: 'a similar plan already exists' } };
    const text = `format: toon\n${encode(value, 'toon')}`;
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }));
    expect(result).toEqual(value);
    // The exact regression this guards: an in-script truthiness/property check must
    // see the REAL ok:false, not a truthy opaque string.
    expect((result as { ok: boolean }).ok).toBe(false);
  });

  it('decodes a format:toon-marked ARRAY payload (the bulk-envelope shape most list/many-item tools return)', () => {
    const value = { ok: true, results: [{ ok: true, id: 'WI-1' }, { ok: false, id: 'WI-2', error: 'nope' }], counts: { ok: 1, failed: 1 } };
    const text = `format: toon\n${encode(value, 'toon')}`;
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }));
    expect(result).toEqual(value);
  });

  it('preserves the non-empty mode:get array in a compact object envelope', () => {
    const value = {
      ok: true,
      agent: 'su-e9297c3a-43fc-48fd-8767-293b4f59f08e',
      modes: [
        { mode: 'auto', axis: 'autonomy', reason: 'launch: --auto', setBy: 'su-e9297c3a-43fc-48fd-8767-293b4f59f08e', ownerDirected: false, setAt: '2026-08-24 23:03:33.874857-04' },
        { mode: 'goal', axis: 'work-source', reason: 'activated goal work-on-everything-0a8163', setBy: 'su-83dc3ae6-5f90-4db6-9b7e-9b45ab3c8d30', ownerDirected: false, setAt: '2026-08-24 23:03:32.922349-04' },
        { mode: 'grade', axis: 'overlay', reason: 'Stacking GRADE beside GOAL per work-on-everything kickoff', setBy: 'su-e9297c3a-43fc-48fd-8767-293b4f59f08e', ownerDirected: false, setAt: '2026-08-24 23:04:49.922867-04' },
        { mode: 'ideate', axis: 'overlay', reason: 'implied by goal — activated goal work-on-everything', setBy: 'su-83dc3ae6-5f90-4db6-9b7e-9b45ab3c8d30', ownerDirected: false, setAt: '2026-08-24 23:03:32.922349-04' },
      ],
    };
    const text = `format: toon\n${encode(value, 'toon')}`;
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }));
    expect(result).toEqual(value);
    expect((result as typeof value).modes).toHaveLength(4);
  });

  it('decodes a format:csv-marked payload via the matching delimited decoder', () => {
    const value = [{ a: '1', b: 'x' }, { a: '2', b: 'y' }];
    const text = `format: csv\n${encode(value, 'csv')}`;
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }));
    expect(result).toEqual(value);
  });

  it('falls back to raw text for a format:md-marked payload (display-only, not decodable)', () => {
    const text = 'format: md\n| a |\n|---|\n| 1 |\n';
    expect(unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }))).toBe(text);
  });

  it('falls back to raw text when a format marker names something bogus (never throws)', () => {
    const text = 'format: not-a-real-format\nwhatever';
    expect(unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }))).toBe(text);
  });

  // EI-18664105352441219: plans:new's `similar_exists` refusal (and its `busy`/`slug_exists`
  // siblings) signal failure via `isError: true` + a bare `{ error: '<code>', ... }` JSON body
  // with NO `ok: false` field — the odd shape out among refusals that throw invalid_args. A
  // script's idiomatic `res?.ok !== false` guard (and the orchestrator's own isOkFalseResult
  // tally) both read that shape as a SUCCESS. `isError: true` must stamp `ok: false` onto the
  // unwrapped value so both checks see the real failure.
  it('isError:true stamps ok:false onto a JSON body that has no ok field (plans:new similar_exists shape)', () => {
    const text = JSON.stringify({ error: 'similar_exists', slug: 's', similar: [{ slug: 'other' }], hint: 'h' });
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text }] as never, isError: true }));
    expect(result).toMatchObject({ ok: false, error: 'similar_exists', slug: 's', hint: 'h' });
  });

  it('isError:true stamps ok:false onto structuredContent that has no ok field', () => {
    const result = unwrapToolResult(
      tr({ structuredContent: { error: 'busy', busy: [] }, content: [], isError: true }),
    );
    expect(result).toEqual({ error: 'busy', busy: [], ok: false });
  });

  it('isError:true does NOT override an already-explicit ok:false', () => {
    const text = JSON.stringify({ ok: false, error: { code: 'x' } });
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text }] as never, isError: true }));
    expect(result).toEqual({ ok: false, error: { code: 'x' } });
  });

  it('isError:false (or absent) never touches a body missing ok — no false positives on ordinary results', () => {
    const text = JSON.stringify({ error: 'similar_exists', slug: 's' });
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }));
    expect(result).toEqual({ error: 'similar_exists', slug: 's' });
  });

  // WI-6458: a PROXIED upstream MCP server (gitnexus) appends a chat affordance after its
  // JSON — `\n\n---\n**Next:** READ gitnexus://repo/{name}/context …`. JSON.parse throws on
  // the trailer, so the script used to receive the whole raw STRING; its first natural line
  // of consumption then failed with "Unexpected non-whitespace character after JSON at
  // position 1040", which reads as a broken tool and sends the agent back to grep.
  it('recovers the JSON value when a proxied tool appends a markdown footer to it', () => {
    const value = [{ name: 'papercusp', nodes: 235033 }];
    const text =
      JSON.stringify(value) +
      '\n\n---\n**Next:** READ gitnexus://repo/{name}/context for any repo above to get its overview and check staleness.';
    expect(unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }))).toEqual(value);
  });

  it('still stamps ok:false on a footer-suffixed payload when isError is set', () => {
    const text = JSON.stringify({ error: 'not_indexed' }) + '\n\nRun `gitnexus analyze` first.';
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text }] as never, isError: true }));
    expect(result).toMatchObject({ ok: false, error: 'not_indexed' });
  });

  it('leaves genuinely non-JSON text alone — the footer recovery never fires on prose', () => {
    const text = 'No repos indexed yet. Run `gitnexus analyze` to build the graph.';
    expect(unwrapToolResult(tr({ content: [{ type: 'text', text }] as never }))).toBe(text);
  });

  it('isError:true on a non-object payload (raw text fallback) is left untouched', () => {
    const result = unwrapToolResult(tr({ content: [{ type: 'text', text: 'plain failure text' }] as never, isError: true }));
    expect(result).toBe('plain failure text');
  });
});
