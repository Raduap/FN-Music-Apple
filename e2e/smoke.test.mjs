// 端到端冒烟测试：启动模拟服务器与打包后的 Electron 应用，走一遍登录、浏览、播放、喜欢、重启恢复。
// 运行：npm run build && npm run test:e2e（Linux 无显示器时用 xvfb-run）
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { _electron } from 'playwright-core'

const require = createRequire(import.meta.url)
const root = join(import.meta.dirname, '..')
const PORT = String(15000 + Math.floor(Math.random() * 5000))
const SERVER = `127.0.0.1:${PORT}`
const userData = mkdtempSync(join(tmpdir(), 'fnm-e2e-'))
let mock, app, win

// 主窗口、悬浮球与悬浮歌词窗口在主进程中的状态
const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ kind: (w.webContents.getURL().includes('ball.html') ? 'ball' : w.webContents.getURL().includes('lyrics.html') ? 'lyrics' : 'main'), visible: w.isVisible() })))
const mainVisible = async () => (await windows()).find((w) => w.kind === 'main')?.visible
const ballVisible = async () => !!(await windows()).find((w) => w.kind === 'ball')?.visible
const lyricsVisible = async () => !!(await windows()).find((w) => w.kind === 'lyrics')?.visible
const closeMain = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('ball.html') && !w.webContents.getURL().includes('lyrics.html')).close())
async function ballPage() {
  for (let i = 0; i < 100; i++) {
    const p = app.windows().find((w) => !w.isClosed() && w.url().includes('ball.html'))
    if (p) return p
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('悬浮球窗口没有出现')
}
async function lyricsPage() {
  for (let i = 0; i < 100; i++) {
    const p = app.windows().find((w) => !w.isClosed() && w.url().includes('lyrics.html'))
    if (p) return p
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('悬浮歌词窗口没有出现')
}
const until = async (fn, msg) => {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)) }
  assert.fail(msg)
}

async function launch() {
  const linuxArgs = process.platform === 'linux' ? [...require('../package.json').build.linux.executableArgs, '--no-sandbox'] : []
  app = await _electron.launch({
    executablePath: require('electron'),
    args: [root, ...linuxArgs],
    env: { ...process.env, NODE_ENV: 'production', FNM_USER_DATA: userData },
  })
  await app.firstWindow()
  // 主窗口（悬浮球是另一个窗口）
  for (let i = 0; i < 100 && !(win = app.windows().find((w) => !w.url().includes('ball.html') && !w.url().includes('lyrics.html'))); i++) await new Promise((r) => setTimeout(r, 100))
  win.setDefaultTimeout(15000)
}

