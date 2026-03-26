/**
 * Unified API adapter using HTTP fetch.
 *
 * All renderer code should import `api` from this module.
 * Each method maps to an HTTP endpoint on the backend server.
 */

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
import type { ParsedMessage } from '@shared/types';
import type { AgentConfig, AppAPI, ClaudeMdFileInfo } from '@shared/types/api';
import type { AppConfig } from '@shared/types/notifications';
import type { WaterfallData } from '@shared/types/visualization';

// =============================================================================
// Helpers
// =============================================================================

interface ConfigResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    throw new Error(`API error: ${res.status} ${res.statusText}`);
  }
  return res.json() as Promise<T>;
}

async function apiFetchConfig<T>(path: string, options?: RequestInit): Promise<T> {
  const result = await apiFetch<ConfigResult<T>>(path, options);
  if (!result.success) {
    throw new Error(result.error ?? 'Config operation failed');
  }
  return result.data as T;
}

// Shared EventSource for file-change and todo-change events.
function createEventSource(callbacks: {
  fileChange?: (data: FileChangeEvent) => void;
  todoChange?: (data: FileChangeEvent) => void;
}): () => void {
  const source = new EventSource('/api/events');
  source.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'file-change' || data.projectId) {
        callbacks.fileChange?.(data);
      } else if (data.sessionId && !data.projectId) {
        callbacks.todoChange?.(data);
      }
    } catch {
      // ignore malformed SSE data
    }
  };
  return () => source.close();
}

// =============================================================================
// API Implementation
// =============================================================================

