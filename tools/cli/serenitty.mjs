#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-only
// Controls Serenitty on a phone from a computer, over adb. See docs/CLI.md.
// Needs Node 22 or later (for WebSocket) and adb.

import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const kPackage = 'xyz.serenitty.browser';
const kIdentityProvider = `${kPackage}/org.chromium.chrome.browser.util.ChromeFileProvider`;
const kHelp = `usage: serenitty.mjs [options] <command> [arguments]

First turn on "Control from a computer" in Serenitty's Privacy and security
settings, and connect the phone with USB debugging.

Tabs
  start                         open the browser
  tabs                          list the tabs, the last used one first
  open URL                      open a new tab
  activate TAB | close [TAB]    show or close a tab

Page (the last used tab, or --tab ID)
  goto URL | back | forward | reload
  text                          the text of the page
  snapshot                      the page as a tree; [N] is a REF for the commands below
  click REF|CSS
  fill REF|CSS TEXT             replace the text of a field
  press KEY                     Enter, Tab, Escape, Backspace, ArrowUp, ... or a character
  eval JAVASCRIPT               the result as JSON
  screenshot FILE.png

Browser
  pref [NAME [JSON]]            read or change a setting; --store profile|browser|app
  pref NAME --reset             put a setting back to its default
  site TYPE [SETTING [URL]]     read or change a site setting, such as: site javascript block https://a.example
  adblock [on|off]              the state of ad blocking, its lists and filters
  adblock add-list|remove-list URL
  adblock add-filter|remove-filter FILTER
  bookmarks [add TITLE [URL [FOLDER]] | remove ID]
  history [TEXT | --remove URL]
  action NAME                   an app menu item by resource name, such as new_incognito_tab_menu_id
  settings [CLASS]              open a settings page by fragment class

Everything else
  ui                            the text on the phone's screen, for screens without a page
  ui tap TEXT | ui back
  cdp METHOD [JSON]             any DevTools protocol command; --browser for the browser target

Options
  --device SERIAL   the phone, if adb sees more than one
  --tab ID          the tab for page commands
  --timeout SECONDS to wait for the browser or a page (30)`;

class UsageError extends Error {}

// Text from pages must not control the terminal or reorder what it shows.
export const clean = text => String(text).replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

// Another browser may own the usual name; Serenitty then adds its process ID.
export const socketNames = (procNetUnix, pid) => {
  const names = new Set([...procNetUnix.matchAll(/@(\S*_devtools_remote(?:_\d+)?)$/gm)].map(m => m[1]));
  const own = [...names].filter(name => name.endsWith(`_${pid}`));
  return [...own, ...[...names].filter(name => !own.includes(name) && !/_\d+$/.test(name))];
};

export const parseUi = xml => [...xml.matchAll(/<node ([^>]*)>/g)].map(([, attributes]) => {
  const get = name => (attributes.match(new RegExp(`(?:^| )${name}="([^"]*)"`))?.[1] ?? '')
      .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(code))
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  const [left, top, right, bottom] = (get('bounds').match(/\d+/g) ?? [0, 0, 0, 0]).map(Number);
  return {
    text: get('text') || get('content-desc'),
    id: get('resource-id').split('/').pop(),
    checked: get('checkable') === 'true' ? get('checked') === 'true' : undefined,
    x: Math.round((left + right) / 2),
    y: Math.round((top + bottom) / 2),
  };
}).filter(node => node.text || node.checked !== undefined);

export const renderTree = nodes => {
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const lines = [];
  const visit = (node, depth, parentName) => {
    const role = node.role?.value ?? '';
    const name = (node.name?.value ?? '').trim();
    const shown = !node.ignored && !['none', 'generic', 'InlineTextBox'].includes(role) &&
        !(role === 'StaticText' && (!name || name === parentName));
    if (shown) {
      const value = node.value?.value;
      const states = (node.properties ?? [])
          .filter(p => ['checked', 'disabled', 'expanded', 'selected'].includes(p.name) &&
              ![false, 'false'].includes(p.value.value) || p.name === 'expanded')
          .map(p => ` ${p.name}=${p.value.value}`).join('');
      lines.push(`${'  '.repeat(depth)}[${node.backendDOMNodeId ?? '-'}] ${role}` +
          (name ? ` ${JSON.stringify(name)}` : '') +
          (value !== undefined && value !== '' ? ` value=${JSON.stringify(value)}` : '') + states);
    }
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child) visit(child, depth + (shown ? 1 : 0), shown ? name : parentName);
    }
  };
  for (const node of nodes) if (!byId.has(node.parentId)) visit(node, 0, '');
  return lines.join('\n');
};