before(async () => {
  // 写请求延迟 500ms，确保界面的乐观更新先于服务器写入完成，能稳定暴露读写竞态
  mock = spawn(process.execPath, [join(root, 'dev/mock-server.js')], { env: { ...process.env, PORT, MOCK_WRITE_DELAY: '500' }, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise((resolve, reject) => {
    mock.stdout.on('data', (d) => String(d).includes('已启动') && resolve())
    mock.on('exit', (c) => reject(new Error('模拟服务器退出：' + c)))
  })
  await launch()
})

after(async () => {
  await app?.close().catch(() => {})
  mock?.kill()
  rmSync(userData, { recursive: true, force: true })
})

test('Linux 悬浮球：最小化后可拖动，并保留位置', { skip: process.platform !== 'linux' }, async () => {
  // CI 的 Xvfb 没有窗口管理器，用隐藏窗口覆盖同一条悬浮球显示路径。
  const setHidden = (hidden) => app.evaluate(({ BrowserWindow }, { hidden, minimize }) => {
    const main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('/index.html'))
    if (hidden) {
      if (minimize) main.minimize()
      else main.hide()
    } else if (minimize) main.restore()
    else main.show()
  }, { hidden, minimize: !process.env.CI })
  const bounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .find((w) => w.webContents.getURL().endsWith('/ball.html'))?.getBounds())
  // Playwright 的鼠标事件不会移动桌面光标，单独为主进程提供确定的屏幕坐标。
  const cursor = (x) => app.evaluate(({ screen }, value) => { screen.getCursorScreenPoint = () => ({ x: value, y: 0 }) }, x)
  await win.getByPlaceholder(/192\.168/).waitFor()
  await until(mainVisible, '最小化前主窗口应已显示')
  await setHidden(true)
  try {
    await until(ballVisible, '最小化后应显示悬浮球')
    const ball = await ballPage()
    const before = await bounds()
    // XWayland 的分数缩放会对窗口坐标取整。
    const atDraggedPosition = async () => Math.abs((await bounds())?.x - (before.x - 36)) <= 2
    const orb = await ball.locator('.orb').boundingBox()
    const x = orb.x + orb.width / 2
    const y = orb.y + orb.height / 2
    await cursor(0)
    await ball.mouse.move(x, y)
    await ball.mouse.down()
    await ball.mouse.move(x - 6, y)
    await ball.locator('.stage[data-dragging]').waitFor()
    await cursor(-36)
    await ball.mouse.move(x - 12, y)
    await until(atDraggedPosition, '拖动后悬浮球应向左移动约 36px')
    await ball.mouse.up()
    await setHidden(false)
    await until(async () => !(await ballVisible()), '恢复主窗口后应隐藏悬浮球')
    await setHidden(true)
    await until(ballVisible, '再次最小化后应显示悬浮球')
    await until(atDraggedPosition, '再次最小化后应保留拖动位置')
  } finally {
    await app.evaluate(({ screen }) => { delete screen.getCursorScreenPoint })
    await setHidden(false)
    await until(async () => !(await ballVisible()), '恢复主窗口后应隐藏悬浮球')
  }
})

test('Linux 悬浮歌词：可拖动、记住位置，锁定后不可移动', { skip: process.platform !== 'linux' }, async () => {
  const setOn = (on) => win.evaluate((value) => window.fn.lyricsSetOn(value), on)
  const setLocked = (clickThrough) => win.evaluate((value) => window.fn.lyricsSetStyle({ clickThrough: value }), clickThrough)
  const bounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .find((w) => w.webContents.getURL().endsWith('/lyrics.html'))?.getBounds())
  const drag = async (page, selector) => {
    const box = await page.locator(selector).boundingBox()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 36, y - 24)
    await page.mouse.up()
  }
  await win.getByPlaceholder(/192\.168/).waitFor()
  await setOn(true)
  try {
    await until(lyricsVisible, '应显示悬浮歌词')
    const before = await bounds()
    await drag(await lyricsPage(), '.ldrag')
    const atDraggedPosition = async () => {
      const next = await bounds()
      return next && Math.abs(next.x - (before.x + 36)) <= 2 && Math.abs(next.y - (before.y - 24)) <= 2
    }
    await until(atDraggedPosition, '悬浮歌词应随指针移动')
    await setOn(false)
    await until(async () => !(await lyricsVisible()), '应隐藏悬浮歌词')
    await setOn(true)
    await until(lyricsVisible, '应重新显示悬浮歌词')
    await until(atDraggedPosition, '应保留拖动位置')

    await setLocked(true)
    const page = await lyricsPage()
    await page.locator('.lw.locked').waitFor()
    await drag(page, '.lc')
    assert.ok(await atDraggedPosition(), '锁定时拖动不应改变位置')
  } finally {
    await setLocked(false)
    await setOn(false)
  }
})

test('NAS 账号登录（OAuth）', async () => {
  await win.getByPlaceholder(/192\.168/).fill(SERVER)
  await win.getByText('已找到 MOCK-NAS').waitFor()
  const [oauth] = await Promise.all([app.waitForEvent('window'), win.getByRole('button', { name: '使用 NAS 账号登录' }).click()])
  await oauth.getByPlaceholder('用户名').fill('admin')
  await oauth.getByPlaceholder('密码').fill('x')
  await oauth.getByRole('button', { name: '登录' }).click()
  await win.getByRole('heading', { name: '主页' }).waitFor()
  await win.getByText('最近添加').first().waitFor()
})

