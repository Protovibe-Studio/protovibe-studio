const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');
const fs = require('node:fs');

for (const [target, method, payload] of [
  ['annotation', 'onAnnotationLink', { specId: 's', itemId: 'a' }],
  ['comment', 'onCommentLink', { threadId: 't' }],
]) {
  test(`${target} preload subscribes before announcing readiness, strips IPC event, and cleans up`, () => {
    const ipcRenderer = new EventEmitter();
    const messages = [], received = [];
    const channel = `deeplink:${target}`;
    ipcRenderer.send = name => {
      messages.push(name);
      if (name === channel + 's-ready') ipcRenderer.emit(channel, { secret: true }, payload);
    };
    let api;
    vm.runInNewContext(fs.readFileSync(require.resolve('../src/preload'), 'utf8'), {
      require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } } }),
    });
    const unsubscribe = api[method]((...args) => received.push(args));
    assert.deepEqual(received, [[payload]]);
    unsubscribe();
    ipcRenderer.emit(channel, {}, payload);
    assert.equal(received.length, 1);
    assert.equal(ipcRenderer.listenerCount(channel), 0);
    assert.deepEqual(messages, [channel + 's-ready', channel + 's-not-ready']);
  });
}