class Connection {
  static async open(url, seconds) {
    const connection = new Connection();
    connection.seconds = seconds;
    connection.socket = new WebSocket(url);
    connection.pending = new Map();
    connection.waiters = [];
    connection.nextId = 1;
    connection.socket.onmessage = ({ data }) => connection.receive(JSON.parse(data));
    await new Promise((resolve, reject) => {
      connection.socket.onopen = resolve;
      connection.socket.onerror = () => reject(new Error('the browser refused the connection'));
      setTimeout(() => {
        reject(new Error('the browser did not open the connection'));
        if (connection.socket.readyState === WebSocket.CONNECTING) connection.socket.close();
      }, seconds * 1000).unref();
    });
    connection.socket.onclose = () => {
      for (const { reject } of [...connection.pending.values(), ...connection.waiters]) {
        reject(new Error('the browser closed the connection'));
      }
    };
    return connection;
  }

  receive(message) {
    if (message.id === undefined) {
      this.waiters = this.waiters.filter(waiter => {
        if (waiter.event === message.method) waiter.resolve(message.params);
        return waiter.event !== message.method;
      });
      return;
    }
    const { resolve, reject, timer } = this.pending.get(message.id) ?? {};
    if (!timer) return;
    clearTimeout(timer);
    this.pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`the browser did not answer ${method} in ${this.seconds} seconds`));
      }, this.seconds * 1000).unref();
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  waitFor(event) {
    return new Promise((resolve, reject) => this.waiters.push({ event, resolve, reject }));
  }
}

