/**
 * Hono backend server - Web-only version of claude-devtools.
 *
 * Replaces the Electron main process with an HTTP server that:
 * - Serves the renderer as static files (production) or proxies to vite (development)
 * - Exposes all session/project/config APIs via REST endpoints
 * - Streams file-change events via SSE
 *
 * Imports services directly from src/main/services/ without moving them.
 */

import { serve } from '@hono/node-server';
import { validateConfigUpdatePayload } from '@main/ipc/configValidation';
import {
  coercePageLimit,
  validateProjectId,
  validateSessionId,
  validateSubagentId,
} from '@main/ipc/guards';
import { ConfigManager, configManager } from '@main/services/infrastructure/ConfigManager';
import { DataCache } from '@main/services/infrastructure/DataCache';
import { LocalFileSystemProvider } from '@main/services/infrastructure/LocalFileSystemProvider';
import { ServiceContext } from '@main/services/infrastructure/ServiceContext';
import { readAgentConfigs } from '@main/services/parsing/AgentConfigReader';
import { readAllClaudeMdFiles, readDirectoryClaudeMd } from '@main/services/parsing/ClaudeMdReader';
import { getProjectsBasePath, getTodosBasePath } from '@main/utils/pathDecoder';
import { createLogger } from '@shared/utils/logger';
import * as fs from 'fs';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger as honoLogger } from 'hono/logger';
import { streamSSE } from 'hono/streaming';
import * as path from 'path';

import type {
  ConversationGroup,
  FileChangeEvent,
  PaginatedSessionsResult,
  Project,
  RepositoryGroup,
  Session,
  SessionDetail,
  SessionMetrics,
  SessionsByIdsOptions,
  SessionsPaginationOptions,
  SubagentDetail,
} from '@main/types';
import type { SemanticStep } from '@main/types/chunks';
import type { ClaudeMdFileInfo } from '@shared/types/api';
import type { WaterfallData } from '@shared/types/visualization';

const logger = createLogger('Server');

// =============================================================================
// Tool result content truncation
// =============================================================================

const TOOL_RESULT_TRUNCATE_LENGTH = 500;

/**
 * Truncate a string to maxLength, appending a truncation marker if needed.
 * Returns undefined if input is undefined.
 */
function truncateString(value: string | undefined, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (value.length <= maxLength) return value;
  return `[...truncated, ${value.length} chars]`;
}

/**
 * Recursively truncate known large fields in a ToolUseResultData object.
 * Operates on a deep copy to avoid mutating the cached data.
 */
