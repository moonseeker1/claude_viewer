/**
 * LinkedToolItem
 *
 * Main component for rendering linked tool calls in the chat view.
 * Uses specialized viewers for different tool types and shared utilities
 * for summary generation and token calculation.
 * Supports lazy-loading of truncated tool result content.
 */

import React, { useEffect, useRef, useState } from 'react';

import { fetchMessageContent } from '@renderer/api';
import { CARD_ICON_MUTED } from '@renderer/constants/cssVariables';
import { getTeamColorSet } from '@renderer/constants/teamColors';
import { useStore } from '@renderer/store';
import {
  getToolContextTokens,
  getToolStatus,
  getToolSummary,
  hasEditContent,
  hasReadContent,
  hasSkillInstructions,
  hasWriteContent,
} from '@renderer/utils/toolRendering';
import {
  getToolHighlightProps,
  getTriggerColorDef,
  isPresetColorKey,
  TOOL_HIGHLIGHT_CLASSES,
  type TriggerColor,
} from '@shared/constants/triggerColors';
import { Loader2, Wrench } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';

import { BaseItem, StatusDot } from './BaseItem';
import { formatDuration } from './baseItemHelpers';
import {
  DefaultToolViewer,
  EditToolViewer,
  ReadToolViewer,
  SkillToolViewer,
  ToolErrorDisplay,
  WriteToolViewer,
} from './linkedTool';

import type { LinkedToolItem as LinkedToolItemType } from '@renderer/types/groups';

interface LinkedToolItemProps {
  linkedTool: LinkedToolItemType;
  onClick: () => void;
  isExpanded: boolean;
  /** Whether this item should be highlighted for error deep linking */
  isHighlighted?: boolean;
  /** Custom highlight color from trigger */
  highlightColor?: TriggerColor;
  /** Notification dot color for this tool item */
  notificationDotColor?: TriggerColor;
  /** Optional ref registration callback for external scroll control */
  registerRef?: (el: HTMLDivElement | null) => void;
}

