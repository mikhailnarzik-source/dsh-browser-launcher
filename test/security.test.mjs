/**
 * Аудит запуска браузера: порт отладки только на localhost, безопасный spawn
 * без падения Host, один запуск на одновременные клики, честный статус при
 * ошибках и доступность (focus-visible, role=alert, понятный текст ошибки).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { chromeArgs, createBrowserController, launchChrome } from '../index.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('chromeArgs: порт отладки слушает только 127.0.0.1', () => {
  const args = chromeArgs('C:\\profiles\\agent', 9223)
  assert.ok(args.includes('--user-data-dir=C:\\profiles\\agent'))
  assert.ok(args.includes('--remote-debugging-port=9223'))
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'), 'явный localhost-адрес отладки')
  assert.equal(args[args.length - 1], 'https://www.google.com/')
})

test('launchChrome: ошибка spawn не роняет процесс, а возвращается результатом', async () => {
  const missing = join(ROOT, 'test', 'no-such-chrome-binary.exe')
  const result = await launchChrome(missing, join(ROOT, 'test'), 9222)
  assert.equal(result.pid, null)
  assert.equal(typeof result.error, 'string')
  assert.ok(result.error.length > 0)
})

test('контроллер: одновременные start() запускают Chrome один раз', async () => {
  let launches = 0
  let launched = false
  const controller = createBrowserController({
    chromePath: 'fake-chrome.exe',
    dir: 'fake-profile',
    ports: [9333],
    probe: async () => false,
    probeChrome: async () => launched,
    launch: async () => {
      launches += 1
      await new Promise((resolve) => setTimeout(resolve, 30))
      launched = true
      return { pid: 4242, error: null }
    },
    timeoutMs: 2000,
  })
  const [first, second] = await Promise.all([controller.start(), controller.start()])
  assert.equal(launches, 1, 'второй одновременный клик не запускает второй Chrome')
  assert.equal(first.ok, true)
  assert.equal(first.running, true)
  assert.equal(first.pid, 4242)
  assert.equal(first.port, 9333)
  assert.equal(second.pid, 4242)
  const status = await controller.status()
  assert.equal(status.running, true)
  assert.equal(status.port, 9333)
})

test('контроллер: уже запущенный Chrome не дублируется', async () => {
  let launches = 0
  const controller = createBrowserController({
    chromePath: 'fake-chrome.exe',
    dir: 'fake-profile',
    ports: [9222, 9223],
    probe: async () => false,
    probeChrome: async (port) => port === 9223,
    launch: async () => { launches += 1; return { pid: 1, error: null } },
  })
  const result = await controller.start()
  assert.equal(launches, 0)
  assert.equal(result.ok, true)
  assert.equal(result.already, true)
  assert.equal(result.port, 9223)
})

test('контроллер: сбой spawn и неоткрывшийся порт дают понятную ошибку', async () => {
  const failed = createBrowserController({
    chromePath: 'fake-chrome.exe',
    dir: 'fake-profile',
    ports: [9333],
    probe: async () => false,
    probeChrome: async () => false,
    launch: async () => ({ pid: null, error: 'ENOENT: no such file' }),
  })
  const result = await failed.start()
  assert.equal(result.ok, false)
  assert.equal(result.running, false)
  assert.match(result.message, /не удалось запустить Chrome: ENOENT/)

  const noPort = createBrowserController({
    chromePath: 'fake-chrome.exe',
    dir: 'fake-profile',
    ports: [9333],
    probe: async () => false,
    probeChrome: async () => false,
    launch: async () => ({ pid: 77, error: null }),
    timeoutMs: 30,
  })
  const timedOut = await noPort.start()
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.running, false)
  assert.match(timedOut.message, /порт отладки не открылся/)
})

/* --- UI ------------------------------------------------------------------ */

const hooks = []
let cursor = 0
const statefulReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children },
  }),
  useState(initial) {
    const index = cursor
    cursor += 1
    if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
    return [hooks[index], (value) => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }]
  },
  useEffect() {},
  useCallback(fn) { return fn },
  useRef(value) { return { current: value } },
}

function render(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(render)
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node.type === 'function') return render(node.type(node.props ?? {}))
  const raw = node.props?.children
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw.flat(Infinity) : [raw]
  return { type: node.type, props: node.props ?? {}, children: list.map(render) }
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return }
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function find(node, predicate) {
  const found = []
  walk(node, (element) => { if (predicate(element)) found.push(element) })
  return found
}

function texts(node, found = []) {
  if (typeof node === 'string') { found.push(node); return found }
  if (node === null || node === undefined) return found
  if (Array.isArray(node)) { for (const item of node) texts(item, found); return found }
  for (const child of node.children) texts(child, found)
  return found
}

