import { create } from 'zustand'
import { api, streamUrl, invalidate } from './api'
import { acquireCover, prefetchCover } from './covers'
import { hasNextLyric, hasTranslation, lyricFrame, loadLyrics, loadSyllablesProgressive, predictKaraokeLines } from './lyrics'
import { shuffled } from './lib'
import { advanceIndex, RAPID_NEXT_DELAY } from './rapidNext'
import { applyMotion } from './motion'
import { DEFAULT_WALLPAPER, applyPalette, isPalette } from './appearance'

const LS = {
  get(k, d) { try { const v = localStorage.getItem('fnm:' + k); return v === null ? d : JSON.parse(v) } catch { return d } },
  set(k, v) { try { localStorage.setItem('fnm:' + k, JSON.stringify(v)) } catch {} },
}

// ---------- 单例 audio ----------
const audio = new Audio()
audio.preload = 'auto'
// 尚未加载音频（启动后恢复的队列）时记下的起始位置，真正开始播放时再跳转过去
let pendingSeek = 0

// 音频流失效自愈：暂停较久后，音频流（尤其网易云插件边缓冲边播的源）会失效，
// 恢复时服务器返回 409，audio 卡在 buffering 永远转圈（既不 error 也不 playing）。
// 主进程检测到非 2xx 会立即发 stream:failed，我们据此重建流、从暂停位置续播——
// 等同用户手动切歌再切回，但不换歌、不从头播。
let lastRebuildAt = 0
function rebuildStream() {
  const p = usePlayer.getState()
  const song = p.queue[p.index]
  if (!song || !audio.src) return
  // 防抖：一次失效可能连带多个失败信号，5 秒内只重建一次，避免反复重建
  const now = Date.now()
  if (now - lastRebuildAt < 5000) return
  lastRebuildAt = now
  const at = audio.currentTime
  p._load(song, true, at)
}

// 尚未完成的“喜欢”写请求。界面会先乐观更新，“喜欢的歌曲”页面读取列表前要等这些请求完成，否则会读到旧数据
const favoriteWrites = new Set()

// 当前这次播放是否已上报过 track_play。切歌 / 重播时由 _load 重置，避免缓冲反复触发
// playing 事件时重复上报；上报走官方 event/report，fnmusic-ext 插件据此写在线播放历史。
let reportedPlayId = ''
function trackFavorite(p) {
  favoriteWrites.add(p)
  p.catch(() => {}).finally(() => favoriteWrites.delete(p))
  return p
}
export const favoritesSettled = () => Promise.allSettled([...favoriteWrites])

// 整理菜单项：去掉假值，合并连续分隔线，去掉首尾分隔线（子菜单同理）
function tidyMenu(items) {
  const out = []
  for (const it of items.filter(Boolean)) {
    if (it === '-') { if (out.length && out[out.length - 1] !== '-') out.push('-'); continue }
    out.push(it.children ? { ...it, children: tidyMenu(it.children) } : it)
  }
  while (out[out.length - 1] === '-') out.pop()
  return out
}