function truncateToolUseResultDeep(
  obj: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!obj) return undefined;

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'content' && typeof value === 'string') {
      result[key] = truncateString(value, TOOL_RESULT_TRUNCATE_LENGTH);
    } else if (key === 'stdout' && typeof value === 'string') {
      result[key] = truncateString(value, TOOL_RESULT_TRUNCATE_LENGTH);
    } else if (key === 'stderr' && typeof value === 'string') {
      result[key] = truncateString(value, TOOL_RESULT_TRUNCATE_LENGTH);
    } else if (key === 'file' && typeof value === 'object' && value !== null) {
      const file = value as Record<string, unknown>;
      const truncatedFile: Record<string, unknown> = {};
      for (const [fk, fv] of Object.entries(file)) {
        if (fk === 'content' && typeof fv === 'string') {
          truncatedFile[fk] = truncateString(fv, TOOL_RESULT_TRUNCATE_LENGTH);
        } else {
          truncatedFile[fk] = fv;
        }
      }
      result[key] = truncatedFile;
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Truncate tool result content in SemanticSteps for API responses.
 * Mutates the step objects in-place (these are serialized copies, not cache).
 * Returns the list of steps that were truncated (with _contentTruncated flag).
 */
function truncateSessionDetailForResponse(detail: SessionDetail): SessionDetail {
  // Work with a mutable copy of the chunks to avoid touching the cached data.
  // At runtime chunks are EnhancedChunk[] but typed as Chunk[] — we only
  // modify the semanticSteps array on chunks that carry it.
  const mutatedChunks = detail.chunks.map((chunk) => {
    // Only EnhancedAIChunk has semanticSteps
    if (!('semanticSteps' in chunk)) return chunk;

    const steps = (chunk as unknown as { semanticSteps: SemanticStep[] }).semanticSteps;

    const truncatedSteps = steps.map((step) => {
      if (step.type !== 'tool_result') return step;

      const originalContent = step.content.toolResultContent;
      const originalUseResult = step.content.toolUseResult;

      // Check if truncation is needed
      const needsTruncation =
        (originalContent && originalContent.length > TOOL_RESULT_TRUNCATE_LENGTH) ||
        needsToolUseResultTruncation(originalUseResult);

      if (!needsTruncation) return step;

      return {
        ...step,
        content: {
          ...step.content,
          toolResultContent: truncateString(originalContent, TOOL_RESULT_TRUNCATE_LENGTH),
          toolUseResult: truncateToolUseResultDeep(originalUseResult),
        },
        _contentTruncated: true,
      } as SemanticStep & { _contentTruncated: true };
    });

    // Mutate the semanticSteps in-place on the original chunk object (the cache
    // entry is a plain object that will be serialized by c.json, so mutating is
    // fine as long as we only do it on a shallow clone of the chunks array).
    // To be safe, create a shallow clone of the chunk too.
    const clone = { ...chunk };
    (clone as unknown as { semanticSteps: SemanticStep[] }).semanticSteps = truncatedSteps;
    return clone;
  });

  return { ...detail, chunks: mutatedChunks };
}

/**
 * Check if a ToolUseResultData object has any large fields that need truncation.
 */
function needsToolUseResultTruncation(obj: Record<string, unknown> | undefined): boolean {
  if (!obj) return false;
  for (const [key, value] of Object.entries(obj)) {
    if ((key === 'content' || key === 'stdout' || key === 'stderr') && typeof value === 'string') {
      if (value.length > TOOL_RESULT_TRUNCATE_LENGTH) return true;
    }
    if (key === 'file' && typeof value === 'object' && value !== null) {
      const file = value as Record<string, unknown>;
      if (typeof file.content === 'string' && file.content.length > TOOL_RESULT_TRUNCATE_LENGTH) {
        return true;
      }
    }
  }
  return false;
}

// =============================================================================
// Validation helpers (replicated from ipc/validation.ts)
// =============================================================================

/**
 * Checks if a path is contained within a base directory.
 * Prevents path traversal attacks (e.g., ../../etc/passwd).
 */
function isPathContained(fullPath: string, basePath: string): boolean {
  const normalizedFull = path.normalize(fullPath);
  const normalizedBase = path.normalize(basePath);
  return normalizedFull === normalizedBase || normalizedFull.startsWith(normalizedBase + path.sep);
}

async function handleValidatePath(
  relativePath: string,
  projectPath: string
): Promise<{ exists: boolean; isDirectory?: boolean }> {
  try {
    const fullPath = path.join(projectPath, relativePath);

    if (!isPathContained(fullPath, projectPath)) {
      logger.warn('validate-path blocked path traversal attempt:', relativePath);
      return { exists: false };
    }

    if (!fs.existsSync(fullPath)) {
      return { exists: false };
    }

    const stats = fs.statSync(fullPath);
    return {
      exists: true,
      isDirectory: stats.isDirectory(),
    };
  } catch {
    return { exists: false };
  }
}

async function handleValidateMentions(
  mentions: { type: 'path'; value: string }[],
  projectPath: string
): Promise<Record<string, boolean>> {
  const results = new Map<string, boolean>();

  for (const mention of mentions) {
    const fullPath = path.join(projectPath, mention.value);

    if (!isPathContained(fullPath, projectPath)) {
      results.set(`@${mention.value}`, false);
      continue;
    }

    results.set(`@${mention.value}`, fs.existsSync(fullPath));
  }

  return Object.fromEntries(results);
}

// =============================================================================
// Server setup
// =============================================================================

const app = new Hono();

// Global middleware
app.use('*', cors());
app.use('*', honoLogger());

// Shared service context - initialized in start()
let context: ServiceContext;

// =============================================================================
// Projects routes
// =============================================================================

app.get('/api/projects', async (c) => {
  try {
    const projects = await context.projectScanner.scan();
    return c.json<Project[]>(projects);
  } catch (error) {
    logger.error('Error in GET /api/projects:', error);
    return c.json<Project[]>([], 500);
  }
});

app.get('/api/repository-groups', async (c) => {
  try {
    const groups = await context.projectScanner.scanWithWorktreeGrouping();
    return c.json<RepositoryGroup[]>(groups);
  } catch (error) {
    logger.error('Error in GET /api/repository-groups:', error);
    return c.json<RepositoryGroup[]>([], 500);
  }
});

app.get('/api/worktrees/:worktreeId/sessions', async (c) => {
  try {
    const worktreeId = c.req.param('worktreeId');
    const validated = validateProjectId(worktreeId);
    if (!validated.valid) {
      logger.error(`GET /api/worktrees/:worktreeId/sessions rejected: ${validated.error}`);
      return c.json<Session[]>([], 400);
    }

    const sessions = await context.projectScanner.listWorktreeSessions(validated.value!);
    return c.json<Session[]>(sessions);
  } catch (error) {
    logger.error('Error in GET /api/worktrees/:worktreeId/sessions:', error);
    return c.json<Session[]>([], 500);
  }
});

// =============================================================================
// Sessions routes
// =============================================================================

app.get('/api/projects/:projectId/sessions', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const validated = validateProjectId(projectId);
    if (!validated.valid) {
      logger.error(`GET /api/projects/:projectId/sessions rejected: ${validated.error}`);
      return c.json<Session[]>([], 400);
    }

    const sessions = await context.projectScanner.listSessions(validated.value!);
    return c.json<Session[]>(sessions);
  } catch (error) {
    logger.error('Error in GET /api/projects/:projectId/sessions:', error);
    return c.json<Session[]>([], 500);
  }
});

