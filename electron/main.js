const { app, BrowserWindow, ipcMain, protocol, net, session, safeStorage, nativeTheme, shell, nativeImage, dialog } = require('electron')
const path = require('path')
const fs = require('fs')
const { sha256, newDeviceId, normalizeBase, hostOf, authx, abortAfter, streamWithIdle, friendlyError } = require('./util')
const { createTray, BALL_MODES } = require('./tray')
const { createBall } = require('./ball')
const { createLyrics } = require('./lyricsWindow')
const { createCoverCache, coverKey } = require('./coverCache')

const isDev = process.env.NODE_ENV === 'development'
// 自定义数据目录（自动化测试用，让每次测试都从干净的状态开始）
if (process.env.FNM_USER_DATA) app.setPath('userData', path.resolve(process.env.FNM_USER_DATA))

// 默认 User-Agent 含应用名「飞牛音乐」（中文），飞牛 NAS 的网关遇到非 ASCII 请求头会直接返回 HTTP 500，
// 因此必须在 ready 之前改成纯 ASCII。
app.userAgentFallback = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36 FNMusic/${app.getVersion()}`

// 自定义协议：渲染进程所有请求（接口 / 封面 / 音频流）都经 fnm://srv/... 转发到飞牛，
// 由主进程统一附带 music-token Cookie，渲染进程永远拿不到凭证。
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'fnm',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, bypassCSP: true },
  },
])

// ---------- 会话状态 ----------
// mode: 'nas'  —— fnOS 系统账号，经 OAuth 授权登录（/user/auth-login）
//       'password' —— 飞牛音乐独立账号，用户名密码登录（/user/password-login）
const state = {
  base: '', // 例如 http://192.168.1.10:5666/music
  mode: 'nas',
  token: '',
  deviceId: '',
  username: '',
  password: '',
  playing: false, // 由 player:state 同步，供音频流空闲判定：用户暂停时不掐断流
}

const storeFile = () => path.join(app.getPath('userData'), 'session.bin')
const prefsFile = () => path.join(app.getPath('userData'), 'prefs.json')
const OAUTH_PARTITION = 'persist:fnos-oauth'

// NAS 常用自签名证书。只对用户填写的服务器（以及它的 fnOS 登录页）放行，其他网站照常校验证书
const trustedHosts = new Set()
const trustHost = (url) => { const h = hostOf(url); if (h) trustedHosts.add(h) }
const verifyCert = (req, cb) => cb(trustedHosts.has(String(req.hostname).toLowerCase().replace(/^\[(.*)\]$/, '$1')) ? 0 : -3)

// 各类请求的超时（毫秒）。服务器卡住时必须主动中止，否则会一直占用
// Chromium 对同一主机的连接池（HTTP/1.1 约 6 条），把其它无关请求也拖垮。
const TIMEOUT = {
  api: 15000,   // 普通 JSON 接口：覆盖到响应体读取完成
  cover: 30000, // 封面（NAS 现场生成缩略图可能较慢）
  stream: 30000,     // 音频流：仅覆盖到响应头返回
  streamIdle: 15000, // 音频流响应体的数据空闲上限：卡住不传就中止，释放连接
}

// 带签名的 JSON 请求（主进程内部使用）
async function apiFetch(base, apiPath, { method = 'GET', body, token } = {}) {
  const url = base + apiPath
  const raw = body === undefined ? undefined : JSON.stringify(body)
  const headers = { Accept: 'application/json', authx: authx(method, url, raw) }
  if (raw !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Cookie = `music-token=${token}`
  const { signal, clear } = abortAfter(TIMEOUT.api)
  try {
    const res = await net.fetch(url, { method, headers, body: raw, signal })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text, type: res.headers.get('content-type') || '' }
  } finally {
    clear()
  }
}

function saveSession() {
  try {
    const payload = JSON.stringify({
      base: state.base,
      mode: state.mode,
      token: state.token,
      deviceId: state.deviceId,
      username: state.username,
      password: state.password,
    })
    const buf = safeStorage.isEncryptionAvailable()
      ? Buffer.concat([Buffer.from('E1'), safeStorage.encryptString(payload)])
      : Buffer.concat([Buffer.from('P0'), Buffer.from(payload, 'utf8')])
    fs.writeFileSync(storeFile(), buf)
  } catch (e) {
    console.error('saveSession failed', e)
  }
}

function loadSession() {
  try {
    const buf = fs.readFileSync(storeFile())
    const tag = buf.subarray(0, 2).toString()
    const body = buf.subarray(2)
    const json = tag === 'E1' ? safeStorage.decryptString(body) : body.toString('utf8')
    Object.assign(state, JSON.parse(json))
    trustHost(state.base)
    if (!state.mode) state.mode = state.password ? 'password' : 'nas'
    return true
  } catch {
    return false
  }
}

async function clearSession() {
  state.token = ''
  state.password = ''
  try { fs.unlinkSync(storeFile()) } catch {}
  // 同时清除 fnOS 登录页的 Cookie，下次需重新输入账号
  try { await session.fromPartition(OAUTH_PARTITION).clearStorageData() } catch {}
}

function readPrefs() {
  try { return JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) } catch { return {} }
}
function writePrefs(p) {
  try { fs.writeFileSync(prefsFile(), JSON.stringify(p)) } catch {}
}

// ---------- 主窗口、托盘与悬浮球 ----------
let mainWindow = null
let tray = null
let ball = null
let lyricsWin = null
let mainHidden = false // 主窗口被用户隐藏到托盘或最小化（启动时窗口还没显示出来不算）
let quitting = false // 为 true 时关闭窗口即退出，不再最小化到托盘

// 关闭窗口时最小化到托盘：Windows 默认开启，可在账户菜单或托盘菜单中关闭
const closeToTray = () => readPrefs().closeToTray ?? process.platform === 'win32'

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { mainWindow = createWindow(); return }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

function quitApp() {
  quitting = true
  app.quit()
}

// 播放控制命令统一由主窗口的渲染进程执行（播放器在那里）
const playerCommand = (cmd, arg) => mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send('player:command', cmd, arg)
// 音频流返回非 2xx（如插件缓冲失效时的 409）时立即通知渲染层重建续播
const streamFailed = (guid) => mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send('stream:failed', { guid })

// 悬浮球显示方式：always 始终显示｜hidden 主窗口隐藏或最小化时显示（默认）｜off 关闭
const ballMode = () => (BALL_MODES.some(([m]) => m === readPrefs().ballMode) ? readPrefs().ballMode : 'hidden')
function setBallMode(mode) {
  writePrefs({ ...readPrefs(), ballMode: mode })
  syncBall()
  tray?.refresh()
}
function syncBall() {
  if (!ball) return
  const mode = ballMode()
  ball.setVisible(!quitting && (mode === 'always' || (mode === 'hidden' && mainHidden)))
}

// 打开主窗口里的“悬浮歌词样式”面板。主窗口可能是刚重建的，页面还没就绪，
// 所以幂等重发几次（重复打开是幂等的，不会闪烁或叠加）。
function openLyricsSettings() {
  showMainWindow()
  const send = () => mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.send('lyrics:open-settings')
  send()
  setTimeout(send, 400)
  setTimeout(send, 1200)
}

// 悬浮歌词：开关状态持久化在 prefs.lyricsOn；样式存在 prefs.lyricsStyle，位置存在 prefs.lyrics
const lyricsOn = () => readPrefs().lyricsOn === true
function setLyricsOn(on) {
  writePrefs({ ...readPrefs(), lyricsOn: !!on })
  syncLyrics()
  tray?.refresh()
  // 通知主窗口渲染进程：悬浮歌词可能在浮窗 / 托盘 / 右键菜单里被开关，播放栏按钮需要同步状态
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('lyrics:on-changed', !!on)
}
function syncLyrics() {
  if (!lyricsWin) return
  lyricsWin.setVisible(!quitting && lyricsOn())
}
// 托盘菜单里显示的当前歌曲封面（从封面磁盘缓存读取）
async function coverImage(coverId) {
  if (!covers || !state.base) return null
  const r = await covers.get(coverKey(state.base, coverId, 160), `${state.base}/api/v1/static/cover?coverId=${encodeURIComponent(coverId)}&size=160`)
  if (r.status !== 200) return null
  const src = nativeImage.createFromBuffer(r.body) // SVG 等格式无法解码时为空
  if (src.isEmpty()) return null
  const img = src.resize({ width: 16, height: 16, quality: 'best' })
  img.addRepresentation({ scaleFactor: 2, width: 16, height: 16, buffer: src.resize({ width: 32, height: 32, quality: 'best' }).toPNG() })
  return img
}

function loadPage(win, page) {
  if (isDev) win.loadURL(`http://localhost:5173/${page}`)
  else win.loadFile(path.join(__dirname, '..', 'dist', page))
}

