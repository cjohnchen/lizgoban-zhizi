/*
 * 野狐搜谱（主进程）——纯智子版
 * 按野狐昵称查公开对局列表、按 chessid 取单局 SGF。
 * 接口全部是野狐公开接口（与 weiqi-desktop 的 fox.js 一致）：
 *   https://newframe.foxwq.com/cgi/QueryUserInfoPanel?srcuid=0&username=<昵称>
 *   https://h5.foxwq.com/yehuDiamond/chessbook_local/YHWQFetchChessList?dstuid=<uid>&type=1&fetchnum=<n>
 *   https://h5.foxwq.com/yehuDiamond/chessbook_local/YHWQFetchChess?chessid=<chessid>
 * 仅当 allowlist 通过才发出（防止被塞任意 URL）。
 */
'use strict'

const https = require('https')

const API_USER = 'https://newframe.foxwq.com/cgi/QueryUserInfoPanel?srcuid=0&username='
const API_LIST = 'https://h5.foxwq.com/yehuDiamond/chessbook_local/YHWQFetchChessList?dstuid='
const API_CHESS = 'https://h5.foxwq.com/yehuDiamond/chessbook_local/YHWQFetchChess?chessid='
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) LizGobanZhizi/0.9'

function allow(url) {
    return /^https:\/\/([a-z0-9-]+\.)?foxwq\.com\//i.test(url)
}

function httpGetText(url, timeoutMs) {
    return new Promise((resolve, reject) => {
        if (!allow(url)) { reject(new Error('只允许访问野狐公开接口')); return }
        const req = https.get(url, { headers: { 'User-Agent': UA, 'Accept': 'application/json, text/plain, */*' } }, res => {
            const code = res.statusCode || 0
            if (code >= 300 && code < 400 && res.headers.location) {
                // follow redirect once
                res.resume()
                const next = new URL(res.headers.location, url).toString()
                httpGetText(next, timeoutMs).then(resolve, reject)
                return
            }
            const chunks = []
            res.on('data', c => chunks.push(c))
            res.on('end', () => {
                if (code !== 200) { reject(new Error('野狐接口返回 HTTP ' + code)); return }
                resolve(Buffer.concat(chunks).toString('utf8'))
            })
        })
        req.on('error', e => reject(new Error('网络请求失败：' + (e.message || e))))
        req.setTimeout(timeoutMs || 15000, () => {
            try { req.destroy() } catch (e) {}
            reject(new Error('野狐接口响应超时，请检查网络后重试'))
        })
    })
}

function getJson(url, timeoutMs) {
    return httpGetText(url, timeoutMs).then(t => {
        try { return JSON.parse(t) }
        catch (e) { throw new Error('接口返回非 JSON：' + String(t).slice(0, 80)) }
    })
}

function findUser(nick) {
    const q = encodeURIComponent(String(nick || '').trim())
    if (!q) { return Promise.reject(new Error('请填写野狐昵称')) }
    return getJson(API_USER + q).then(d => {
        const uid = d && d.uid != null ? String(d.uid) : ''
        // 未找到时野狐返回 result=101201 且 uid="0"——必须挡掉 uid=0，
        // 否则后面按 dstuid=0 查列表会拿到别人的棋局（实测会返回随机对局）
        if (!d || d.result !== 0 || !uid || uid === '0' || uid === 'undefined') {
            throw new Error((d && d.resultstr) || '未找到该昵称的账号')
        }
        if (String(d.hide_game_record) === '1') { throw new Error('该账号设置了不公开棋谱') }
        return { uid, username: d.username || nick, dan: d.dan || 0 }
    })
}

function fetchGames(nick, limit) {
    const lim = Math.max(1, Math.min(200, parseInt(limit, 10) || 20))
    return findUser(nick).then(u =>
        getJson(API_LIST + encodeURIComponent(u.uid) + '&type=1&fetchnum=' + lim).then(d => {
            if (!d || d.result !== 0) { throw new Error((d && d.resultstr) || '获取对局列表失败') }
            const games = (d.chesslist || []).map(r => ({
                chessid: String(r.chessid),
                black: r.blacknick || '', white: r.whitenick || '',
                blackdan: r.blackdan || 0, whitedan: r.whitedan || 0,
                result: r.winner === 1 ? '黑胜' : (r.winner === 2 ? '白胜' : '和/未终局'),
                moves: r.movenum || 0, size: r.boardsize || 19,
                date: r.starttime || '', title: r.title || '',
            }))
            return { uid: u.uid, username: u.username, dan: u.dan, games }
        })
    )
}

// 野狐方言归一化（与 weiqi-desktop fox.js 相同规则）
function normalizeSgf(sgf) {
    let s = String(sgf || '')
    if (s.charCodeAt(0) === 0xFEFF) { s = s.slice(1) }
    // 字面 \r \n \t 转真字符
    s = s.replace(/\\r/g, '\r').replace(/\\n/g, '\n').replace(/\\t/g, '\t')
    // KM 归一化：野狐 KM[375] = 3.75 子 → 7.5 目（先 /100 若 |v|>=200，再 .25/.75 子→目）
    s = s.replace(/KM\[(-?\d+(?:\.\d+)?)\]/, (m0, num) => {
        let v = parseFloat(num)
        if (!isFinite(v)) { return m0 }
        if (Math.abs(v) >= 200) { v = v / 100 }
        if (Math.abs(v) <= 4 && /\.25$|\.75$/.test(String(v))) { v = v * 2 }
        return 'KM[' + v + ']'
    })
    // 开局连续单值 ;AB[x];AB[y] 合并进根节点 AB[x][y]
    const m = s.match(/^(\(;[^;]*?)((?:;AB\[[a-z]{2}\])+)(;.*)$/)
    if (m) {
        const pts = []; const re = /AB\[([a-z]{2})\]/g; let mm
        while ((mm = re.exec(m[2])) !== null) { pts.push(mm[1]) }
        if (pts.length >= 2) { s = m[1] + 'AB[' + pts.join('][') + ']' + m[3] }
    }
    return s
}

function fetchSgf(chessid) {
    const id = String(chessid || '').trim()
    if (!/^\d{6,}$/.test(id)) { return Promise.reject(new Error('非法的 chessid')) }
    return getJson(API_CHESS + encodeURIComponent(id)).then(d => {
        if (!d || d.result !== 0 || !d.chess) {
            throw new Error((d && d.resultstr) || '该局 SGF 不可用')
        }
        return normalizeSgf(d.chess)
    })
}

module.exports = { findUser, fetchGames, fetchSgf, normalizeSgf }
