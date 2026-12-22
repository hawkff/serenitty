// SPDX-License-Identifier: GPL-3.0-only
// Run with: node --test tools/cli

import assert from 'node:assert/strict';
import test from 'node:test';

import { clean, parseUi, renderTree, socketNames } from './serenitty.mjs';

test('the socket with our process ID comes before one that Chrome may own', () => {
  const table = '0: 1 @chrome_devtools_remote\n0: 1 @webview_devtools_remote_9\n' +
      '0: 1 @chrome_devtools_remote_42\n0: 1 /dev/socket/x\n';
  assert.deepEqual(socketNames(table, '42'), ['chrome_devtools_remote_42', 'chrome_devtools_remote']);
  assert.deepEqual(socketNames(table, '7'), ['chrome_devtools_remote']);
});

test('page text cannot send escape sequences to the terminal', () => {
  assert.equal(clean('a\x1b]52;c;x\x07\tb\nc\x9b'), 'a\\u001b]52;c;x\\u0007\tb\nc\\u009b');
  assert.equal(clean('a\u202eb'), 'a\\u202eb');
});

test('screen texts keep their switch state and center', () => {
  const xml = '<node index="0" text="" resource-id="p:id/s" content-desc="" checkable="true" ' +
      'checked="true" bounds="[10,20][30,60]" /><node text="Ads &amp; &#10004;" bounds="[0,0][2,2]">' +
      '<node text="" checkable="false" checked="false" bounds="[0,0][1,1]" /></node>';
  assert.deepEqual(parseUi(xml), [
    { text: '', id: 's', checked: true, x: 20, y: 40 },
    { text: 'Ads & ✔', id: '', checked: undefined, x: 1, y: 1 },
  ]);
});

test('the tree leaves out ignored nodes and repeated text', () => {
  const node = (nodeId, role, name, childIds = [], more = {}) =>
      ({ nodeId, role: { value: role }, name: { value: name }, childIds, backendDOMNodeId: Number(nodeId), ...more });
  const nodes = [
    node('1', 'RootWebArea', 'Shop', ['2']),
    node('2', 'generic', '', ['3', '5'], { parentId: '1', ignored: true }),
    node('3', 'button', 'Buy', ['4'], { parentId: '2' }),
    node('4', 'StaticText', 'Buy', [], { parentId: '3' }),
    node('5', 'textbox', 'Name', [], { parentId: '2', value: { value: 'Ann' } }),
  ];
  assert.equal(renderTree(nodes),
      '[1] RootWebArea "Shop"\n  [3] button "Buy"\n  [5] textbox "Name" value="Ann"');
});