app.get('/api/projects/:projectId/sessions/paginated', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const validated = validateProjectId(projectId);
    if (!validated.valid) {
      logger.error(`GET /api/projects/:projectId/sessions/paginated rejected: ${validated.error}`);
      return c.json<PaginatedSessionsResult>(
        { sessions: [], nextCursor: null, hasMore: false, totalCount: 0 },
        400
      );
    }

    const cursorParam = c.req.query('cursor');
    const cursor = cursorParam || null;
    const limitParam = c.req.query('limit');
    const limit = limitParam ? parseInt(limitParam, 10) : undefined;
    const safeLimit = coercePageLimit(limit, 20);

    const options: SessionsPaginationOptions = {};
    const includeTotalCountParam = c.req.query('includeTotalCount');
    if (includeTotalCountParam !== undefined) {
      options.includeTotalCount = includeTotalCountParam === 'true';
    }
    const prefilterAllParam = c.req.query('prefilterAll');
    if (prefilterAllParam !== undefined) {
      options.prefilterAll = prefilterAllParam === 'true';
    }
    const metadataLevelParam = c.req.query('metadataLevel');
    if (metadataLevelParam === 'light' || metadataLevelParam === 'deep') {
      options.metadataLevel = metadataLevelParam;
    }

    const result = await context.projectScanner.listSessionsPaginated(
      validated.value!,
      cursor,
      safeLimit,
      options
    );
    return c.json<PaginatedSessionsResult>(result);
  } catch (error) {
    logger.error('Error in GET /api/projects/:projectId/sessions/paginated:', error);
    return c.json<PaginatedSessionsResult>(
      { sessions: [], nextCursor: null, hasMore: false, totalCount: 0 },
      500
    );
  }
});

app.post('/api/projects/:projectId/sessions/by-ids', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const validated = validateProjectId(projectId);
    if (!validated.valid) {
      logger.error(`POST /api/projects/:projectId/sessions/by-ids rejected: ${validated.error}`);
      return c.json<Session[]>([], 400);
    }

    const body = await c.req.json<{ sessionIds?: string[]; metadataLevel?: string }>();
    const { sessionIds, metadataLevel: metadataLevelParam } = body;

    if (!Array.isArray(sessionIds)) {
      logger.error(
        'POST /api/projects/:projectId/sessions/by-ids rejected: sessionIds must be an array'
      );
      return c.json<Session[]>([], 400);
    }

    // Cap at 50 IDs
    const capped = sessionIds.slice(0, 50);

    // Validate each session ID
    const validIds: string[] = [];
    for (const id of capped) {
      const validated = validateSessionId(id);
      if (validated.valid) {
        validIds.push(validated.value!);
      }
    }

    if (validIds.length === 0) {
      return c.json<Session[]>([]);
    }

    const options: SessionsByIdsOptions = {};
    if (metadataLevelParam === 'light' || metadataLevelParam === 'deep') {
      options.metadataLevel = metadataLevelParam;
    }

    const fsType = context.projectScanner.getFileSystemProvider().type;
    const effectiveMetadataLevel = options.metadataLevel ?? (fsType === 'ssh' ? 'light' : 'deep');

    const results = await Promise.all(
      validIds.map((id) =>
        context.projectScanner.getSessionWithOptions(validated.value!, id, {
          metadataLevel: effectiveMetadataLevel,
        })
      )
    );

    return c.json<Session[]>(results.filter((s): s is Session => s !== null));
  } catch (error) {
    logger.error('Error in POST /api/projects/:projectId/sessions/by-ids:', error);
    return c.json<Session[]>([], 500);
  }
});

