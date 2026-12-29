import React, {useEffect, useMemo, useRef, useState} from 'react';
import {useAnchoredPopover} from './anchored-popover.jsx';
import {
  Folder,
  FolderOpen,
  ChevronRight,
  Plus,
  Pin,
  Pencil,
  Archive,
  ListOrdered,
  ArrowUp,
  ArrowDown,
  Ellipsis,
  Hourglass,
  Terminal,
  LoaderCircle,
  MessageCircle,
  TriangleAlert
} from 'lucide-react';
import {
  projectKey,
  groupProjectSessions,
  sortSessions,
  activitySessions,
  pendingQuestionCount
} from './project-groups.mjs';

// Project-row arrangement adapted from DeepSeekHarness ui-workspace/rows/Rows.tsx.
// Copyright (c) 2026 DeepSeek, MIT; see docs/third-party-workspace.md.
function RowMenu({className, label, title, children}) {
  const menu = useAnchoredPopover();
  return (
    <div className={className} data-open={menu.open}>
      <button
        ref={menu.trigger}
        type="button"
        className="row-menu-trigger"
        aria-label={label}
        title={title}
        aria-expanded={menu.open}
        aria-controls={menu.id}
        popoverTarget={menu.id}
      >
        <Ellipsis size={17} />
      </button>
      <div
        ref={menu.popup}
        id={menu.id}
        popover="auto"
        className="row-menu-popup anchored-popover"
        aria-label={title}
        onToggle={menu.onToggle}
        onClickCapture={event => {
          const button = event.target.closest('button');
          if (button && !button.disabled) menu.close();
        }}
      >
        {children}
      </div>
    </div>
  );
}

function ProjectMenu({
  project,
  previousProject,
  nextProject,
  manual,
  onPosition,
  onMoveProject,
  onRenameProject,
  onProjectDetails,
  onProjectMetadata
}) {
  return (
    <RowMenu className="project-menu" label={`管理工作區 ${project.name}`} title="工作區選項">
      {manual && (
        <>
          <button
            disabled={!previousProject || !!previousProject.pinned !== !!project.pinned}
            onClick={() => onMoveProject(project, -1)}
          >
            <ArrowUp size={13} />
            上移工作區
          </button>
          <button
            disabled={!nextProject || !!nextProject.pinned !== !!project.pinned}
            onClick={() => onMoveProject(project, 1)}
          >
            <ArrowDown size={13} />
            下移工作區
          </button>
          <button onClick={() => onPosition({project: project.path})}>
            <ListOrdered size={13} />
            移到指定位置…
          </button>
        </>
      )}
      <button onClick={() => onProjectDetails(project)}>
        <Folder size={13} />
        工作區詳細資訊
      </button>
      <button onClick={() => onRenameProject(project)}>
        <Pencil size={13} />
        重新命名
      </button>
      <button onClick={() => onProjectMetadata({path: project.path, pinned: !project.pinned})}>
        <Pin size={13} />
        {project.pinned ? '取消釘選工作區' : '釘選工作區'}
      </button>
      <button onClick={() => onProjectMetadata({path: project.path, archived: true})}>
        <Archive size={13} />
        封存工作區
      </button>
    </RowMenu>
  );
}

const conversationDragType = 'application/x-k-conversation';

