/**
 * Stub search highlight utilities.
 * Search was removed during simplification. These stubs prevent import errors.
 */

import type { ReactNode } from 'react';

export type SearchContext = null;

export const EMPTY_SEARCH_MATCHES: never[] = [];

export function createSearchContext(
  _query?: string,
  _itemId?: string,
  _matches?: unknown[],
  _currentSearchIndex?: number
): SearchContext {
  return null;
}

export function highlightSearchInChildren(children: ReactNode, _ctx: SearchContext): ReactNode {
  return children;
}
