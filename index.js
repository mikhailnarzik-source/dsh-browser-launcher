/**
 * Host-часть `dsh-browser-launcher`.
 *
 * Поднимает агентский Chrome — обычный процесс со своим каталогом профиля и
 * портом отладки — и сообщает, запущен ли он. Своей инициативы нет: два
 * маршрута, один вызов процесса. Chrome стартует не через Playwright, поэтому
 * Google не считает его автоматизированным браузером.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-browser-launcher'
export const inject = ['connection']

const START_PATH = '/api/dsh-browser-launcher/start'
const STATUS_PATH = '/api/dsh-browser-launcher/status'

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
]

const PORT = 9222
const HOME_PAGE = 'https://www.google.com/'
const START_TIMEOUT_MS = 30000
const PORTS = [9222, 9223, 9224, 9225]
const POLL_INTERVAL_MS = 400
const MAX_DEVTOOLS_JSON_BYTES = 64 * 1024

/** Путь к Chrome: первый существующий кандидат. */
function findChrome() {
  return CHROME_CANDIDATES.find(candidate => existsSync(candidate)) ?? ''
}

/** Каталог профиля агента: он же используется ручным запуском. */
function profileDir() {
  return join(homedir(), '.dsh', 'browser-profiles', 'agent')
}

/**
 * Проверить, слушает ли кто-то порт отладки.
 * @param port - порт CDP.
 * @returns true, когда порт принимает соединения.
 */
function probe(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(700)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/** Пользовательские агенты DSH/Electron — это не агентский Chrome. */
export function isAgentBrowserVersion(payload) {
  if (payload === null || typeof payload !== 'object') return false
  const browser = typeof payload.Browser === 'string' ? payload.Browser : ''
  const userAgent = typeof payload['User-Agent'] === 'string' ? payload['User-Agent'] : ''
  if (!browser.startsWith('Chrome/')) return false
  return !/Electron|dsh-desktop/i.test(userAgent)
}

/** Проверить, что на порту именно агентский Chrome (а не DSH/Electron). */
async function probeChrome(port) {
  if (!(await probe(port))) return false
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(900) })
    if (!response.ok) return false
    const declared = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > MAX_DEVTOOLS_JSON_BYTES) return false
    const raw = await response.text()
    if (raw.length > MAX_DEVTOOLS_JSON_BYTES) return false
    const payload = JSON.parse(raw)
    return isAgentBrowserVersion(payload)
  } catch {
    return false
  }
}

/** Дождаться, пока именно агентский Chrome откроет порт отладки. */
async function waitForChrome(port, probeBrowser = probeChrome, timeoutMs = START_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await probeBrowser(port)) return true
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  return false
}