function setupBall() {
  ball = createBall({
    preload: path.join(__dirname, 'ballPreload.js'),
    load: (win) => loadPage(win, 'ball.html'),
    readPrefs,
    writePrefs,
    command: playerCommand,
    showMain: showMainWindow,
    menu: () => [
      { label: '显示飞牛音乐', click: showMainWindow },
      { type: 'separator' },
      { label: '悬浮球', submenu: BALL_MODES.map(([mode, label]) => ({ label, type: 'radio', checked: ballMode() === mode, click: () => setBallMode(mode) })) },
      { label: '隐藏悬浮球', click: () => setBallMode('off') },
      { type: 'separator' },
      { label: '退出', click: quitApp },
    ],
  })
  syncBall()
}

function setupLyrics() {
  lyricsWin = createLyrics({
    preload: path.join(__dirname, 'lyricsPreload.js'),
    menuPreload: path.join(__dirname, 'lyricsMenuPreload.js'),
    load: (win) => loadPage(win, 'lyrics.html'),
    readPrefs,
    writePrefs,
    command: playerCommand,
    openSettings: openLyricsSettings,
    onClose: () => setLyricsOn(false),
    onStyleChanged: () => tray?.refresh(),
    menu: () => {
      const s = readPrefs().lyricsStyle || {}
      return [
        // 这个菜单本来就挂在悬浮歌词窗口上，不需要再放“显示悬浮歌词”开关。
        { label: '竖排显示', type: 'checkbox', checked: !!s.vertical, click: (it) => setLyricsStyle({ vertical: it.checked }) },
        { label: '显示翻译', type: 'checkbox', checked: s.showTranslation !== false, click: (it) => setLyricsStyle({ showTranslation: it.checked }) },
        { label: '显示下一句', type: 'checkbox', checked: !!s.showNext, click: (it) => setLyricsStyle({ showNext: it.checked }) },
        { label: '鼠标穿透', type: 'checkbox', checked: !!s.clickThrough, click: (it) => setLyricsStyle({ clickThrough: it.checked }) },
        { type: 'separator' },
        { label: '歌词样式…', click: openLyricsSettings },
        { label: '重置位置', click: () => lyricsWin?.resetPosition() },
        { type: 'separator' },
        { label: '关闭悬浮歌词', click: () => setLyricsOn(false) },
      ]
    },
  })
  syncLyrics()
}

