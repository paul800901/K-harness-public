// 專案管理與封存清單的畫面。Only presentation: every read and write belongs to the caller in main.jsx. `Sheet` is
// its RoomSheet, passed in so this file does not import the page entry. A `lock` is the reason text or ''.
import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ListChecks,
  Pencil,
  Pin,
  PinOff,
  Trash2,
  Undo2,
  X
} from 'lucide-react';
import {PROVIDER_NAME, roomSetting, settingLabel} from './phone-model.mjs';

const joined = parts => parts.filter(Boolean).join(' · ');
export function projectLabel(projects, project) {
  const same = projects.filter(p => p.name === project.name && p.trashed === project.trashed
    && (p.trashed || p.archived === project.archived));
  return same.length < 2 ? project.name : `${project.name}，同名第 ${same.findIndex(p => p.id === project.id) + 1} 個`;
}
const projectNameOf = (projects, room) => {
  const project = projects.find(p => p.id === room.projectId);
  return project ? projectLabel(projects, project) : '';
};
const roomModel = room => settingLabel(room.provider, roomSetting(room));
const roomMeta = (projects, room) =>
  joined([projectNameOf(projects, room), PROVIDER_NAME[room.provider], roomModel(room)]);

// Every word must be found somewhere in the title, project, provider or model.
function matches(room, projects, words) {
  const text = [room.title, roomMeta(projects, room), roomSetting(room).model].join('\n').toLowerCase();
  return words.every(word => text.includes(word));
}

// Focus starts on 取消 and returns there whenever the button beside it changes meaning.
// The two bottom actions can overlap the preceding sheet. A double tap must not both open and confirm.
export function useDeleteConfirmation(checking) {
  const cancel = useRef(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    cancel.current?.focus({preventScroll: true});
    setReady(false);
    if (checking) return;
    const timer = setTimeout(() => setReady(true), 500);
    return () => clearTimeout(timer);
  }, [checking]);
  return {cancel, ready};
}

// Moving keeps the menu open so a project can go several places in a row. onMove takes the new position (from 1).
export function ProjectMenu({
  Sheet, project, place, roomCount, archivedCount, lock, error, onRefresh,
  onClose, onRename, onPin, onMove, onArchive, onDelete
}) {
  const {position, total} = place;
  return (
    <Sheet title="管理專案" error={error} onRefresh={onRefresh} onClose={onClose}>
      <div className="kp-path">
        <strong>{project.name}</strong>
        <p className="kp-hint">對話 {roomCount} 個{archivedCount > 0 && `，其中 ${archivedCount} 個已單獨封存`}</p>
      </div>
      <div className="kp-actions">
        <button type="button" className="kp-button" disabled={!!onRefresh} onClick={onPin}>
          {project.pinned ? <PinOff size={18} /> : <Pin size={18} />} {project.pinned ? '取消釘選' : '釘選'}
        </button>
        <button type="button" className="kp-button" disabled={!!onRefresh} onClick={onRename}><Pencil size={18} /> 重新命名</button>
        <button type="button" className="kp-button" disabled={!!onRefresh || position <= 1} onClick={() => onMove(position - 1)}>
          <ArrowUp size={18} /> 上移
        </button>
        <button type="button" className="kp-button" disabled={!!onRefresh || position >= total} onClick={() => onMove(position + 1)}>
          <ArrowDown size={18} /> 下移
        </button>
      </div>
      <div className="kp-setting-row kp-move-row">
        <span>移到</span>
        <span className="kp-select">
          <select aria-label="專案移到第幾位" value={String(position)} disabled={!!onRefresh || total < 2}
            onChange={event => onMove(Number(event.target.value))}>
            {Array.from({length: total}, (_, index) => index + 1).map(n => (
              <option key={n} value={n}>
                第 {n} 位{n === position ? '（目前）' : n === 1 ? '（最前）' : n === total ? '（最後）' : ''}
              </option>
            ))}
          </select>
          <ChevronDown size={18} aria-hidden="true" />
        </span>
      </div>
      <p className="kp-hint">
        {project.pinned ? '已釘選' : '未釘選'}的專案共 {total} 個，可在這組內排序。已釘選的專案排在前面。
      </p>
      {lock && <div className="kp-notice kp-notice-warn" role="status">{lock}，現在不能封存或刪除專案。</div>}
      <div className="kp-actions">
        <button type="button" className="kp-button" disabled={Boolean(lock)} onClick={onArchive}>
          <Archive size={18} /> 封存專案
        </button>
        <button type="button" className="kp-button kp-danger-line" disabled={Boolean(lock)} onClick={onDelete}>
          <Trash2 size={18} /> 刪除專案…
        </button>
      </div>
      <p className="kp-hint">封存後專案與對話會從側欄收起，訊息、草稿與專案檔案全部保留，可從「已封存」還原。</p>
      <p className="kp-hint">刪除會先移到專案回收筒，仍可復原。下一步會再請你確認。</p>
    </Sheet>
  );
}

