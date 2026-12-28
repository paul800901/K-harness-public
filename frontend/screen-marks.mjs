// A mark is data on an existing image, never HTML, a URL, or a desktop action.
export function parseMarks(code) {
  if (!code || code.length > 8000) return null;
  const [id, ...rows] = code.trim().split(/\r?\n/u);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !rows.length || rows.length > 20) return null;
  const marks = [];
  for (const row of rows) {
    const [kind, ...fields] = row.trim().split(/\s+/u);
    if (!['circle', 'arrow', 'text'].includes(kind)) return null;
    const n = kind === 'text' ? 2 : 4, coords = fields.slice(0, n);
    if (coords.length !== n || !coords.every(v => /^\d{1,4}$/.test(v) && Number(v) <= 1000)) return null;
    const [x, y, x2, y2] = coords.map(Number), label = fields.slice(n).join(' ');
    if (!label || label.length > 240 || (kind === 'circle' && (x === x2 || y === y2)) ||
        (kind === 'arrow' && x === x2 && y === y2)) return null;
    marks.push({kind, x, y, x2, y2, label});
  }
  return {id, marks};
}

export function drawMarks(canvas, marks) {
  const {width: w, height: h} = canvas;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, w, h);
  const size = Math.max(10, Math.min(Math.max(w, h) / 44, Math.min(w,h) / 12));
  ctx.font = 'bold ' + size + 'px system-ui, sans-serif';
  ctx.lineJoin = ctx.lineCap = 'round';
  for (const m of marks) {
    const x = w * m.x / 1000, y = h * m.y / 1000, b = w * m.x2 / 1000, d = h * m.y2 / 1000;
    const color = m.number ? '#0862bf' : '#d43121';
    if (m.kind !== 'text') {
      ctx.beginPath();
      if (m.kind === 'circle') {
        ctx.ellipse((x + b) / 2, (y + d) / 2, Math.abs(b - x) / 2, Math.abs(d - y) / 2, 0, 0, 2 * Math.PI);
      } else {
        const a = Math.atan2(d - y, b - x), length = Math.min(size, Math.hypot(b-x, d-y) * .45);
        ctx.moveTo(x,y);
        ctx.lineTo(b,d);
        for (const delta of [-.48,.48]) {
          ctx.moveTo(b,d);
          ctx.lineTo(b - length * Math.cos(a + delta),d - length * Math.sin(a + delta));
        }
      }
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = size * .29;
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = size * .17;
      ctx.stroke();
    }
    let label = m.kind === 'text' ? m.label : m.number && String(m.number);
    if (!label) continue;
    // Keep the full explanation in the caption and a short numbered label on the image.
    if (m.kind === 'text' && m.number) {
      const chars = Array.from(label);
      const short = chars.slice(0, Math.min(16, Math.max(2, Math.floor(w / size * .6) - 3)));
      label = m.number + ' ' + short.join('') + (short.length < chars.length ? '…' : '');
    }
    const pad = size * .32, width = Math.min(w, ctx.measureText(label).width + pad * 2);
    const left = Math.max(0, Math.min(x, w - width)), top = Math.max(0, Math.min(y, h - size * 1.55));
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(left, top, width, size * 1.55, size * .3);
    ctx.fill();
    ctx.fillStyle = 'white';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, left + pad, top + size * .78, Math.max(1, width - 2 * pad));
  }
}