export const LinkedToolItem: React.FC<LinkedToolItemProps> = React.memo(function LinkedToolItem({
  linkedTool,
  onClick,
  isExpanded,
  isHighlighted,
  highlightColor,
  notificationDotColor,
  registerRef,
}) {
  const status = getToolStatus(linkedTool);
  const summary = getToolSummary(linkedTool.name, linkedTool.input);
  const elementRef = useRef<HTMLDivElement>(null);

  // Lazy loading state for truncated content
  const [fullContentLoaded, setFullContentLoaded] = useState(false);
  const [isLoadingContent, setIsLoadingContent] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const loadInitiatedRef = useRef(false);
  const fullContentRef = useRef<string | unknown[] | undefined>();
  const fullToolUseResultRef = useRef<Record<string, unknown> | undefined>();

  // Get project/session IDs from store
  const { projectId, sessionId } = useStore(
    useShallow((s) => ({
      projectId: s.selectedProjectId,
      sessionId: s.selectedSessionId,
    }))
  );

  // Lazy-load full content when expanded and content is truncated
  // Use a ref to avoid re-triggering when isLoadingContent changes the derived boolean
  const shouldLoad = isExpanded && linkedTool.result?._contentTruncated && !fullContentLoaded;

  useEffect(() => {
    if (!shouldLoad || !projectId || !sessionId || !linkedTool.resultMessageUuid) return;
    if (loadInitiatedRef.current) return;
    loadInitiatedRef.current = true;

    let cancelled = false;
    setIsLoadingContent(true);
    setLoadError(null);

    void fetchMessageContent(projectId, sessionId, linkedTool.resultMessageUuid)
      .then((msg) => {
        if (cancelled) return;

        // Find the matching tool result in the message
        const toolResult = msg.toolResults?.find((tr) => tr.toolUseId === linkedTool.id);
        if (toolResult) {
          // Extract content in the same format as SemanticStepExtractor
          const content =
            typeof toolResult.content === 'string'
              ? toolResult.content
              : JSON.stringify(toolResult.content);
          fullContentRef.current = content;
          fullToolUseResultRef.current = msg.toolUseResult as Record<string, unknown> | undefined;
          setFullContentLoaded(true);
        } else {
          setLoadError('Tool result not found in message');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load content');
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingContent(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [shouldLoad, projectId, sessionId, linkedTool.resultMessageUuid, linkedTool.id]);

  // Build the effective linkedTool with full content if loaded
  const effectiveLinkedTool: LinkedToolItemType = React.useMemo(() => {
    if (!fullContentLoaded || fullContentRef.current === undefined) return linkedTool;

    return {
      ...linkedTool,
      result: linkedTool.result
        ? {
            ...linkedTool.result,
            content: fullContentRef.current,
            toolUseResult: fullToolUseResultRef.current ?? linkedTool.result.toolUseResult,
            _contentTruncated: false,
          }
        : undefined,
    };
  }, [linkedTool, fullContentLoaded]);

  // Loading indicator callback to suppress viewer rendering
  const showLoading = isLoadingContent;
  const showError = loadError !== null;

  // Combined ref callback - handles both internal ref and external registration
  const handleRef = (el: HTMLDivElement | null): void => {
    // Update internal ref
    (elementRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
    // Call external registration if provided
    registerRef?.(el);
  };

  // Render teammate_spawned results as a minimal inline row
  const isTeammateSpawned = linkedTool.result?.toolUseResult?.status === 'teammate_spawned';
  if (isTeammateSpawned) {
    const teamResult = linkedTool.result!.toolUseResult!;
    const name = (teamResult.name as string) || 'teammate';
    const color = (teamResult.color as string) || '';
    const colors = getTeamColorSet(color);
    return (
      <div ref={handleRef} className="flex items-center gap-2 px-3 py-1.5">
        <span className="size-2.5 rounded-full" style={{ backgroundColor: colors.border }} />
        <span
          className="rounded px-1.5 py-0.5 text-[10px] font-medium"
          style={{ backgroundColor: colors.badge, color: colors.text }}
        >
          {name}
        </span>
        <span className="text-xs" style={{ color: CARD_ICON_MUTED }}>
          Teammate spawned
        </span>
      </div>
    );
  }

  // Render SendMessage shutdown_request as a minimal inline row
  const isShutdownRequest =
    linkedTool.name === 'SendMessage' && linkedTool.input?.type === 'shutdown_request';
  if (isShutdownRequest) {
    const target = (linkedTool.input?.recipient as string) || 'teammate';
    return (
      <div ref={handleRef} className="flex items-center gap-2 px-3 py-1.5">
        <span className="size-2 rounded-full bg-zinc-500" />
        <span className="text-xs" style={{ color: CARD_ICON_MUTED }}>
          Shutdown requested &rarr;{' '}
          <span className="font-medium text-text-secondary">{target}</span>
        </span>
      </div>
    );
  }

  // Note: We no longer scroll locally - the navigation coordinator handles this
  // via the registered ref. This prevents double-scroll issues.

  // Highlight animation for error deep linking (supports custom hex)
  const effectiveColor = highlightColor ?? 'red';
  let highlightClasses = '';
  let highlightStyle: React.CSSProperties | undefined;
  if (isHighlighted) {
    if (isPresetColorKey(effectiveColor)) {
      highlightClasses = TOOL_HIGHLIGHT_CLASSES[effectiveColor];
    } else {
      const hp = getToolHighlightProps(effectiveColor);
      highlightClasses = hp.className;
      highlightStyle = hp.style;
    }
  }

  // Determine which specialized viewer to use (use effectiveLinkedTool for content checks)
  const useReadViewer =
    effectiveLinkedTool.name === 'Read' &&
    hasReadContent(effectiveLinkedTool) &&
    !effectiveLinkedTool.result?.isError;
  const useEditViewer = effectiveLinkedTool.name === 'Edit' && hasEditContent(effectiveLinkedTool);
  const useWriteViewer =
    effectiveLinkedTool.name === 'Write' &&
    hasWriteContent(effectiveLinkedTool) &&
    !effectiveLinkedTool.result?.isError;
  const useSkillViewer =
    effectiveLinkedTool.name === 'Skill' && hasSkillInstructions(effectiveLinkedTool);
  const useDefaultViewer = !useReadViewer && !useEditViewer && !useWriteViewer && !useSkillViewer;

  // Check if we should show error display for Read/Write tools
  const showReadError = effectiveLinkedTool.name === 'Read' && effectiveLinkedTool.result?.isError;
  const showWriteError =
    effectiveLinkedTool.name === 'Write' && effectiveLinkedTool.result?.isError;

  return (
    <div ref={handleRef}>
      <BaseItem
        icon={
          <Wrench
            className="size-4"
            style={{ color: isHighlighted ? getTriggerColorDef(highlightColor).hex : undefined }}
          />
        }
        label={effectiveLinkedTool.name}
        summary={summary}
        tokenCount={getToolContextTokens(effectiveLinkedTool)}
        status={status}
        durationMs={effectiveLinkedTool.durationMs}
        onClick={onClick}
        isExpanded={isExpanded}
        highlightClasses={highlightClasses}
        highlightStyle={highlightStyle}
        notificationDotColor={notificationDotColor}
      >
        {/* Loading state for lazy-loaded content */}
        {showLoading && (
          <div
            className="flex items-center gap-2 py-3 text-xs"
            style={{ color: 'var(--tool-item-muted)' }}
          >
            <Loader2 className="size-3.5 animate-spin" />
            Loading full content...
          </div>
        )}

        {/* Error state for lazy load failure */}
        {showError && !showLoading && (
          <div className="py-2 text-xs" style={{ color: 'var(--error-highlight-text, #ef4444)' }}>
            Failed to load full content: {loadError}
          </div>
        )}

        {/* Viewers (hidden while loading) */}
        {!showLoading && !showError && (
          <>
            {/* Read tool with CodeBlockViewer */}
            {useReadViewer && <ReadToolViewer linkedTool={effectiveLinkedTool} />}

            {/* Edit tool with DiffViewer */}
            {useEditViewer && <EditToolViewer linkedTool={effectiveLinkedTool} status={status} />}

            {/* Write tool */}
            {useWriteViewer && <WriteToolViewer linkedTool={effectiveLinkedTool} />}

            {/* Skill tool with instructions */}
            {useSkillViewer && <SkillToolViewer linkedTool={effectiveLinkedTool} />}

            {/* Default rendering for other tools */}
            {useDefaultViewer && (
              <DefaultToolViewer linkedTool={effectiveLinkedTool} status={status} />
            )}

            {/* Error output for Read tool */}
            {showReadError && <ToolErrorDisplay linkedTool={effectiveLinkedTool} />}

            {/* Error output for Write tool */}
            {showWriteError && <ToolErrorDisplay linkedTool={effectiveLinkedTool} />}
          </>
        )}

        {/* Orphaned indicator */}
        {effectiveLinkedTool.isOrphaned && (
          <div
            className="flex items-center gap-2 text-xs italic"
            style={{ color: 'var(--tool-item-muted)' }}
          >
            <StatusDot status="orphaned" />
            No result received
          </div>
        )}

        {/* Timing */}
        <div className="text-xs" style={{ color: 'var(--tool-item-muted)' }}>
          Duration: {formatDuration(effectiveLinkedTool.durationMs)}
        </div>
      </BaseItem>
    </div>
  );
});