/** Аргументы запуска: фиксированный localhost-порт отладки и профиль агента. */
export function chromeArgs(dir, port, homePage = HOME_PAGE) {
  return [
    `--user-data-dir=${dir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    homePage,
  ]
}

/**
 * Запустить Chrome отдельным процессом, не привязывая его к Host.
 * @param chromePath - исполняемый файл браузера.
 * @param dir - каталог профиля.
 * @param port - порт отладки.
 * @returns pid запущенного процесса.
 */
export function launchChrome(chromePath, dir, port) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(chromePath, chromeArgs(dir, port), { detached: true, stdio: 'ignore', windowsHide: false, shell: false })
    } catch (error) {
      resolve({ pid: null, error: error instanceof Error ? error.message : String(error) })
      return
    }
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    // Без обработчика 'error' сбой spawn (нет файла, нет прав) ронял бы
    // весь Host как uncaught exception.
    child.once('error', (error) => {
      void appendLog('start', false, `Chrome не запущен: ${error instanceof Error ? error.message : String(error)}`)
      finish({ pid: null, error: error instanceof Error ? error.message : String(error) })
    })
    child.once('spawn', () => {
      child.on('error', () => {})
      child.unref()
      const pid = child.pid ?? null
      void appendLog('start', true, pid === null ? 'Chrome запущен' : `Chrome запущен, pid ${pid}`)
      finish({ pid, error: null })
    })
  })
}

/** JSON-ответ для маршрута. */
function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}


/** Записать событие в общий журнал плагина. */
async function appendLog(kind, ok, message) {
  try {
    const home = process.env.DSH_HOME
    const base = typeof home === 'string' && home !== '' ? home : join(homedir(), '.dsh')
    const dir = join(base, 'dsh-browser-launcher')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'log.jsonl'), JSON.stringify({ at: new Date().toISOString(), plugin: 'dsh-browser-launcher', kind, ok, text: message }) + '\n', { encoding: 'utf8', flag: 'a' })
  } catch {
    // журнал необязателен
  }
}

export function apply(ctx) {
  const controller = createBrowserController()

  ctx.effect(() => {
    ctx.connection.fetch.register({
      path: STATUS_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => json(await controller.status()),
    })

    ctx.connection.fetch.register({
      path: START_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async () => json(await controller.start()),
    })
  }, 'dsh-browser-launcher: routes')
}

/**
 * Контроллер запуска: один Chrome на все одновременные запросы, проверка
 * окружения и понятные ошибки. Зависимости можно подменить в тестах.
 */
export function createBrowserController(options = {}) {
  const chromePath = options.chromePath ?? findChrome()
  const dir = options.dir ?? profileDir()
  const ports = options.ports ?? PORTS
  const probeBrowser = options.probeChrome ?? probeChrome
  const probePort = options.probe ?? probe
  const launch = options.launch ?? launchChrome
  const timeoutMs = options.timeoutMs ?? START_TIMEOUT_MS
  let starting = null

  const findRunningPort = async () => {
    for (const port of ports) {
      if (await probeBrowser(port)) return port
    }
    return null
  }
  const findFree = async () => {
    for (const port of ports) {
      if (!(await probePort(port))) return port
    }
    return null
  }

  const status = async () => {
    const chromePort = await findRunningPort()
    return {
      ok: true,
      running: chromePort !== null,
      port: chromePort ?? PORT,
      profileDir: dir,
      chromePath,
    }
  }

  const doStart = async () => {
    const chromePort = await findRunningPort()
    if (chromePort !== null) {
      return { ok: true, running: true, already: true, port: chromePort, profileDir: dir, chromePath }
    }
    if (chromePath === '') {
      return { ok: false, running: false, message: 'chrome.exe не найден в стандартных каталогах', chromePath }
    }
    const freePort = await findFree()
    if (freePort === null) {
      return {
        ok: false,
        running: false,
        message: `Порты ${ports.join(', ')} заняты другими приложениями — освободите один из них`,
        chromePath,
      }
    }
    try {
      const launched = await launch(chromePath, dir, freePort)
      const pid = launched?.pid ?? null
      if (launched?.error || pid === null) {
        return {
          ok: false,
          running: false,
          message: `не удалось запустить Chrome: ${launched?.error ?? 'процесс не создан'}`,
          chromePath,
          profileDir: dir,
        }
      }
      const running = await waitForChrome(freePort, probeBrowser, timeoutMs)
      if (!running) {
        return {
          ok: false,
          running: false,
          pid,
          port: freePort,
          message: 'Chrome запущен, но порт отладки не открылся за 30 с — возможно, Chrome не смог открыть профиль',
          chromePath,
          profileDir: dir,
        }
      }
      return { ok: true, running: true, pid, port: freePort, profileDir: dir, chromePath }
    } catch (error) {
      return {
        ok: false,
        running: false,
        message: error instanceof Error ? error.message : String(error),
        chromePath,
      }
    }
  }

  // Повторный клик, пока первый запуск ещё идёт, ждёт тот же результат,
  // а не запускает второй Chrome на тот же порт.
  const start = () => {
    if (starting !== null) return starting
    starting = doStart().finally(() => { starting = null })
    return starting
  }

  return { status, start }
}