// 更新悬浮歌词样式（浅合并）；点击穿透等变化即时生效
// 窗口实例负责规范化并写盘，写完后通过 onStyleChanged 刷新托盘
function setLyricsStyle(patch) {
  const merged = { ...(readPrefs().lyricsStyle || {}), ...patch }
  if (lyricsWin) lyricsWin.setStyle(merged)
  else {
    writePrefs({ ...readPrefs(), lyricsStyle: merged })
    tray?.refresh()
  }
}
function setupTray() {
  try {
    tray = createTray({
      show: showMainWindow,
      command: playerCommand,
      getCloseToTray: closeToTray,
      setCloseToTray: (on) => writePrefs({ ...readPrefs(), closeToTray: on }),
      getBallMode: ballMode,
      setBallMode,
      getLyricsOn: lyricsOn,
      setLyricsOn,
      openLyricsSettings,
      coverImage,
      quit: quitApp,
    })
  } catch (e) {
    // 某些 Linux 桌面没有托盘区域，此时关闭窗口就直接退出
    console.error('[tray] 创建失败：', e.message)
  }
}

// ---------- 独立账号：用户名密码登录 ----------
async function passwordLogin(base, username, password, deviceId) {
  const { status, json } = await apiFetch(base, '/api/v1/user/password-login', {
    method: 'POST',
    body: { username, password: sha256(password), deviceId },
  })
  if (!json) {
    if (status >= 500) throw new Error('服务器拒绝了密码登录。fnOS 系统账号请改用「使用 NAS 账号登录」')
    throw new Error(`服务器响应异常（HTTP ${status}），请确认地址是否正确`)
  }
  if (json.code !== 0) throw new Error(json.msg && !/please login again/i.test(json.msg) ? json.msg : '用户名或密码错误。fnOS 系统账号请改用「使用 NAS 账号登录」')
  const token = json.data && json.data.userToken
  if (!token) throw new Error('登录失败：服务器未返回凭证')
  return { token, deviceId: (json.data && json.data.deviceId) || deviceId }
}