const run = async (values, positionals) => {
  const [command, ...args] = positionals;
  const need = (count, usage) => {
    if (args.length < count) throw new UsageError(`usage: ${usage}`);
  };
  const json = text => {
    try {
      return JSON.parse(text);
    } catch {
      throw new UsageError(`not JSON: ${text}`);
    }
  };
  const adb = async (...adbArgs) => {
    const { stdout } = await promisify(execFile)(
        'adb', [...(values.device ? ['-s', values.device] : []), ...adbArgs],
        { maxBuffer: 64 * 1024 * 1024 });
    return stdout;
  };
  const get = async url => (await fetch(url,
      { redirect: 'error', signal: AbortSignal.timeout(values.timeout * 1000) })).json();
  const cleanups = [];
  const connections = [];
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      for (const cleanup of cleanups) await cleanup().catch(() => {});
      process.exit(130);
    });
  }
  let endpoint;

  // Another app can listen under the same name and say it is Serenitty. Only the browser itself
  // can give the same random identity to the system, which shows it to adb, and on the socket.
  const isSerenitty = async (base, version) => {
    const dump = await adb('shell', `dumpsys activity provider ${kIdentityProvider}`);
    const expected = dump.match(/Serenitty identity: (\S+)/)?.[1];
    if (!expected) return false;
    const connection = await Connection.open(socketUrl(base, version.webSocketDebuggerUrl), 5);
    connections.push(connection);
    const { identity } = await connection.send('Serenitty.getIdentity');
    return identity === expected;
  };
  const connect = async () => {
    if (endpoint) return endpoint;
    const pid = (await adb('shell', `pidof ${kPackage} || true`)).trim();
    if (!pid) throw new Error('Serenitty is not running. Run the start command first.');
    for (const name of socketNames(await adb('shell', 'cat /proc/net/unix'), pid)) {
      const port = (await adb('forward', 'tcp:0', `localabstract:${name}`)).trim();
      cleanups.push(() => adb('forward', '--remove', `tcp:${port}`));
      const base = `http://127.0.0.1:${port}`;
      const version = await get(`${base}/json/version`).catch(() => ({}));
      if (version['Android-Package'] === kPackage &&
          await isSerenitty(base, version).catch(() => false)) {
        return endpoint = { base, version };
      }
    }
    throw new Error('The browser does not accept control. Turn on "Control from a computer" in ' +
        'Settings > Privacy and security.');
  };
  // Only the path of the answer is used, so it cannot send us to another host.
  const socketUrl = (base, url) => base.replace('http', 'ws') + new URL(url).pathname;
  const open = async url => {
    const connection = await Connection.open(socketUrl((await connect()).base, url), values.timeout);
    connections.push(connection);
    return connection;
  };
  const tabs = async () => {
    const { base } = await connect();
    return (await get(`${base}/json/list`)).filter(t => t.type === 'page');
  };
  const tab = async (id = values.tab) => {
    const found = (await tabs()).find(t => !id || t.id === id);
    if (!found) throw new Error(id ? `no tab ${id}` : 'no tab is open');
    return found;
  };
  const page = async () => open((await tab()).webSocketDebuggerUrl);
  const start = () => adb('shell', `am start -n ${kPackage}/com.google.android.apps.chrome.Main`);
  // A page behind another screen is not drawn, so taps, keys and screenshots would wait forever.
  // shortcut: shows the main window, not a Custom Tab; find the tab's window if that is needed.
  const pageOnScreen = async () => {
    const connection = await page();
    const top = await adb('shell', 'dumpsys activity activities | grep -m1 topResumedActivity');
    if (!top.includes(`${kPackage}/`) || !/\.(Main|ChromeTabbedActivity)\b/.test(top)) {
      await start();
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    await connection.send('Page.bringToFront');
    return connection;
  };
  const browser = async () => open((await connect()).version.webSocketDebuggerUrl);
  const call = async (method, params) => (await browser()).send(`Serenitty.${method}`, params);

  const evaluate = async (connection, expression) => {
    const { result, exceptionDetails } = await connection.send('Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  };
  const kWhere = '({url: location.href, title: document.title})';
  const loading = async (connection, start) => {
    await connection.send('Page.enable');
    const loaded = connection.waitFor('Page.loadEventFired');
    loaded.catch(() => {});  // The command that starts the load may fail first.
    if (await start() === 'loaded') return evaluate(connection, kWhere);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('the page is still loading')), values.timeout * 1000);
    });
    await Promise.race([loaded, timeout]).finally(() => clearTimeout(timer));
    return evaluate(connection, kWhere);
  };
  const element = async (connection, target) => {
    if (/^\d+$/.test(target)) return { backendNodeId: Number(target) };
    const { root } = await connection.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await connection.send('DOM.querySelector',
        { nodeId: root.nodeId, selector: target });
    if (!nodeId) throw new Error(`nothing on the page matches ${target}`);
    return { nodeId };
  };
  const ui = async () => {
    // Some devices print the tree only to a file.
    const file = '/data/local/tmp/serenitty-ui.xml';
    return parseUi(await adb('shell', `uiautomator dump ${file} >/dev/null && cat ${file}; rm -f ${file}`));
  };

  const commands = {
    start: async () => {
      await start();
    },
    tabs: async () => (await tabs()).map(({ id, title, url }) => ({ id, title, url })),
    open: async () => {
      need(1, 'open URL');
      return (await browser()).send('Target.createTarget', { url: args[0] });
    },
    activate: async () => {
      need(1, 'activate TAB');
      await fetch(`${(await connect()).base}/json/activate/${(await tab(args[0])).id}`);
    },
    close: async () => {
      const { id } = await tab(args[0]);
      await fetch(`${(await connect()).base}/json/close/${id}`);
    },
    goto: async () => {
      need(1, 'goto URL');
      const connection = await page();
      return loading(connection, async () => {
        const { errorText, loaderId } = await connection.send('Page.navigate', { url: args[0] });
        if (errorText) throw new Error(errorText);
        // A jump within the page loads nothing.
        if (!loaderId) return 'loaded';
      });
    },
    back: async () => moveInHistory(-1),
    forward: async () => moveInHistory(1),
    reload: async () => {
      const connection = await page();
      return loading(connection, () => connection.send('Page.reload'));
    },
    text: async () => evaluate(await page(), 'document.body?.innerText ?? ""'),
    snapshot: async () => {
      const connection = await page();
      return renderTree((await connection.send('Accessibility.getFullAXTree')).nodes);
    },
    click: async () => {
      need(1, 'click REF|CSS');
      const connection = await pageOnScreen();
      const node = await element(connection, args[0]);
      await connection.send('DOM.scrollIntoViewIfNeeded', node);
      const { quads } = await connection.send('DOM.getContentQuads', node);
      if (!quads.length) throw new Error('the element is not visible');
      const [x1, y1, , , x2, y2] = quads[0];
      await connection.send('Input.synthesizeTapGesture', { x: (x1 + x2) / 2, y: (y1 + y2) / 2 });
    },
    fill: async () => {
      need(2, 'fill REF|CSS TEXT');
      const connection = await page();
      const node = await element(connection, args[0]);
      await connection.send('DOM.focus', node);
      const { object } = await connection.send('DOM.resolveNode', node);
      await connection.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: 'function() {' +
            ' if (this.select) this.select(); else getSelection().selectAllChildren(this); }',
      });
      if (args[1]) await connection.send('Input.insertText', { text: args[1] });
      else await pressKey(connection, 'Backspace');
    },
    press: async () => {
      need(1, 'press KEY');
      await pressKey(await pageOnScreen(), args[0]);
    },
    eval: async () => {
      need(1, 'eval JAVASCRIPT');
      return { value: await evaluate(await page(), args[0]) };
    },
    screenshot: async () => {
      need(1, 'screenshot FILE.png');
      const { data } = await (await pageOnScreen()).send('Page.captureScreenshot');
      await writeFile(args[0], Buffer.from(data, 'base64'));
    },
    pref: async () => {
      const store = values.store;
      const [name, value] = args;
      if (name && (value !== undefined || values.reset)) {
        return call('setPref', { store, name, value: values.reset ? null : json(value) });
      }
      const { prefs } = await call('getPrefs', { store });
      if (!name) return prefs;
      const found = store === 'app' ? prefs[name] :
          name.split('.').reduce((dictionary, key) => dictionary?.[key], prefs);
      if (found === undefined) throw new Error(`no setting ${name} in the store ${store}`);
      return { value: found };
    },
    site: async () => {
      need(1, 'site TYPE [SETTING [URL]]');
      const [type, setting, site] = args;
      return setting ? call('setSiteSetting', { type, setting, site }) : call('getSiteSettings', { type });
    },
    adblock: async () => {
      const [change, value] = args;
      if (!change) return call('getAdblock');
      if (change === 'on' || change === 'off') return call('setAdblock', { enabled: change === 'on' });
      const name = { 'add-list': 'addList', 'remove-list': 'removeList',
        'add-filter': 'addFilter', 'remove-filter': 'removeFilter' }[change];
      if (!name || !value) throw new UsageError('usage: adblock [on|off|add-list URL|...]');
      return call('setAdblock', { [name]: value });
    },
    bookmarks: async () => {
      const [change, first, url, id] = args;
      if (!change) return call('getBookmarks');
      if (change === 'add' && first) return call('addBookmark', { title: first, url, id });
      if (change === 'remove' && first) return call('removeBookmark', { id: first });
      throw new UsageError('usage: bookmarks [add TITLE [URL [FOLDER]] | remove ID]');
    },
    history: async () => values.remove ? call('deleteHistory', { url: values.remove }) :
        call('getHistory', { text: args.join(' ') }),
    action: async () => {
      need(1, 'action NAME');
      return call('runAction', { name: args[0] });
    },
    settings: async () => call('openSettings', { page: args[0] ?? '' }),
    ui: async () => {
      if (args[0] === 'back') return void await adb('shell', 'input keyevent BACK');
      const nodes = await ui();
      if (!args.length) return nodes;
      if (args[0] !== 'tap' || !args[1]) throw new UsageError('usage: ui [tap TEXT | back]');
      const node = nodes.find(n => n.text === args[1]) ?? nodes.find(n => n.text.includes(args[1]));
      if (!node) throw new Error(`nothing on the screen says ${args[1]}`);
      await adb('shell', `input tap ${node.x} ${node.y}`);
    },
    cdp: async () => {
      need(1, 'cdp METHOD [JSON]');
      const connection = values.browser ? await browser() : await page();
      return connection.send(args[0], args[1] ? json(args[1]) : {});
    },
  };
  const moveInHistory = async step => {
    const connection = await page();
    const { currentIndex, entries } = await connection.send('Page.getNavigationHistory');
    const entry = entries[currentIndex + step];
    if (!entry) throw new Error('there is no such page in the history of this tab');
    // A page from the back/forward cache fires no load event.
    await connection.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    return { url: entry.url, title: entry.title };
  };
  const pressKey = async (connection, key) => {
    const code = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38,
      ArrowRight: 39, ArrowDown: 40, PageUp: 33, PageDown: 34, End: 35, Home: 36 }[key];
    if (!code) return connection.send('Input.insertText', { text: key });
    const event = { key, code: key, windowsVirtualKeyCode: code };
    await connection.send('Input.dispatchKeyEvent',
        { type: 'keyDown', ...event, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await connection.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  };

  if (!Object.hasOwn(commands, command)) throw new UsageError(`unknown command: ${command}`);
  try {
    const result = await commands[command]();
    return typeof result === 'string' ? result :
        result === undefined ? 'done' : JSON.stringify(result, null, 2);
  } finally {
    for (const { socket } of connections) socket.close();
    for (const cleanup of cleanups) await cleanup().catch(() => {});
  }
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        device: { type: 'string' },
        tab: { type: 'string' },
        store: { type: 'string', default: 'profile' },
        remove: { type: 'string' },
        timeout: { type: 'string', default: '30' },
        reset: { type: 'boolean' },
        browser: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    console.log(values.help || !positionals.length ? kHelp : clean(await run(values, positionals)));
  } catch (error) {
    console.error(clean(error.stderr || error.message));
    process.exitCode = error instanceof UsageError || error.code?.startsWith?.('ERR_PARSE_ARGS') ? 2 : 1;
  }
}
