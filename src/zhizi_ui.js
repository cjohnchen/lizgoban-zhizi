/*
 * 智子云登录/状态 UI（纯智子引擎版 · 渲染进程）
 * - 右上角状态徽标（点击打开账号/算力设置）
 * - 登录弹窗：账号、密码、算力档位/模型/后端、记住密码与自动登录
 * - 通过 ipcRenderer.invoke 与主进程 zhizi_client.js 通信
 */
'use strict'

const electron = require('electron')
const ipc = electron.ipcRenderer

let els = null
let st = null
let modalOpen = false
let pendingMsg = ''

function injectStyle() {
  if (document.getElementById('zhizi-ui-style')) return
  const s = document.createElement('style')
  s.id = 'zhizi-ui-style'
  s.textContent = `
#zhizi-badge {
  position: fixed; top: 0; right: 0; z-index: 9998;
  font-family: "Microsoft YaHei", "PingFang SC", Arial, sans-serif;
  font-size: 11px; line-height: 1.2; padding: 2px 9px;
  border-radius: 0 0 0 10px; border: none;
  border-left: 1px solid rgba(255,255,255,.18);
  border-bottom: 1px solid rgba(255,255,255,.18);
  background: rgba(28, 28, 32, .80); color: #e8e8e8; cursor: pointer;
  user-select: none; box-shadow: 0 1px 5px rgba(0,0,0,.22);
}
#zhizi-badge:hover { background: rgba(40, 40, 48, .95); }
#zhizi-badge .dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%;
  margin-right: 5px; background: #888; vertical-align: 1px; }
#zhizi-badge[data-state="ready"] .dot { background: #38c172; }
#zhizi-badge[data-state="connecting"] .dot { background: #f0ad4e; }
#zhizi-badge[data-state="login"] .dot { background: #e05252; }

#zhizi-modal {
  position: fixed; inset: 0; z-index: 9999; display: none;
  align-items: center; justify-content: center;
  background: rgba(0, 0, 0, .55);
  font-family: "Microsoft YaHei", "PingFang SC", Arial, sans-serif;
  font-size: 13px; color: #eee; white-space: normal;
}
#zhizi-modal.show { display: flex; }
.zz-box {
  width: 430px; max-width: 92vw; max-height: 94vh; overflow: auto;
  background: #24262b; border: 1px solid #3b3e45; border-radius: 10px;
  padding: 18px 20px 16px; box-shadow: 0 16px 50px rgba(0,0,0,.55);
  text-align: left;
}
.zz-box h2 { font-size: 16px; font-weight: 600; margin: 0 0 4px; color: #fff; }
.zz-sub { color: #9aa0a8; font-size: 12px; margin-bottom: 12px; line-height: 1.65; }
.zz-row { display: flex; align-items: center; margin: 9px 0; gap: 10px; }
.zz-row label { flex: 0 0 64px; color: #b9bec6; font-size: 12px; }
.zz-row input[type=text], .zz-row input[type=password], .zz-row select {
  flex: 1 1 auto; min-width: 0; height: 30px; padding: 3px 8px;
  background: #17191d; color: #f0f0f0; border: 1px solid #454951; border-radius: 5px;
  outline: none; font-size: 13px;
}
.zz-row input:focus, .zz-row select:focus { border-color: #5a9cff; }
.zz-chk { display: flex; align-items: center; gap: 6px; color: #b9bec6; font-size: 12px; margin: 8px 0; }
.zz-status {
  margin: 10px 0 6px; padding: 7px 9px; border-radius: 6px; font-size: 12px; line-height: 1.6;
  background: #1a1c20; color: #b8bec8; border: 1px solid #30333a; white-space: pre-wrap;
}
.zz-status.ok { color: #79d694; border-color: #2c5e3e; background: #17231b; }
.zz-status.err { color: #ff8d85; border-color: #6b2f2c; background: #261817; }
.zz-btns { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
.zz-btns button {
  flex: 1 1 0; min-width: 80px; height: 32px; border-radius: 6px; border: 1px solid #484c55;
  background: #2d3037; color: #e8e8e8; font-size: 13px; cursor: pointer;
}
.zz-btns button:hover { background: #363a43; }
.zz-btns button.primary { background: #2b6cff; border-color: #2b6cff; color: #fff; font-weight: 600; }
.zz-btns button.primary:hover { background: #3d7cff; }
.zz-btns button:disabled { opacity: .55; cursor: default; }
.zz-note { color: #8d939c; font-size: 11px; line-height: 1.65; margin-top: 10px; }
.zz-kv { color: #8d939c; font-size: 11px; margin-top: 2px; word-break: break-all; white-space: pre-wrap; }
`
  document.head.appendChild(s)
}

