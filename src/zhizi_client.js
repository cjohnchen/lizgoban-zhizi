/*
 * 智子云客户端（LizGoban 纯智子引擎版 · 主进程模块）
 * 把智子云的 socket.io + 原始 GTP stdin/stdout 会话包装成与本地 KataGo 子进程同形的“虚拟进程”，
 * 供 engine.js 直接使用（stdin.write / stdout data / stderr data / kill / pid）。
 * 账号、token、算力参数写入 userData/zhizi.json（便携版随 user-data 目录一起搬走）。
 */
'use strict'

const https = require('https')
const fs = require('fs')
const path = require('path')
const { EventEmitter } = require('events')
const { io } = require('socket.io-client')

const API_BASE = 'https://www.zhizigo.com'

const GPU_TYPES = [
  ['1x', '独享 1x（约 0.8 元/小时 · 默认）'],
  ['vip-share', 'VIP 共享（需 VIP 权益）'],
  ['3x', '独享 3x'],
  ['6x', '独享 6x'],
  ['12x', '独享 12x'],
  ['24x', '独享 24x'],
]
const WEIGHTS = [
  ['11b768t', '11B 768t · v1.17（默认 · 旗舰）'],
  ['10b512t', '10B 512t · v1.17（均衡）'],
  ['10b384t', '10B 384t · v1.17（轻量）'],
  ['20b', '20B（让子常用）'],
]
const BACKENDS = [
  ['katago-CUDA', 'CUDA（默认 · 快速启动）'],
  ['katago-TENSORRT', 'TensorRT（官方兼容）'],
]

function buildArgs(gpu, model, backend) {
  return '--platform all --engine-type go --gpu-type ' + (gpu || '1x') +
    ' --kata-name ' + (backend || 'katago-CUDA') + ' --kata-weight ' + (model || '11b768t')
}

let dataFile = null
let stateListeners = []
let needLoginListeners = []

const S = {
  accountId: '', accountPwd: '', token: '',
  gpu: '1x', model: '11b768t', backend: 'katago-CUDA', args: '',
  remember: true, autoLogin: true,
  needLogin: false, lastError: '', loggingIn: false,
  configured: false,
}

function configure(opts) {
  opts = opts || {}
  if (opts.dataDir) dataFile = path.join(opts.dataDir, 'zhizi.json')
  S.onState = opts.onState
  S.onNeedLogin = opts.onNeedLogin
  loadSettings()
  S.configured = true
  emitState()
}

function loadSettings() {
  if (!dataFile) return
  try {
    const j = JSON.parse(fs.readFileSync(dataFile, 'utf8'))
    const keys = ['accountId', 'accountPwd', 'token', 'gpu', 'model', 'backend', 'args']
    keys.forEach(k => { if (typeof j[k] === 'string') S[k] = j[k] })
    if (typeof j.remember === 'boolean') S.remember = j.remember
    if (typeof j.autoLogin === 'boolean') S.autoLogin = j.autoLogin
  } catch (e) {}
}

function saveSettings() {
  if (!dataFile) return
  const j = {
    accountId: S.accountId, accountPwd: S.remember ? S.accountPwd : '', token: S.token,
    gpu: S.gpu, model: S.model, backend: S.backend, args: S.args,
    remember: S.remember, autoLogin: S.autoLogin,
  }
  try {
    fs.mkdirSync(path.dirname(dataFile), { recursive: true })
    fs.writeFileSync(dataFile, JSON.stringify(j, null, 2), 'utf8')
  } catch (e) {}
}

function currentArgs() {
  return S.args || buildArgs(S.gpu, S.model, S.backend)
}

const sessions = []
let procSeq = 0