// ---------- UI / 提示 / 菜单 ----------
export const useUI = create((set, get) => ({
  toast: null,
  menu: null, // { x, y, items }
  dialog: null, // { title, ... }
  panel: null, // null | 'lyrics' | 'queue'
  fullPlayer: false,
  playlists: [],
  theme: LS.get('theme', 'system'),
  palette: isPalette(LS.get('palette', 'red')) ? LS.get('palette', 'red') : 'red',
  wallpaper: { ...DEFAULT_WALLPAPER, ...LS.get('wallpaper', {}) },
  wallpaperUrl: '', // 自选图片的 blob URL（图片本身存在主进程的 userData 里）
  appearanceOpen: false,
  lyricsSettingsOpen: false,
  experimentalOpen: false,
  experimental: { enabled: true, configured: false, sourceEnabled: true, aiFallback: false, romanization: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', syllables: true, syllablePredict: false, syllableSources: ['qq', 'netease', 'kugou', 'amll', 'liriqo'] },
  syllables: true, // 实验性逐字歌词（AMLL TTML DB / LiriQo），关闭时退回逐行歌词
  syllablePredict: LS.get('sylPredict', false), // 智能逐字补全：没有词级数据的行也按字长 / 停顿预测逐字动画
  syllableOverwrite: LS.get('sylOverwrite', false), // 覆盖歌词：可信逐字命中时用源歌词替换本地正文
  syllablesDebug: LS.get('sylDebug', false), // 逐字歌词调试 toast：切歌时报告命中情况
  translationDebug: LS.get('translationDebug', false), // 翻译 / 音译调试 toast：报告来源与命中情况
  syllableStrict: LS.get('sylStrict', false), // 严格匹配：逐字严格照抄源时间戳（默认关闭，关闭时做速度带平滑）
  syllableSmooth: LS.get('sylSmooth', 'normal'), // 速度带挡位：mild / normal / strong（仅非严格时生效）
  floatingLyrics: false, // 悬浮歌词窗口是否开启（真实状态以主进程 prefs 为准）
  lyricsStyle: {}, // 悬浮歌词样式（主进程 prefs.lyricsStyle）
  lyricsStyleSeq: 0, // 丢弃过期样式写入响应，避免快速拖动滑块时旧值覆盖新值
  lyricsBackgroundUrl: '', // 悬浮歌词自定义背景的 blob URL（图片本身存在主进程 userData 里）
  motion: LS.get('motion', 'on'),
  sidebarCollapsed: LS.get('sbCollapsed', false),
  translation: LS.get('translation', true), // 双语歌词是否显示译文
  showRomanization: LS.get('showRomanization', true), // 音译副行是否显示（与翻译显示开关独立）
  pageTitle: '', // 当前页面标题，滚动后显示在顶部导航条里
  scrolled: false,

  showToast(text) {
    const id = Date.now()
    set({ toast: { id, text } })
    setTimeout(() => get().toast?.id === id && set({ toast: null }), 2200)
  },
  openMenu: (x, y, items) => set({ menu: { x, y, items: tidyMenu(items) } }),
  closeMenu: () => set({ menu: null }),
  openDialog: (dialog) => set({ dialog }),
  closeDialog: () => set({ dialog: null }),
  togglePanel: (p) => set((s) => ({ panel: s.panel === p ? null : p })),
  closePanel: () => set({ panel: null }),
  toggleSidebar: () => set((s) => { LS.set('sbCollapsed', !s.sidebarCollapsed); return { sidebarCollapsed: !s.sidebarCollapsed } }),
  toggleTranslation: () => set((s) => { LS.set('translation', !s.translation); return { translation: !s.translation } }),
  toggleRomanization: () => set((s) => { LS.set('showRomanization', !s.showRomanization); return { showRomanization: !s.showRomanization } }),
  setPageTitle: (pageTitle) => set({ pageTitle }),
  setScrolled: (scrolled) => set((s) => (s.scrolled === scrolled ? s : { scrolled })),
  setFullPlayer: (v) => set({ fullPlayer: v }),
  setMotion(mode) {
    LS.set('motion', mode)
    applyMotion(mode)
    set({ motion: mode })
  },
  setTheme(mode) {
    LS.set('theme', mode)
    window.fn.setTheme(mode)
    set({ theme: mode })
  },
  setPalette(id) {
    if (!isPalette(id)) return
    LS.set('palette', id)
    applyPalette(id)
    set({ palette: id })
  },
  setWallpaper(patch) {
    const wallpaper = { ...get().wallpaper, ...patch }
    LS.set('wallpaper', wallpaper)
    set({ wallpaper })
  },
  // 读取自选壁纸（即使当前用的是内置壁纸，也要给设置面板显示缩略图）；
  // 文件不在了（例如换了电脑数据目录）而当前又选着它，就退回无壁纸
  async loadWallpaper() {
    const r = await window.fn.getWallpaper?.().catch(() => null)
    if (!r?.data) {
      if (get().wallpaper.kind === 'custom') get().setWallpaper({ kind: 'none' })
      return
    }
    const old = get().wallpaperUrl
    set({ wallpaperUrl: URL.createObjectURL(new Blob([r.data], { type: r.type })) })
    if (old) URL.revokeObjectURL(old)
  },
  async chooseWallpaper() {
    const r = await window.fn.chooseWallpaper()
    if (r.cancelled) return
    if (!r.ok) return get().showToast(r.error || '无法使用这张图片')
    get().setWallpaper({ kind: 'custom' })
    await get().loadWallpaper()
  },
  async removeCustomWallpaper() {
    await window.fn.clearWallpaper()
    const old = get().wallpaperUrl
    if (old) URL.revokeObjectURL(old)
    set({ wallpaperUrl: '' })
    if (get().wallpaper.kind === 'custom') get().setWallpaper({ kind: 'none' })
  },
  openAppearance: () => set({ appearanceOpen: true }),
  closeAppearance: () => set({ appearanceOpen: false }),
  openLyricsSettings: () => set({ lyricsSettingsOpen: true }),
  closeLyricsSettings: () => set({ lyricsSettingsOpen: false }),
  openExperimental: () => set({ experimentalOpen: true }),
  closeExperimental: () => set({ experimentalOpen: false }),
  async loadExperimental() {
    const r = await window.fn.experimentalGet?.().catch(() => null)
    if (r) {
      set({ experimental: { ...get().experimental, ...r } })
      // 逐字歌词开关跟随主进程配置；首次使用时回退 localStorage
      const hasPref = typeof r.syllables === 'boolean'
      set({ syllables: hasPref ? r.syllables : LS.get('syllables', false) })
      // 智能逐字补全同样跟随主进程配置；缺失时回退 localStorage
      set({ syllablePredict: typeof r.syllablePredict === 'boolean' ? r.syllablePredict : LS.get('sylPredict', false) })
      set({ syllableOverwrite: typeof r.syllableOverwrite === 'boolean' ? r.syllableOverwrite : LS.get('sylOverwrite', false) })
      // 严格匹配 / 速度带挡位跟随主进程配置
      set({ syllableStrict: typeof r.syllableStrict === 'boolean' ? r.syllableStrict : LS.get('sylStrict', false) })
      set({ syllableSmooth: ['mild', 'normal', 'strong'].includes(r.syllableSmooth) ? r.syllableSmooth : LS.get('sylSmooth', 'normal') })
    }
    return r
  },
  async saveExperimental(patch) {
    const r = await window.fn.experimentalSet?.(patch || {})
    // 只有 Key 落盘失败时主进程才返回 ok:false，其余设置其实已经写进 prefs。
    // 这里按 settings 合并，避免界面显示与已保存状态分叉（下次启动才发现改了）。
    if (r?.settings) set({ experimental: { ...get().experimental, ...r.settings } })
    return r
  },
  async setSyllables(on) {
    LS.set('syllables', !!on)
    set({ syllables: !!on })
    // 同时写进主进程 prefs（experimental 配置），重启后 loadExperimental 会恢复
    await window.fn.experimentalSet?.({ syllables: !!on }).catch(() => {})
  },
  async setSyllablePredict(on) {
    LS.set('sylPredict', !!on)
    set({ syllablePredict: !!on })
    await window.fn.experimentalSet?.({ syllablePredict: !!on }).catch(() => {})
  },
  async setSyllableOverwrite(on) {
    LS.set('sylOverwrite', !!on)
    set({ syllableOverwrite: !!on })
    await window.fn.experimentalSet?.({ syllableOverwrite: !!on }).catch(() => {})
  },
  async setSyllableStrict(on) {
    LS.set('sylStrict', !!on)
    set({ syllableStrict: !!on })
    await window.fn.experimentalSet?.({ syllableStrict: !!on }).catch(() => {})
  },
  async setSyllableSmooth(mode) {
    const m = ['mild', 'normal', 'strong'].includes(mode) ? mode : 'normal'
    LS.set('sylSmooth', m)
    set({ syllableSmooth: m })
    await window.fn.experimentalSet?.({ syllableSmooth: m }).catch(() => {})
  },
  toggleSyllablesDebug() {
    const on = !get().syllablesDebug
    LS.set('sylDebug', on)
    set({ syllablesDebug: on })
    if (on) get().showToast('逐字调试已开启：切歌时会提示逐字命中情况')
  },
  toggleTranslationDebug() {
    const on = !get().translationDebug
    LS.set('translationDebug', on)
    set({ translationDebug: on })
    if (on) get().showToast('翻译调试已开启：切歌时会提示翻译与音译命中情况')
  },
  async loadLyricsPrefs() {
    const r = await window.fn.lyricsGet?.().catch(() => null)
    if (!r) return
    set({ floatingLyrics: !!r.on, lyricsStyle: r.style || {} })
    get().loadLyricsBackground()
  },
  async loadLyricsBackground() {
    const r = await window.fn.getLyricsBackground?.().catch(() => null)
    const old = get().lyricsBackgroundUrl
    if (!r?.data) {
      if (old) URL.revokeObjectURL(old)
      set({ lyricsBackgroundUrl: '' })
      if (get().lyricsStyle?.customImage) get().setLyricsStyle({ customImage: false })
      return
    }
    const next = URL.createObjectURL(new Blob([r.data], { type: r.type }))
    set({ lyricsBackgroundUrl: next })
    if (old) URL.revokeObjectURL(old)
  },
  async chooseLyricsBackground() {
    const r = await window.fn.chooseLyricsBackground?.()
    if (r?.cancelled) return false
    if (!r?.ok) { get().showToast(r?.error || '无法使用这张图片'); return false }
    await get().loadLyricsBackground()
    return true
  },
  async removeLyricsBackground() {
    await window.fn.clearLyricsBackground?.()
    const old = get().lyricsBackgroundUrl
    if (old) URL.revokeObjectURL(old)
    set({ lyricsBackgroundUrl: '' })
  },
  async setFloatingLyrics(on) {
    set({ floatingLyrics: !!on })
    const v = await window.fn.lyricsSetOn?.(!!on).catch(() => !!on)
    set({ floatingLyrics: !!v })
  },
  async setLyricsStyle(patch) {
    const lyricsStyle = { ...get().lyricsStyle, ...patch }
    set({ lyricsStyle })
    const seq = (get().lyricsStyleSeq || 0) + 1
    set({ lyricsStyleSeq: seq })
    const saved = await window.fn.lyricsSetStyle?.(patch).catch(() => lyricsStyle)
    if (get().lyricsStyleSeq !== seq) return
    set({ lyricsStyle: saved || lyricsStyle })
  },
  async resetLyricsStyle() {
    const seq = (get().lyricsStyleSeq || 0) + 1
    set({ lyricsStyle: {}, lyricsStyleSeq: seq })
    const saved = await window.fn.lyricsResetStyle?.().catch(() => ({}))
    if (get().lyricsStyleSeq !== seq) return
    set({ lyricsStyle: saved || {} })
  },

  async loadPlaylists() {
    try { set({ playlists: await api.playlists() }) } catch {}
  },
  async createPlaylist(name, songs = []) {
    await api.createPlaylist(name)
    invalidate('playlists')
    await get().loadPlaylists()
    if (songs.length) {
      const pl = get().playlists.find((p) => p.name === name)
      if (pl) await api.addToPlaylist(pl.id, songs.map((s) => s.id))
      invalidate('playlists')
      await get().loadPlaylists()
    }
    get().showToast(`已创建播放列表“${name}”`)
  },
  async favoriteSongs(songs) {
    const todo = songs.filter((s) => !s.favorite)
    if (!todo.length) return get().showToast('已在“喜欢的歌曲”中')
    try {
      await Promise.all(todo.map((s) => trackFavorite(api.setFavorite(s.id, true))))
      todo.forEach((s) => window.dispatchEvent(new CustomEvent('fn:favorite-changed', { detail: { id: s.id, favorite: true } })))
      get().showToast(`已将 ${todo.length} 首歌曲添加到“喜欢的歌曲”`)
    } catch (e) { get().showToast('操作失败：' + e.message) }
  },
  async addToPlaylist(pl, songs) {
    try {
      await api.addToPlaylist(pl.id, songs.map((s) => s.id))
      get().showToast(`已添加到“${pl.name}”`)
      get().loadPlaylists()
      window.dispatchEvent(new CustomEvent('fn:playlist-changed', { detail: pl.id }))
    } catch (e) { get().showToast('添加失败：' + e.message) }
  },
}))

// ---------- 鉴权 ----------
export const useAuth = create((set) => ({
  status: 'loading', // loading | out | in
  username: '',
  server: '',
  async restore() {
    const r = await window.fn.restore()
    if (r.ok) {
      set({ status: 'in', username: r.username, server: r.server })
      useUI.getState().loadPlaylists()
    } else set({ status: 'out' })
  },
  async login(form) {
    const r = await window.fn.login(form)
    if (r.ok) {
      set({ status: 'in', username: r.username, server: r.server })
      useUI.getState().loadPlaylists()
    }
    return r
  },
  async logout() {
    usePlayer.getState().stop()
    await window.fn.logout()
    invalidate('')
    set({ status: 'out', username: '' })
  },
}))

// ---------- 播放器 ----------
const saved = LS.get('queue', { queue: [], index: -1 })
let rapidNextTimer = 0
let rapidNextTarget = -1

function cancelRapidNext() {
  if (rapidNextTimer) clearTimeout(rapidNextTimer)
  rapidNextTimer = 0
  rapidNextTarget = -1
}

function commitRapidNext() {
  const target = rapidNextTarget
  cancelRapidNext()
  if (target >= 0 && usePlayer.getState().queue[target]) usePlayer.getState().playIndex(target)
}

export const usePlayer = create((set, get) => ({
  queue: saved.queue || [],
  original: saved.original || saved.queue || [],
  index: saved.index ?? -1,
  playing: false,
  loading: false,
  currentTime: 0,
  duration: 0,
  volume: LS.get('volume', 0.8),
  muted: false,
  shuffle: LS.get('shuffle', false),
  repeat: LS.get('repeat', 'off'), // off | all | one

  _persist() {
    const { queue, original, index } = get()
    LS.set('queue', { queue, original, index })
  },

  _load(song, autoplay = true, start = 0) {
    pendingSeek = 0
    reportedPlayId = '' // 新的一首：首次真正出声时再上报播放
    audio.src = streamUrl(song.id)
    audio.currentTime = 0
    if (start > 0) {
      const src = audio.src
      audio.addEventListener('loadedmetadata', () => { if (audio.src === src) audio.currentTime = start }, { once: true })
    }
    set({ currentTime: start, duration: song.duration || 0, loading: true })
    if (autoplay) audio.play().catch(() => {})
    updateMediaSession(song)
    savePosition(song.id, start)
    setTimeout(prefetchUpcoming, 1500) // 让当前歌曲的音频和封面先走
  },

  /** 播放一组歌曲，从 startIndex 开始；shuffleAll 时随机排序 */
  play(songs, startIndex = 0, { shuffle } = {}) {
    if (!songs.length) return
    cancelRapidNext()
    const useShuffle = shuffle ?? get().shuffle
    let queue = songs
    let index = startIndex
    if (useShuffle) {
      const first = songs[startIndex]
      queue = [first, ...shuffled(songs.filter((_, i) => i !== startIndex))]
      index = 0
    }
    set({ queue, original: songs, index, shuffle: useShuffle })
    LS.set('shuffle', useShuffle)
    get()._load(queue[index])
    get()._persist()
  },

  playShuffled(songs) { get().play(songs, Math.floor(Math.random() * songs.length), { shuffle: true }) },

  playIndex(i) {
    cancelRapidNext()
    const song = get().queue[i]
    if (!song) return
    set({ index: i })
    get()._load(song)
    get()._persist()
  },

  playNext(songs) {
    const { queue, index } = get()
    if (!queue.length) return get().play(songs, 0, { shuffle: false })
    const q = [...queue]
    q.splice(index + 1, 0, ...songs)
    set({ queue: q, original: [...get().original, ...songs] })
    get()._persist()
    useUI.getState().showToast('将在接下来播放')
  },

  addToQueue(songs) {
    const { queue } = get()
    if (!queue.length) return get().play(songs, 0, { shuffle: false })
    set({ queue: [...queue, ...songs], original: [...get().original, ...songs] })
    get()._persist()
    useUI.getState().showToast('已添加到播放队列')
  },

  removeFromQueue(i) {
    cancelRapidNext()
    const { queue, original, index } = get()
    if (i === index || !queue[i]) return
    const q = queue.filter((_, k) => k !== i)
    // original 是关闭随机播放时恢复的顺序，也要去掉这一首，否则关闭随机后它又会回来
    const o = original.findIndex((s) => s.id === queue[i].id)
    set({ queue: q, original: o < 0 ? original : original.filter((_, k) => k !== o), index: i < index ? index - 1 : index })
    get()._persist()
  },

  clearUpcoming() {
    cancelRapidNext()
    const { queue, original, index } = get()
    const kept = queue.slice(0, index + 1)
    const ids = new Set(kept.map((s) => s.id))
    set({ queue: kept, original: original.filter((s) => ids.has(s.id)) })
    get()._persist()
  },

  toggle() {
    const { queue, index } = get()
    if (!queue[index]) return
    if (!audio.src) get()._load(queue[index], true, pendingSeek)
    else if (audio.paused) audio.play().catch(() => {})
    else audio.pause()
  },

  next(auto = false) {
    const { queue, index, repeat } = get()
    if (!queue.length) return
    if (auto) {
      cancelRapidNext()
      if (repeat === 'one') { audio.currentTime = 0; audio.play().catch(() => {}); return }
      const target = advanceIndex(index, queue.length, { wrap: repeat === 'all' })
      if (target >= 0) get().playIndex(target)
      else { audio.pause(); audio.currentTime = 0; set({ playing: false, currentTime: 0 }) }
      return
    }
    // 首次点击只记录目标；安静窗口结束后一次性加载最终歌曲，连点不会逐首启动请求。
    const from = rapidNextTarget >= 0 ? rapidNextTarget : index
    rapidNextTarget = advanceIndex(from, queue.length, { wrap: true })
    if (rapidNextTimer) clearTimeout(rapidNextTimer)
    rapidNextTimer = setTimeout(commitRapidNext, RAPID_NEXT_DELAY)
  },

  prev() {
    // 先清理待执行的下一首，再按当前实际播放位置决定上一首语义。
    cancelRapidNext()
    const { queue, index } = get()
    if (!queue.length) return
    if (audio.currentTime > 3 || pendingSeek > 3 || index === 0) { get().seek(0); return }
    get().playIndex(index - 1)
  },

  seek(t) {
    if (!Number.isFinite(t)) return
    t = Math.max(0, t)
    if (!audio.src) { pendingSeek = t; set({ currentTime: t }); return } // 尚未加载：开始播放时再跳转
    audio.currentTime = t
    set({ currentTime: audio.currentTime })
  },

  setVolume(v) {
    v = Math.min(1, Math.max(0, v))
    audio.volume = v
    audio.muted = false
    LS.set('volume', v)
    set({ volume: v, muted: false })
  },

  toggleMute() {
    audio.muted = !audio.muted
    set({ muted: audio.muted })
  },

  toggleShuffle() {
    cancelRapidNext()
    const { shuffle, queue, original, index } = get()
    const cur = queue[index]
    const on = !shuffle
    let q = queue, i = index
    if (cur) {
      if (on) { q = [cur, ...shuffled(original.filter((s) => s.id !== cur.id))]; i = 0 }
      else { q = original; i = Math.max(0, original.findIndex((s) => s.id === cur.id)) }
    }
    LS.set('shuffle', on)
    set({ shuffle: on, queue: q, index: i })
    get()._persist()
  },

  cycleRepeat() {
    const r = { off: 'all', all: 'one', one: 'off' }[get().repeat]
    LS.set('repeat', r)
    set({ repeat: r })
  },

  async toggleFavorite(song) {
    const on = !song.favorite
    const patch = (list) => list.map((s) => (s.id === song.id ? { ...s, favorite: on } : s))
    set({ queue: patch(get().queue), original: patch(get().original) })
    const req = trackFavorite(api.setFavorite(song.id, on))
    window.dispatchEvent(new CustomEvent('fn:favorite-changed', { detail: { id: song.id, favorite: on } }))
    try {
      await req
      useUI.getState().showToast(on ? '已添加到“喜欢的歌曲”' : '已从“喜欢的歌曲”移除')
    } catch (e) {
      const undo = (list) => list.map((s) => (s.id === song.id ? { ...s, favorite: !on } : s))
      set({ queue: undo(get().queue), original: undo(get().original) })
      window.dispatchEvent(new CustomEvent('fn:favorite-changed', { detail: { id: song.id, favorite: !on } }))
      useUI.getState().showToast('操作失败：' + e.message)
    }
  },

  stop() {
    cancelRapidNext()
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
    pendingSeek = 0
    set({ queue: [], original: [], index: -1, playing: false, currentTime: 0, duration: 0 })
    LS.set('queue', { queue: [], index: -1 })
    LS.set('position', null)
  },
}))

// ---------- 播放位置（重启后从上次的位置继续） ----------
let lastSaved = 0
function savePosition(id, t) {
  lastSaved = performance.now()
  LS.set('position', { id, t: Math.floor(t) })
}
const saveCurrentPosition = () => {
  const song = usePlayer.getState().queue[usePlayer.getState().index]
  if (song && audio.src) savePosition(song.id, audio.currentTime)
}
audio.addEventListener('pause', saveCurrentPosition)
window.addEventListener('beforeunload', saveCurrentPosition)

// ---------- audio 事件 ----------
audio.volume = usePlayer.getState().volume
audio.addEventListener('play', () => usePlayer.setState({ playing: true }))
audio.addEventListener('pause', () => usePlayer.setState({ playing: false }))
audio.addEventListener('playing', () => {
  usePlayer.setState({ loading: false, playing: true })
  const song = usePlayer.getState().queue[usePlayer.getState().index]
  if (song && song.id && song.id !== reportedPlayId) {
    reportedPlayId = song.id
    api.reportPlay(song, Date.now()).catch(() => {}) // 历史上报失败不影响播放
  }
})
audio.addEventListener('waiting', () => usePlayer.setState({ loading: true }))
audio.addEventListener('ended', () => usePlayer.getState().next(true))
audio.addEventListener('loadedmetadata', () => {
  if (Number.isFinite(audio.duration)) usePlayer.setState({ duration: audio.duration })
})
let lastTick = 0
audio.addEventListener('timeupdate', () => {
  const now = performance.now()
  if (now - lastTick < 200) return
  lastTick = now
  usePlayer.setState({ currentTime: audio.currentTime })
  if (now - lastSaved > 5000) saveCurrentPosition()
  if ('mediaSession' in navigator && Number.isFinite(audio.duration)) {
    try { navigator.mediaSession.setPositionState({ duration: audio.duration, position: audio.currentTime, playbackRate: 1 }) } catch {}
  }
})
audio.addEventListener('error', () => {
  const song = usePlayer.getState().queue[usePlayer.getState().index]
  if (!song || !audio.src) return
  usePlayer.setState({ loading: false })
  useUI.getState().showToast(`无法播放“${song.title}”，已跳到下一首`)
  setTimeout(() => {
    const p = usePlayer.getState()
    if (p.queue[p.index]?.id === song.id && p.queue.length > 1) p.next(true)
  }, 800)
})

// ---------- 系统媒体控制（SMTC / 媒体键） ----------
// MediaSession 只接受 http/https/data/blob 封面，用封面缓存里的 blob URL（600 尺寸足够，原图可能有几 MB）。
// 占用当前歌曲的封面直到切歌，避免被回收
let art = null
function updateMediaSession(song) {
  if (!('mediaSession' in navigator)) return
  const meta = { title: song.title, artist: song.artist, album: song.album }
  navigator.mediaSession.metadata = new MediaMetadata(meta)
  art?.release()
  art = song.coverId ? acquireCover(song.coverId, 600) : null
  art?.promise.then((url) => {
    if (!url || usePlayer.getState().queue[usePlayer.getState().index]?.id !== song.id) return
    navigator.mediaSession.metadata = new MediaMetadata({ ...meta, artwork: [{ src: url, sizes: '600x600' }] })
  })
}

// 预加载下一首的封面，切歌时播放栏 / 全屏页能立刻显示
function prefetchUpcoming() {
  const { queue, index } = usePlayer.getState()
  const next = queue[index + 1]
  if (!next?.coverId) return
  prefetchCover(next.coverId, 160)
  if (useUI.getState().fullPlayer) prefetchCover(next.coverId, 1024)
}
if ('mediaSession' in navigator) {
  const h = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f) } catch {} }
  h('play', () => { if (audio.paused) usePlayer.getState().toggle() })
  h('pause', () => audio.pause())
  h('previoustrack', () => usePlayer.getState().prev())
  h('nexttrack', () => usePlayer.getState().next())
  h('seekto', (d) => usePlayer.getState().seek(d.seekTime))
}
// ---------- 托盘与悬浮球：同步播放状态，并接收它们发来的播放控制 ----------
// 歌曲、播放状态、歌词行等变化时立即发送；进度只在跳转或每秒同步一次，悬浮球自己按时间推算进度
let lyricFor = ''
let lyricLines = []
let lyricsReady = true
let lastKey = ''
let lastSync = { at: 0, time: 0, playing: false }