function h(tag, attrs, children) {
  const el = document.createElement(tag)
  if (attrs) Object.keys(attrs).forEach(k => {
    if (k === 'text') el.textContent = attrs[k]
    else if (k === 'class') el.className = attrs[k]
    else el.setAttribute(k, attrs[k])
  })
  ;(children || []).forEach(c => c && el.appendChild(c))
  return el
}

function buildUI() {
  if (els) return
  injectStyle()
  const badge = h('div', { id: 'zhizi-badge', title: '智子云账号 / 算力设置（点击打开）' })
  badge.appendChild(h('span', { class: 'dot' }))
  const badgeText = h('span', { id: 'zhizi-badge-text', text: '智子云：连接中…' })
  badge.appendChild(badgeText)
  badge.addEventListener('click', () => openModal())

  const sel = id => h('select', { id })
  const accInput = h('input', { id: 'zz-account', type: 'text', placeholder: '手机号或邮箱', autocomplete: 'off' })
  const pwdInput = h('input', { id: 'zz-password', type: 'password', placeholder: '智子云密码', autocomplete: 'off' })
  const gpuSel = sel('zz-gpu'), modelSel = sel('zz-model'), backendSel = sel('zz-backend')
  const rememberChk = h('input', { id: 'zz-remember', type: 'checkbox' })
  const autoChk = h('input', { id: 'zz-auto', type: 'checkbox' })
  const statusBox = h('div', { class: 'zz-status', id: 'zz-status', text: '' })
  const kvBox = h('div', { class: 'zz-kv', id: 'zz-kv', text: '' })
  const btnLogin = h('button', { class: 'primary', id: 'zz-login', text: '登录并连接' })
  const btnLogout = h('button', { id: 'zz-logout', text: '退出登录' })
  const btnClose = h('button', { id: 'zz-close', text: '关闭' })

  const box = h('div', { class: 'zz-box' }, [
    h('h2', { text: '智子云 · 纯智子引擎版' }),
    h('div', { class: 'zz-sub', text: '本版本已移除本地 KataGo / Leela Zero 引擎与权重，所有分析、复盘、对弈都通过智子云云端 KataGo 完成（按智子云档位计费，需联网与登录）。' }),
    h('div', { class: 'zz-row' }, [h('label', { text: '账号' }), accInput]),
    h('div', { class: 'zz-row' }, [h('label', { text: '密码' }), pwdInput]),
    h('div', { class: 'zz-row' }, [h('label', { text: '算力档位' }), gpuSel]),
    h('div', { class: 'zz-row' }, [h('label', { text: '模型权重' }), modelSel]),
    h('div', { class: 'zz-row' }, [h('label', { text: '引擎后端' }), backendSel]),
    h('label', { class: 'zz-chk' }, [rememberChk, h('span', { text: '记住账号密码（保存在本机 user-data）' })]),
    h('label', { class: 'zz-chk' }, [autoChk, h('span', { text: '启动时自动登录并连接智子云' })]),
    statusBox,
    kvBox,
    h('div', { class: 'zz-btns' }, [btnLogin, btnLogout, btnClose]),
    h('div', { class: 'zz-note', text: '说明：智子云为非官方接入，接口/计费以智子云官方为准；密码仅存本机 user-data 的 zhizi.json，公用电脑请取消“记住账号密码”。更改算力档位/模型/后端后会自动重启引擎。' }),
  ])
  const modal = h('div', { id: 'zhizi-modal' }, [box])
  modal.addEventListener('mousedown', e => { if (e.target === modal) closeModal() })

  document.body.appendChild(badge)
  document.body.appendChild(modal)

  els = { badge, badgeText, modal, accInput, pwdInput, gpuSel, modelSel, backendSel, rememberChk, autoChk, statusBox, kvBox, btnLogin, btnLogout, btnClose }
  els.pwdMasked = false

  btnLogin.addEventListener('click', onLogin)
  btnLogout.addEventListener('click', onLogout)
  btnClose.addEventListener('click', closeModal)
  pwdInput.addEventListener('keydown', e => { if (e.key === 'Enter') onLogin() })
  pwdInput.addEventListener('input', () => { els.pwdMasked = false })
  accInput.addEventListener('keydown', e => { if (e.key === 'Enter') pwdInput.focus() })
  autoChk.addEventListener('change', () => { ipc.invoke('zhizi:set-auto', autoChk.checked) })
  gpuSel.addEventListener('change', onComputeChange)
  modelSel.addEventListener('change', onComputeChange)
  backendSel.addEventListener('change', onComputeChange)

  ipc.on('lzg-zhizi-state', (e, s) => { st = s; applyState() })
  ipc.on('lzg-zhizi-need-login', (e, d) => { openModal((d && d.message) || '') })
  ipc.on('zhizi-open-login', () => openModal())
  ipc.invoke('zhizi:get-state').then(s => { st = s; fillOptions(); fillInputs(); applyState(); maybeAutoOpen() })
}

