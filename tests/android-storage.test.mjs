import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

test('History keeps the default directory and rejects failed reads, appends and rewrites', async t => {
  const files = new Map()
  const reads = []
  const revoked = []
  const replies = new Map()
  let nextId = 0
  let fail = false
  let directory = 'content://synthetic/first'
  globalThis.window = new EventTarget()
  function send (operation) {
    const id = String(++nextId)
    queueMicrotask(() => {
      replies.set(id, fail ? 'Storage failed' : operation())
      window.dispatchEvent(new Event(`${id}-${fail ? 'reject' : 'resolve'}`))
    })
    return id
  }
  globalThis.fakeStorage = {
    requestDirectoryAccessDialog: () => send(() => directory),
    listFilesInTree: () => '[]',
    createFileInTree: (tree, name) => tree + '/' + name,
    revokePermissionForTree: tree => revoked.push(tree),
    getDirectory: tree => tree,
    restart: () => assert.fail('unexpected restart'),
    readFile (uri) {
      reads.push(uri)
      return send(() => files.get(uri) || '')
    },
    writeFile: (uri, data) => send(() => files.set(uri, data)),
    appendFile: (uri, data) => send(() => files.set(uri, (files.get(uri) || '') + data)),
    getSyncMessage (id) {
      const result = replies.get(id)
      replies.delete(id)
      return result
    }
  }
  const hooks = registerHooks({
    resolve (specifier, context, next) {
      if (specifier === 'android') {
        return { url: 'data:text/javascript,export default globalThis.fakeStorage', shortCircuit: true }
      }
      if (context.parentURL && context.parentURL.includes('/helpers/android/') && specifier.startsWith('./')) {
        return next(specifier + '.js', context)
      }
      return next(specifier, context)
    }
  })
  t.after(() => {
    hooks.deregister()
    delete globalThis.fakeStorage
    delete globalThis.window
  })
  const db = await import('../src/renderer/helpers/android/nedb.js')
  const file = 'history.db'
  assert.equal(await db.readFileAsync(file), '')
  await db.writeFileAsync(file, '59.817')
  await db.appendFileAsync(file, ',121.428')
  assert.equal(await db.readFileAsync(file), '59.817,121.428')
  fail = true
  await assert.rejects(db.readFileAsync(file), /Storage failed/)
  await assert.rejects(db.appendFileAsync(file, ',0'), /Storage failed/)
  await assert.rejects(db.writeFileAsync(file, ''), /Storage failed/)
  fail = false
  assert.equal(await db.readFileAsync(file), '59.817,121.428')
  assert.equal(reads.filter(uri => uri === 'data://data-location.json').length, 1)
  const storage = await import('../src/renderer/helpers/android/storage.js')
  await storage.selectDataDirectory(true)
  const original = directory
  assert.equal(await db.readFileAsync(file), '59.817,121.428')
  directory = 'content://synthetic/second'
  const write = globalThis.fakeStorage.writeFile
  globalThis.fakeStorage.writeFile = (uri, data) => {
    if (uri === 'data://data-location.json') fail = true
    return write(uri, data)
  }
  await assert.rejects(storage.selectDataDirectory(true), /Storage failed/)
  fail = false
  assert.deepEqual(revoked, [])
  assert.equal((await storage.getCurrentDataDirectory()).uri, original)
  assert.equal(await db.readFileAsync(file), '59.817,121.428')
  assert.equal(replies.size, 0)
})
