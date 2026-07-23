import { describe, expect, test } from 'bun:test';
import { parseOpArgs } from '../src/cli.ts';
import { operationsByName } from '../src/core/operations.ts';

describe('parseOpArgs', () => {
  test('--no-<boolean> maps to false without consuming the next flag', () => {
    const params = parseOpArgs(operationsByName.query, [
      'freshEmbedSourceScope code source',
      '--limit',
      '8',
      '--no-expand',
      '--source-id',
      'gstack-code-repo-0e4763c9',
    ]);

    expect(params).toEqual({
      query: 'freshEmbedSourceScope code source',
      limit: 8,
      expand: false,
      source_id: 'gstack-code-repo-0e4763c9',
    });
  });

  test('list --offset 100 --limit 1 reaches the handler with numeric arguments', () => {
    const params = parseOpArgs(operationsByName.list_pages, [
      '--offset',
      '100',
      '--limit',
      '1',
    ]);

    expect(params).toEqual({ offset: 100, limit: 1 });
    expect(typeof params.offset).toBe('number');
  });

  test('ordinary number parameters preserve fractional numeric coercion', () => {
    const params = parseOpArgs(operationsByName.query, [
      'test query',
      '--limit',
      '0.5',
    ]);

    expect(params).toEqual({ query: 'test query', limit: 0.5 });
  });

  test('integer and number parameters handle missing and nonnumeric values consistently', () => {
    expect(parseOpArgs(operationsByName.list_pages, ['--offset'])).toEqual(
      parseOpArgs(operationsByName.list_pages, ['--limit']),
    );

    const integerParams = parseOpArgs(operationsByName.list_pages, ['--offset', 'nope']);
    const numberParams = parseOpArgs(operationsByName.list_pages, ['--limit', 'nope']);
    expect(Number.isNaN(integerParams.offset)).toBe(true);
    expect(Number.isNaN(numberParams.limit)).toBe(true);
  });
});