test('浏览歌曲并播放', async () => {
  await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '歌曲', exact: true }).click()
  await win.getByRole('heading', { name: '歌曲' }).waitFor()
  const first = win.getByRole('row').nth(1)
  const title = await first.locator('.t1').innerText()
  await first.dblclick()
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.locator('.pb-title').getByText(title, { exact: true }).waitFor()
  await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
  await win.waitForFunction(() => !document.title.startsWith('⏸') && document.title !== '飞牛音乐')
})

test('歌词面板显示同步歌词', async () => {
  await win.keyboard.press('Control+L')
  await win.locator('.sidepanel .lyrics.synced .lyric-line').first().waitFor()
  await win.keyboard.press('Control+L')
})

test('悬浮歌词：播放栏按钮可开关浮窗', async () => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  const btn = bar.getByRole('button', { name: '开启悬浮歌词' })
  await btn.click()
  await until(lyricsVisible, '开启后应出现悬浮歌词窗口')
  const lp = await lyricsPage()
  lp.setDefaultTimeout(15000)
  await lp.locator('.lc').waitFor()
  // 当前句 + 译文两层都应显示（默认双语歌词显示译文）
  await lp.locator('.lmain').waitFor()
  // 关闭
  await bar.getByRole('button', { name: '关闭悬浮歌词' }).click()
  await until(async () => !(await lyricsVisible()), '关闭后应销毁悬浮歌词窗口')
})

test('喜欢歌曲后出现在“喜欢的歌曲”中', async () => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  const title = await bar.locator('.pb-title').innerText()
  await bar.getByRole('button', { name: '喜欢', exact: true }).click()
  await bar.getByRole('button', { name: '取消喜欢' }).waitFor()
  await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '喜欢的歌曲' }).click()
  await win.locator('.songlist .t1').getByText(title, { exact: true }).waitFor()
})

test('最近播放页面显示播放历史并支持移除', async () => {
  const nav = win.getByRole('navigation', { name: '主导航' })
  await nav.getByRole('link', { name: '最近播放' }).click()
  await win.getByRole('heading', { name: '最近播放' }).waitFor()
  const row = win.locator('.songlist [role="row"]').nth(1)
  const title = await row.locator('.t1').innerText()
  await row.click({ button: 'right' })
  await win.getByRole('menuitem', { name: '从最近播放中移除' }).click()
  await win.locator('.songlist .t1').getByText(title, { exact: true }).waitFor({ state: 'detached' })
})

test('搜索', async () => {
  await win.keyboard.press('Control+F')
  await win.keyboard.type('周杰伦')
  await win.getByRole('heading', { name: /周杰伦/ }).waitFor()
  await win.locator('.artist-card, .card').first().waitFor()
})

test('切换页面后立刻搜索，输入不丢字；离开搜索页后清空搜索框', async () => {
  // 回归：路由切换以 transition 提交，晚到的“清空搜索框”曾吞掉刚输入的字
  const nav = win.getByRole('navigation', { name: '主导航' })
  const input = win.locator('[data-search-input]')
  for (let i = 0; i < 6; i++) {
    const q = i % 2 ? '林俊杰' : '陈奕迅' // 每次搜不同的词：离开上一个搜索页时，新输入不能被“清空搜索框”吞掉
    await nav.getByRole('link', { name: i % 2 ? '歌曲' : '专辑', exact: true }).click()
    await win.keyboard.press('Control+F')
    await win.keyboard.type(q)
    assert.equal(await input.inputValue(), q, `第 ${i + 1} 次输入被清空`)
    await win.getByRole('heading', { name: `“${q}”的搜索结果` }).waitFor()
    assert.equal(await input.inputValue(), q, '跳到搜索页后应保留输入')
  }
  await nav.getByRole('link', { name: '主页', exact: true }).click()
  await win.getByRole('heading', { name: '主页' }).waitFor()
  await until(async () => (await input.inputValue()) === '', '离开搜索页后应清空搜索框')
})

