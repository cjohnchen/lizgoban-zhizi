/*
 * 弈客直播（主进程）——纯智子版
 * 直播列表（带签名）与单房间 SGF（公开接口），与 weiqi-desktop 2.1.0 的 yike 实现一致：
 *   列表：GET https://api.yikeweiqi.com/v2/golive/list?p=1&since=0&official=1&version=2&usertoken=-1
 *         签名头 AppKey / CurTime / Nonce / CheckSum = sha1(APP_SECRET + Nonce + CurTime) / version / usertoken / Platform=H5
 *   房间：GET https://api.yikeweiqi.com/golive/dtl?id=<房间ID>[&flag=1]
 *         JSON 的 Result.live.Content / Result.game.Content 为 SGF
 * 仅访问弈客直播相关接口（防被塞任意 URL）。
 */
'use strict'

const https = require('https')
const crypto = require('crypto')

const API_LIST = 'https://api.yikeweiqi.com/v2/golive/list?p=1&since=0&official=1&version=2&usertoken=-1'
const DTL_PREFIX = 'https://api.yikeweiqi.com/golive/dtl?id='
// 弈客 web 端签名参数（取自 home.yikeweiqi.com 前端 bundle）
const APP_KEY = '3396jtzhK57XhJom'
const APP_SECRET = 'hfdSXRKm0DQyLmNXmNCNkZpjy2o5q1Hk'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'

function allow(url) {
    return /^https:\/\/api\.yikeweiqi\.com\/golive\/dtl\?/i.test(url) ||
        /^https:\/\/api\.yikeweiqi\.com\/v2\/golive\/list\?/i.test(url)
}

function httpGetText(url, headers, timeoutMs) {
    return new Promise((resolve, reject) => {
        if (!allow(url)) {reject(new Error('只允许访问弈客直播接口')); return}
        let u
        try {u = new URL(url)} catch (e) {reject(new Error('地址无效')); return}
        const req = https.get({hostname: u.hostname, path: u.pathname + u.search,
                               headers: headers || {}}, res => {
            const code = res.statusCode || 0
            if (code >= 300 && code < 400 && res.headers.location) {
                res.resume()
                const next = new URL(res.headers.location, url).toString()
                httpGetText(next, headers, timeoutMs).then(resolve, reject)
                return
            }
            const chunks = []
            res.on('data', c => chunks.push(c))
            res.on('end', () => {
                if (code !== 200) {reject(new Error('弈客接口返回 HTTP ' + code)); return}
                resolve(Buffer.concat(chunks).toString('utf8'))
            })
        })
        req.on('error', e => reject(new Error('网络请求失败：' + (e.message || e))))
        req.setTimeout(timeoutMs || 15000, () => {
            try {req.destroy()} catch (e) {}
            reject(new Error('弈客接口响应超时，请检查网络后重试'))
        })
    })
}

// 直播列表（必须带签名头；纯 Node https.get，头大小写与字段与网页端一致）
function fetchList() {
    const nonce = Math.floor(Math.random() * 1e8)
    const curTime = Date.now()
    const checkSum = crypto.createHash('sha1')
          .update(APP_SECRET + nonce + curTime).digest('hex')
    const headers = {
        AppKey: APP_KEY, CurTime: curTime, CheckSum: checkSum, Nonce: nonce,
        version: 96813, usertoken: '-1', Platform: 'H5',
        'User-Agent': UA, Origin: 'https://home.yikeweiqi.com',
        Referer: 'https://home.yikeweiqi.com/',
        Accept: 'application/json, text/plain, */*',
    }
    return httpGetText(API_LIST, headers).then(t => {
        let d
        try {d = JSON.parse(t)}
        catch (e) {throw new Error('弈客列表返回非 JSON：' + String(t).slice(0, 80))}
        if (!d || d.Status !== 1200) {
            throw new Error((d && d.Message) || ('弈客列表状态 ' + (d && d.Status)))
        }
        return ((d.Result && d.Result.list) || []).map(x => ({
            id: String(x.Id), name: x.GameName || '', black: x.BlackName || '',
            white: x.WhiteName || '', hands: x.HandsCount || 0,
            status: x.Status, version: x.Version,
        }))
    })
}