// 悬浮歌词的逐字数据：主进程按用户排序串行抓取，达到合格线（90%）就先把结果
// 通过 broadcast 推给悬浮窗显示，达到优秀线（98%）停止后续来源；期间出现更好结果
// 再次 broadcast（静默替换）。抓取与命中判定都在主进程完成，这里不重复请求。
async function enrichSyllableLines(id, song, lines) {
  if (!song) return lines
  // 「智能逐字补全」：有真实词级时间的行原样保留，缺的行按字长 / 停顿预测，
  // 让整首歌都有逐字动画。没开这个开关时保持旧行为（只显示真实命中的行）。
  const finish = (out) => (useUI.getState().syllablePredict
    ? predictKaraokeLines(out, { duration: song.duration || 0 })
    : out)
  // 记录最近一次推送出去的最终数组：外层用引用比较决定要不要再 broadcast，
  // 返回同一个引用可以避免「同一个结果广播两次」。
  let last = null
  const merged = await loadSyllablesProgressive(song, lines, (next) => {
    // 流式结果：立即替换悬浮窗当前显示，让合格数据先出来，不再干等。
    if (lyricFor !== id) return
    last = finish(next)
    lyricLines = last
    broadcast()
  }, { overwriteLyrics: !!useUI.getState().syllableOverwrite })
  return last || finish(merged)
}