// ---------- NAS 账号：OAuth 授权登录 ----------
async function getOAuthUrl(base) {
  const { json } = await apiFetch(base, '/api/v1/sys/config')
  if (!json || json.code !== 0) throw new Error('无法读取服务器配置，请确认地址是否为飞牛 NAS')
  const cfg = json.data || {}
  const clientId = cfg.nasOAuth && cfg.nasOAuth.clientId
  if (!clientId) throw new Error('该服务器未开启 NAS 账号登录，请使用飞牛音乐独立账号')
  const origin = new URL(base).origin
  const signinBase = ((cfg.nasOAuth && cfg.nasOAuth.url) || origin).replace(/\/+$/, '')
  trustHost(signinBase)
  const redirect = base + '/oauth/result'
  const url = `${signinBase}/signin?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirect)}&app_name=${encodeURIComponent('飞牛音乐')}`
  return { url, redirect, serverName: cfg.serverName || '' }
}

/**
 * 打开 fnOS 官方登录页，等待其重定向到 redirect 并截获授权码。
 * silent=true 时窗口不显示，仅在 fnOS 仍处于登录状态（Cookie 有效）时能自动完成，用于 token 过期后的静默续期。
 */
function runOAuthWindow(url, redirect, { parent, silent = false, timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const win = new BrowserWindow({
      parent: silent ? undefined : parent,
      modal: !silent && !!parent,
      show: false,
      width: 460,
      height: 640,
      resizable: false,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      title: '登录 fnOS',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
      webPreferences: { partition: OAUTH_PARTITION, contextIsolation: true, sandbox: true, nodeIntegration: false },
    })
    let done = false
    let timer = null
    const finish = (err, code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (!win.isDestroyed()) win.destroy()
      err ? reject(err) : resolve(code)
    }
    const check = (e, target) => {
      if (!target || !target.startsWith(redirect)) return
      e?.preventDefault?.()
      const q = new URL(target).searchParams
      if (q.get('error')) finish(new Error('授权被拒绝或失败：' + q.get('error')))
      else if (q.get('code')) finish(null, q.get('code'))
      else finish(new Error('授权未返回授权码'))
    }
    const wc = win.webContents
    wc.on('will-redirect', (e, u) => check(e, u))
    wc.on('will-navigate', (e, u) => check(e, u))
    wc.on('did-navigate', (_e, u) => check(null, u))
    wc.on('did-redirect-navigation', (_e, u) => check(null, u))
    wc.setWindowOpenHandler(({ url: u }) => {
      if (/^https?:/i.test(u)) shell.openExternal(u)
      return { action: 'deny' }
    })
    // 静默模式：登录页已加载完却迟迟没有跳转，说明 fnOS 需要重新输入账号，尽快放弃
    if (silent) {
      wc.on('did-finish-load', () => {
        clearTimeout(timer)
        timer = setTimeout(() => finish(new Error('fnOS 登录已过期')), 6000)
      })
    }
    wc.on('did-fail-load', (_e, codeNum, desc, failedUrl, isMain) => {
      if (isMain && !failedUrl.startsWith(redirect) && codeNum !== -3) finish(new Error('无法打开 fnOS 登录页：' + desc))
    })
    win.on('closed', () => finish(new Error('已取消登录')))
    if (!silent) win.once('ready-to-show', () => !done && win.show())
    if (timeout) timer = setTimeout(() => finish(new Error('授权超时')), timeout)
    win.loadURL(url).catch(() => {})
  })
}

async function exchangeCode(base, code, deviceId) {
  const { status, json } = await apiFetch(base, '/api/v1/user/auth-login', { method: 'POST', body: { code, deviceId } })
  if (!json) throw new Error(`授权登录失败（HTTP ${status}）`)
  if (json.code !== 0) throw new Error(json.msg || '授权登录失败')
  const data = json.data || {}
  if (!data.userToken) throw new Error('授权登录失败：服务器未返回凭证')
  const user = data.user || {}
  return { token: data.userToken, username: user.username || user.nickname || user.name || 'NAS 用户' }
}

async function nasLogin(base, deviceId, opts) {
  const { url, redirect } = await getOAuthUrl(base)
  const code = await runOAuthWindow(url, redirect, opts)
  return exchangeCode(base, code, deviceId)
}