// 支持：直播房间 URL（#/live/new-room/…、#/live/room/…、#/live/board/…）、
// 对局页 #/unite/<id>、直接 api 地址、纯房间号
function parseRoom(input) {
    const s = String(input || '').trim()
    if (!s) {return null}
    // 从混杂文本（如「【弈客直播】链接…」）中提取第一个 URL
    const urlM = s.match(/https?:\/\/[^\s"'<>，。]+/i)
    const src = urlM ? urlM[0] : s
    // 纯房间号
    if (/^\d{3,12}$/.test(src)) {return {id: src, flag: true, api: DTL_PREFIX + src + '&flag=1'}}
    // 直接接口地址
    if (/api\.yikeweiqi\.com\/golive\/dtl/i.test(src)) {
        const dm = src.match(/[?&]id=(\d{3,12})/)
        if (dm) {return {id: dm[1], flag: /[?&]flag=1/.test(src), api: src}}
    }
    const hashIdx = src.indexOf('#')
    const path = hashIdx >= 0 ? src.slice(hashIdx + 1) : src
    const hostM = src.match(/https?:\/\/([^/]+)/i)
    const host = hostM ? hostM[1].toLowerCase() : 'home.yikeweiqi.com'
    const base = host.replace(/^(home|www|m)\./i, '').replace(/^api\./i, '') || 'yikeweiqi.com'
    const apiHost = 'api.' + base
    let m = path.match(/\/live\/(?:new-room|room|board)\/(\d{3,12})/i)
    if (m) {return {id: m[1], flag: true, api: 'https://' + apiHost + '/golive/dtl?id=' + m[1] + '&flag=1'}}
    m = path.match(/\/unite\/(\d{3,12})/i)
    if (m) {return {id: m[1], flag: false, api: 'https://' + apiHost + '/golive/dtl?id=' + m[1]}}
    m = path.match(/(?:room|id)=(\d{3,12})/i)
    if (m) {return {id: m[1], flag: true, api: 'https://' + apiHost + '/golive/dtl?id=' + m[1] + '&flag=1'}}
    // 兜底：文本中任意 4~12 位数字（如「房间 186592」）
    const fb = s.match(/(?:^|\D)(\d{4,12})(?:\D|$)/)
    if (fb) {return {id: fb[1], flag: true, api: DTL_PREFIX + fb[1] + '&flag=1'}}
    return null
}

function extractSgf(txt) {
    const t = String(txt || '').trim()
    if (!t) {throw new Error('接口无返回（网络异常或接口暂不可用）')}
    if (t.charAt(0) === '(') {return t}
    let d
    try {d = JSON.parse(t)}
    catch (e) {throw new Error('接口返回非 JSON/SGF：' + t.slice(0, 60))}
    if (d && d.__error) {throw new Error('网络请求失败：' + d.__error)}
    if (d && d.Status && d.Status !== 1200) {throw new Error('弈客接口状态 ' + d.Status)}
    const r = d && d.Result
    if (!r) {throw new Error('返回中无 Result（房间可能未开赛或已结束）')}
    if (typeof r === 'string' && r.indexOf('(') >= 0) {return r}
    const cand = r.live || r.game || r
    if (cand && typeof cand.Content === 'string' && cand.Content.indexOf('(') >= 0) {
        return cand.Content
    }
    const vals = Object.keys(r).map(k => r[k] && r[k].Content)
    for (let i = 0; i < vals.length; i++) {
        if (typeof vals[i] === 'string' && vals[i].indexOf('(') >= 0) {return vals[i]}
    }
    throw new Error('未找到直播 SGF（房间可能未开赛或已结束）')
}

function fetchSgf(input) {
    const info = (input && typeof input === 'object' && input.api) ? input : parseRoom(input)
    if (!info) {return Promise.reject(new Error('无法识别弈客链接，请贴直播房间 URL 或房间号'))}
    const headers = {
        'User-Agent': UA, Referer: 'https://home.yikeweiqi.com/',
        Accept: 'application/json, text/plain, */*',
    }
    return httpGetText(info.api, headers).then(txt => ({
        id: info.id, sgf: extractSgf(txt), api: info.api,
    }))
}

module.exports = {fetchList, parseRoom, fetchSgf, extractSgf}