function broadcast() {
  const s = usePlayer.getState()
  const song = s.queue[s.index]
  if ((song?.id || '') !== lyricFor) {
    lyricFor = song?.id || ''
    lyricLines = []
    lyricsReady = !song
    if (song) {
      const id = song.id
      // 不管开关状态如何，切歌都先取「不翻译的原词」立即广播：翻译（AI 可能很慢）
      // 和逐字抓取都在后台分步补，不能让悬浮歌词一直停在加载阶段。
      const run = async () => {
        const original = await loadLyrics(id, song, { translate: false })
        if (lyricFor !== id) return
        // 0. 先广播未处理的本地歌词，切歌不再卡加载；若开了「智能逐字补全」，
        //    直接叠加预测，保证「有开关就先按智能逐字走」的要求。
        lyricLines = useUI.getState().syllables && useUI.getState().syllablePredict
          ? predictKaraokeLines(original, { duration: song.duration || 0 })
          : original
        lyricsReady = true
        broadcast()
        if (useUI.getState().experimental?.enabled || useUI.getState().experimental?.romanization) {
          const translated = await loadLyrics(id, song, {
            translate: useUI.getState().experimental?.enabled,
            romanize: useUI.getState().experimental?.romanization,
          })
          if (lyricFor !== id) return
          if (translated !== original) {
            lyricLines = translated
            broadcast()
          }
        }
        if (useUI.getState().syllables) {
          const merged = await enrichSyllableLines(id, song, lyricLines)
          if (lyricFor === id && merged !== lyricLines) {
            lyricLines = merged
            broadcast()
          }
        }
      }
      run()
    }
  }
  const ui = useUI.getState()
  const frame = lyricFrame(lyricLines, s.currentTime + 0.25)
  const state = {
    title: song?.title || '',
    artist: song?.artist || '',
    album: song?.album || '',
    coverId: song?.coverId || '',
    favorite: !!song?.favorite,
    playing: s.playing,
    loading: s.loading,
    duration: s.duration || song?.duration || 0,
    volume: s.muted ? 0 : s.volume,
    lyric: frame.lyric,
    lyricsReady,
    hasLyrics: lyricLines.length > 0,
    hasTranslation: hasTranslation(lyricLines),
    hasNext: hasNextLyric(lyricLines),
    hasRoman: lyricLines.some((line) => String(line?.roman || '').trim()),
    lyricIndex: frame.index,
    lyricTrans: frame.lyricTrans,
    lyricRoman: frame.lyricRoman,
    nextLyric: frame.nextLyric,
    nextLyricTrans: frame.nextLyricTrans,
    nextLyricRoman: frame.nextLyricRoman,
    nextNextLyric: frame.nextNextLyric,
    nextNextLyricTrans: frame.nextNextLyricTrans,
    nextNextLyricRoman: frame.nextNextLyricRoman,
    // 逐字开关开启时把当前句（+下一句）的词级时间轴塞进广播 payload；
    // 关闭或该句没有 words 时为 null，payload 不会因此变大。
    lyricWords: ui.syllables ? frame.lyricWords || null : null,
    nextLyricWords: ui.syllables ? frame.nextLyricWords || null : null,
    // 扫色平滑模式：严格匹配时 'strict'，否则取速度带挡位。悬浮窗据此与主窗口保持一致。
    syllableSmooth: ui.syllables && !ui.syllableStrict ? (ui.syllableSmooth || 'normal') : 'strict',
    // 当前句窗口右界（下一句起点）：悬浮窗做扫色平滑时限制不越过下一句。
    lyricEnd: ui.syllables ? frame.lyricEnd ?? null : null,
    motion: ui.motion,
    palette: ui.palette,
  }
  const key = JSON.stringify(state)
  const now = Date.now()
  const expected = lastSync.time + (lastSync.playing ? (now - lastSync.at) / 1000 : 0)
  const jumped = Math.abs(s.currentTime - expected) > 1.2
  if (key === lastKey && !jumped && now - lastSync.at < 1000) return
  lastKey = key
  lastSync = { at: now, time: s.currentTime, playing: s.playing }
  window.fn?.setPlayerState?.({ ...state, currentTime: s.currentTime, at: now })
}
usePlayer.subscribe(broadcast)
useUI.subscribe((s, prev) => {
  const expChanged = s.experimental?.enabled !== prev.experimental?.enabled || s.experimental?.sourceEnabled !== prev.experimental?.sourceEnabled || s.experimental?.aiFallback !== prev.experimental?.aiFallback
  const srcListChanged = s.experimental?.syllableSources?.join(',') !== prev.experimental?.syllableSources?.join(',')
  const sylChanged = s.syllables !== prev.syllables
  const predictChanged = s.syllablePredict !== prev.syllablePredict
  // 严格匹配 / 速度带挡位只影响扫色观感，不必重抓数据；但要立刻广播给悬浮窗。
  const smoothChanged = s.syllableStrict !== prev.syllableStrict || s.syllableSmooth !== prev.syllableSmooth
  if (expChanged || sylChanged || srcListChanged || predictChanged) lyricFor = ''
  if (s.motion !== prev.motion || s.palette !== prev.palette || expChanged || sylChanged || srcListChanged || predictChanged || smoothChanged) broadcast()
})