// token 失效时的静默续期，并发请求共享同一次
let reloginInFlight = null
function relogin() {
  if (!reloginInFlight) {
    const run = async () => {
      if (!state.deviceId) state.deviceId = newDeviceId()
      if (state.mode === 'password') {
        if (!state.password) throw new Error('无已保存的密码')
        const r = await passwordLogin(state.base, state.username, state.password, state.deviceId)
        state.token = r.token
        state.deviceId = r.deviceId
      } else {
        const r = await nasLogin(state.base, state.deviceId, { silent: true, timeout: 15000 })
        state.token = r.token
        state.username = r.username
      }
      saveSession()
      return true
    }
    reloginInFlight = run().finally(() => { reloginInFlight = null })
  }
  return reloginInFlight
}

// ---------- 自定义图片（壁纸 / 悬浮歌词背景） ----------
// 选中的图片复制到 userData/<目录>/，原图被移动或删除也不影响；渲染进程通过 IPC 取回字节生成 blob URL。
const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp', avif: 'image/avif' }
const IMAGE_MAX = 40 * 1024 * 1024
const imageDir = (name) => path.join(app.getPath('userData'), name)
function imageFile(name, basename) {
  try {
    const dir = imageDir(name)
    const file = fs.readdirSync(dir).find((f) => new RegExp(`^${basename}\\.\\w+$`).test(f))
    return file ? path.join(dir, file) : null
  } catch { return null }
}
async function chooseImage(win, { title, dir, basename }) {
  const r = await dialog.showOpenDialog(win, {
    title,
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: Object.keys(IMAGE_TYPES) }],
  })
  if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true }
  const src = r.filePaths[0]
  const ext = path.extname(src).slice(1).toLowerCase()
  if (!IMAGE_TYPES[ext]) return { ok: false, error: '不支持的图片格式' }
  if (fs.statSync(src).size > IMAGE_MAX) return { ok: false, error: '图片太大（超过 40 MB）' }
  const target = imageDir(dir)
  fs.rmSync(target, { recursive: true, force: true })
  fs.mkdirSync(target, { recursive: true })
  fs.copyFileSync(src, path.join(target, `${basename}.${ext}`))
  return { ok: true }
}
function readImage(name, basename) {
  const f = imageFile(name, basename)
  if (!f) return null
  try { return { data: fs.readFileSync(f), type: IMAGE_TYPES[path.extname(f).slice(1).toLowerCase()] } } catch { return null }
}
const wallpaperDir = () => imageDir('wallpaper')
const lyricsBackgroundDir = () => imageDir('lyrics-background')
const chooseWallpaper = (win) => chooseImage(win, { title: '选择壁纸', dir: 'wallpaper', basename: 'wallpaper' })
const chooseLyricsBackground = (win) => chooseImage(win, { title: '选择悬浮歌词背景图片', dir: 'lyrics-background', basename: 'background' })

// ---------- 封面磁盘缓存 ----------
let covers = null
const signedGet = async (url) => {
  const headers = { authx: authx('GET', url) }
  if (state.token) headers.Cookie = `music-token=${state.token}`
  // 封面体积小，读完整包再返回，超时覆盖响应头 + 响应体；卡住的请求会被中止，释放连接槽
  const { signal, clear } = abortAfter(TIMEOUT.cover)
  try {
    const res = await net.fetch(url, { headers, bypassCustomProtocolHandlers: true, signal })
    const body = Buffer.from(await res.arrayBuffer())
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
  } finally {
    clear()
  }
}
const proxyError = (e) => new Response(JSON.stringify({ code: -1, msg: '无法连接服务器：' + e.message }), {
  status: 502,
  headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' },
})

async function serveCover(u, target, prio) {
  try {
    const q = u.searchParams
    const r = await covers.get(coverKey(state.base, q.get('coverId') || '', q.get('size') || ''), target, prio)
    const headers = { 'content-type': r.type || 'application/octet-stream', 'access-control-allow-origin': '*', 'x-fnm-cache': r.source }
    if (r.status === 200) headers['cache-control'] = 'public, max-age=604800'
    return new Response(r.body, { status: r.status, headers })
  } catch (e) {
    return proxyError(e)
  }
}

