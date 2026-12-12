import React, {useEffect, useState} from 'react';
import {api} from './app-common.jsx';

const when = iso => {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return null;
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/**
 * Linked external assistants (外接助理), like an account's connected apps: each one stays listed while its token
 * is valid, used or not, and the person can remove the link here. Pair locally from the command line.
 */
export function ExternalAssistants() {
  const [rows, setRows] = useState(null),
    [error, setError] = useState(''),
    [active, setActive] = useState(false),
    [confirming, setConfirming] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    api('external-assistants').then(
      result => { setRows(result.assistants ?? []); setActive(result.active); setError(result.error ?? ''); },
      e => setError(e.message || '目前無法讀取已連結的外接助理。')
    );
  }, []);
  const remove = async name => {
    setBusy(true);
    setError('');
    try {
      setRows((await api('external-assistants/remove', {name})).assistants ?? []);
      setConfirming('');
    } catch (e) {
      setError(e.message || '移除失敗，連結仍然有效。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {rows === null && !error && <p className="modal-description">讀取中…</p>}
      {rows?.length === 0 && <p className="modal-description">目前沒有已連結的外接助理。</p>}
      {rows && !active && !error && <p className="modal-description">外接助理尚未啟動。請依 docs/external-assistants.md 在電腦配對後重新開啟 K。</p>}
      {rows?.map(a => (
        <div className="setting-row" key={a.name}>
          <span>
            {a.name}
            <small>
              {a.allowRelay ? '可讀取、轉達及開房' : '唯讀'}・{when(a.createdAt) ? `${when(a.createdAt)} 連結` : '已連結'}・
              {when(a.lastUsedAt) ? `最後使用 ${when(a.lastUsedAt)}` : '尚無使用紀錄'}
              {confirming === a.name && `。移除後 ${a.name} 下次連線即被拒絕。要再使用需重新配對。`}
            </small>
          </span>
          {confirming === a.name ? (
            <div>
              <button type="button" className="secondary danger" disabled={busy} onClick={() => remove(a.name)}>
                確定移除
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setConfirming('')}>
                取消
              </button>
            </div>
          ) : (
            <button type="button" className="secondary" disabled={busy} onClick={() => setConfirming(a.name)}>
              移除連結
            </button>
          )}
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