test('重启后保持登录并恢复播放队列与位置', async () => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.getByRole('slider', { name: '播放进度' }).focus()
  await win.keyboard.press('PageUp') // 前进 20 秒
  await bar.getByRole('button', { name: '暂停', exact: true }).click()
  await bar.getByRole('button', { name: '播放', exact: true }).waitFor()
  const title = await bar.locator('.pb-title').innerText()
  await app.close()

  await launch()
  const bar2 = win.getByRole('contentinfo', { name: '播放器' })
  await bar2.locator('.pb-title').getByText(title, { exact: true }).waitFor()
  const pos = await bar2.locator('.pb-time').first().innerText()
  const [m, s] = pos.split(':').map(Number)
  assert.ok(m * 60 + s >= 15, `播放位置应已恢复，实际为 ${pos}`)
  await bar2.getByRole('button', { name: '播放', exact: true }).click()
  await bar2.getByRole('button', { name: '暂停', exact: true }).waitFor()
})

test('封面磁盘缓存：重启后不再向 NAS 请求已显示过的封面', async () => {
  const mockCovers = (method = 'GET') => fetch(`http://${SERVER}/__mock/covers`, { method }).then((r) => r.json())
  // 专辑页首屏中已显示出来的封面（coverId@尺寸）
  const openAlbums = async () => {
    await win.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '专辑', exact: true }).click()
    await win.getByRole('heading', { name: '专辑' }).waitFor()
    await win.waitForFunction(() => document.querySelectorAll('.grid .cover img.loaded').length >= 8)
    return win.evaluate(() => [...document.querySelectorAll('.grid .cover')].filter((c) => c.querySelector('img.loaded')).map((c) => c.dataset.cover))
  }

  const shown = await openAlbums()
  const requested = await mockCovers()
  for (const k of shown) assert.ok(requested.includes(k), `首次显示的封面应来自 NAS：${k}`)

  await mockCovers('DELETE')
  await app.close()
  await launch()
  const shownAgain = await openAlbums()
  const both = shownAgain.filter((k) => shown.includes(k))
  assert.ok(both.length >= 4, `重启后应再次显示之前的封面，实际只有 ${both.length} 张`)
  // 重启前显示过的封面都应来自磁盘缓存；NAS 只会收到之前没显示过的封面请求
  const refetched = (await mockCovers()).filter((k) => shown.includes(k))
  assert.deepEqual(refetched, [], '已缓存的封面不应再向 NAS 请求')
  // 恢复播放，供后面的托盘测试使用
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.getByRole('button', { name: '播放', exact: true }).click()
  await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
})