function ProjectRow({
  onDropSession,
  project,
  expanded,
  containsCurrent,
  onToggle,
  onCreate,
  disabled,
  onRenameProject,
  onProjectDetails,
  onProjectMetadata,
  previousProject,
  nextProject,
  manual,
  onPosition,
  onMoveProject,
  unreadCount = 0,
  expandable = true
}) {
  const [dragOver, setDragOver] = useState(false);
  const unreadLabel = unreadCount ? `${unreadCount} 個聊天室有未讀回覆或需注意的工作` : '';
  const unreadBadge = unreadCount > 0 && (
    <span className="project-unread-badge" role="img" title={unreadLabel} aria-label={unreadLabel}>
      {unreadCount}
    </span>
  );
  return (
    <div
      onDragOver={event => {
        if (!disabled && event.dataTransfer.types.includes(conversationDragType)) {
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          setDragOver(true);
        }
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setDragOver(false);
      }}
      onDrop={event => {
        setDragOver(false);
        if (disabled || !event.dataTransfer.types.includes(conversationDragType)) return;
        event.preventDefault();
        onDropSession(event.dataTransfer.getData(conversationDragType), project.path);
      }}
      className={`project-row ${dragOver ? 'workspace-drop-target' : ''} ${containsCurrent ? 'contains-current' : ''}`}
    >
      {expandable ? (
        <button
          className="project-toggle"
          title={project.path}
          aria-label={`${expanded ? '收合' : '展開'}工作區 ${project.name}${unreadLabel ? `，${unreadLabel}` : ''}`}
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {unreadBadge}
          <span className="project-folder">{expanded ? <FolderOpen size={16} /> : <Folder size={16} />}</span>
          <ChevronRight size={15} className={`project-chevron ${expanded ? 'expanded' : ''}`} />
          {project.pinned && <Pin size={12} className="project-pin" />}
          <span>{project.name}</span>
        </button>
      ) : (
        <div className="project-label" title={project.path}>
          {unreadBadge}
          <span className="project-folder">
            <Folder size={16} />
          </span>
          {project.pinned && <Pin size={12} className="project-pin" />}
          <span>{project.name}</span>
        </div>
      )}
      <button
        className="project-create"
        title={`在 ${project.name} 建立新對話`}
        aria-label={`在 ${project.name} 建立新對話`}
        disabled={disabled}
        onClick={onCreate}
      >
        <Plus size={15} />
      </button>
      <ProjectMenu
        project={project}
        previousProject={previousProject}
        nextProject={nextProject}
        manual={manual}
        onPosition={onPosition}
        onMoveProject={onMoveProject}
        onRenameProject={onRenameProject}
        onProjectDetails={onProjectDetails}
        onProjectMetadata={onProjectMetadata}
      />
    </div>
  );
}

function SessionRows({
  sessions,
  workspace,
  state,
  disabled,
  openDisabled = disabled,
  modelName,
  onOpen,
  onRename,
  onMetadata,
  onMove,
  onPosition,
  onChooseWorkspace,
  manual,
  conversationActivity = []
}) {
  const activityById = new Map((conversationActivity ?? []).map(item => [item.threadId, item]));
  const unread = new Map((state.completionAttention?.unread ?? []).map(item => [item.threadId, item]));
  return sessions.map((s, index) => {
    const activity = activityById.get(s.threadId) ?? s,
      pending = pendingQuestionCount(activity),
      primaryLabel = pending > 0 ? '待確認' : activity.busy ? '處理中' : activity.pendingWorkers > 0 ? '等待子代理' : '',
      activityLabel = [primaryLabel, activity.backgroundWork].filter(Boolean).join(' · ');
    return (
      <div
        key={s.threadId}
        draggable={!disabled && !activity.busy && !pending}
        onDragStart={event => {
          if (disabled || activity.busy || pending) {
            event.preventDefault();
            return;
          }
          event.dataTransfer.setData(conversationDragType, s.threadId);
          event.dataTransfer.effectAllowed = 'move';
        }}
        className={`session ${state.threadId === s.threadId ? 'selected' : ''}`}
      >
        <button
          className="session-open"
          aria-current={state.threadId === s.threadId ? 'page' : undefined}
          title={`${s.title || '未命名對話'}\n${modelName(s.model)}`}
          onClick={() => onOpen({model: s.model, threadId: s.threadId})}
          disabled={openDisabled}
        >
          <span className="session-title">
            {s.pinned && <Pin size={11} />}
            <span>{s.title || '未命名對話'}</span>
          </span>
          {workspace && (
            <small className="session-workspace">{typeof workspace === 'function' ? workspace(s) : workspace}</small>
          )}
          {s.parentThreadId && <small className="session-branch">分支自：{s.parentTitle || '原對話'}</small>}
          {activityLabel ? (
            <small
              className={`session-activity ${pending > 0 ? 'needs-approval' : activity.busy ? 'running' : 'waiting-workers'}`}
              aria-label={activityLabel}
              title={activityLabel}
            >
              {pending > 0 ? (
                <>
                  <TriangleAlert size={14} aria-hidden="true" />
                  待確認
                </>
              ) : activity.busy ? (
                <LoaderCircle size={14} aria-hidden="true" />
              ) : activity.pendingWorkers > 0 ? (
                <Hourglass size={14} aria-hidden="true" />
              ) : <Terminal size={14} aria-hidden="true" />}
              {activity.backgroundWork && '背景工作'}
            </small>
          ) : unread.has(s.threadId) ? (
            <small
              className="session-activity completed-unread"
              aria-label={unread.get(s.threadId)?.kind === 'attention' ? '工作需注意' : '有新回覆'}
              title={unread.get(s.threadId)?.kind === 'attention' ? '工作需注意' : '有新回覆'}
            >
              <MessageCircle size={14} fill="currentColor" aria-hidden="true" />
            </small>
          ) : (
            <time>
              {(s.sortAt ?? s.lastOpenedAt)
                ? new Date(s.sortAt ?? s.lastOpenedAt).toLocaleDateString('zh-TW', {month: 'numeric', day: 'numeric'})
                : ''}
            </time>
          )}
        </button>
        <RowMenu className="session-menu" label={`管理對話 ${s.title || '未命名對話'}`} title="對話選項">
          <p className="session-info">{modelName(s.model)}</p>
          {manual && (
            <>
              <button
                disabled={index === 0 || !!sessions[index - 1]?.pinned !== !!s.pinned}
                onClick={() => onMove(s, sessions, -1)}
              >
                <ArrowUp size={13} />
                上移對話
              </button>
              <button
                disabled={index === sessions.length - 1 || !!sessions[index + 1]?.pinned !== !!s.pinned}
                onClick={() => onMove(s, sessions, 1)}
              >
                <ArrowDown size={13} />
                下移對話
              </button>
              <button onClick={() => onPosition({threadId: s.threadId})}>
                <ListOrdered size={13} />
                移到指定位置…
              </button>
            </>
          )}
          <button disabled={disabled || activity.busy || pending > 0} onClick={() => onChooseWorkspace(s)}>
            <Folder size={13} />
            移至工作區…
          </button>
          <button onClick={() => onRename(s)}>
            <Pencil size={13} />
            重新命名
          </button>
          <button onClick={() => onMetadata({threadId: s.threadId, pinned: !s.pinned})}>
            <Pin size={13} />
            {s.pinned ? '取消釘選' : '釘選'}
          </button>
          <button onClick={() => onMetadata({threadId: s.threadId, archived: true})}>
            <Archive size={13} />
            封存對話
          </button>
        </RowMenu>
      </div>
    );
  });
}