function fillOptions() {
  if (!els || !st || !st.options) return
  const fill = (sel, list) => {
    const cur = sel.value
    sel.innerHTML = ''
    ;(list || []).forEach(([v, label]) => sel.appendChild(h('option', { value: v, text: label })))
    if (cur) sel.value = cur
  }
  fill(els.gpuSel, st.options.gpus)
  fill(els.modelSel, st.options.weights)
  fill(els.backendSel, st.options.backends)
}

function fillInputs() {
  if (!els || !st) return
  if (!els.accInput.value) els.accInput.value = st.accountId || ''
  if (st.hasPassword) { els.pwdInput.value = '••••••••'; els.pwdMasked = true }
  els.gpuSel.value = st.gpu
  els.modelSel.value = st.model
  els.backendSel.value = st.backend
  els.rememberChk.checked = st.remember
  els.autoChk.checked = st.autoLogin
}

function applyState() {
  if (!els || !st) return
  // 徽标
  let bs = 'login', txt = '智子云：未登录'
  if (st.readyCount > 0) { bs = 'ready'; txt = '智子云：' + st.statusText }
  else if (st.statusText === '连接中…') { bs = 'connecting'; txt = '智子云：连接中…' }
  else if (st.statusText === '连接失败') { bs = 'login'; txt = '智子云：连接失败' }
  els.badge.dataset.state = bs
  els.badgeText.textContent = txt

  let cls = 'zz-status', msg = ''
  if (st.readyCount > 0) { cls += ' ok'; msg = '已连接智子云，引擎就绪。' + (st.accountId ? '账号：' + st.accountId : '') }
  else if (st.lastError) { cls += ' err'; msg = '状态：' + st.lastError }
  else if (st.statusText === '连接中…') msg = '正在连接智子云…'
  else if (!st.loggedIn) msg = '尚未登录智子云。请输入账号密码后点击「登录并连接」。'
  else msg = '已登录' + (st.accountId ? '（' + st.accountId + '）' : '') + '，等待连接…'
  if (!st.lastError || st.readyCount > 0 || st.statusText === '连接中…' || st.loggedIn) {
    els.statusBox.className = cls
    els.statusBox.textContent = msg
  }
  els.kvBox.textContent = '当前算力：' + st.args + (st.sessionCount ? '\n活动会话数：' + st.sessionCount : '')

  els.btnLogin.disabled = !!st.loggingIn
  els.btnLogin.textContent = st.loggingIn ? '正在登录…' : (st.loggedIn ? '重新登录并连接' : '登录并连接')
  els.btnLogout.disabled = !(st.loggedIn || st.accountId)

  if (st.accountId && !els.accInput.value) els.accInput.value = st.accountId
  if (st.hasPassword && !els.pwdMasked && !els.pwdInput.value) { els.pwdInput.value = '••••••••'; els.pwdMasked = true }
  els.gpuSel.value = st.gpu
  els.modelSel.value = st.model
  els.backendSel.value = st.backend
  els.rememberChk.checked = st.remember
  els.autoChk.checked = st.autoLogin
}