app.get('/api/projects/:projectId/sessions/:sessionId/detail', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const sessionId = c.req.param('sessionId');

    const validatedProject = validateProjectId(projectId);
    const validatedSession = validateSessionId(sessionId);
    if (!validatedProject.valid || !validatedSession.valid) {
      logger.error(
        `GET /api/projects/:projectId/sessions/:sessionId/detail rejected: ${
          validatedProject.error ?? validatedSession.error ?? 'Invalid parameters'
        }`
      );
      return c.json<null>(null, 400);
    }

    const safeProjectId = validatedProject.value!;
    const safeSessionId = validatedSession.value!;
    const cacheKey = DataCache.buildKey(safeProjectId, safeSessionId);

    // Check cache first
    let sessionDetail = context.dataCache.get(cacheKey);
    if (sessionDetail) {
      return c.json<SessionDetail>(sessionDetail);
    }

    // Get session with options
    const fsType = context.projectScanner.getFileSystemProvider().type;
    const session = await context.projectScanner.getSessionWithOptions(
      safeProjectId,
      safeSessionId,
      {
        metadataLevel: fsType === 'ssh' ? 'light' : 'deep',
      }
    );
    if (!session) {
      logger.error(`Session not found: ${sessionId}`);
      return c.json<null>(null, 404);
    }

    // Parse session messages
    const parsedSession = await context.sessionParser.parseSession(safeProjectId, safeSessionId);

    // Resolve subagents
    const subagents = await context.subagentResolver.resolveSubagents(
      safeProjectId,
      safeSessionId,
      parsedSession.taskCalls,
      parsedSession.messages
    );
    session.hasSubagents = subagents.length > 0;

    // Build session detail with chunks
    sessionDetail = context.chunkBuilder.buildSessionDetail(
      session,
      parsedSession.messages,
      subagents
    );

    // Cache the result (full data, no truncation)
    context.dataCache.set(cacheKey, sessionDetail);

    // Return truncated version for API response
    const truncated = truncateSessionDetailForResponse(sessionDetail);
    return c.json<SessionDetail>(truncated);
  } catch (error) {
    logger.error(`Error in GET /api/projects/:projectId/sessions/:sessionId/detail:`, error);
    return c.json<null>(null, 500);
  }
});

app.get('/api/projects/:projectId/sessions/:sessionId/groups', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const sessionId = c.req.param('sessionId');

    const validatedProject = validateProjectId(projectId);
    const validatedSession = validateSessionId(sessionId);
    if (!validatedProject.valid || !validatedSession.valid) {
      logger.error(
        `GET /api/projects/:projectId/sessions/:sessionId/groups rejected: ${
          validatedProject.error ?? validatedSession.error ?? 'Invalid parameters'
        }`
      );
      return c.json<ConversationGroup[]>([], 400);
    }

    const safeProjectId = validatedProject.value!;
    const safeSessionId = validatedSession.value!;

    // Parse session messages
    const parsedSession = await context.sessionParser.parseSession(safeProjectId, safeSessionId);

    // Resolve subagents
    const subagents = await context.subagentResolver.resolveSubagents(
      safeProjectId,
      safeSessionId,
      parsedSession.taskCalls,
      parsedSession.messages
    );

    // Build conversation groups
    const groups = context.chunkBuilder.buildGroups(parsedSession.messages, subagents);

    return c.json<ConversationGroup[]>(groups);
  } catch (error) {
    logger.error('Error in GET /api/projects/:projectId/sessions/:sessionId/groups:', error);
    return c.json<ConversationGroup[]>([], 500);
  }
});

// =============================================================================
// Message content route (for lazy-loading full tool result content)
// =============================================================================

