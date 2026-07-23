import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  operations,
  type OperationContext,
} from '../src/core/operations.ts';
import { dispatchToolCall, validateParams } from '../src/mcp/dispatch.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;

const getPage = operations.find((op) => op.name === 'get_page')!;
const listPages = operations.find((op) => op.name === 'list_pages')!;

function context(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: {} as OperationContext['config'],
    logger: console,
    dryRun: false,
    remote: true,
    sourceId: 'hot-memory',
    ...overrides,
  };
}

function remoteContext(allowedSources: string[]): OperationContext {
  return context({
    auth: {
      token: 'test-token',
      clientId: 'test-client',
      scopes: ['read'],
      allowedSources,
    },
  });
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
}, 60_000);

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path)
     VALUES ('hot-memory', 'hot-memory', '/tmp/hot-memory'),
            ('canonical-brain', 'canonical-brain', '/tmp/canonical-brain'),
            ('pagination', 'pagination', '/tmp/pagination'),
            ('outside-grant', 'outside-grant', '/tmp/outside-grant')
     ON CONFLICT (id) DO NOTHING`,
  );

  // Insert canonical first so the old federated LIMIT 1 path deterministically
  // returns the wrong body when a per-call source_id is ignored.
  await engine.putPage('memory/shared', {
    type: 'note',
    title: 'Canonical body',
    compiled_truth: 'canonical-only body',
    timeline: '',
    frontmatter: {},
  }, { sourceId: 'canonical-brain' });
  await engine.putPage('memory/shared', {
    type: 'note',
    title: 'Hot body',
    compiled_truth: 'hot-only body',
    timeline: '',
    frontmatter: {},
  }, { sourceId: 'hot-memory' });
  await engine.putPage('people/canonical-alice', {
    type: 'person',
    title: 'Canonical Alice',
    compiled_truth: 'canonical fuzzy body',
    timeline: '',
    frontmatter: {},
  }, { sourceId: 'canonical-brain' });
});

describe('get_page per-call source isolation', () => {
  test('declares source_id with the shared grant-aware schema contract', () => {
    const query = operations.find((op) => op.name === 'query')!;
    expect(getPage.params.source_id).toEqual(query.params.source_id);

    const schema = buildToolDefs([getPage])[0]!.inputSchema.properties;
    expect(schema).toHaveProperty('source_id');
  });

  test('remote federated caller can narrow an exact same-slug collision to one granted source', async () => {
    const page = await getPage.handler(
      remoteContext(['hot-memory', 'canonical-brain']),
      { slug: 'memory/shared', source_id: 'hot-memory' },
    ) as { source_id: string; title: string; compiled_truth: string };

    expect(page.source_id).toBe('hot-memory');
    expect(page.title).toBe('Hot body');
    expect(page.compiled_truth).toBe('hot-only body');
  });

  test('remote federated caller cannot request an out-of-grant source', async () => {
    const request = getPage.handler(
      remoteContext(['hot-memory', 'canonical-brain']),
      { slug: 'memory/shared', source_id: 'outside-grant' },
    );

    await expect(request).rejects.toMatchObject({ code: 'permission_denied' });
  });

  test('fuzzy resolution cannot escape the explicitly requested source', async () => {
    const request = getPage.handler(
      remoteContext(['hot-memory', 'canonical-brain']),
      { slug: 'people/canonical-alic', fuzzy: true, source_id: 'hot-memory' },
    );

    await expect(request).rejects.toMatchObject({ code: 'page_not_found' });
  });

  test('trusted local callers preserve omitted scalar scope and may explicitly select another source', async () => {
    const local = context({ remote: false, auth: undefined });
    const omitted = await getPage.handler(local, { slug: 'memory/shared' }) as { source_id: string };
    const explicit = await getPage.handler(local, {
      slug: 'memory/shared',
      source_id: 'canonical-brain',
    }) as { source_id: string };

    expect(omitted.source_id).toBe('hot-memory');
    expect(explicit.source_id).toBe('canonical-brain');
  });
});

describe('list_pages overflow probing', () => {
  test('declares a nonnegative integer offset consistently in operation and MCP schemas', () => {
    expect(listPages.params.offset).toMatchObject({ type: 'integer', minimum: 0 });
    const schema = buildToolDefs([listPages])[0]!.inputSchema.properties as Record<string, unknown>;
    expect(schema.offset).toMatchObject({ type: 'integer', minimum: 0 });
  });

  test('leaves ordinary numeric parameter schemas and dispatch validation unchanged', () => {
    const query = operations.find((op) => op.name === 'query')!;
    const schema = buildToolDefs([query])[0]!.inputSchema.properties as Record<string, unknown>;

    expect(query.params.limit).toMatchObject({ type: 'number' });
    expect(schema.limit).toMatchObject({ type: 'number' });
    expect(validateParams(query, { query: 'test', limit: 0.5 })).toBeNull();
  });

  test('direct handler accepts zero and a valid positive integer offset', async () => {
    const ctx = remoteContext(['hot-memory']);
    const fromZero = await listPages.handler(ctx, { sort: 'slug', offset: 0 }) as Array<{ slug: string }>;
    const fromOne = await listPages.handler(ctx, { sort: 'slug', offset: 1 }) as Array<{ slug: string }>;

    expect(fromZero.map((row) => row.slug)).toEqual(['memory/shared']);
    expect(fromOne).toEqual([]);
  });

  test.each([
    ['string', '1'],
    ['negative', -1],
    ['fraction', 0.5],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['above MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 1],
  ])('direct handler rejects %s offset as invalid_params before the engine', async (_label, offset) => {
    const engineMustNotRun = new Proxy({} as PGLiteEngine, {
      get() {
        throw new Error('engine must not be reached');
      },
    });
    const request = listPages.handler(context({ engine: engineMustNotRun }), { offset });

    await expect(request).rejects.toMatchObject({ code: 'invalid_params' });
  });

  test.each([0, 1])('dispatch accepts safe integer offset %p', async (offset) => {
    const result = await dispatchToolCall(engine, 'list_pages', { sort: 'slug', offset }, {
      remote: true,
      sourceId: 'hot-memory',
      auth: remoteContext(['hot-memory']).auth,
    });

    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text)).toBeArray();
  });

  test.each([
    ['string', '1'],
    ['negative', -1],
    ['fraction', 0.5],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['above MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 1],
  ])('dispatch rejects %s offset as invalid_params before the engine', async (_label, offset) => {
    const engineMustNotRun = new Proxy({} as PGLiteEngine, {
      get() {
        throw new Error('engine must not be reached');
      },
    });
    const result = await dispatchToolCall(engineMustNotRun, 'list_pages', { offset }, {
      remote: true,
      sourceId: 'hot-memory',
      auth: remoteContext(['hot-memory']).auth,
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ error: 'invalid_params' });
  });

  test('offset supports a deterministic 100+1 overflow probe while limit remains clamped', async () => {
    for (let i = 0; i < 101; i++) {
      const suffix = String(i).padStart(3, '0');
      await engine.putPage(`overflow/page-${suffix}`, {
        type: 'note',
        title: `Overflow ${suffix}`,
        compiled_truth: `body-${suffix}`,
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'pagination' });
    }

    const ctx = remoteContext(['pagination', 'canonical-brain']);
    const first = await listPages.handler(ctx, {
      source_id: 'pagination',
      sort: 'slug',
      limit: 10_000,
      offset: 0,
    }) as Array<Record<string, unknown>>;
    const overflow = await listPages.handler(ctx, {
      source_id: 'pagination',
      sort: 'slug',
      limit: 1,
      offset: 100,
    }) as Array<Record<string, unknown>>;

    expect(first).toHaveLength(100);
    expect(overflow).toHaveLength(1);
    expect(overflow[0]!.slug).toBe('overflow/page-100');
    expect(Object.keys(overflow[0]!).sort()).toEqual(['slug', 'title', 'type', 'updated_at']);
    expect(overflow[0]).not.toHaveProperty('compiled_truth');
    expect(overflow[0]).not.toHaveProperty('timeline');
    expect(overflow[0]).not.toHaveProperty('frontmatter');
  });

  test('remote __all__ pagination remains bounded to the caller grant', async () => {
    await engine.putPage('outside/secret', {
      type: 'note',
      title: 'Outside secret',
      compiled_truth: 'must not enumerate',
      timeline: '',
      frontmatter: {},
    }, { sourceId: 'outside-grant' });

    const rows = await listPages.handler(remoteContext(['hot-memory', 'canonical-brain']), {
      source_id: '__all__',
      sort: 'slug',
      limit: 100,
      offset: 0,
    }) as Array<{ slug: string }>;

    expect(rows.map((row) => row.slug)).not.toContain('outside/secret');
  });

  test('trusted local callers preserve omitted scalar, explicit, and __all__ source behavior with offset', async () => {
    const local = context({ remote: false, auth: undefined });
    const omitted = await listPages.handler(local, { sort: 'slug', limit: 100, offset: 0 }) as Array<{ source_id?: string; title: string }>;
    const explicit = await listPages.handler(local, { source_id: 'canonical-brain', sort: 'slug', limit: 100, offset: 0 }) as Array<{ title: string }>;
    const all = await listPages.handler(local, { source_id: '__all__', sort: 'slug', limit: 100, offset: 0 }) as Array<{ title: string }>;

    expect(omitted.map((row) => row.title)).toContain('Hot body');
    expect(omitted.map((row) => row.title)).not.toContain('Canonical body');
    expect(explicit.map((row) => row.title)).toContain('Canonical body');
    expect(all.map((row) => row.title)).toEqual(expect.arrayContaining(['Hot body', 'Canonical body']));
  });
});
