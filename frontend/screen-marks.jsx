import React, {useContext, useLayoutEffect, useRef, useState} from 'react';
import {ArrowUpRight, Circle, Type, Undo2} from 'lucide-react';
import {Modal, TranscriptContext} from './app-common.jsx';
import {drawMarks} from './screen-marks.mjs';
import './screen-marks.css';

const tools = [['circle', Circle, '圈選'], ['arrow', ArrowUpRight, '箭頭'], ['text', Type, '文字']];
const noMarks = [];

function Picture({src, name, marks, input, image, layer, onReady}) {
  const [size, setSize] = useState(null);
  useLayoutEffect(() => {
    if (size && layer.current) drawMarks(layer.current, marks);
  }, [size, marks, layer]);
  return (
    <div className="mark-stage">
      <div className="mark-paper">
        <img className="image-viewer-picture" src={src} alt={name} draggable={false} ref={image}
          onLoad={({currentTarget: img}) => {
            const scale = Math.min(1, 4096 / Math.max(img.naturalWidth, img.naturalHeight));
            setSize([Math.max(1, Math.round(img.naturalWidth * scale)), Math.max(1, Math.round(img.naturalHeight * scale))]);
            onReady?.(true);
          }}
          onError={() => {setSize(null); onReady?.(false);}} />
        {size && (input || marks.length > 0) && <canvas ref={layer} aria-label="圖片標示區"
          width={size[0]} height={size[1]} {...input} />}
      </div>
    </div>
  );
}

export function PictureEditor({src, name, threadId, download, initial = noMarks, close}) {
  const {upload} = useContext(TranscriptContext);
  const [mode, setMode] = useState(initial.length ? 'circle' : null);
  const [marks, setMarks] = useState([]), [draft, setDraft] = useState(null);
  const [label, setLabel] = useState(''), [error, setError] = useState('');
  const [saving, setSaving] = useState(false), [ready, setReady] = useState(false);
  const layer = useRef(), image = useRef(), drag = useRef();
  const cancel = () => {drag.current = null; setDraft(null);};
  function point(e) {
    const r = e.currentTarget.getBoundingClientRect();
    const norm = n => Math.round(Math.max(0, Math.min(1, n)) * 1000);
    return [norm((e.clientX - r.left) / r.width), norm((e.clientY - r.top) / r.height)];
  }
  const events = {
    className: 'mark-editing',
    onPointerDown(e) {
      if (saving || !e.isPrimary || e.button !== 0 || drag.current) return;
      e.preventDefault();
      setError('');
      const [x, y] = point(e);
      if (mode === 'text') {
        if (!label.trim()) return setError('先輸入文字，再點圖片放置。');
        setMarks(list => [...list, {kind: mode, x, y, label: label.trim()}]);
        return;
      }
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = {kind: mode, x, y, pointerId: e.pointerId};
    },
    onPointerMove(e) {
      if (drag.current?.pointerId !== e.pointerId) return;
      const [x2,y2] = point(e);
      setDraft({...drag.current, x2, y2});
    },
    onPointerUp(e) {
      if (drag.current?.pointerId !== e.pointerId) return;
      const [x2,y2] = point(e), mark = {...drag.current, x2, y2};
      cancel();
      if (mark.kind === 'circle' ? mark.x === x2 || mark.y === y2 : mark.x === x2 && mark.y === y2) return;
      setMarks(list => [...list, mark]);
    },
    onLostPointerCapture: cancel,
    onPointerCancel: cancel
  };
  async function save() {
    setError('');
    setSaving(true);
    try {
      const sheet = document.createElement('canvas');
      sheet.width = layer.current.width;
      sheet.height = layer.current.height;
      const ctx = sheet.getContext('2d');
      ctx.drawImage(image.current, 0, 0, sheet.width, sheet.height);
      ctx.drawImage(layer.current, 0, 0);
      const blob = await new Promise(resolve => sheet.toBlob(resolve, 'image/png'));
      if (!blob) throw Error('無法建立標示副本。');
      if (!image.current?.isConnected) return;
      const file = new File([blob], '標示-' + name.replace(/\.[^.]*$/, '').slice(0, 70) + '.png', {type: blob.type});
      if (await upload([file], null, threadId)) close();
      else if (image.current?.isConnected) setError('未加入草稿。請確認連線，回到原聊天室再試。');
    } catch (e) {
      setError(e.message || '無法建立標示副本。');
    } finally { setSaving(false); }
  }
  return (
    <Modal className="image-viewer" title={name} onClose={close}>
      {mode && <div className="mark-tools" role="toolbar" aria-label="圖片標示">
        {tools.map(([key, Icon, title]) => <button key={key} type="button" aria-pressed={mode === key}
          onClick={() => {cancel();setMode(key);}}><Icon size={16}/>{title}</button>)}
        <button type="button" disabled={!marks.length || saving} onClick={() => setMarks(list => list.slice(0,-1))}>
          <Undo2 size={16}/>復原
        </button>
        {mode === 'text' && <input aria-label="標示文字" placeholder="輸入後點圖片放置" value={label} maxLength={40}
          onChange={e => setLabel(e.target.value)} onKeyDown={e => {if(e.key === 'Enter') e.preventDefault();}}/>}
      </div>}
      <Picture {...{src, name, image, layer}} onReady={setReady} input={mode ? events : null}
        marks={[...initial, ...marks, ...(draft ? [draft] : [])]}/>
      {mode && <p className="mark-hint" role="status">{error || '在圖上拖曳或點選放字。副本只加入本房草稿，原圖保留。'}</p>}
      <div className="modal-actions">
        <a className="secondary" href={download}>下載原檔</a>
        {upload && (!mode ? <button type="button" className="primary" disabled={!ready} onClick={() => setMode('circle')}>標示圖片</button>
          : <button type="button" className="primary" disabled={!ready || !marks.length || saving || !!draft} onClick={save}>
            {saving ? '加入中…' : '加入標示副本'}
          </button>)}
      </div>
    </Modal>
  );
}

export function IllustratedReply({src, name, threadId, download, marks}) {
  const image = useRef(), layer = useRef();
  const [open, setOpen] = useState(false), [selected, select] = useState(null);
  const numbered = marks.map((mark, i) => ({...mark, number: i + 1}));
  const active = selected == null ? numbered : numbered.filter(m => m.number === selected);
  return (
    <figure className="mark-reply">
      <button type="button" aria-label="放大圖上講解並回標" onClick={() => setOpen(true)}>
        <Picture {...{src, name, image, layer}} marks={active}/>
      </button>
      <figcaption>
        {numbered.map(m => <button type="button" aria-pressed={selected === m.number} key={m.number}
          onClick={() => select(selected === m.number ? null : m.number)}><b>{m.number}</b>{m.label}</button>)}
      </figcaption>
      {open && <PictureEditor {...{src, name, threadId, download}} initial={active} close={() => setOpen(false)}/>}
    </figure>
  );
}