// ---------- fnm:// 协议代理 ----------
function registerProxy() {
  protocol.handle('fnm', async (request) => {
    if (!state.base) return new Response('not configured', { status: 503 })
    const u = new URL(request.url)
    const target = state.base + u.pathname + u.search
    if (covers && request.method === 'GET' && u.pathname === '/api/v1/static/cover') {
      return serveCover(u, target, request.headers.get('x-fnm-prio') === '1')
    }
    const headers = new Headers()
    for (const h of ['range', 'content-type', 'accept', 'if-none-match', 'if-modified-since']) {
      const v = request.headers.get(h)
      if (v) headers.set(h, v)
    }
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    const body = hasBody ? await request.arrayBuffer() : undefined
    headers.set('authx', authx(request.method, target, body && new Uint8Array(body)))
    if (state.token) headers.set('Cookie', `music-token=${state.token}`)
    // 普通接口：超时覆盖到读完整包。音频流特殊处理——响应头阶段超时；拿到响应头后
    // 改为“数据空闲超时”，并把下游取消（切歌 / 换源）传播给上游，避免失效歌曲的死流
    // 永久占住 Chromium 对同一主机的连接池，拖垮其它所有请求。
    const isStream = u.pathname === '/api/v1/track/stream'
    if (isStream) {
      const guid = u.searchParams.get('guid') || ''
      const controller = new AbortController()
      const headerTimer = setTimeout(() => controller.abort(new Error('音频流响应超时')), TIMEOUT.stream)
      try {
        const upstream = await net.fetch(target, { method: request.method, headers, body, bypassCustomProtocolHandlers: true, signal: controller.signal })
        clearTimeout(headerTimer)
        const out = new Headers(upstream.headers)
        out.set('access-control-allow-origin', '*')
        out.delete('content-encoding')
        // 非 2xx（如插件缓冲失效的 409）：立即通知渲染层重建续播，并直接返回错误响应。
        // 注意不能把已读取/锁定的 body 再交给 streamWithIdle，否则抛 "ReadableStream is locked"。
        if (!upstream.ok) {
          let bodyText = ''
          try { bodyText = await upstream.text() } catch (e) { bodyText = '' }
          streamFailed(guid)
          return new Response(bodyText, { status: upstream.status, statusText: upstream.statusText, headers: out })
        }
        // 用户暂停时 state.playing=false，空闲超时不应掐断这条流，否则恢复播放会卡在
        // 一条已 error 的流上转圈圈（只有切歌重建 src 才能恢复）。
        const stream = streamWithIdle(upstream.body, {
          idleMs: TIMEOUT.streamIdle,
          abort: (reason) => controller.abort(reason),
          isPaused: () => state.playing === false,
        })
        return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: out })
      } catch (e) {
        clearTimeout(headerTimer)
        return proxyError(e)
      }
    }
    const { signal, clear } = abortAfter(TIMEOUT.api)
    try {
      const upstream = await net.fetch(target, { method: request.method, headers, body, bypassCustomProtocolHandlers: true, signal })
      const out = new Headers(upstream.headers)
      out.set('access-control-allow-origin', '*')
      out.delete('content-encoding')
      const buf = Buffer.from(await upstream.arrayBuffer())
      return new Response(buf, { status: upstream.status, statusText: upstream.statusText, headers: out })
    } catch (e) {
      return proxyError(e)
    } finally {
      clear()
    }
  })
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('auth:restore', async () => {
    if (!loadSession() || !state.base || !state.token) return { ok: false }
    const ok = { ok: true, username: state.username, server: state.base, mode: state.mode }
    try {
      const { json } = await apiFetch(state.base, '/api/v1/user/me', { token: state.token })
      if (json && json.code === 0) return ok
      await relogin()
      return { ...ok, username: state.username }
    } catch (e) {
      console.error('[auth:restore] 续期失败：', e.message)
      // 续期失败（例如 fnOS 登录已过期）→ 回到登录页；网络不可达时仍进入应用
      if (/ERR_|fetch failed/i.test(e.message)) return { ...ok, offline: true, error: e.message }
      return { ok: false, error: '登录已过期，请重新登录' }
    }
  })

  ipcMain.handle('auth:server-info', async (_e, { server }) => {
    try {
      const base = normalizeBase(server)
      if (!base) throw new Error('请输入服务器地址')
      trustHost(base)
      const { json, status, text, type } = await apiFetch(base, '/api/v1/sys/config')
      if (!json || json.code !== 0) {
        console.error('[auth:server-info]', base, status, type, text.slice(0, 200))
        throw new Error(`该地址不是飞牛音乐服务（HTTP ${status}，${type || '无类型'}：${text.slice(0, 80).replace(/\s+/g, ' ')}）`)
      }
      const d = json.data || {}
      return { ok: true, serverName: d.serverName || '', version: d.serverVersion || '', nasLogin: !!(d.nasOAuth && d.nasOAuth.clientId) }
    } catch (e) {
      return { ok: false, error: friendlyError(e) }
    }
  })

  ipcMain.handle('auth:login', async (e, { server, username, password, mode }) => {
    try {
      const base = normalizeBase(server)
      if (!base) throw new Error('请输入服务器地址')
      trustHost(base)
      const deviceId = newDeviceId()
      if (mode === 'password') {
        if (!username) throw new Error('请输入用户名')
        const r = await passwordLogin(base, username, password, deviceId)
        Object.assign(state, { base, mode: 'password', username, password, token: r.token, deviceId: r.deviceId })
      } else {
        const r = await nasLogin(base, deviceId, { parent: BrowserWindow.fromWebContents(e.sender) })
        Object.assign(state, { base, mode: 'nas', username: r.username, password: '', token: r.token, deviceId })
      }
      saveSession()
      return { ok: true, username: state.username, server: base, mode: state.mode }
    } catch (err) {
      return { ok: false, error: friendlyError(err), cancelled: err.message === '已取消登录' }
    }
  })

  ipcMain.handle('auth:relogin', async () => {
    try { await relogin(); return { ok: true } } catch (e) { return { ok: false, error: e.message } }
  })

  ipcMain.handle('auth:logout', async () => {
    try { if (state.base && state.token) await apiFetch(state.base, '/api/v1/user/logout', { method: 'POST', body: {}, token: state.token }) } catch {}
    await clearSession()
    return true
  })

  ipcMain.handle('covers:stats', () => covers?.init().then(() => covers.stats()) ?? { count: 0, bytes: 0 })
  ipcMain.handle('covers:clear', async () => { await covers?.clear(); return true })
  ipcMain.handle('wallpaper:choose', (e) => chooseWallpaper(BrowserWindow.fromWebContents(e.sender)).catch((err) => ({ ok: false, error: err.message })))
  ipcMain.handle('wallpaper:get', () => readImage('wallpaper', 'wallpaper'))
  ipcMain.handle('wallpaper:clear', () => { fs.rmSync(wallpaperDir(), { recursive: true, force: true }); return true })
  ipcMain.handle('lyrics:choose-background', async (e) => {
    const r = await chooseLyricsBackground(BrowserWindow.fromWebContents(e.sender)).catch((err) => ({ ok: false, error: err.message }))
    // 换图后风格里的 customImage 不一定变化，主动通知浮窗重拉背景
    if (r?.ok) lyricsWin?.notifyBackgroundChanged?.()
    return r
  })
  ipcMain.handle('lyrics:get-background', () => readImage('lyrics-background', 'background'))
  ipcMain.handle('lyrics:clear-background', () => { fs.rmSync(lyricsBackgroundDir(), { recursive: true, force: true }); lyricsWin?.notifyBackgroundChanged?.(); return true })
  ipcMain.handle('app:info', () => ({ version: app.getVersion(), electron: process.versions.electron, chrome: process.versions.chrome }))
  ipcMain.handle('prefs:get', () => readPrefs())
  ipcMain.handle('prefs:set', (_e, p) => { writePrefs({ ...readPrefs(), ...p }); syncBall(); syncLyrics(); if (p && p.lyricsStyle) lyricsWin?.setStyle(readPrefs().lyricsStyle); tray?.refresh(); return true })
  ipcMain.handle('tray:info', () => ({ available: !!tray, closeToTray: closeToTray(), ballMode: ballMode(), lyricsOn: lyricsOn() }))
  ipcMain.handle('lyrics:get', () => ({ on: lyricsOn(), style: { ...(readPrefs().lyricsStyle || {}) } }))
  ipcMain.handle('lyrics:set-on', (_e, on) => { setLyricsOn(on); return lyricsOn() })
  ipcMain.handle('lyrics:set-style', (_e, patch) => { setLyricsStyle(patch || {}); return readPrefs().lyricsStyle || {} })
  ipcMain.handle('lyrics:reset-style', () => { if (lyricsWin) lyricsWin.resetStyle(); else writePrefs({ ...readPrefs(), lyricsStyle: {} }); return readPrefs().lyricsStyle || {} })
  ipcMain.on('lyrics:reset-position', () => lyricsWin?.resetPosition())
  ipcMain.on('player:state', (_e, s) => {
    state.playing = !!s?.playing
    tray?.setPlayer(s); ball?.setState(s); lyricsWin?.setState(s)
  })

  ipcMain.on('win:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize())
  ipcMain.on('win:toggle-maximize', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return
    w.isMaximized() ? w.unmaximize() : w.maximize()
  })
  ipcMain.on('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close())
  ipcMain.on('theme:set', (_e, mode) => { nativeTheme.themeSource = ['light', 'dark'].includes(mode) ? mode : 'system' })
  ipcMain.on('overlay:set', (e, o) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (w && process.platform === 'win32') {
      try { w.setTitleBarOverlay({ color: '#00000000', symbolColor: o.symbolColor, height: 52 }) } catch {}
    }
  })
}