app.get('/api/projects/:projectId/sessions/:sessionId/messages/:messageUuid', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const sessionId = c.req.param('sessionId');
    const messageUuid = c.req.param('messageUuid');

    const validatedProject = validateProjectId(projectId);
    const validatedSession = validateSessionId(sessionId);
    if (!validatedProject.valid || !validatedSession.valid) {
      logger.error(
        `GET /api/projects/:projectId/sessions/:sessionId/messages/:messageUuid rejected: ${
          validatedProject.error ?? validatedSession.error ?? 'Invalid parameters'
        }`
      );
      return c.json<null>(null, 400);
    }

    // Validate messageUuid format (basic UUID check)
    if (!messageUuid || messageUuid.length < 10 || messageUuid.length > 100) {
      return c.json<null>(null, 400);
    }

    const safeProjectId = validatedProject.value!;
    const safeSessionId = validatedSession.value!;
    const cacheKey = DataCache.buildKey(safeProjectId, safeSessionId);

    // Check cache first - this has the full untruncated SessionDetail
    let sessionDetail = context.dataCache.get(cacheKey);

    if (!sessionDetail) {
      // Build detail from scratch
      const fsType = context.projectScanner.getFileSystemProvider().type;
      const session = await context.projectScanner.getSessionWithOptions(
        safeProjectId,
        safeSessionId,
        { metadataLevel: fsType === 'ssh' ? 'light' : 'deep' }
      );
      if (!session) {
        return c.json<null>(null, 404);
      }

      const parsedSession = await context.sessionParser.parseSession(safeProjectId, safeSessionId);
      const subagents = await context.subagentResolver.resolveSubagents(
        safeProjectId,
        safeSessionId,
        parsedSession.taskCalls,
        parsedSession.messages
      );
      session.hasSubagents = subagents.length > 0;

      sessionDetail = context.chunkBuilder.buildSessionDetail(
        session,
        parsedSession.messages,
        subagents
      );

      context.dataCache.set(cacheKey, sessionDetail);
    }

    // Find the message by UUID in the full (untruncated) session detail
    const message = sessionDetail.messages.find((m) => m.uuid === messageUuid);
    if (!message) {
      return c.json<null>(null, 404);
    }

    return c.json(message);
  } catch (error) {
    logger.error(
      'Error in GET /api/projects/:projectId/sessions/:sessionId/messages/:messageUuid:',
      error
    );
    return c.json<null>(null, 500);
  }
});

app.get('/api/projects/:projectId/sessions/:sessionId/metrics', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const sessionId = c.req.param('sessionId');

    const validatedProject = validateProjectId(projectId);
    const validatedSession = validateSessionId(sessionId);
    if (!validatedProject.valid || !validatedSession.valid) {
      return c.json<null>(null, 400);
    }

    const safeProjectId = validatedProject.value!;
    const safeSessionId = validatedSession.value!;

    // Try to get from cache first
    const cacheKey = DataCache.buildKey(safeProjectId, safeSessionId);
    const cached = context.dataCache.get(cacheKey);

    if (cached) {
      return c.json<SessionMetrics>(cached.metrics);
    }

    // Parse session to get metrics
    const parsedSession = await context.sessionParser.parseSession(safeProjectId, safeSessionId);
    return c.json<SessionMetrics>(parsedSession.metrics);
  } catch (error) {
    logger.error('Error in GET /api/projects/:projectId/sessions/:sessionId/metrics:', error);
    return c.json<null>(null, 500);
  }
});

app.get('/api/projects/:projectId/sessions/:sessionId/waterfall', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const sessionId = c.req.param('sessionId');

    const validatedProject = validateProjectId(projectId);
    const validatedSession = validateSessionId(sessionId);
    if (!validatedProject.valid || !validatedSession.valid) {
      logger.error(
        `GET /api/projects/:projectId/sessions/:sessionId/waterfall rejected: ${
          validatedProject.error ?? validatedSession.error ?? 'Invalid parameters'
        }`
      );
      return c.json<null>(null, 400);
    }

    const safeProjectId = validatedProject.value!;
    const safeSessionId = validatedSession.value!;
    const cacheKey = DataCache.buildKey(safeProjectId, safeSessionId);

    // Check cache first
    let detail = context.dataCache.get(cacheKey);

    if (!detail) {
      // Need to build detail - replicate handleGetSessionDetail logic
      const fsType = context.projectScanner.getFileSystemProvider().type;
      const session = await context.projectScanner.getSessionWithOptions(
        safeProjectId,
        safeSessionId,
        { metadataLevel: fsType === 'ssh' ? 'light' : 'deep' }
      );
      if (!session) {
        logger.error(`Session not found: ${sessionId}`);
        return c.json<null>(null, 404);
      }

      const parsedSession = await context.sessionParser.parseSession(safeProjectId, safeSessionId);
      const subagents = await context.subagentResolver.resolveSubagents(
        safeProjectId,
        safeSessionId,
        parsedSession.taskCalls,
        parsedSession.messages
      );
      session.hasSubagents = subagents.length > 0;

      detail = context.chunkBuilder.buildSessionDetail(session, parsedSession.messages, subagents);

      context.dataCache.set(cacheKey, detail);
    }

    const waterfallData = context.chunkBuilder.buildWaterfallData(detail.chunks, detail.processes);
    return c.json<WaterfallData>(waterfallData);
  } catch (error) {
    logger.error('Error in GET /api/projects/:projectId/sessions/:sessionId/waterfall:', error);
    return c.json<null>(null, 500);
  }
});