function maybeAutoOpen() {
  if (!st) return
  if (st.readyCount > 0) return
  if (st.lastError) { openModal(st.lastError); return }
  if (!st.loggedIn && !(st.accountId && st.hasPassword && st.autoLogin)) {
    openModal('欢迎使用纯智子引擎版：请先登录智子云账号。')
  }
}

function openModal(msg) {
  if (!els) return
  modalOpen = true
  els.modal.classList.add('show')
  if (typeof msg === 'string' && msg) {
    pendingMsg = msg
    els.statusBox.className = 'zz-status err'
    els.statusBox.textContent = msg
  }
  if (!els.accInput.value) els.accInput.focus()
  else if (!els.pwdInput.value) els.pwdInput.focus()
}
function closeModal() {
  if (!els) return
  modalOpen = false
  els.modal.classList.remove('show')
  pendingMsg = ''
}

async function onLogin() {
  if (!els) return
  const account = els.accInput.value.trim()
  let password = els.pwdInput.value
  if (els.pwdMasked && password === '••••••••') password = '' // 让主进程用已存密码
  if (!account) { openModal('请输入智子云账号（手机号或邮箱）'); return }
  if (!password && !(st && st.hasPassword)) { openModal('请输入智子云密码'); return }
  els.btnLogin.disabled = true
  els.statusBox.className = 'zz-status'
  els.statusBox.textContent = '正在登录智子云…'
  try {
    const res = await ipc.invoke('zhizi:login', { account, password, remember: els.rememberChk.checked })
    if (res && res.ok) {
      if (res.state) { st = res.state; applyState() }
      els.pwdInput.value = '••••••••'
      els.pwdMasked = true
      setTimeout(() => { if (st && st.readyCount > 0) closeModal() }, 800)
      return
    }
    const msg = '登录失败：' + ((res && res.error) || '未知错误')
    els.statusBox.className = 'zz-status err'
    els.statusBox.textContent = msg
    els.btnLogin.disabled = false
  } catch (e) {
    els.statusBox.className = 'zz-status err'
    els.statusBox.textContent = '登录失败：' + ((e && e.message) || e)
    els.btnLogin.disabled = false
  }
}

async function onLogout() {
  try { await ipc.invoke('zhizi:logout') } catch (e) {}
  els.pwdInput.value = ''
  els.pwdMasked = false
  els.accInput.value = ''
  openModal('已退出登录。')
  if (st) { st = Object.assign({}, st, { loggedIn: false, hasPassword: false, token: '' }); applyState() }
}

async function onComputeChange() {
  if (!els) return
  const gpu = els.gpuSel.value, model = els.modelSel.value, backend = els.backendSel.value
  try { st = await ipc.invoke('zhizi:set-compute', { gpu, model, backend }) } catch (e) {}
  applyState()
}

function init() {
  buildUI()
  if (!st) {
    // 主进程还没推送状态：主动拉一次
    ipc.invoke('zhizi:get-state').then(s => { st = s; fillOptions(); fillInputs(); applyState(); maybeAutoOpen() })
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
else init()

module.exports = { init, openModal, closeModal }