export function ProjectDelete({Sheet, project, roomCount, lock, error, onRefresh, onClose, onConfirm}) {
  const {cancel, ready} = useDeleteConfirmation(Boolean(onRefresh));
  return (
    <Sheet title="刪除專案？" error={error} onRefresh={onRefresh} onClose={onClose} footer={
      <div className="kp-sheet-actions kp-sheet-foot kp-confirm-actions">
        <button ref={cancel} type="button" className="kp-button" onClick={onClose}>取消</button>
        <button type="button" className="kp-button kp-danger" disabled={!ready || Boolean(lock)} onClick={onConfirm}>移到回收筒</button>
      </div>
    }>
      <div className="kp-confirm-text">
        <strong>{project.name}</strong>
        <p>專案{roomCount > 0 && `和裡面的 ${roomCount} 個對話`}會移到專案回收筒，從{project.archived ? '已封存的專案清單' : '側欄'}移除。</p>
        <p>對話訊息、未送出的草稿與專案檔案都會保留，不會清除。</p>
        <p>想找回來時，從側欄「已封存」的專案回收筒按「復原」，就會回到{project.archived ? '目前的已封存狀態' : '刪除前的狀態'}。</p>
      </div>
      {lock && <div className="kp-notice kp-notice-warn" role="status">{lock}，現在不能刪除專案。</div>}
    </Sheet>
  );
}