// =============================================================================
// Subagents routes
// =============================================================================

app.get('/api/projects/:projectId/sessions/:sessionId/subagents/:subagentId', async (c) => {
  try {
    const projectId = c.req.param('projectId');
    const sessionId = c.req.param('sessionId');
    const subagentId = c.req.param('subagentId');

    const validatedProject = validateProjectId(projectId);
    const validatedSession = validateSessionId(sessionId);
    const validatedSubagent = validateSubagentId(subagentId);
    if (!validatedProject.valid || !validatedSession.valid || !validatedSubagent.valid) {
      logger.error(
        `GET /api/projects/:projectId/sessions/:sessionId/subagents/:subagentId rejected: ${
          validatedProject.error ??
          validatedSession.error ??
          validatedSubagent.error ??
          'Invalid parameters'
        }`
      );
      return c.json<null>(null, 400);
    }

    const safeProjectId = validatedProject.value!;
    const safeSessionId = validatedSession.value!;
    const safeSubagentId = validatedSubagent.value!;

    const cacheKey = `subagent-${safeProjectId}-${safeSessionId}-${safeSubagentId}`;

    // Check cache first
    let subagentDetail = context.dataCache.getSubagent(cacheKey);
    if (subagentDetail) {
      return c.json<SubagentDetail>(subagentDetail);
    }

    // Build subagent detail
    const fsProvider = context.projectScanner.getFileSystemProvider();
    const projectsDir = context.projectScanner.getProjectsDir();

    const builtDetail = await context.chunkBuilder.buildSubagentDetail(
      safeProjectId,
      safeSessionId,
      safeSubagentId,
      context.sessionParser,
      context.subagentResolver,
      fsProvider,
      projectsDir
    );

    if (!builtDetail) {
      logger.error(`Subagent not found: ${safeSubagentId}`);
      return c.json<null>(null, 404);
    }

    subagentDetail = builtDetail;

    // Cache the result
    context.dataCache.setSubagent(cacheKey, subagentDetail);

    return c.json<SubagentDetail>(subagentDetail);
  } catch (error) {
    logger.error(
      'Error in GET /api/projects/:projectId/sessions/:sessionId/subagents/:subagentId:',
      error
    );
    return c.json<null>(null, 500);
  }
});

// =============================================================================
// Config routes
// =============================================================================

app.get('/api/config', (c) => {
  try {
    const config = configManager.getConfig();
    return c.json({ success: true, data: config });
  } catch (error) {
    logger.error('Error in GET /api/config:', error);
    return c.json({ success: false, error: 'Failed to get config' }, 500);
  }
});

app.post('/api/config', async (c) => {
  try {
    const body = await c.req.json<{ section: unknown; data: unknown }>();
    const validation = validateConfigUpdatePayload(body.section, body.data);

    if (!validation.valid) {
      return c.json({ success: false, error: validation.error }, 400);
    }

    const updatedConfig = configManager.updateConfig(validation.section, validation.data);
    return c.json({ success: true, data: updatedConfig });
  } catch (error) {
    logger.error('Error in POST /api/config:', error);
    return c.json({ success: false, error: 'Failed to update config' }, 500);
  }
});

app.post('/api/config/pin-session', async (c) => {
  try {
    const body = await c.req.json<{ projectId: string; sessionId: string }>();
    configManager.pinSession(body.projectId, body.sessionId);
    return c.json({ success: true });
  } catch (error) {
    logger.error('Error in POST /api/config/pin-session:', error);
    return c.json({ success: false, error: 'Failed to pin session' }, 500);
  }
});

app.post('/api/config/unpin-session', async (c) => {
  try {
    const body = await c.req.json<{ projectId: string; sessionId: string }>();
    configManager.unpinSession(body.projectId, body.sessionId);
    return c.json({ success: true });
  } catch (error) {
    logger.error('Error in POST /api/config/unpin-session:', error);
    return c.json({ success: false, error: 'Failed to unpin session' }, 500);
  }
});