test('外观：切换主题色与壁纸（含自选图片），重启后保持', async () => {
  const cssVar = (name) => win.evaluate((n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(), name)
  const openPanel = async () => {
    await win.getByRole('button', { name: '账户菜单' }).click()
    await win.getByText('外观、主题色与壁纸…').click()
    return win.getByRole('dialog', { name: '外观' })
  }
  // 文件对话框无法自动操作，用桩代替：选中应用图标作为壁纸
  const stubDialog = () => app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }) }, join(root, 'build/icon.png'))

  let panel = await openPanel()
  await panel.getByRole('radio', { name: '墨绿' }).click()
  assert.equal(await win.evaluate(() => document.documentElement.dataset.palette), 'green')
  assert.equal(await cssVar('--accent'), '#0f7a5a')

  await panel.getByRole('radio', { name: '极光' }).click()
  await win.locator('.wallpaper.wp-aurora').waitFor({ state: 'attached' })
  assert.ok(await win.locator('.root.wp').count(), '有壁纸时界面应切换为半透明')

  await stubDialog()
  await panel.getByRole('radio', { name: '选择图片…' }).click()
  await until(async () => /^url\("blob:/.test(await win.locator('.wallpaper').evaluate((el) => el.style.backgroundImage)), '应显示自选图片壁纸')
  await panel.getByRole('radio', { name: '自选图片' }).waitFor()
  await win.keyboard.press('Escape')
  await panel.waitFor({ state: 'detached' })

  // 重启后主题色与自选壁纸都还在
  await app.close()
  await launch()
  await win.getByRole('contentinfo', { name: '播放器' }).waitFor()
  assert.equal(await win.evaluate(() => document.documentElement.dataset.palette), 'green')
  await until(async () => /^url\("blob:/.test((await win.locator('.wallpaper').evaluate((el) => el.style.backgroundImage).catch(() => '')) || ''), '重启后应保留自选壁纸')

  // 恢复默认，并移除自选图片
  panel = await openPanel()
  await panel.getByRole('button', { name: '移除自选图片' }).click()
  await win.locator('.wallpaper').waitFor({ state: 'detached' })
  await panel.getByRole('radio', { name: '经典红' }).click()
  assert.equal(await cssVar('--accent'), '#fa233b')
  await panel.getByRole('button', { name: '完成' }).click()

  // 恢复播放，供后面的测试使用
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  await bar.getByRole('button', { name: '播放', exact: true }).click()
  await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
})

test('悬浮球：显示当前歌曲，并能控制播放', async (t) => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  const title = await bar.locator('.pb-title').innerText()
  assert.equal(await ballVisible(), false, '默认只在主窗口隐藏时显示')

  await win.evaluate(() => window.fn.setPrefs({ ballMode: 'always' }))
  t.after(() => win.evaluate(() => window.fn.setPrefs({ ballMode: 'hidden' })).catch(() => {}))
  const ball = await ballPage()
  await until(ballVisible, '“始终显示”时应显示悬浮球')
  ball.setDefaultTimeout(15000)
  await ball.locator('.title').getByText(title, { exact: true }).waitFor()

  // 悬停展开，用面板上的按钮控制主窗口里的播放器
  await ball.locator('.orb').hover()
  await ball.locator('.stage[data-expanded]').waitFor()
  const poll = { polling: 250 }
  await ball.getByRole('button', { name: '暂停', exact: true }).click()
  await win.waitForFunction(() => document.title.startsWith('⏸'), null, poll)
  await ball.getByRole('button', { name: '播放', exact: true }).click()
  await win.waitForFunction(() => !document.title.startsWith('⏸'), null, poll)

  const favBefore = await bar.getByRole('button', { name: /喜欢/ }).getAttribute('aria-pressed')
  await ball.locator('.ctrl.fav').click()
  await until(async () => (await bar.getByRole('button', { name: /喜欢/ }).getAttribute('aria-pressed')) !== favBefore, '应切换“喜欢”')

  await ball.getByRole('button', { name: '下一首' }).click()
  await until(async () => (await bar.locator('.pb-title').innerText()) !== title, '应切到下一首')
  const next = await bar.locator('.pb-title').innerText()
  await ball.locator('.title').getByText(next, { exact: true }).waitFor()

  // 滚轮调音量
  const volume = () => win.evaluate(() => JSON.parse(localStorage.getItem('fnm:volume')) ?? 0.8) // 未调过音量时为默认值 0.8
  const vol = await volume()
  await ball.locator('.orb').hover()
  await ball.mouse.wheel(0, 120)
  await until(async () => (await volume()) < vol, '滚轮向下应降低音量')
  await ball.locator('.hud').waitFor()

  // 恢复默认：主窗口可见时隐藏
  await win.evaluate(() => window.fn.setPrefs({ ballMode: 'hidden' }))
  await until(async () => !(await ballVisible()), '“主窗口隐藏时显示”且主窗口可见时应隐藏悬浮球')
})

test('关闭窗口后停留在托盘，音乐继续播放', async () => {
  const info = await win.evaluate(() => window.fn.trayInfo())
  assert.ok(info.available, '应已创建托盘图标')
  await win.evaluate(() => window.fn.setPrefs({ closeToTray: true }))
  await win.waitForFunction(() => !document.title.startsWith('⏸') && document.title !== '飞牛音乐')

  await closeMain()
  assert.equal(await mainVisible(), false, '窗口应隐藏而不是关闭')
  // 默认“主窗口隐藏时显示”悬浮球
  await until(ballVisible, '主窗口隐藏后应显示悬浮球')
  // 窗口隐藏后 requestAnimationFrame 不再触发，waitForFunction 必须改用定时轮询
  const poll = { polling: 250 }
  const before = await win.evaluate(() => document.querySelector('.pb-time').textContent)
  await win.waitForFunction((t) => document.querySelector('.pb-time').textContent !== t, before, poll)

  // 托盘菜单的“暂停”：主进程向渲染进程发送播放控制命令
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('ball.html') && !w.webContents.getURL().includes('lyrics.html')).webContents.send('player:command', 'toggle'))
  await win.waitForFunction(() => document.title.startsWith('⏸'), null, poll)

  // 再次启动应用（第二个实例）时调出窗口
  await app.evaluate(({ app }) => app.emit('second-instance'))
  assert.equal(await mainVisible(), true)
  await until(async () => !(await ballVisible()), '主窗口显示后应隐藏悬浮球')
})

