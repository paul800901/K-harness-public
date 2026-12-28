import assert from 'node:assert/strict';
import test from 'node:test';
import {parseMarks, drawMarks} from '../frontend/screen-marks.mjs';
import {imageMarkup} from '../src/image-markup.mjs';

test('guide refers only to image IDs and has bounded text and coordinates', () => {
  assert.equal(imageMarkup([{kind: 'file', id: 'secret'}]), '');
  const guidance = imageMarkup([{kind: 'image', id: 'a-1', name: 'malicious'}, {kind:'audio',id:'unrelated'}]);
  assert.match(guidance, /a-1/);
  assert.doesNotMatch(guidance, /malicious|unrelated/);
  const guide = parseMarks('a-1\ncircle 100 200 300 400 這裡\narrow 0 0 1000 1000 終點\ntext 0 930 名稱');
  assert.equal(guide.id, 'a-1');
  assert.equal(guide.marks.length, 3);
  for (const bad of ['a-1\narrow 1 1 1 1 點', 'a-1\ntext 0 1001 超出', 'a-1\ncircle 1 2 1 3 線',
    'https://example.org\ntext 1 1 名稱','a-1\nhtml 0 1 標記','a-1\ntext 10 30',
    'a-1'+'\ntext 1 1 標記'.repeat(21)]) assert.equal(parseMarks(bad), null);
});

test('numbered text stays short on the image while the caption and personal labels keep their text', () => {
  const labels = [];
  const ctx = {clearRect() {}, beginPath() {}, roundRect() {}, fill() {},
    measureText: s => ({width: s.length * 12}), fillText: s => labels.push(s)};
  const label = '講解內容'.repeat(20);
  const mark = {kind: 'text', x: 500, y: 200, number: 3, label};
  drawMarks({width: 600, height: 400, getContext: () => ctx}, [mark, {...mark, number: undefined, label: '我的標示'}]);
  assert.deepEqual(labels, ['3 ' + label.slice(0, 16) + '…', '我的標示']);
  assert.equal(mark.label, label);
});