app.post('/api/config/hide-session', async (c) => {
  try {
    const body = await c.req.json<{ projectId: string; sessionId: string }>();
    configManager.hideSession(body.projectId, body.sessionId);
    return c.json({ success: true });
  } catch (error) {
    logger.error('Error in POST /api/config/hide-session:', error);
    return c.json({ success: false, error: 'Failed to hide session' }, 500);
  }
});

app.post('/api/config/unhide-session', async (c) => {
  try {
    const body = await c.req.json<{ projectId: string; sessionId: string }>();
    configManager.unhideSession(body.projectId, body.sessionId);
    return c.json({ success: true });
  } catch (error) {
    logger.error('Error in POST /api/config/unhide-session:', error);
    return c.json({ success: false, error: 'Failed to unhide session' }, 500);
  }
});

app.post('/api/config/hide-sessions', async (c) => {
  try {
    const body = await c.req.json<{ projectId: string; sessionIds: string[] }>();
    configManager.hideSessions(body.projectId, body.sessionIds);
    return c.json({ success: true });
  } catch (error) {
    logger.error('Error in POST /api/config/hide-sessions:', error);
    return c.json({ success: false, error: 'Failed to hide sessions' }, 500);
  }
});

app.post('/api/config/unhide-sessions', async (c) => {
  try {
    const body = await c.req.json<{ projectId: string; sessionIds: string[] }>();
    configManager.unhideSessions(body.projectId, body.sessionIds);
    return c.json({ success: true });
  } catch (error) {
    logger.error('Error in POST /api/config/unhide-sessions:', error);
    return c.json({ success: false, error: 'Failed to unhide sessions' }, 500);
  }
});

// =============================================================================
// CLAUDE.md routes
// =============================================================================

app.get('/api/claude-md/files', async (c) => {
  try {
    const projectRoot = c.req.query('path');
    if (!projectRoot) {
      return c.json<Record<string, never>>({}, 400);
    }

    const result = await readAllClaudeMdFiles(projectRoot);
    // Convert Map to plain object for JSON serialization
    const filesObj: Record<
      string,
      { path: string; exists: boolean; charCount: number; estimatedTokens: number }
    > = {};
    for (const [key, value] of result.files) {
      filesObj[key] = value;
    }
    return c.json(filesObj);
  } catch (error) {
    logger.error('Error in GET /api/claude-md/files:', error);
    return c.json<Record<string, never>>({}, 500);
  }
});

app.get('/api/claude-md/directory', async (c) => {
  const dirPath = c.req.query('path');
  try {
    if (!dirPath) {
      return c.json({ path: '', exists: false, charCount: 0, estimatedTokens: 0 }, 400);
    }

    const result = await readDirectoryClaudeMd(dirPath);
    return c.json(result);
  } catch (error) {
    logger.error('Error in GET /api/claude-md/directory:', error);
    return c.json({ path: dirPath ?? '', exists: false, charCount: 0, estimatedTokens: 0 }, 500);
  }
});

app.get('/api/claude-md/mentioned-file', async (c) => {
  try {
    const absolutePath = c.req.query('path');
    const projectRoot = c.req.query('projectRoot');
    const maxTokensStr = c.req.query('maxTokens');
    const maxTokens = maxTokensStr ? parseInt(maxTokensStr, 10) : 25000;

    if (!absolutePath || !projectRoot) {
      return c.json<ClaudeMdFileInfo | null>(null, 400);
    }

    // Path traversal protection
    const resolved = path.resolve(absolutePath);
    if (!resolved.startsWith(projectRoot) && !absolutePath.startsWith('/')) {
      return c.json<ClaudeMdFileInfo | null>(null, 400);
    }

    const { access, stat, readFile } = fs.promises;
    try {
      await access(absolutePath);
    } catch {
      return c.json<ClaudeMdFileInfo | null>(null);
    }

    const fileStat = await stat(absolutePath);
    if (!fileStat.isFile()) {
      return c.json<ClaudeMdFileInfo | null>(null);
    }

    const content = await readFile(absolutePath, 'utf8');
    const charCount = content.length;
    const estimatedTokens = Math.ceil(charCount / 4);

    return c.json<ClaudeMdFileInfo>({
      path: absolutePath,
      exists: true,
      charCount,
      estimatedTokens,
    });
  } catch (error) {
    logger.error('Error in GET /api/claude-md/mentioned-file:', error);
    return c.json<ClaudeMdFileInfo | null>(null, 500);
  }
});