// `rooms`: archived rooms of visible projects. `projects`: all of them, with roomCount. Only rooms that are on screen
// and may be deleted ever count as selected, so nothing hidden by the search can reach onBatch.
export function ArchiveManager({
  Sheet, rooms, projects, drafts, locked, notice, detail, error, previous,
  onClose, onRestore, onDelete, onBatch, onRestoreProject, onDeleteProject, onRecover, onRefresh
}) {
  const [query, setQuery] = useState(previous?.query ?? '');
  const [picked, setPicked] = useState(() => new Set(previous?.ids));
  const [view, setView] = useState(previous?.projectId ? 'projects' : 'rooms');
  const archived = projects.filter(p => p.archived && !p.trashed);
  const trash = projects.filter(p => p.trashed);
  const grouped = archived.length + trash.length > 0;
  const count = rooms.length + archived.length;
  const views = [['rooms', '對話', rooms.length], ['projects', '專案', archived.length], ['trash', '回收筒', trash.length]];
  // Avoid rendering a disabled category after its last project was restored.
  if (view === 'trash' && !trash.length) setView(archived.length ? 'projects' : 'rooms');
  if (view === 'projects' && !archived.length) setView('rooms');
  const search = useRef(null);
  const batchButton = useRef(null);
  const previousItem = useRef(null);
  const message = useRef(null);
  useEffect(() => {
    if (!previous) return;
    const target = previousItem.current ?? batchButton.current;
    target?.focus({preventScroll: true});
    target?.scrollIntoView({block: 'nearest'});
  }, [previous]);
  useEffect(() => { message.current?.scrollIntoView({block:'nearest'}); }, [notice, rooms.length, projects.length]);
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const shown = view === 'rooms' ? rooms.filter(room => matches(room, projects, words)) : [];
  const selectable = shown.filter(room => !locked(room.id));
  const selected = selectable.filter(room => picked.has(room.id));
  // Making room for the footer can move the control that triggered selection out of view.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active?.closest('.kp-sheet-scroll')) active.scrollIntoView({block: 'nearest'});
  }, [selected.length]);
  // Purge stale selections before a later read can make the same IDs selectable again.
  if (selected.length !== picked.size) setPicked(new Set(selected.map(r => r.id)));
  const all = selectable.length > 0 && selected.length === selectable.length;
  const clear = () => setPicked(new Set());
  const filter = value => {
    setQuery(value);
    clear();
  };
  const toggle = id => setPicked(set => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  return (
    <Sheet title={grouped && !count ? '已封存' : `已封存（${count}）`} error={error} onClose={onClose}
      onRefresh={onRefresh} footer={selected.length > 0 && (
        <div className="kp-sheet-actions kp-sheet-foot">
          <button type="button" className="kp-button" onClick={clear}>取消選取</button>
          <button ref={batchButton} type="button" className="kp-button kp-danger" onClick={() => onBatch(selected, query)}>
            刪除所選（{selected.length}）…
          </button>
        </div>
      )}>
      {grouped && (
        <div className="kp-archive-views" role="group" aria-label="封存分類">
          {views.map(([id, name, n]) => (
            <button key={id} type="button" aria-label={`${name}（${n}）`} aria-pressed={view === id}
              disabled={id !== 'rooms' && !n} onClick={() => {
                if (view !== id) {
                  clear();
                  setView(id);
                }
              }}>
              {name} <span>{n}</span>
            </button>
          ))}
        </div>
      )}
      {notice && <div ref={message} className="kp-notice" role="status">{notice}</div>}
      {view === 'projects' && <ProjectGroup title="已封存的專案" hint="還原後專案會回到側欄，原本單獨封存的對話仍維持封存。"
        projects={archived}>
        {(project, label) => (
          <>
            <button type="button" className="kp-button" aria-label={`還原專案：${label}`} disabled={!!onRefresh} onClick={() => onRestoreProject(project)}>
              <Undo2 size={18} /> 還原
            </button>
            <button type="button" className="kp-button kp-danger-line" aria-label={`刪除專案：${label}`}
              ref={previous?.projectId === project.id ? previousItem : null} disabled={!!onRefresh}
              onClick={() => onDeleteProject(project, {query, ids: selected.map(r => r.id), projectId: project.id})}>
              <Trash2 size={18} /> 刪除…
            </button>
          </>
        )}
      </ProjectGroup>}
      {view === 'trash' && <ProjectGroup title="專案回收筒" hint="對話、草稿與檔案都還在，復原後回到刪除前的狀態。"
        projects={trash} recycle>
        {(project, label) => (
          <button type="button" className="kp-button" aria-label={`復原專案：${label}`} disabled={!!onRefresh} onClick={() => onRecover(project)}>
            <Undo2 size={18} /> 復原
          </button>
        )}
      </ProjectGroup>}
      {view === 'rooms' && <>
      {rooms.length === 0 ? (
        <p className="kp-hint">目前沒有已封存的對話。</p>
      ) : (
        <>
          <p className="kp-hint">移回清單後可以繼續對話。刪除只移除 K 手機端的本機紀錄。</p>
          <div className="kp-search">
            <input ref={search} type="text" enterKeyHint="search" autoComplete="off" aria-label="搜尋已封存的對話"
              placeholder="搜尋對話、專案或模型" value={query} onChange={event => filter(event.target.value)} />
            {query && (
              <button type="button" className="kp-icon" aria-label="清除搜尋" onClick={() => {
                filter('');
                search.current?.focus();
              }}>
                <X size={18} />
              </button>
            )}
          </div>
          <div className="kp-pick-head">
            <span aria-live="polite">
              {words.length > 0 ? `找到 ${shown.length} 個` : `共 ${shown.length} 個`}，已選 {selected.length} 個
            </span>
            <button type="button" className="kp-button" disabled={selectable.length === 0}
              onClick={() => (all ? clear() : setPicked(new Set(selectable.map(room => room.id))))}>
              <ListChecks size={18} /> {all ? '取消全選' : words.length > 0 ? '全選搜尋結果' : '全選'}
            </button>
          </div>
          {shown.length === 0 && <p className="kp-hint">找不到符合的對話，可以換個關鍵字。</p>}
        </>
      )}
      {shown.length > 0 && <ul className="kp-archive kp-archive-pick">
        {shown.map(room => {
          const lock = locked(room.id);
          const note = detail(rooms, room, drafts);
          const label = note ? `${room.title}，${note}` : room.title;
          const checked = !lock && picked.has(room.id);
          return (
            <li key={room.id} className={checked ? 'kp-picked' : undefined}>
              <label className="kp-pick">
                <input ref={previous?.roomId === room.id ? previousItem : null}
                  type="checkbox" aria-label={`選取：${label}`} checked={checked} disabled={Boolean(lock)}
                  onChange={() => toggle(room.id)} />
                <span>
                  <strong>{room.title}</strong>
                  <span className="kp-hint">{roomMeta(projects, room)}</span>
                  {note && <span className="kp-hint">{note}</span>}
                  {lock && <span className="kp-hint">{lock}，現在不能刪除。</span>}
                </span>
              </label>
              <div className="kp-actions">
                <button type="button" className="kp-button" aria-label={`移回清單：${label}`} disabled={!!onRefresh} onClick={() => onRestore(room)}>
                  <Undo2 size={18} /> 移回清單
                </button>
                <button type="button" className="kp-button kp-danger-line" aria-label={`刪除 K 紀錄：${label}`}
                  disabled={Boolean(lock)}
                  onClick={() => onDelete(room, {query, ids: selected.map(r => r.id), roomId: room.id})}>
                  <Trash2 size={18} /> 刪除…
                </button>
              </div>
            </li>
          );
        })}
      </ul>}
      </>}
    </Sheet>
  );
}