// ---------- 窗口 ----------
function createWindow() {
  const prefs = readPrefs()
  const b = prefs.bounds || {}
  const win = new BrowserWindow({
    width: b.width || 1280,
    height: b.height || 820,
    x: b.x,
    y: b.y,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#00000000',
    title: '飞牛音乐',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#ffffff' : '#1d1d1f', height: 52 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  if (prefs.maximized) win.maximize()
  win.once('ready-to-show', () => win.show())

  const persist = () => {
    if (win.isDestroyed()) return
    const p = readPrefs()
    p.maximized = win.isMaximized()
    if (!win.isMaximized() && !win.isMinimized()) p.bounds = win.getBounds()
    writePrefs(p)
  }
  win.on('close', (e) => {
    persist()
    if (quitting || !tray || !closeToTray()) return
    // 最小化到托盘：隐藏窗口，音乐继续播放
    e.preventDefault()
    win.hide()
    const p = readPrefs()
    if (!p.trayHinted) {
      tray.balloon('飞牛音乐仍在运行', '音乐会继续播放。单击托盘图标打开窗口，右键菜单可以退出。')
      writePrefs({ ...p, trayHinted: true })
    }
  })
  // Windows 注销 / 关机时直接退出，不能拦着
  win.on('session-end', () => { quitting = true })
  // 主窗口隐藏 / 最小化时按设置显示悬浮球
  for (const [ev, hidden] of [['hide', true], ['minimize', true], ['show', false], ['restore', false]]) {
    win.on(ev, () => { mainHidden = hidden && !quitting; syncBall() })
  }
  // 主窗口真正关闭（未最小化到托盘）时退出应用；悬浮球窗口不应让应用继续留在后台
  win.on('closed', () => { if (mainWindow === win) app.quit() })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // 禁止窗口被导航走（例如把音频/图片文件拖进窗口会被当作页面打开），保留应用自身页面与开发服务器
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('http://localhost:5173') || url.startsWith('file:') && url.includes('/dist/index.html')) return
    e.preventDefault()
  })
  // 渲染进程意外崩溃（显卡驱动、内存不足等）时自动重新载入，而不是留下一个空白窗口
  win.webContents.on('render-process-gone', (_e, d) => {
    console.error('[render-process-gone]', d.reason, d.exitCode)
    if (d.reason !== 'clean-exit' && !win.isDestroyed()) setTimeout(() => !win.isDestroyed() && win.webContents.reload(), 500)
  })
  // 鼠标侧键 / 键盘“浏览器后退/前进”键 → 渲染进程的路由前进后退
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward') win.webContents.send('nav', -1)
    else if (cmd === 'browser-forward') win.webContents.send('nav', 1)
  })

  loadPage(win, 'index.html')
  return win
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  // 再次启动（例如双击桌面图标）时，把已在托盘中运行的窗口调出来
  app.on('second-instance', () => app.isReady() && showMainWindow())
  app.on('before-quit', () => { quitting = true })
  app.whenReady().then(() => {
    session.defaultSession.setCertificateVerifyProc(verifyCert)
    session.fromPartition(OAUTH_PARTITION).setCertificateVerifyProc(verifyCert)
    session.defaultSession.setUserAgent(app.userAgentFallback)
    session.fromPartition(OAUTH_PARTITION).setUserAgent(app.userAgentFallback)
    covers = createCoverCache({ dir: path.join(app.getPath('userData'), 'covers'), fetchUpstream: signedGet })
    covers.init()
    registerProxy()
    registerIpc()
    mainWindow = createWindow()
    setupTray()
    setupBall()
    setupLyrics()
    app.on('activate', showMainWindow)
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
}