// 主进程检测到音频流返回非 2xx（如插件缓冲失效的 409）时立即重建续播。
// 只在"当前正在播放/恢复的这首歌"上生效，避免旧的失败信号误伤已切走的歌。
window.fn?.onStreamFailed?.(({ guid }) => {
  const p = usePlayer.getState()
  if (p.queue[p.index]?.id !== guid) return
  rebuildStream()
})

window.fn?.onPlayerCommand?.((cmd, arg) => {
  const p = usePlayer.getState()
  const song = p.queue[p.index]
  if (cmd === 'toggle') p.toggle()
  else if (cmd === 'next') p.next()
  else if (cmd === 'prev') p.prev()
  else if (cmd === 'favorite' && song) p.toggleFavorite(song)
  else if (cmd === 'volume' && Number.isFinite(arg)) p.setVolume((p.muted ? 0 : p.volume) + arg)
})

// 悬浮歌词可能在浮窗 X 按钮 / 托盘 / 右键菜单里被开关，主进程广播后同步播放栏按钮状态
window.fn?.onLyricsOnChanged?.((on) => useUI.setState({ floatingLyrics: !!on }))

audio.addEventListener('play', () => { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing' })
audio.addEventListener('pause', () => { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused' })

// 启动恢复上次队列和播放位置（不自动播放，也不预先请求音频流，点击播放时才加载）
export function restorePlayer() {
  const { queue, index } = usePlayer.getState()
  const song = queue[index]
  if (!song || audio.src) return
  const pos = LS.get('position', null)
  const t = pos && pos.id === song.id && pos.t > 0 && (!song.duration || pos.t < song.duration - 2) ? pos.t : 0
  pendingSeek = t
  usePlayer.setState({ duration: song.duration || 0, currentTime: t })
  updateMediaSession(song)
}
export const getAudio = () => audio
export const useCurrent = () => usePlayer((s) => s.queue[s.index] || null)