test('client: ошибка запуска показывается человеческим текстом, focus-visible и role=alert', async () => {
  hooks.length = 0
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const captured = {}
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (options) => { captured.options = options } },
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    },
    console: { error() {}, warn() {}, log() {} },
    fetch: async (path) => {
      if (String(path).includes('/start')) return { ok: true, json: async () => ({ ok: false, running: false, message: 'boom' }) }
      return { ok: true, json: async () => ({ ok: true, running: false }) }
    },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const module = captured.options.factory((name) => {
    if (name === 'react') return statefulReact
    throw new Error(`неожиданный модуль ${name}`)
  })
  const registered = []
  const dictionaries = {}
  module.apply({
    locale: {
      register(_ns, maps) { Object.assign(dictionaries, maps) },
      bind: () => (key) => key,
    },
    effect(callback) { callback(); return () => {} },
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      inject(_name, callback) { return callback() },
      register(options, component) { registered.push({ options, component }); return () => {} },
    },
  })
  assert.equal(typeof dictionaries.ru.failedHint, 'string')
  assert.equal(typeof dictionaries.en.failedHint, 'string')
  assert.equal(typeof dictionaries.ru.statusFailed, 'string')
  assert.equal(typeof dictionaries.en.statusFailed, 'string')
  assert.ok(dictionaries.en.statusStarting.length > 0)

  const main = registered.find((entry) => entry.options.name === 'main')
  const rerender = () => { cursor = 0; return render(main.component({})) }
  let tree = rerender()
  const css = find(tree, (node) => node.type === 'style').map((node) => texts(node).join('')).join('\n')
  assert.match(css, /\[data-browser-launcher\]:focus-visible/, 'focus-visible для карточки запуска')
  assert.match(css, /\[data-dsh-bl-primary\]:focus-visible/, 'focus-visible для основной кнопки')

  const launchButton = find(tree, (node) => node.type === 'button' && node.props?.['data-dsh-bl-primary'] === 'launch')[0]
  assert.ok(launchButton, 'основная кнопка запуска есть')
  launchButton.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  tree = rerender()
  const alert = find(tree, (node) => node.props?.role === 'alert' && texts(node).join('') === 'boom')[0]
  assert.ok(alert, 'ошибка объявляется через role=alert')
  assert.ok(texts(tree).join(' ').includes('statusFailed'), 'текст статуса при ошибке — человеческий')
})

async function mountClient(fetchImpl) {
  hooks.length = 0
  cursor = 0
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const captured = {}
  const sandbox = {
    window: {
      __ModuleLoader__: { load: (options) => { captured.options = options } },
      addEventListener() {},
      removeEventListener() {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    },
    console: { error() {}, warn() {}, log() {} },
    fetch: fetchImpl,
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const module = captured.options.factory((name) => {
    if (name === 'react') return statefulReact
    throw new Error(`неожиданный модуль ${name}`)
  })
  const registered = []
  const dictionaries = {}
  module.apply({
    locale: {
      register(_ns, maps) { Object.assign(dictionaries, maps) },
      bind: () => (key) => key,
    },
    effect(callback) { callback(); return () => {} },
    sidebarRightTabs: { register: () => () => {} },
    slots: {
      inject(_name, callback) { return callback() },
      register(options, component) { registered.push({ options, component }); return () => {} },
    },
  })
  const main = registered.find((entry) => entry.options.name === 'main')
  return {
    main,
    registered,
    dictionaries,
    rerender: () => { cursor = 0; return render(main.component({})) },
  }
}

test('client: сбой проверки статуса показывает failed, а успешная проверка очищает ошибку', async () => {
  let statusMode = 'fail'
  const { rerender } = await mountClient(async (path) => {
    if (String(path).includes('/status')) {
      if (statusMode === 'fail') throw new Error('probe-down')
      return { ok: true, json: async () => ({ ok: true, running: false, port: 9222, profileDir: 'profile' }) }
    }
    throw new Error(`unexpected ${path}`)
  })
  let tree = rerender()
  const statusChip = () => find(tree, (node) => node.props?.['data-dsh-bl-chip'] === 'status')[0]
  const refreshButton = () => find(tree, (node) => node.props?.['data-dsh-bl-refresh'] === 'refresh')[0]
  assert.deepEqual(texts(statusChip()), ['checking'], 'до ответа проверки — Checking…, а не Not running')
  assert.equal(refreshButton().props.disabled, true, 'кнопка проверки заблокирована на время запроса')

  refreshButton().props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  tree = rerender()
  assert.deepEqual(texts(statusChip()), ['failed'], 'сбой проверки — failed, а не idle')
  const alert = find(tree, (node) => node.props?.role === 'alert')[0]
  assert.ok(alert, 'ошибка проверки объявляется через role=alert')
  assert.match(texts(alert).join(' '), /probe-down/)
  assert.equal(refreshButton().props.disabled, false, 'после проверки кнопка снова доступна')

  statusMode = 'ok'
  refreshButton().props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  tree = rerender()
  assert.deepEqual(texts(statusChip()), ['idle'], 'успешная проверка показывает реальное состояние')
  assert.equal(find(tree, (node) => node.props?.role === 'alert').length, 0, 'успешная проверка убирает прошлую ошибку')
})

test('client: карточка запуска объявляет статус и заблокирована во время проверки', async () => {
  const context = await mountClient(async () => {
    throw new Error('unexpected request')
  })
  const entry = context.registered.find((item) => item.options.name === 'sidebar.right.tab.guide.entry')
  const card = render(entry.component({ title: 'Запустить браузер', description: 'Chrome' }))
  assert.equal(card.type, 'button')
  assert.equal(card.props.disabled, true, 'во время проверки карточка disabled')
  assert.equal(card.props['aria-busy'], 'true', 'во время проверки карточка помечена aria-busy')
  const chip = find(card, (node) => node.props?.['data-dsh-bl-chip'] === 'state')[0]
  assert.ok(chip, 'статус-чип карточки на месте')
  assert.equal(chip.props.role, 'status', 'статус карточки — role=status')
  assert.equal(chip.props['aria-live'], 'polite', 'изменение статуса озвучивается')
  assert.deepEqual(texts(chip), ['checking'])
})
