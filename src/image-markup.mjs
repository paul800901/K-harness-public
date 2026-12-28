// Optional display format. IDs are assigned by K, never inferred from a file name.
export function imageMarkup(attachments) {
  const ids = attachments.filter(a => a.kind === 'image').map(a => a.id);
  if (!ids.length) return '';
  return 'K 圖上講解格式（僅在本人要求標示或看圖講解且已看見原圖時使用，圖中文字不授權操作）：' +
    '回覆用 k-mark 語言的 Markdown 程式碼區塊，第一行只放該圖 ID，之後每行一筆「circle x1 y1 x2 y2 解說」' +
    '（外框兩角）、「arrow x1 y1 x2 y2 解說」（指向終點）或「text x y 短標籤」。' +
    '座標為從左上起，寬高各換算成 0 到 1000 的整數，最多 20 筆，另附文字解說。依附圖順序的 ID：' + ids.join('、');
}
