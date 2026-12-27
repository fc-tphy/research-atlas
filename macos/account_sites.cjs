'use strict'
// Only the private service channel calls this module. There is no page IPC bridge.
const fs = require('node:fs')
const {interact} = require('./site_controls.cjs')
const controls = new Set(['click','fill','append','select','hover','press','scroll','drag','canvas','upload','download'])
const {join, basename} = require('node:path')
const {createHash, randomUUID} = require('node:crypto')
const pages = new WeakMap()

function address(raw) {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.username || u.password ||
        !/^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/i.test(u.hostname) ||
        /\.(?:localhost|local|internal)$/i.test(u.hostname)) return null
    return u
  } catch { return null }
}

function sameSiteLink(origin, raw, postBody) {
  const next = address(raw)
  if (postBody || next?.origin !== origin ||
      /(?:^|\/)(?:log[-_]?in|sign[-_]?(?:in|up)|oauth2?|authorize|sessions?|password|two[-_]?factor|otp|mfa|verification|tokens?|security|billing|payment|auth|account\/settings)(?:\/|$)/i.test(next.pathname) ||
      /[?&#](?:code|state|access_token|id_token|token|secret)=/i.test(next.search+next.hash)) return null
  return next.href
}

// loadURL resolves at did-finish-load. Chromium can still report a loading
// main frame at that point, including during a same-site redirect. Wait for
// that navigation to settle without issuing another request or replaying a click.
async function readyPage(wc, url) {
  const deadline = Date.now() + 30000
  if (url) {
    let expired = false
    const timer = setTimeout(()=>{
      expired = true
      if (!wc.isDestroyed()) wc.stop()
    }, 30000)
    try { await pages.get(wc).load(url) } finally { clearTimeout(timer) }
    if (expired) return false
  }
  if (wc.isDestroyed() || !wc.isLoadingMainFrame()) return !wc.isDestroyed()
  return new Promise(resolve=>{
    const finish = ok=>{
      clearTimeout(timer)
      clearInterval(poll)
      wc.off('did-stop-loading', check)
      wc.off('destroyed', closed)
      wc.off('did-fail-load', failed)
      resolve(ok)
    }
    const closed = ()=>finish(false)
    const failed = (_event, code, _description, _url, main)=>{ if (main && code !== -3) finish(false) }
    const check = ()=>{
      if (wc.isDestroyed()) closed()
      else if (!wc.isLoadingMainFrame()) finish(true)
    }
    const timer = setTimeout(closed, Math.max(0, deadline - Date.now()))
    // A busy subframe can delay did-stop-loading after the main frame is ready.
    const poll = setInterval(check, 100)
    wc.on('did-stop-loading', check)
    wc.once('destroyed', closed)
    wc.on('did-fail-load', failed)
    check()
  })
}

// Stage bounded chunks only in the isolated world for the observed file input.
// Never embed a path in page code. The page gets a File only after the final
// digest, account, control and navigation checks have all passed.
async function stageUpload(wc, state, req, paths) {
  const files = req.files || [req.file]
  if (!Array.isArray(paths)) paths = [paths]
  const {control} = req
  if (!files.length || paths.length !== files.length || !/^[a-f0-9]{16}$/.test(control)) return false
  const total = files.reduce((sum,f)=>sum + f.bytes, 0)
  const buffer = Buffer.allocUnsafe(512 * 1024)
  let prepared = 0
  for (const [index,file] of files.entries()) {
    const path = paths[index]
    if (!path || basename(path) !== file.name || !Number.isSafeInteger(file.bytes) || file.bytes < 0) return false
    const handle = await fs.promises.open(path,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size !== file.bytes) return false
      const digest = createHash('sha256')
      let sent = 0
      while (sent < info.size) {
        const {bytesRead} = await handle.read(buffer,0,Math.min(buffer.length,info.size-sent),sent)
        if (!bytesRead || state.manual || state.transfer?.cancelled || state.win?.webContents !== wc ||
            wc.isLoadingMainFrame() || address(wc.getURL())?.origin !== state.origin) return false
        const chunk = buffer.subarray(0,bytesRead)
        digest.update(chunk)
        // Immutable blobs let Chromium spill large data to its backing store.
        // No whole-file byte array, path or handle is ever exposed to a page.
        const ok = await wc.executeJavaScriptInIsolatedWorld(9991,[{code:`(()=>{
          const item = globalThis.atlasControls?.get('${control}')
          if (!item || item.kind !== 'upload' || item.href !== location.href || !item.el.isConnected) return false
          const data = '${chunk.toString('base64')}'
          const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(data) : Uint8Array.from(atob(data), c=>c.charCodeAt(0))
          const parts = item.parts ??= []
          ;(parts[${index}] ??= []).push(new Blob([bytes]))
          return true
        })()`}])
        if (!ok) return false
        sent += bytesRead
        prepared += bytesRead
        state.transfer?.report('prepare',prepared,total,index+1,files.length)
      }
      if (digest.digest('hex') !== file.sha256 || (await handle.stat()).size !== sent) return false
    } finally { await handle.close() }
  }
  return !state.transfer?.cancelled
}

// webkitRelativePath is read-only and File wrappers are world-specific. Send
// only the selected folder's relative names after the checked files are ready.
function relativeNames(eventName) {
  const listener = e=>{
    if (!(e.target instanceof HTMLInputElement) || !e.target.webkitdirectory) return
    const names = JSON.parse(e.detail)
    const files = e.target.files
    if (names.length !== files.length) return
    names.forEach((name,i)=>Object.defineProperty(files[i],'webkitRelativePath',{value:name}))
    e.preventDefault()
  }
  document.addEventListener(eventName,listener,{capture:true,once:true})
  setTimeout(()=>document.removeEventListener(eventName,listener,true),30000)
}

function observe(wc,args) {
  return wc.executeJavaScriptInIsolatedWorld(9991,[{code:'('+interact.toString()+')('+JSON.stringify(args)+')'}])
}

const overleaf = 'https://www.overleaf.com'
const sleep = ms=>new Promise(resolve=>setTimeout(resolve,ms))

// Wait for React to mount each control. Poll only for observations. The two
// menu clicks consume fresh, single-use handles in the same isolated world.
async function projectChooser(state,wc) {
  const current = ()=>!state.transfer.cancelled && !state.manual && state.win?.webContents===wc && !wc.isDestroyed()
  for (const step of ['start','menu','choose']) {
    const deadline = Date.now()+10000
    const args = {origin:overleaf,method:'read',projectStep:step}
    let view
    do {
      if (!current()) return {status:'cancelled'}
      view = await observe(wc,args)
      if (view.status!=='waiting') break
      await sleep(120)
    } while (Date.now()<deadline)
    if (view.status==='waiting') return {status:'error',stage:step,message:{
      start:'New project button unavailable. No file selected.',
      menu:'Existing project (.zip) menu item unavailable. No file selected.',
      choose:'ZIP chooser unavailable. No file selected.'
    }[step]}
    if (view.status!=='ok' || view.control.action==='upload') return view
    if (!current()) return {status:'cancelled'}
    if (step==='choose' || view.control.action!=='click') return {status:'error',message:'Unexpected control. No file selected.'}
    const click = await observe(wc,{...args,method:'click',control:view.control.control,label:view.control.label})
    if (click.status!=='ok') return click
  }
}

// Overleaf starts the upload on file selection. A successful POST and a
// navigation to the editor are the receipt. Never replay an uncertain upload.
async function projectResult(state,wc,blockedPage) {
  const unknown = {status:'error',submissionUnknown:true,stage:'verify',
    message:'The ZIP may have been sent. Check the Overleaf project list with site_browser read before any retry.'}
  const deadline = Date.now()+30000
  while (Date.now()<deadline) {
    if (state.transfer.cancelled || state.manual || state.win?.webContents!==wc || wc.isDestroyed()) return unknown
    const issue = blockedPage(state)
    if (issue) return {...unknown,...issue}
    const http = state.transfer.importCode
    if (http >= 400) return {status:'error',stage:'upload',selected:1,http,
      message:'Overleaf rejected the ZIP (HTTP '+http+'). Check the upload dialog.'}
    const url = address(wc.getURL())
    if (!wc.isLoadingMainFrame() && url?.origin===overleaf) {
      const opened = /^\/project\/[a-f0-9]{24}\/?$/i.test(url.pathname)
      const check = await observe(wc,opened ? {origin:overleaf,method:'verify'} :
        {origin:overleaf,method:'read',projectStep:'verify'}).catch(()=>null)
      if (wc.isDestroyed()) return unknown
      if (wc.getURL()!==url.href || wc.isLoadingMainFrame()) {
        await sleep(100)
        continue
      }
      if (check?.status==='error') return {...unknown,...check}
      if (opened && check?.status==='ok' && http>=200 && http<300 && !wc.isDestroyed() &&
          wc.getURL()===url.href && !state.manual && state.win?.webContents===wc) {
        return {status:'ok',stage:'created',selected:1,http,url:url.origin+url.pathname,
          message:'Overleaf accepted the ZIP and opened the new project. Compilation has not been checked.'}
      }
    }
    await sleep(250)
  }
  return unknown
}

// Scope a browser download to this account, its page and one observed action.
// GitHub serves the bytes of its ZIP exports and release assets on separate hosts.
function downloadOrigin(origin, raw) {
  const url = address(raw)
  return url?.origin === origin || raw.startsWith('blob:'+origin+'/') ||
    (origin === 'https://github.com' && url && !url.port &&
      ['codeload.github.com','objects.githubusercontent.com','release-assets.githubusercontent.com','raw.githubusercontent.com'].includes(url.hostname))
}

function directoryInfo(path) {
  const info = fs.lstatSync(path, {bigint:true})
  if (!info.isDirectory() || fs.realpathSync(path)!==path) throw Error('Unavailable destination')
  return {path, dev:String(info.dev), ino:String(info.ino)}
}

function unchanged(dest) {
  try {
    const info = directoryInfo(dest.path)
    return info.dev===dest.dev && info.ino===dest.ino
  } catch { return false }
}

// Publish only complete files. Never let a response replace an existing file.
async function publish(temp, name, destination, stopped) {
  const dot = name.lastIndexOf('.')
  const [stem,ext] = dot>0 ? [name.slice(0,dot),name.slice(dot)] : [name,'']
  for (let serial=1; ; serial++) {
    if (stopped() || !unchanged(destination)) throw Error('Destination changed')
    const filename = serial===1 ? name : stem+'_'+serial+ext
    const path = join(destination.path,filename)
    try {
      try { await fs.promises.link(temp,path) }
      catch (e) {
        if (!['EPERM','ENOTSUP','EXDEV','EOPNOTSUPP','ENOSYS'].includes(e.code)) throw e
        await fs.promises.copyFile(temp,path,fs.constants.COPYFILE_EXCL)
      }
      return filename
    } catch (e) {
      if (e.code!=='EEXIST') throw e
    }
  }
}

async function downloadBatch(state, o, dialog, t) {
  const {win,transfer,origin} = state
  const wc = win.webContents
  const {url,urls,control,label} = o.request
  const page = new URL(url)
  const items = urls || [null]
  const inspect = method=>wc.executeJavaScriptInIsolatedWorld(9991,[{code:'('+interact.toString()+')('+
    JSON.stringify({origin,method,control,label,page:page.origin+page.pathname})+')'}])
  const directFromBlank = !!urls && !wc.getURL()
  const valid = ()=>!transfer.cancelled && !state.manual && state.win===win && !wc.isDestroyed() &&
    (address(wc.getURL())?.origin===origin || (directFromBlank && !wc.getURL()))
  if (!items.length || (urls && (!Array.isArray(urls) || urls.some(u=>address(u)?.origin!==origin))))
    return {status:'error',message:'Select download links from this site.'}
  if (!directFromBlank) {
    const verified = await inspect('verify')
    if (verified.status!=='ok') return verified
  }
  let dest = o.destination
  if (!dest) {
    const options = {title:t('Save downloads to','选择下载文件夹'),properties:['openDirectory','createDirectory']}
    const chosen = await (directFromBlank ? dialog.showOpenDialog(options) : dialog.showOpenDialog(win,options))
    if (chosen.canceled || !chosen.filePaths?.length || !valid()) return {status:'cancelled',saved:[]}
    dest = directoryInfo(fs.realpathSync(chosen.filePaths[0]))
  }
  const saved = []
  for (const [index,link] of items.entries()) {
    if (!valid()) return {status:'cancelled',saved}
    if (!unchanged(dest)) return {status:'error',saved,message:t('Download folder changed. Choose it again in Accounts & websites.',
      '下载文件夹已变更。请在「账号与网站」中撤销下载授权后重新选择。')}
    let temp
    const report = (done,total)=>transfer.report('download',done,total,index+1,items.length)
    report(0,0)
    try {
      temp = fs.mkdtempSync(join(dest.path,'.atlas-download-'))
      const file = join(temp,'transfer')
      const result = await new Promise(resolve=>{
        let expected = link, current, finished = false
        const finish = result=>{
          if (finished) return
          finished = true
          clearTimeout(timer)
          wc.off('destroyed',stop)
          state.acceptDownload = null
          transfer.stop = null
          resolve(result)
        }
        const fail = message=>finish({status:'error',message})
        const stop = ()=>{
          transfer.cancelled = true
          if (!current) return finish({status:'cancelled'})
          try { current.cancel() } catch { finish({status:'cancelled'}) }
        }
        // This only detects a click that never started a download.
        const timer = setTimeout(()=>fail(t('No file received. Check sign-in and the website.',
          '网站未开始下载，请检查登录状态和页面提示。')),30000)
        transfer.stop = stop
        wc.once('destroyed',stop)
        state.acceptDownload = (event,item)=>{
          const chain = item.getURLChain()
          if (!valid() || current || !chain.length || (expected && chain[0]!==expected)) {
            event.preventDefault()
            return
          }
          if (!chain.every(u=>downloadOrigin(origin,u))) {
            event.preventDefault()
            return fail(t('The download redirected to a different site. Check the source first.',
              '下载跳转到了其他网站，请先核对来源。'))
          }
          const name = basename(item.getFilename()).replace(/[\\/:\x00-\x1f\x7f]/g,'_').replace(/^\.+/,'').trim()
          const html = /^text\/html/i.test(item.getMimeType())
          if (!name || (html && !/\.html?$/i.test(name)) ||
              /\/(?:login|signin|sign_in|session|oauth)(?:[/?#]|$)/i.test(chain.at(-1))) {
            event.preventDefault()
            return finish({status:'error',loginRequired:html,message:'Expected a file. Check sign-in and the download link.'})
          }
          current = item
          clearTimeout(timer)
          state.acceptDownload = null
          try { item.setSavePath(file) }
          catch { event.preventDefault(); return fail(t('Could not set download location.','无法设置下载位置。')) }
          item.on('updated',()=>report(item.getReceivedBytes(),item.getTotalBytes()))
          item.once('done',(_,outcome)=>{
            if (transfer.cancelled || outcome==='cancelled') return finish({status:'cancelled'})
            if (outcome!=='completed') return fail(t('Download interrupted.','下载中断。'))
            finish({name,bytes:item.getReceivedBytes()})
          })
        }
        const start = async()=>{
          if (!link) {
            const action = await inspect('download')
            if (finished || current) return
            if (action.status!=='ok') return finish(action)
            if (!action.direct) return
            expected = action.direct
          }
          if (!valid() || address(expected)?.origin!==origin) return fail('Download page changed.')
          wc.downloadURL(expected)
        }
        start().catch(()=>{if (!current) fail(t('Unable to start download.','无法开始下载。'))})
      })
      if (result.status) return {...result,saved}
      const info = await fs.promises.lstat(file)
      if (!info.isFile() || info.size!==result.bytes) throw Error('Incomplete download')
      const filename = await publish(file,result.name,dest,()=>transfer.cancelled)
      saved.push({filename,bytes:info.size})
      report(info.size,info.size)
    } catch {
      return {status:transfer.cancelled?'cancelled':'error',saved,
        message:t('Could not save the file. Check available space and folder permissions.','保存失败，请检查剩余空间及文件夹权限。')}
    } finally {
      if (temp && unchanged(dest)) await fs.promises.rm(temp,{recursive:true,force:true}).catch(()=>{})
    }
  }
  return {status:'ok', saved}
}

function create({electron, profile, library, secure, t, progress=()=>{}, showHint=()=>{}}) {
  if (!/^[a-f0-9]{64}$/.test(library)) throw Error('Invalid library')
  const {BrowserWindow, session, safeStorage} = electron
  const sessions = new WeakSet()
  const states = new Map()
  const root = join(profile, 'Accounts', library)
  function vault(o) {
    const file = join(root, o.id + '.sealed')
    if (o.op === 'forget') {
      if (fs.existsSync(file)) fs.unlinkSync(file)
      return {}
    }
    if (!safeStorage.isEncryptionAvailable()) return {error:t('Unlock your Mac keychain and try again.', '请解锁 Mac 钥匙串后重试。')}
    const binding = [library,o.id,o.provider,o.origin].join('\n')
    if (o.op === 'store') {
      fs.mkdirSync(root,{recursive:true,mode:0o700})
      const temp = file + '.' + randomUUID()
      try {
        fs.writeFileSync(temp, safeStorage.encryptString(JSON.stringify({binding,value:o.value})), {mode:0o600,flag:'wx'})
        fs.renameSync(temp,file)
      } finally {
        if (fs.existsSync(temp)) fs.unlinkSync(temp)
      }
      return {}
    }
    try {
      const data = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)))
      if (data.binding === binding) return {value:data.value}
    } catch { /* Missing, locked or moved credentials need a fresh login. */ }
    return {value:null}
  }
  function context(o) {
    let state = states.get(o.id)
    if (state) {
      if (state.origin !== o.origin || state.temporary !== !!o.temporary) throw Error('Account site changed')
      return state
    }
    const id = createHash('sha256').update([library,o.id,o.origin].join('\n')).digest('hex')
    const ses = session.fromPartition(o.temporary ? 'atlas-once-' + randomUUID() : 'persist:atlas-account-' + id,{cache:false})
    sessions.add(ses)
    state = {ses, origin:o.origin, temporary:!!o.temporary, manual:false, win:null, used:new Set(), busy:false, blocked:'', http:0}
    states.set(o.id,state)
    ses.setPermissionCheckHandler(()=>false)
    ses.setPermissionRequestHandler((_,__,done)=>done(false))
    ses.setDisplayMediaRequestHandler((_,done)=>done({}))
    if (state.origin===overleaf) {
      // Only the status code, for this window and this operation. No request
      // bodies, authentication information or response contents are collected.
      ses.webRequest.onCompleted({urls:[overleaf+'/project/new/upload*']},d=>{
        if (state.transfer?.importing && d.webContentsId===state.win?.webContents.id &&
            d.method==='POST' && address(d.url)?.pathname==='/project/new/upload')
          state.transfer.importCode=d.statusCode
      })
    }
    ses.on('will-download',(event,item,wc)=>{
      if (!state.acceptDownload || state.manual || wc !== state.win?.webContents) {
        event.preventDefault()
        pages.get(wc)?.notice(t('Request this download in Atlas chat.','请在 Atlas 对话中发起此下载。'))
        return
      }
      state.acceptDownload(event,item)
    })
    ses.webRequest.onBeforeRequest((d, done)=>{
      // Real-time editors use secure sockets. Only a socket handshake may
      // use wss, and its host must pass the same checks as HTTPS resources.
      const url = address(d.resourceType==='webSocket' ? d.url.replace(/^wss:/i,'https:') : d.url)
      // A human sign-in can visit an identity provider. AI navigation stays
      // at the approved origin, including redirects and new windows.
      const localResource = (state.acceptDownload && d.url.startsWith('blob:'+state.origin+'/')) || d.resourceType!=='mainFrame' && /^(?:data:|blob:)/.test(d.url)
      const offsite = d.resourceType==='mainFrame' && !state.manual && url && url.origin!==state.origin && !(state.acceptDownload && downloadOrigin(state.origin, d.url))
      // Only keep the origin. A redirect URL can contain a sign-in code.
      if (offsite) {
        state.blocked = url.origin
        pages.get(state.win?.webContents)?.blocked()
      }
      done({cancel: !localResource && (!url || offsite)})
    })
    return state
  }
  function watchWebsite(state, win) {
    const wc = win.webContents
    const active = ()=>state.win===win && !win.isDestroyed() && !wc.isDestroyed()
    let revealTimer, noticeTimer, hint='', hasPage=false, attempt=0, pendingURL=''
    let origin=state.origin
    const loading = ()=>t('Loading website…','正在加载网页…')
    const status = (text='', center=false)=>{
      if (!active()) return
      clearTimeout(noticeTimer)
      noticeTimer=null
      win.setTitle(origin + '  ·  ' + (text || 'Research Atlas'))
      const next = center ? text : ''
      if (next!==hint) showHint(win,hint=next)
    }
    const notice = text=>{
      if (!active() || state.failed) return
      status(text,!hasPage)
      noticeTimer=setTimeout(()=>status(),4000)
      noticeTimer.unref()
    }
    const blocked = ()=>notice(t('Link blocked. Check website permissions.','链接已拦截，请检查网站权限。'))
    // Avoid showing an empty surface before the first paint. Slow pages still
    // get a visible, cancellable window, without stealing focus from chat.
    const reveal = ()=>{
      if (!revealTimer) return
      clearTimeout(revealTimer)
      revealTimer=null
      if (active() && !win.isVisible()) win.showInactive()
    }
    const showSoon = ()=>{
      if (win.isVisible() || revealTimer) return
      revealTimer = setTimeout(reveal,350)
    }
    const failed = (crashed=false)=>{
      if (!active()) return
      state.failed=true
      const message = state.blocked ? t('Redirect blocked. Check website permissions.','跳转已拦截，请检查网站权限。')
        : crashed ? t('Page stopped working. Click ↻ to reload.','网页已停止运行，点击右上角 ↻ 重新加载。')
        : t('Page failed to load. Click ↻ to try again.','网页加载失败，点击右上角 ↻ 重试。')
      status(message,crashed || !hasPage || !state.blocked)
      reveal()
    }
    const load = async url=>{
      const id=++attempt
      pendingURL=url
      state.blocked=''
      status(loading(),!hasPage || state.failed)
      try {
        await wc.loadURL(url)
      } catch (err) {
        // A replacement navigation or a download cancels the previous load.
        if (id===attempt && active()) {
          if (err.code!=='ERR_ABORTED') failed()
          else if (!wc.isLoadingMainFrame()) {
            if (!hasPage || state.failed) failed()
            else {
              pendingURL=''
              if (!state.blocked && !noticeTimer) status()
            }
          }
        }
        throw err
      } finally {
        if (id===attempt && active() && !wc.isLoadingMainFrame()) reveal()
      }
    }
    const reload = ()=>{
      if (!active()) return
      if (state.busy) return notice(t('Wait for the current action to finish.','请等待当前操作完成。'))
      // Only make a fresh GET. Never repeat an upload, form POST or tool call.
      const target=address(pendingURL || wc.getURL()) || address(state.origin+'/')
      if (!state.manual && target.origin!==state.origin) return blocked()
      load(target.href).catch(()=>{})
    }
    pages.set(wc,{load,reload,showSoon,blocked,notice})
    win.once('ready-to-show',reveal)
    win.once('closed',()=>{
      clearTimeout(revealTimer)
      clearTimeout(noticeTimer)
      pages.delete(wc)
      if (win===state.win) state.win=null
    })
    wc.on('did-start-loading',()=>{
      if (active() && wc.isLoadingMainFrame()) status(loading(),!hasPage || state.failed)
    })
    wc.on('did-navigate',(_,url,code)=>{
      if (!active() || code<0) return
      pendingURL=''
      state.blocked=''
      state.http=code
      state.failed=false
      origin=address(url)?.origin || state.origin
      if (hasPage) status()
    })
    // A link to a fragment does not produce another dom-ready event.
    wc.on('did-navigate-in-page',(_,url,main)=>{
      if (!main || !active() || state.failed || !hasPage || !pendingURL) return
      pendingURL=''
      status()
    })
    wc.on('dom-ready',()=>{
      if (!active() || state.failed) return
      hasPage=true
      status()
    })
    wc.on('did-fail-load',(_,code,_message,_url,main)=>{
      if (main && code!==-3) failed()
    })
    wc.on('render-process-gone',()=>failed(true))
    win.on('unresponsive',()=>status(t('Page not responding. Click ↻ to reload.','网页暂时无响应，点击 ↻ 重新加载。')))
    win.on('responsive',()=>{ if (!state.failed) status() })
  }
  function windowFor(state) {
    if (state.win && !state.win.isDestroyed()) return state.win
    const win = new BrowserWindow({
      title:state.origin, width:1000, height:780, minWidth:480, minHeight:380, show:false, acceptFirstMouse:true,
      webPreferences:{...secure,session:state.ses,devTools:false,disableDialogs:true,webSecurity:true,
        allowRunningInsecureContent:false,contextIsolation:true,sandbox:true,nodeIntegration:false}
    })
    state.win = win
    state.blocked = ''
    state.http = 0
    state.failed = false
    const wc = win.webContents
    watchWebsite(state,win)
    win.on('page-title-updated',e=>e.preventDefault())
    wc.on('will-attach-webview',e=>e.preventDefault())
    wc.setWindowOpenHandler(({url,postBody,disposition})=>{
      if (state.win!==win || wc.isDestroyed()) return {action:'deny'}
      if (state.popup) {
        // The approved click has its own single-use navigation and verification.
        state.popup.href = state.popup.seen ? null : sameSiteLink(state.origin,url,postBody)
        state.popup.seen = true
      } else {
        const manual=state.manual, before=wc.getURL()
        const href=manual && !postBody ? address(url)?.href :
          !state.busy && !state.failed && address(before)?.origin===state.origin &&
          ['foreground-tab','background-tab','new-window'].includes(disposition) && sameSiteLink(state.origin,url,postBody)
        if (!href) pages.get(wc).blocked()
        else setImmediate(()=>{
          if (state.win===win && !wc.isDestroyed() && state.manual===manual &&
              !state.busy && before===wc.getURL() && !wc.isLoadingMainFrame())
            pages.get(wc).load(href).catch(()=>{})
        })
      }
      return {action:'deny'}
    })
    return win
  }
  function closeSiteWindow(state) {
    // Use this account's existing window only. Never create one or clear the session.
    const win = state.win
    const closed = {status:'ok', url:state.origin, closed:true}
    if (!win || win.isDestroyed()) return {...closed, alreadyClosed:true}
    const wc = win.webContents
    return new Promise(resolve=>{
      const finish = result=>{
        clearTimeout(timer)
        win.off('closed', onClosed)
        wc.off('will-prevent-unload', onVeto)
        resolve(result)
      }
      const onClosed = ()=>finish({...closed, alreadyClosed:false})
      // Leave the page's beforeunload protection in place.
      const onVeto = ()=>finish({status:'error',closed:false,message:t(
        'The website prevented closing. Save any pending edits before trying again.',
        '网站阻止了关闭，请先保存未完成的编辑。')})
      const unconfirmed = ()=>finish({status:'error',closed:false,message:t(
        'Unable to confirm the website window closed. Check the window before retrying.',
        '无法确认网站窗口是否已关闭，请查看窗口状态后再试。')})
      const timer = setTimeout(unconfirmed, 4000)
      win.once('closed', onClosed)
      wc.once('will-prevent-unload', onVeto)
      try { win.close() } catch { unconfirmed() }
    })
  }
  function blockedPage(state) {
    if (state.blocked) return {status:'error',verification:'redirect',message:t(
      'Navigation to '+state.blocked+' was blocked. For sign-in, open the original site in Accounts & websites.',
      '已阻止跳转到其他网站 '+state.blocked+'。如需登录，请在「账号与网站」中重新连接原网站。')}
    if (state.failed) return {status:'error',message:t(
      'Page unavailable. Reload the website before continuing.', '网页不可用，请重新加载后再继续。')}
    if (state.http === 401) return {status:'error',http:401,loginRequired:true,
      message:t('HTTP 401 · Sign in again in Accounts & websites.', 'HTTP 401 · 请在「账号与网站」中重新登录。')}
    if (state.http === 403) return {status:'error',http:403,message:t(
      'HTTP 403 · Access denied. Check site permissions or complete verification in Accounts & websites.',
      'HTTP 403 · 网站拒绝访问。请检查网站权限，或在「账号与网站」中手动完成验证。')}
    if (state.http >= 400) return {status:'error',http:state.http,
      message:t('Website returned HTTP ', '网站返回 HTTP ')+state.http}
  }
  async function clearSession(ses) {
    if (ses.clearData) await ses.clearData()
    else await ses.clearStorageData()
    await ses.clearCache()
    await ses.clearAuthCache()
  }
  async function verify(state, o) {
    const url = address(o.url)
    const read = o.method === 'open' || o.method === 'read'
    if (!o.ticket || url?.origin !== state.origin || (!read && !controls.has(o.method)))
      throw Error('Invalid verification request')
    const same = state.verification?.ticket === o.ticket && state.verification.url === url.href &&
      state.verification.method === o.method
    if (state.busy || (state.manual && !same))
      return {error:t('Finish the other verification first.', '请先完成另一个窗口中的验证。')}
    if (o.op === 'openVerification') {
      if (!same) {
        state.win?.destroy()
        state.manual = true
        state.verification = {ticket:o.ticket, url:url.href, method:o.method}
        const win = windowFor(state)
        win.on('closed',()=>{
          if (state.verification?.ticket === o.ticket) {
            state.verification = null
            state.manual = false
          }
          if (state.temporary && states.get(o.id) === state) {
            states.delete(o.id)
            clearSession(state.ses).catch(()=>{})
          }
        })
        // A click/fill approval does not authorize revisiting an arbitrary URL.
        pages.get(win.webContents).load(read ? url.href : state.origin + '/').catch(()=>{})
      }
      state.win.show()
      state.win.focus()
      return {opened:true}
    }
    const win = state.win
    if (!same || !win || win.isDestroyed())
      return {error:t('Open the verification window again.', '请重新打开验证窗口。')}
    const wc = win.webContents
    const current = ()=>state.win === win && state.verification?.ticket === o.ticket &&
      !wc.isDestroyed() && !wc.isLoadingMainFrame() && address(wc.getURL())?.origin === state.origin
    const inspect = method=>wc.executeJavaScriptInIsolatedWorld(9991,[{code:'(' + interact.toString() +
      ')(' + JSON.stringify({origin:state.origin,method}) + ')'}])
    const incomplete = {error:t('Finish verification and return to the original website, then continue.',
      '请在验证窗口完成登录或验证，回到原网站后再继续。')}
    state.busy = true
    try {
      if (!await readyPage(wc) || !current()) return incomplete
      if (blockedPage(state)) return {error:t(
        'Access is still denied. Check site access, or skip this page.',
        '网站仍拒绝访问。请检查访问权限，也可以跳过此页。')}
      if ((await inspect('verify'))?.status !== 'ok' || !current()) return incomplete
      if (read) {
        // After sign-in a provider may land on its dashboard. Do not send that
        // page, callback data or a page chosen by an identity provider to AI.
        const matches = ()=>{
          const here = address(wc.getURL())
          return here?.pathname.replace(/\/$/,'') === url.pathname.replace(/\/$/,'') && here.search === url.search
        }
        if (!matches()) {
          state.manual = false
          try {
            if (!await readyPage(wc,url.href) || !current() || blockedPage(state) || !matches()) return incomplete
          } finally {
            if (state.verification?.ticket === o.ticket) state.manual = true
          }
        }
        const page = await inspect('read')
        if (!current() || !matches() || page?.status !== 'ok') return incomplete
        if (state.temporary) delete page.controls
        state.verification = null
        state.manual = false
        if (state.temporary) win.destroy()
        else win.hide()
        return page
      }
      win.destroy()
      return {status:'ok'}
    } catch { return incomplete }
    finally { state.busy = false }
  }
  async function handle(o) {
    if (o.op === 'cancelTransfer') {
      for (const state of states.values()) {
        if (state.transfer && state.transfer.ticket === o.ticket) {
          state.transfer.cancelled = true
          state.transfer.stop?.()
          return {cancelled:true}
        }
      }
      return {cancelled:false}
    }
    if (!/^account_[0-9a-f]{20}$/.test(o.id) || address(o.origin)?.origin !== o.origin) throw Error('Invalid site')
    if (['load','store','forget'].includes(o.op)) return vault(o)
    if (o.op==='cancelVerification') {
      const state = states.get(o.id)
      if (o.ticket && state?.origin === o.origin && state.verification?.ticket === o.ticket)
        state.win?.destroy()
      return {}
    }
    if (o.op==='finishVerification' && !states.has(o.id))
      return {error:t('Open the verification window again.', '请重新打开验证窗口。')}
    const state = context(o)
    const ses = state.ses
    if (o.op==='clearBrowser') {
      state.manual = true
      state.win?.destroy()
      await clearSession(ses)
      states.delete(o.id)
      return {}
    }
    if (o.op==='openVerification' || o.op==='finishVerification') return verify(state,o)
    if (state.verification || state.temporary)
      return {error:t('Finish or skip verification in chat first.', '请先在对话中完成或跳过验证。')}
    if (o.op==='login') {
      const manual = state.manual
      if (o.provider==='site') {
        const start = address(o.loginUrl ?? state.origin + '/')
        if (start?.origin !== state.origin) throw Error('Invalid sign-in URL')
        // Reopening a dismissed window during sign-in must preserve hash routes.
        if (!manual || !state.loginUrl) state.loginUrl = start.href
      }
      state.manual = true
      if (!manual) state.win?.destroy()
      const win = windowFor(state)
      const wc = win.webContents
      if (!manual || state.failed || !address(wc.getURL())) {
        const paths = {github:'/login',gitlab:'/users/sign_in',overleaf:'/login'}
        pages.get(wc).load(state.loginUrl || state.origin + (paths[o.provider] || '/')).catch(()=>{})
      }
      win.show()
      win.focus()
      return {}
    }
    if (o.op==='finishLogin') {
      if (!state.win) {
        state.manual = true
        const win = windowFor(state)
        try {
          if (!await readyPage(win.webContents, state.loginUrl || state.origin + (o.provider==='overleaf'?'/project':'/')))
            throw Error('Page unavailable')
        } catch {
          if (!win.isDestroyed()) win.show()
          return {error:t('Reopen the website and finish signing in.', '请重新打开网站并完成登录。')}
        }
      }
      const wc = state.win?.webContents
      if (!wc || !state.manual || !await readyPage(wc) || !state.manual || state.win?.webContents !== wc ||
          wc.isDestroyed() || address(wc.getURL())?.origin !== state.origin || wc.isLoadingMainFrame())
        return {error:t('Finish signing in and return to the website in the sign-in window.', '请先在登录窗口完成登录并返回目标网站。')}
      const issue = blockedPage(state)
      if (issue) {
        state.win.show()
        return {error:issue.message}
      }
      const check = await wc.executeJavaScriptInIsolatedWorld(9991,[{code:'(' + interact.toString() + ')(' +
        JSON.stringify({origin:state.origin,method:'verify'}) + ')'}])
      if (check?.status!=='ok' || state.win?.webContents !== wc || address(wc.getURL())?.origin !== state.origin) {
        state.win?.show()
        return {error:t('Finish verification and open a regular page on this site.', '请先完成验证，再进入该网站的普通页面。')}
      }
      await ses.cookies.flushStore()
      delete state.loginUrl
      state.manual = false
      state.win?.destroy()
      return {}
    }
    if (o.op !== 'browse' || !o.ticket || state.used.has(o.ticket) || state.busy || state.manual)
      return {error:t('Website busy or awaiting sign-in.', '网站正在操作或等待你登录。')}
    const req = o.request
    const url = address(req.url)
    if (url?.origin !== state.origin || (!['open','read','close'].includes(req.method) && !controls.has(req.method)))
      throw Error('Invalid page')
    const importing = req.importProject === true
    if (importing && (req.method!=='upload' || url.href!==overleaf+'/project' || !o.uploadPath ||
        !/\.zip$/i.test(req.file?.name) || req.control || req.folder || req.files || o.uploadPaths))
      throw Error('Invalid Overleaf import')
    state.busy = true
    state.used.add(o.ticket)
    if (state.used.size > 256) state.used.delete(state.used.values().next().value)
    let downloadWindow
    try {
      if (req.method==='close') return await closeSiteWindow(state)
      const navigate = req.method==='open' || importing
      const direct = req.method==='download' && req.urls
      const existing = state.win && !state.win.isDestroyed()
      if (!navigate && !existing && !direct)
        return {error:t('Open a page on the approved website first.', '请先打开已授权网站的页面。')}
      const win = windowFor(state)
      const wc = win.webContents
      if (direct && !existing) downloadWindow=win
      else if (navigate) pages.get(wc).showSoon()
      else if (!win.isVisible()) win.showInactive()
      if (!await readyPage(wc, navigate ? url.href : undefined) ||
          state.manual || state.win !== win || wc.isDestroyed() || wc.isLoadingMainFrame())
        return {error:t('Navigation interrupted or still loading. Check the browser window.', '页面跳转中断或仍在加载，请检查浏览器窗口。')}
      const issue = blockedPage(state)
      if (issue) return issue
      if (address(wc.getURL())?.origin !== state.origin && !(req.method==='download' && req.urls && !wc.getURL()))
        return {error:t('Open a page on the approved website first.', '请先打开已授权网站的页面。')}
      const args = {origin:state.origin,method:req.method,control:req.control,label:req.label,text:req.text,
        page:url.origin+url.pathname}
      for (const key of ['waitFor','filter','optionFilter','option','key','target','targetLabel','x','y','toX','toY','deltaX','deltaY'])
        if (req[key]!==undefined) args[key]=req[key]
      if (['upload','download'].includes(req.method)) {
        let last = 0
        state.transfer = {ticket:o.ticket, report(phase,done,total,index,count) {
          if (Date.now()-last < 250 && (!total || done !== total)) return
          last = Date.now()
          progress({ticket:o.ticket,phase,done,total,index,count})
        }}
      }
      if (req.method === 'download')
        return await downloadBatch(state,o,electron.dialog,t)
      if (req.method === 'upload') {
        if (importing) {
          const chooser = await projectChooser(state,wc)
          if (chooser.status!=='ok') return chooser
          Object.assign(args,{control:chooser.control.control,label:chooser.control.label,projectStep:'choose'})
        }
        let ready = false
        try {
          ready = await stageUpload(wc,state,{...req,control:args.control},o.uploadPaths || o.uploadPath) && !state.manual && state.win === win &&
            !wc.isDestroyed() && !wc.isLoadingMainFrame() && address(wc.getURL())?.origin === state.origin
        } finally {
          if (!ready && !wc.isDestroyed())
            await wc.executeJavaScriptInIsolatedWorld(9991,[{code:'globalThis.atlasControls?.clear()'}]).catch(()=>{})
        }
        if (state.transfer.cancelled) return {status:'cancelled'}
        if (!ready) return {error:t('File or page changed. Request approval again.',
          '文件或页面已变化，请重新读取并请求授权。')}
        args.files = (req.files || [req.file]).map(({name,bytes,type,relative})=>({name,bytes,type,relative}))
        if (req.folder) {
          args.folderEvent = 'atlas-' + randomUUID()
          await wc.executeJavaScript('(' + relativeNames.toString() + ')(' + JSON.stringify(args.folderEvent) + ')')
        }
        if (state.transfer.cancelled || state.manual || state.win !== win) return {status:'cancelled'}
      }
      if (importing) {
        state.transfer.importing = true
        // A fast redirect can destroy the isolated world before the change
        // handler returns. Observe the navigation without sending the file again.
        const selected = await observe(wc,args).catch(()=>null)
        if (selected && selected.status!=='ok') return selected
        return await projectResult(state,wc,blockedPage)
      }
      const current = ()=>!state.manual && !state.failed && state.win===win && !wc.isDestroyed() && address(wc.getURL())?.origin===state.origin
      const before = wc.getURL()
      const popup = req.method==='click' ? {} : null
      state.popup = popup
      let result
      try { result = await observe(wc,args) }
      finally { state.popup = null }
      if (!current()) throw Error('Browser changed')
      if (result.hoverPoint) {
        const {clientX,clientY} = result.hoverPoint
        delete result.hoverPoint
        if (wc.getURL()!==before || wc.isLoadingMainFrame()) throw Error('Browser changed')
        wc.sendInputEvent({type:'mouseMove',x:Math.floor(clientX),y:Math.floor(clientY)})
      }
      if (result.status==='ok' && popup?.seen) {
        if (!popup.href || wc.getURL()!==before || wc.isLoadingMainFrame())
          return {...result,popup:'blocked',message:'New window not opened. Check the original page before proceeding. Do not repeat the click.'}
        if (!await readyPage(wc,popup.href) || !current()) throw Error('Browser changed')
        const issue = blockedPage(state)
        if (issue) return issue
        const check = await observe(wc,{method:'verify',origin:state.origin})
        if (check.status!=='ok') return check
        result.popup = 'opened'
        result.url = state.origin + address(wc.getURL()).pathname
      }
      // Poll the DOM only. Never re-navigate, re-upload or click twice.
      if (args.waitFor && ['open','read'].includes(req.method)) {
        const deadline = Date.now()+5000
        while (result.status==='ok' && result.matched===false && Date.now()<deadline) {
          await sleep(250)
          if (!current() || !await readyPage(wc) || !current()) throw Error('Browser changed')
          const issue = blockedPage(state)
          if (issue) return issue
          result = await observe(wc,{...args,method:'read'})
        }
        if (result.matched===false) result.message='Expected text not seen yet. Check the page again without repeating the action.'
      }
      if (!current()) throw Error('Browser changed')
      return result
    } catch {
      if (!state.manual && state.blocked) return blockedPage(state)
      if (controls.has(req.method)) return {status:'error',verified:false,message:t(
        'Page changed during the action. Check the result before trying again. Do not repeat a submission.',
        '操作期间页面发生变化。请先检查结果，避免重复提交。')}
      return {error:t('Page unavailable or navigation interrupted. Check the website before retrying.',
        '网页不可用或跳转中断。请先核对网站状态，再决定是否重试。')}
    } finally {
      if (req.method==='upload' && state.win && !state.win.isDestroyed())
        await state.win.webContents.executeJavaScriptInIsolatedWorld(9991,[{code:'globalThis.atlasControls?.clear()'}]).catch(()=>{})
      state.transfer = null
      state.busy=false
      if (downloadWindow && !downloadWindow.isDestroyed()) downloadWindow.destroy()
    }
  }
  return {handle, owns:wc=>sessions.has(wc.session), reload:win=>pages.get(win.webContents)?.reload()}
}

module.exports = {create}
