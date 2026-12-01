/**
 * Объявление данных плагина в манифесте: `dsh.profile.files`.
 *
 * Правило P1-1: в манифесте объявляются только постоянные файлы данных
 * плагина, которые имеет смысл переносить между устройствами, — без секретов и
 * без состояния устройства. У dsh-browser-launcher таких файлов нет:
 *   • `~/.dsh/browser-profiles/agent` — профиль Chrome (cookie, входы на сайты),
 *     это состояние устройства, переносить его нельзя;
 *   • `~/.dsh/dsh-browser-launcher/log.jsonl` — диагностический журнал запусков
 *     (время, результат, pid), а не пользовательские данные;
 *   • настроек у плагина нет: путь к Chrome, порт и каталог профиля вычисляются
 *     по умолчанию (README, «Ограничения и безопасность»).
 * Поэтому `dsh.profile.files` — пустой массив, а тесты сторожат эту границу.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const ROOT = new URL('../', import.meta.url)
const readText = rel => readFile(new URL(rel, ROOT), 'utf8')

const MANIFEST_TEXT = await readText('package.json')
const MANIFEST = JSON.parse(MANIFEST_TEXT)
const FILES = MANIFEST.dsh?.profile?.files

const MERGES = new Set(['byId', 'replace', 'byKey'])
/** Секреты и состояние устройства в объявления не попадают. */
const FORBIDDEN = [/token/i, /credential/i, /secret/i, /password/i, /browser-profiles/i, /\.dsh/i]

test('package.json: валидный JSON, UTF-8 без BOM, отступ 2', () => {
  assert.ok(!MANIFEST_TEXT.startsWith('\uFEFF'), 'запрещён BOM')
  assert.ok(!MANIFEST_TEXT.includes('\u0000'), 'запрещены нулевые байты')
  assert.equal(typeof MANIFEST, 'object')
  for (const line of MANIFEST_TEXT.split(/\r?\n/)) {
    const match = /^( +)\S/.exec(line)
    if (match !== null) assert.equal(match[1].length % 2, 0, `отступ не кратен 2: ${JSON.stringify(line)}`)
  }
})

test('существующие части dsh сохранены', () => {
  assert.equal(MANIFEST.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(MANIFEST.dsh.client.platform, 'web')
  assert.ok(Array.isArray(MANIFEST.dsh.client.inject) && MANIFEST.dsh.client.inject.length > 0, 'client.inject на месте')
  assert.equal(typeof MANIFEST.name, 'string')
  assert.equal(typeof MANIFEST.version, 'string')
})

test('dsh.profile.files — массив', () => {
  assert.ok(Array.isArray(FILES), 'dsh.profile.files должен быть массивом')
})

test('элементы dsh.profile.files валидны по схеме {path, merge, schema, limit}', () => {
  for (const [index, entry] of FILES.entries()) {
    assert.equal(typeof entry, 'object', `#${index}: элемент — объект`)
    assert.ok(entry !== null && !Array.isArray(entry), `#${index}: элемент — объект`)
    assert.equal(typeof entry.path, 'string', `#${index}: path — строка`)
    assert.ok(entry.path.length > 0, `#${index}: path не пустой`)
    assert.ok(!entry.path.startsWith('/') && !entry.path.includes('..'), `#${index}: path относительный`)
    assert.ok(!entry.path.startsWith('\uFEFF'), `#${index}: path без BOM`)
    assert.match(entry.path, /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/, `#${index}: path — относительный путь без абсолютных частей`)
    assert.ok(MERGES.has(entry.merge), `#${index}: merge из byId|replace|byKey`)
    assert.equal(entry.schema, 1, `#${index}: schema === 1`)
    assert.ok(Number.isInteger(entry.limit) && entry.limit > 0, `#${index}: limit — целое > 0`)
  }
})

test('объявленные файлы упоминаются в коде плагина', async () => {
  const sources = [await readText('index.js'), await readText('client.js')].join('\n')
  for (const entry of FILES) {
    const name = entry.path.split('/').pop()
    assert.ok(sources.includes(name), `файл ${entry.path} не упоминается в коде плагина`)
  }
})

test('секреты и состояние устройства не объявлены', () => {
  for (const entry of FILES) {
    for (const pattern of FORBIDDEN) {
      assert.ok(!pattern.test(entry.path), `запрещённый путь в объявлении: ${entry.path}`)
    }
  }
})

test('переносимых файлов данных нет — массив пуст осознанно', async () => {
  const index = await readText('index.js')
  // Основание решения: оба файла существуют в коде, но не переносятся.
  assert.ok(index.includes('browser-profiles'), 'профиль Chrome — состояние устройства')
  assert.ok(index.includes('log.jsonl'), 'журнал запусков — диагностика, а не данные профиля')
  assert.deepEqual(FILES, [], 'у плагина нет файлов данных для переноса между устройствами')
})