// 回归：悬浮球隐藏再显示后（点圆球打开主窗口、再关掉主窗口），按钮和拖动都失效
test('悬浮球：主窗口反复显示 / 隐藏后，悬浮球仍可控制', async () => {
  const bar = win.getByRole('contentinfo', { name: '播放器' })
  const poll = { polling: 250 }
  const ballBounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('ball.html'))?.getBounds())
  const nextOnBall = async () => {
    const ball = await ballPage()
    ball.setDefaultTimeout(15000)
    await ball.locator('.orb').hover()
    await ball.locator('.stage[data-expanded]').waitFor()
    const title = await bar.locator('.pb-title').innerText()
    await ball.getByRole('button', { name: '下一首' }).click()
    await until(async () => (await bar.locator('.pb-title').innerText()) !== title, '悬浮球的“下一首”应切歌')
    const playing = await win.evaluate(() => !document.title.startsWith('⏸'))
    await ball.locator('.ctrl.main').click()
    await win.waitForFunction((p) => document.title.startsWith('⏸') === p, playing, poll)
    return ball
  }

  let lastBounds = null
  for (let round = 0; round < 3; round++) {
    await closeMain()
    await until(ballVisible, `第 ${round + 1} 次隐藏主窗口后应显示悬浮球`)
    const before = await ballBounds()
    const ball = await nextOnBall()
    // 点圆球打开主窗口：悬浮球随之隐藏
    await ball.locator('.orb').click()
    await until(mainVisible, '点击圆球应打开主窗口')
    // Windows 上透明窗口隐藏再显示后鼠标转发会失效，所以悬浮球隐藏时必须销毁窗口、下次重新创建
    await until(async () => !(await windows()).some((w) => w.ball), '悬浮球隐藏时应销毁窗口')
    if (round) assert.deepEqual(lastBounds, before, '重新创建后应留在原位置')
    lastBounds = before
  }
  await closeMain()
  await until(ballVisible, '再次隐藏主窗口后应显示悬浮球')
  await nextOnBall()
  await app.evaluate(({ app }) => app.emit('second-instance'))
  await until(async () => !(await ballVisible()), '主窗口显示后应隐藏悬浮球')
})

test('关闭“最小化到托盘”后，关闭窗口即退出', async () => {
  await win.evaluate(() => window.fn.setPrefs({ closeToTray: false }))
  const exited = new Promise((resolve) => app.process().once('exit', resolve))
  await closeMain()
  await exited // 悬浮球窗口不应让应用继续留在后台
})