export const api: AppAPI = {
  // ---------------------------------------------------------------------------
  // App
  // ---------------------------------------------------------------------------

  async getAppVersion(): Promise<string> {
    const data = await apiFetch<{ version: string }>('/api/app/version');
    return data.version;
  },

  // ---------------------------------------------------------------------------
  // Projects & Sessions
  // ---------------------------------------------------------------------------

  async getProjects(): Promise<Project[]> {
    return apiFetch<Project[]>('/api/projects');
  },

  async getRepositoryGroups(): Promise<RepositoryGroup[]> {
    return apiFetch<RepositoryGroup[]>('/api/repository-groups');
  },

  async getWorktreeSessions(worktreeId: string): Promise<Session[]> {
    return apiFetch<Session[]>(`/api/worktrees/${encodeURIComponent(worktreeId)}/sessions`);
  },

  async getSessions(projectId: string): Promise<Session[]> {
    return apiFetch<Session[]>(`/api/projects/${encodeURIComponent(projectId)}/sessions`);
  },

  async getSessionsPaginated(
    projectId: string,
    cursor: string | null,
    limit?: number,
    options?: SessionsPaginationOptions
  ): Promise<PaginatedSessionsResult> {
    const params = new URLSearchParams();
    if (cursor) params.set('cursor', cursor);
    if (limit !== undefined) params.set('limit', String(limit));
    if (options?.metadataLevel) params.set('metadataLevel', options.metadataLevel);
    const qs = params.toString();
    return apiFetch<PaginatedSessionsResult>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions/paginated${qs ? `?${qs}` : ''}`
    );
  },

  async getSessionDetail(projectId: string, sessionId: string): Promise<SessionDetail | null> {
    return apiFetch<SessionDetail | null>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/detail`
    );
  },

  async getSessionMetrics(projectId: string, sessionId: string): Promise<SessionMetrics | null> {
    return apiFetch<SessionMetrics | null>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/metrics`
    );
  },

  async getWaterfallData(projectId: string, sessionId: string): Promise<WaterfallData | null> {
    return apiFetch<WaterfallData | null>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/waterfall`
    );
  },

  async getSubagentDetail(
    projectId: string,
    sessionId: string,
    subagentId: string
  ): Promise<SubagentDetail | null> {
    return apiFetch<SubagentDetail | null>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(subagentId)}`
    );
  },

  async getSessionGroups(projectId: string, sessionId: string): Promise<ConversationGroup[]> {
    return apiFetch<ConversationGroup[]>(
      `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/groups`
    );
  },

  async getSessionsByIds(
    projectId: string,
    sessionIds: string[],
    options?: SessionsByIdsOptions
  ): Promise<Session[]> {
    return apiFetch<Session[]>(`/api/projects/${encodeURIComponent(projectId)}/sessions/by-ids`, {
      method: 'POST',
      body: JSON.stringify({ sessionIds, ...options }),
    });
  },

  // ---------------------------------------------------------------------------
  // Validation
  // ---------------------------------------------------------------------------

  async validatePath(
    relativePath: string,
    projectPath: string
  ): Promise<{ exists: boolean; isDirectory?: boolean }> {
    return apiFetch<{ exists: boolean; isDirectory?: boolean }>('/api/validate/path', {
      method: 'POST',
      body: JSON.stringify({ relativePath, projectPath }),
    });
  },

  async validateMentions(
    mentions: { type: 'path'; value: string }[],
    projectPath: string
  ): Promise<Record<string, boolean>> {
    return apiFetch<Record<string, boolean>>('/api/validate/mentions', {
      method: 'POST',
      body: JSON.stringify({ mentions, projectPath }),
    });
  },

  // ---------------------------------------------------------------------------
  // CLAUDE.md & Agent Configs
  // ---------------------------------------------------------------------------

  async readClaudeMdFiles(projectRoot: string): Promise<Record<string, ClaudeMdFileInfo>> {
    return apiFetch<Record<string, ClaudeMdFileInfo>>(
      `/api/claude-md/files?path=${encodeURIComponent(projectRoot)}`
    );
  },

  async readDirectoryClaudeMd(dirPath: string): Promise<ClaudeMdFileInfo> {
    return apiFetch<ClaudeMdFileInfo>(
      `/api/claude-md/directory?path=${encodeURIComponent(dirPath)}`
    );
  },

  async readMentionedFile(
    absolutePath: string,
    projectRoot: string,
    maxTokens?: number
  ): Promise<ClaudeMdFileInfo | null> {
    const params = new URLSearchParams({ path: absolutePath, projectRoot });
    if (maxTokens !== undefined) params.set('maxTokens', String(maxTokens));
    return apiFetch<ClaudeMdFileInfo | null>(`/api/claude-md/mentioned-file?${params.toString()}`);
  },

  async readAgentConfigs(projectRoot: string): Promise<Record<string, AgentConfig>> {
    return apiFetch<Record<string, AgentConfig>>(
      `/api/agent-configs?path=${encodeURIComponent(projectRoot)}`
    );
  },

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  onFileChange(callback: (event: FileChangeEvent) => void): () => void {
    return createEventSource({ fileChange: callback });
  },

  onTodoChange(callback: (event: FileChangeEvent) => void): () => void {
    return createEventSource({ todoChange: callback });
  },

  onSessionRefresh(_callback: () => void): () => void {
    return () => {};
  },

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------

  config: {
    async get(): Promise<AppConfig> {
      return apiFetchConfig<AppConfig>('/api/config');
    },

    async update(section: string, data: object): Promise<AppConfig> {
      return apiFetchConfig<AppConfig>('/api/config', {
        method: 'POST',
        body: JSON.stringify({ section, data }),
      });
    },

    async getClaudeRootInfo(): Promise<{
      defaultPath: string;
      resolvedPath: string;
      customPath: string | null;
    }> {
      return { defaultPath: '', resolvedPath: '', customPath: null };
    },

    async pinSession(projectId: string, sessionId: string): Promise<void> {
      await apiFetch('/api/config/pin-session', {
        method: 'POST',
        body: JSON.stringify({ projectId, sessionId }),
      });
    },

    async unpinSession(projectId: string, sessionId: string): Promise<void> {
      await apiFetch('/api/config/unpin-session', {
        method: 'POST',
        body: JSON.stringify({ projectId, sessionId }),
      });
    },

    async hideSession(projectId: string, sessionId: string): Promise<void> {
      await apiFetch('/api/config/hide-session', {
        method: 'POST',
        body: JSON.stringify({ projectId, sessionId }),
      });
    },

    async unhideSession(projectId: string, sessionId: string): Promise<void> {
      await apiFetch('/api/config/unhide-session', {
        method: 'POST',
        body: JSON.stringify({ projectId, sessionId }),
      });
    },

    async hideSessions(projectId: string, sessionIds: string[]): Promise<void> {
      await apiFetch('/api/config/hide-sessions', {
        method: 'POST',
        body: JSON.stringify({ projectId, sessionIds }),
      });
    },

    async unhideSessions(projectId: string, sessionIds: string[]): Promise<void> {
      await apiFetch('/api/config/unhide-sessions', {
        method: 'POST',
        body: JSON.stringify({ projectId, sessionIds }),
      });
    },
  },
};

// =============================================================================
// Message content (lazy-load full tool results)
// =============================================================================

/**
 * Fetch the full content of a message by UUID.
 * Used for lazy-loading complete tool result content when the initial
 * SessionDetail response contains truncated data.
 */
export async function fetchMessageContent(
  projectId: string,
  sessionId: string,
  messageUuid: string
): Promise<ParsedMessage> {
  const result = await apiFetch<ParsedMessage>(
    `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/messages/${encodeURIComponent(messageUuid)}`
  );
  return result;
}