function ProjectGroup({title, hint, projects, children, recycle}) {
  if (projects.length === 0) return null;
  return (
    <section className={recycle ? 'kp-group kp-recycle' : 'kp-group'} aria-label={title}>
      <p className="kp-hint">{hint}</p>
      <ul className="kp-archive">
        {projects.map(project => {
          const label = projectLabel(projects, project);
          return (
            <li key={project.id}>
              <div className="kp-project-summary">
                <strong>{label}</strong>
                <span className="kp-hint">對話 {project.roomCount ?? 0} 個</span>
              </div>
              <div className="kp-actions">{children(project, label)}</div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// `allRooms` is the list ArchiveManager showed; with it 同名第 N 間 has the same number here as there.
export function BatchDelete({
  Sheet, rooms, allRooms = rooms, projects, drafts, detail, lock, error, onClose, onConfirm, onRefresh
}) {
  const {cancel, ready} = useDeleteConfirmation(Boolean(onRefresh));
  const projectCount = new Set(rooms.map(room => room.projectId)).size;
  const draftCount = rooms.filter(room => drafts[room.id]?.text).length;
  return (
    <Sheet title={rooms.length ? `刪除 ${rooms.length} 個對話？` : '封存清單已變更'} error={error} onClose={onClose}
      footer={<div className="kp-sheet-actions kp-sheet-foot kp-confirm-actions">
        <button ref={cancel} type="button" className="kp-button" onClick={onClose}>取消</button>
        {onRefresh ? (
          <button key="read" type="button" className="kp-button" onClick={onRefresh}>重新讀取</button>
        ) : (
          <button key="delete" type="button" className="kp-button kp-danger" disabled={!ready || Boolean(lock) || rooms.length === 0}
            onClick={onConfirm}>
            {rooms.length ? `確認刪除（${rooms.length}）` : '無可刪除的對話'}
          </button>
        )}
      </div>}>
      {rooms.length > 0 && <><div className="kp-confirm-text">
        <p>
          共 {rooms.length} 個對話，來自 {projectCount} 個專案
          {draftCount > 0 && <>，其中 <b>{draftCount} 個有未送出的草稿</b></>}。
        </p>
        <p>會刪除 K 手機端存放的這些對話，包括訊息紀錄與未送出的草稿，刪除後無法復原。</p>
        <p>各家原生核心自己保存的對話紀錄，以及手機專案與專案檔案都會保留。</p>
      </div>
      <ol className="kp-batch" aria-label="要刪除的對話">
        {rooms.map(room => {
          const note = detail(allRooms, room, drafts);
          return (
            <li key={room.id}>
              <strong>{room.title}</strong>
              <span className="kp-hint">{roomMeta(projects, room)}</span>
              {note && <span className="kp-hint kp-batch-note">{note}</span>}
            </li>
          );
        })}
      </ol></>}
      {lock && <div className="kp-notice kp-notice-warn" role="status">{lock}，現在不能刪除。</div>}
    </Sheet>
  );
}