// The sidebar is handed the whole state, which changes with every streamed word. Its lists are rebuilt only
// when something they show changed; the callbacks keep their identity and still run the latest version.
const sidebarActions = [
  'onOpen',
  'onCreate',
  'onRename',
  'onMetadata',
  'onMove',
  'onPosition',
  'onMoveProject',
  'onMoveWorkspace',
  'onChooseWorkspace',
  'onRenameProject',
  'onProjectDetails',
  'onProjectMetadata'
];
export function ProjectSidebar(props) {
  const latest = useRef(props);
  latest.current = props;
  const actions = useMemo(
    () => Object.fromEntries(sidebarActions.map(name => [name, (...args) => latest.current[name](...args)])),
    []
  );
  const {threadId, workspace, completionAttention} = props.state;
  const state = useMemo(
    () => ({threadId, workspace, completionAttention}),
    [threadId, workspace, completionAttention]
  );
  return <SidebarLists {...props} {...actions} state={state} />;
}
const SidebarLists = React.memo(function SidebarLists({
  projects,
  sessions,
  state,
  disabled,
  openDisabled = disabled,
  modelName,
  layout = 'grouped',
  sort = 'recent',
  order = [],
  projectOrder = [],
  conversationActivity = [],
  onOpen,
  onCreate,
  onRename,
  onMetadata,
  onMove,
  onPosition,
  onMoveProject,
  onMoveWorkspace,
  onChooseWorkspace,
  onRenameProject,
  onProjectDetails,
  onProjectMetadata
}) {
  const [collapsed, setCollapsed] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('k-collapsed-projects') ?? '[]');
      return new Set(Array.isArray(saved) ? saved : []);
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('k-collapsed-projects', JSON.stringify([...collapsed]));
    } catch {}
  }, [collapsed]);
  const dropSession = (threadId, workspace) => {
    const session = sessions.find(s => s.threadId === threadId && !s.archived);
    if (!session || projectKey(session.workspace) === projectKey(workspace)) return;
    onMoveWorkspace(session, workspace);
    setCollapsed(old => {
      const next = new Set(old);
      next.delete(projectKey(workspace));
      return next;
    });
  };
  const groups = groupProjectSessions(projects, sessions, {sort, order, projectOrder});
  const unreadIds = new Set((state.completionAttention?.unread ?? []).map(item => item.threadId));
  const unreadCount = project => project.sessions.filter(session => unreadIds.has(session.threadId)).length;
  if (sort === 'recent') {
    const active = activitySessions(projects, sessions, conversationActivity, state.completionAttention?.unread);
    return (
      <nav className="session-list activity-list" aria-label="所有工作區的活動">
        <p className="activity-list-heading">
          活動<span>依最近訊息排列</span>
        </p>
        <SessionRows
          sessions={active}
          workspace={s => projects.find(p => projectKey(p.path) === projectKey(s.workspace))?.name}
          state={state}
          disabled={disabled}
          openDisabled={openDisabled}
          modelName={modelName}
          onOpen={onOpen}
          onRename={onRename}
          onMetadata={onMetadata}
          onChooseWorkspace={onChooseWorkspace}
          manual={false}
          conversationActivity={conversationActivity}
        />
        {!active.length && <p className="empty-list">目前沒有執行中、待處理或完成未讀的聊天室</p>}
      </nav>
    );
  }
  if (layout === 'flat') {
    const flat = sortSessions(
      groups.flatMap(project => project.sessions),
      {sort, order}
    );
    return (
      <nav className="session-list" aria-label="所有工作區的對話">
        <div className="flat-projects">
          {groups.map((project, index) => (
            <ProjectRow
              onDropSession={dropSession}
              key={projectKey(project.path)}
              project={project}
              unreadCount={unreadCount(project)}
              previousProject={groups[index - 1]}
              nextProject={groups[index + 1]}
              manual={sort === 'manual'}
              onPosition={onPosition}
              onMoveProject={onMoveProject}
              expanded={false}
              containsCurrent={projectKey(state.workspace) === projectKey(project.path)}
              disabled={disabled}
              expandable={false}
              onCreate={() => onCreate(project.path)}
              onRenameProject={onRenameProject}
              onProjectDetails={onProjectDetails}
              onProjectMetadata={onProjectMetadata}
            />
          ))}
        </div>
        <SessionRows
          sessions={flat}
          workspace={s => projects.find(p => projectKey(p.path) === projectKey(s.workspace))?.name}
          state={state}
          disabled={disabled}
          openDisabled={openDisabled}
          modelName={modelName}
          onOpen={onOpen}
          onRename={onRename}
          onMetadata={onMetadata}
          onMove={onMove}
          onPosition={onPosition}
          onChooseWorkspace={onChooseWorkspace}
          manual={sort === 'manual'}
          conversationActivity={conversationActivity}
        />
        {!flat.length && <p className="empty-list">尚無對話</p>}
      </nav>
    );
  }
  return (
    <nav className="session-list" aria-label="工作區與對話">
      {groups.map((project, index) => {
        const key = projectKey(project.path),
          expanded = !!collapsed.has(key) ? false : true;
        const active = projectKey(state.workspace) === key;
        return (
          <section
            className={`project-group ${expanded ? 'is-expanded' : ''}`}
            key={key}
            aria-label={`工作區 ${project.name}`}
          >
            <ProjectRow
              onDropSession={dropSession}
              project={project}
              unreadCount={unreadCount(project)}
              previousProject={groups[index - 1]}
              nextProject={groups[index + 1]}
              manual={sort === 'manual'}
              onPosition={onPosition}
              onMoveProject={onMoveProject}
              expanded={expanded}
              containsCurrent={active}
              disabled={disabled}
              onToggle={() =>
                setCollapsed(old => {
                  const next = new Set(old);
                  if (next.has(key)) next.delete(key);
                  else next.add(key);
                  return next;
                })
              }
              onCreate={() => onCreate(project.path)}
              onRenameProject={onRenameProject}
              onProjectDetails={onProjectDetails}
              onProjectMetadata={onProjectMetadata}
            />
            {expanded && (
              <div className="project-sessions">
                <SessionRows
                  sessions={project.sessions}
                  state={state}
                  disabled={disabled}
                  openDisabled={openDisabled}
                  modelName={modelName}
                  onOpen={onOpen}
                  onRename={onRename}
                  onMetadata={onMetadata}
                  onMove={onMove}
                  onPosition={onPosition}
                  onChooseWorkspace={onChooseWorkspace}
                  manual={sort === 'manual'}
                  conversationActivity={conversationActivity}
                />
                {!project.sessions.length && <p className="project-empty">尚無對話</p>}
              </div>
            )}
          </section>
        );
      })}
      {!groups.length && <p className="empty-list">尚無工作區</p>}
    </nav>
  );
});