// ---------- REST ----------
function api(pathname, body, withAuth) {
  return new Promise((resolve, reject) => {
    let url
    try { url = new URL(API_BASE + pathname) } catch (e) { reject(e); return }
    const data = body ? JSON.stringify(body) : null
    const headers = { 'Content-Type': 'application/json', 'Accept': 'application/json' }
    if (withAuth && S.token) headers['Authorization'] = 'Bearer ' + S.token
    if (data) headers['Content-Length'] = Buffer.byteLength(data)
    const req = https.request({
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: body ? 'POST' : 'GET',
      headers,
      timeout: 20000,
    }, res => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', d => { buf += d })
      res.on('end', () => {
        let j = null
        try { j = JSON.parse(buf) } catch (e) {}
        if (res.statusCode >= 400) {
          const msg = (j && (j.message || j.error || j.msg || j.resultstr)) || buf.slice(0, 200) || ('HTTP ' + res.statusCode)
          const err = new Error(msg)
          err.status = res.statusCode
          reject(err)
          return
        }
        resolve(j != null ? j : buf)
      })
    })
    req.on('timeout', () => req.destroy(new Error('请求智子云超时')))
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

function identify(id) {
  const t = String(id || '').trim()
  return t.indexOf('@') >= 0 ? { email: t } : { phone: t }
}

async function doLogin(id, pwd, remember) {
  S.accountId = String(id || '').trim()
  S.accountPwd = String(pwd || '')
  S.remember = remember !== false
  const body = identify(S.accountId)
  body.password = S.accountPwd
  const a = await api('/api/cluster/account/login', body, false)
  if (!a || !a.token) throw new Error('登录返回中没有 token')
  S.token = a.token
  S.needLogin = false
  S.lastError = ''
  saveSettings()
  emitState()
  return a
}

async function fetchSocketInfo() {
  const info = await api('/api/cluster/account/fetch-socketio-token', { args: currentArgs() }, true)
  if (!info || !info.token || !info.socketIOURL) throw new Error('获取算力会话失败（缺少 token / socketIOURL）')
  return info
}

function getState() {
  const readyCount = sessions.filter(s => s.ready).length
  const connecting = sessions.some(s => !s.ready && !s.closed && (s.connecting || s.status === 'connecting'))
  let statusText = '未连接'
  if (readyCount > 0) statusText = '已连接' + (sessions.length > 1 ? `（${readyCount}/${sessions.length} 会话）` : '')
  else if (connecting) statusText = '连接中…'
  else if (S.needLogin || !S.token) statusText = '未登录'
  else if (S.lastError) statusText = '连接失败'
  return {
    accountId: S.accountId,
    hasPassword: !!S.accountPwd,
    hasToken: !!S.token,
    loggedIn: !!S.token,
    remember: S.remember,
    autoLogin: S.autoLogin,
    gpu: S.gpu, model: S.model, backend: S.backend,
    args: currentArgs(),
    readyCount, sessionCount: sessions.length,
    needLogin: S.needLogin,
    loggingIn: S.loggingIn,
    lastError: S.lastError,
    statusText,
    options: { gpus: GPU_TYPES, weights: WEIGHTS, backends: BACKENDS },
  }
}

function emitState() {
  const st = getState()
  try { S.onState && S.onState(st) } catch (e) {}
  stateListeners.forEach(f => { try { f(st) } catch (e) {} })
  return st
}

function notifyNeedLogin(msg) {
  S.needLogin = true
  const detail = { message: msg || S.lastError }
  try { S.onNeedLogin && S.onNeedLogin(detail) } catch (e) {}
  needLoginListeners.forEach(f => { try { f(detail) } catch (e) {} })
}

function emitOut(sess, text) {
  if (!text || sess.closed) return
  try { sess.proc.stdout.emit('data', text) } catch (e) {}
}
function emitErr(sess, text) {
  if (!text || sess.closed) return
  try { sess.proc.stderr.emit('data', text) } catch (e) {}
}

function flushQueue(sess) {
  if (!sess.ready || !sess.socket || sess.queue.length === 0 || sess.closed) return
  const text = sess.queue.join('')
  sess.queue.length = 0
  try {
    sess.socket.emit('stdin', text)
  } catch (e) {
    sess.queue.unshift(text)
    sess.ready = false
    failSession(sess, '发送到智子云失败：' + ((e && e.message) || e), true)
  }
}

function scheduleRetry(sess, delay) {
  if (sess.closed || sess.retryTimer) return
  sess.retryTimer = setTimeout(() => {
    sess.retryTimer = null
    if (sess.closed || sess.ready || sess.connecting) return
    ensureConnected(sess)
  }, delay || 2500)
}

function failSession(sess, msg, allowRetry) {
  if (sess.closed) return
  sess.connecting = false
  sess.ready = false
  sess.status = 'error'
  S.lastError = msg
  emitErr(sess, '[智子云] ' + msg)
  emitState()
  const authErr = /登录|密码|账号|401|失效|token|凭证|未授权|Not Authorized|Unauthorized/i.test(msg || '')
  if (authErr || !S.token) {
    notifyNeedLogin(msg)
  } else if (allowRetry !== false && sess.retries < 4) {
    sess.retries++
    scheduleRetry(sess, 3000)
  } else {
    notifyNeedLogin(msg)
  }
}

function ensureConnected(sess) {
  if (sess.closed || sess.ready || sess.connecting) return
  sess.connecting = true
  sess.status = 'connecting'
  emitState()
  ;(async () => {
    let info
    try {
      info = await fetchSocketInfo()
    } catch (e) {
      // token 失效：用保存的账号密码自动重登一次
      if (S.accountId && S.accountPwd && S.autoLogin && (e.status === 401 || /登录|token|失效|401|凭证/i.test(e.message || ''))) {
        await doLogin(S.accountId, S.accountPwd, S.remember)
        info = await fetchSocketInfo()
      } else if (!S.token) {
        throw new Error('请登录智子云账号')
      } else {
        throw e
      }
    }
    if (sess.closed) return
    const sock = io(info.socketIOURL, {
      path: '/socket.io.v4',
      query: 'zz-socketio-token=' + encodeURIComponent(info.token),
      transports: ['websocket'],
      reconnection: false,
      timeout: 30000,
      forceNew: true,
    })
    sess.socket = sock
    let readyTimer = setTimeout(() => {
      if (sess.closed || sess.ready || sess.socket !== sock) return
      try { sock.close() } catch (e) {}
      sess.socket = null
      failSession(sess, '智子云会话启动超时（30 秒）', true)
    }, 30000)
    sock.on('stdout', d => emitOut(sess, toStr(d)))
    sock.on('stderr', d => emitErr(sess, toStr(d)))
    sock.on('ready', () => {
      clearTimeout(readyTimer)
      if (sess.closed || sess.socket !== sock) return
      sess.ready = true
      sess.connecting = false
      sess.retries = 0
      sess.status = 'ready'
      S.lastError = ''
      // 模拟本地 KataGo 的 stderr "GTP ready"，让 engine.js 进入握手
      emitErr(sess, 'GTP ready')
      flushQueue(sess)
      emitState()
    })
    sock.on('connect_error', err => {
      clearTimeout(readyTimer)
      if (sess.closed) return
      sess.socket = null
      failSession(sess, '连接智子云失败：' + ((err && err.message) || err), true)
    })
    sock.on('disconnect', reason => {
      clearTimeout(readyTimer)
      if (sess.closed || sess.socket !== sock) return
      sess.socket = null
      const wasReady = sess.ready
      sess.ready = false
      if (wasReady) {
        // 会话中途断开：让 engine.js 走 auto_restart（新会话重新握手并重新同步盘面）
        sess.status = 'closed'
        sess.closed = true
        emitErr(sess, '[智子云] 连接断开（' + reason + '），将自动重启引擎…')
        try { sess.proc.emit('exit', 1) } catch (e) {}
        emitState()
      } else {
        failSession(sess, '智子云连接断开（' + reason + '）', true)
      }
    })
  })().catch(e => {
    if (sess.closed) return
    sess.connecting = false
    failSession(sess, (e && e.message) || String(e), true)
  }).then(() => {
    // 如果上面已同步失败（如未登录），确保 connecting 不悬挂
    if (!sess.ready) sess.connecting = false
  })
}

function toStr(d) {
  if (typeof d === 'string') return d
  if (d == null) return ''
  try {
    if (Buffer.isBuffer(d)) return d.toString('utf8')
    if (d instanceof ArrayBuffer) return Buffer.from(d).toString('utf8')
    if (ArrayBuffer.isView && ArrayBuffer.isView(d)) return Buffer.from(d.buffer, d.byteOffset, d.byteLength).toString('utf8')
    if (d.data && d.data !== d) return toStr(d.data)
  } catch (e) {}
  return String(d)
}

function closeSession(sess) {
  if (!sess || sess.closed) return
  sess.closed = true
  sess.ready = false
  sess.connecting = false
  sess.status = 'closed'
  if (sess.retryTimer) { clearTimeout(sess.retryTimer); sess.retryTimer = null }
  const sock = sess.socket
  sess.socket = null
  try { sock && sock.disconnect && sock.disconnect() } catch (e) {}
  try { sock && sock.close && sock.close() } catch (e) {}
  const i = sessions.indexOf(sess)
  if (i >= 0) sessions.splice(i, 1)
  emitState()
}

// 与 child_process.ChildProcess 同形的伪进程
function createProcess() {
  const proc = new EventEmitter()
  const sess = {
    proc, socket: null, ready: false, connecting: false, closed: false,
    queue: [], retries: 0, retryTimer: null, status: 'connecting',
  }
  proc.pid = 'zhizi-' + (++procSeq)
  proc.stdout = new EventEmitter()
  proc.stderr = new EventEmitter()
  proc.stdin = new EventEmitter()
  proc.stdin.write = text => {
    if (sess.closed) return true
    if (typeof text !== 'string') text = String(text)
    if (sess.ready && sess.socket) {
      try {
        sess.socket.emit('stdin', text)
      } catch (e) {
        sess.queue.push(text)
        sess.ready = false
        failSession(sess, '发送命令失败：' + ((e && e.message) || e), true)
      }
    } else {
      sess.queue.push(text)
      if (!sess.connecting && !sess.ready) ensureConnected(sess)
    }
    return true
  }
  proc.stdin.end = () => {}
  proc.kill = () => closeSession(sess)
  proc.zhiziSession = sess
  sessions.push(sess)
  ensureConnected(sess)
  return proc
}

function retrySessions() {
  sessions.forEach(s => {
    if (s.closed || s.ready) return
    s.retries = 0
    if (s.retryTimer) { clearTimeout(s.retryTimer); s.retryTimer = null }
    if (!s.connecting) {
      s.status = 'connecting'
      ensureConnected(s)
    }
  })
}
function closeAllSessions() {
  sessions.slice().forEach(closeSession)
}

async function login(id, pwd, remember) {
  S.loggingIn = true
  S.lastError = ''
  emitState()
  try {
    const a = await doLogin(id, pwd, remember)
    S.loggingIn = false
    emitState()
    return a
  } catch (e) {
    S.loggingIn = false
    S.lastError = e.message || String(e)
    emitState()
    throw e
  }
}

function logout() {
  S.token = ''
  S.needLogin = false
  S.lastError = ''
  S.autoLogin = false  // 退出登录后本次运行不再自动用保存的密码登录，避免重启引擎时又自动连上
  saveSettings()
  emitState()
}

function setAutoLogin(v) {
  S.autoLogin = !!v
  saveSettings()
  emitState()
}

function setCompute(gpu, model, backend) {
  S.gpu = gpu || '1x'
  S.model = model || '11b768t'
  S.backend = backend || 'katago-CUDA'
  S.args = ''
  saveSettings()
  emitState()
}

module.exports = {
  configure, buildArgs, getState, emitState, login, logout, setAutoLogin, setCompute,
  createProcess, retrySessions, closeAllSessions, currentArgs,
  _internal: { S, sessions },
}