app.get('/api/agent-configs', async (c) => {
  try {
    const projectRoot = c.req.query('path');
    if (!projectRoot) {
      return c.json<Record<string, never>>({}, 400);
    }

    const result = await readAgentConfigs(projectRoot);
    return c.json(result);
  } catch (error) {
    logger.error('Error in GET /api/agent-configs:', error);
    return c.json<Record<string, never>>({}, 500);
  }
});

// =============================================================================
// Validation routes
// =============================================================================

app.post('/api/validate/path', async (c) => {
  try {
    const body = await c.req.json<{ relativePath: string; projectPath: string }>();
    const result = await handleValidatePath(body.relativePath, body.projectPath);
    return c.json(result);
  } catch (error) {
    logger.error('Error in POST /api/validate/path:', error);
    return c.json({ exists: false }, 500);
  }
});

app.post('/api/validate/mentions', async (c) => {
  try {
    const body = await c.req.json<{
      mentions: { type: 'path'; value: string }[];
      projectPath: string;
    }>();
    const result = await handleValidateMentions(body.mentions, body.projectPath);
    return c.json(result);
  } catch (error) {
    logger.error('Error in POST /api/validate/mentions:', error);
    return c.json<Record<string, boolean>>({}, 500);
  }
});

// =============================================================================
// Events (SSE)
// =============================================================================

app.get('/api/events', (c) => {
  return streamSSE(c, async (stream) => {
    const handler = (event: FileChangeEvent) => {
      stream.writeSSE({ data: JSON.stringify(event) }).catch(() => {
        // Client may have disconnected
      });
    };

    context.fileWatcher.on('file-change', handler);
    context.fileWatcher.on('todo-change', handler);

    stream.onAbort(() => {
      context.fileWatcher.off('file-change', handler);
      context.fileWatcher.off('todo-change', handler);
    });

    // Keep alive with periodic ping

    while (true) {
      await stream.sleep(30000);
      await stream.writeSSE({ event: 'ping', data: '' });
    }
  });
});

// =============================================================================
// Static file serving (production)
// =============================================================================

const isProduction = process.env.NODE_ENV === 'production';

if (!isProduction) {
  logger.info('Development mode: vite dev server handles static files');
} else {
  logger.info('Production mode: serving static files from out/renderer/');
  const STATIC_DIR = path.resolve('./out/renderer');
  const indexPath = path.join(STATIC_DIR, 'index.html');

  const MIME_TYPES: Record<string, string> = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.json': 'application/json',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
  };

  function getMimeType(filePath: string): string {
    const ext = path.extname(filePath);
    return MIME_TYPES[ext] ?? 'application/octet-stream';
  }

  // Serve static files, fallback to index.html for SPA routing
  app.get('*', async (c) => {
    const filePath = path.join(STATIC_DIR, c.req.path);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return new Response(fs.readFileSync(filePath), {
        headers: { 'Content-Type': getMimeType(filePath) },
      });
    }
    if (fs.existsSync(indexPath)) {
      return c.html(fs.readFileSync(indexPath, 'utf8'));
    }
    return c.text('Not found', 404);
  });
}

// =============================================================================
// Server startup
// =============================================================================

async function start(): Promise<void> {
  logger.info('Starting claude-devtools server...');

  // Initialize ConfigManager singleton
  await ConfigManager.initializeInstance();
  logger.info('ConfigManager initialized');

  // Read CLAUDE_ROOT_PATH from env or use default
  const claudeRootPath = process.env.CLAUDE_ROOT_PATH;
  if (claudeRootPath) {
    logger.info(`Using CLAUDE_ROOT_PATH from environment: ${claudeRootPath}`);
  } else {
    logger.info(`Using default Claude root path: ${getProjectsBasePath()}`);
  }

  // Create service context with local filesystem provider
  const fsProvider = new LocalFileSystemProvider();
  const projectsDir = getProjectsBasePath();
  const todosDir = getTodosBasePath();

  context = new ServiceContext({
    id: 'local',
    type: 'local',
    fsProvider,
    projectsDir,
    todosDir,
  });

  // Start file watching and cache cleanup
  context.start();
  logger.info('ServiceContext started (file watching active)');

  // Listen on configured port and hostname
  const port = parseInt(process.env.PORT || '3000', 10);
  const hostname = process.env.HOST || '0.0.0.0';

  logger.info(`Server listening on http://${hostname}:${port}`);
  logger.info(`API available at http://${hostname}:${port}/api/`);
  logger.info(`SSE events at http://${hostname}:${port}/api/events`);

  serve({ fetch: app.fetch, port, hostname });
}

start().catch((error) => {
  logger.error('Failed to start server:', error);
  process.exit(1);
});
