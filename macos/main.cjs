'use strict'
// The isolated preload receives menu actions and handles trusted paste clicks.
const {app, BrowserWindow, Menu, dialog, shell, desktopCapturer, ipcMain} = require('electron')
const {spawn,execFile} = require('node:child_process')
const runFile = require('node:util').promisify(execFile)
const {createHash} = require('node:crypto')
const serviceChannel = require('./service_channel.cjs')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const join = path.join
const resources = process.resourcesPath
const native = require(join(resources, 'AtlasNative.node'))
// PDF pages already use CPU-backed 2D canvases for frequent pixel reads.
// Avoid keeping transient GPU copies of large bitmaps on Retina displays.
// Compositing, GPU rasterization and WebGL stay enabled.
app.commandLine.appendSwitch('disable-accelerated-2d-canvas')
// Let Chromium budget raster tiles for the actual display and available
// memory. A fixed desktop budget can evict visible tiles in Retina splits.
app.commandLine.appendSwitch('default-tile-width', '256')
app.commandLine.appendSwitch('default-tile-height', '256')
const profile = app.getPath('userData')
const config = join(profile, 'library.json')
const standard = join(profile, 'Workspace', 'data')
const secure = {nodeIntegration:false, nodeIntegrationInWorker:false, contextIsolation:true,
                sandbox:true, webSecurity:true, webviewTag:false, spellcheck:false}
let library, origin, channel, main, accountSites, closing=false, leaving=false, switching, failed=false
let zh = false, backendEnv, restoring=false, migration, childExited, transferring=false
const t = (en, cn) => zh ? cn : en
const show = () => {
  if (!main || main.isDestroyed()) return
  if (main.isMinimized()) main.restore()
  main.show()
  main.focus()
}
function selectLibrary() {
  const dir = dialog.showOpenDialogSync({
    title:t('Open an Atlas library folder', '打开已有的 Atlas 资料库文件夹'),
    message:t('Choose the folder containing atlas.sqlite.', '请选择包含 atlas.sqlite 的文件夹。'),
    properties:['openDirectory']
  })?.[0]
  if (!dir) return
  const file = join(dir, 'atlas.sqlite')
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) {
    dialog.showErrorBox('Research Atlas', t('No atlas.sqlite in this folder.', '这个文件夹中没有 atlas.sqlite。'))
    return
  }
  return fs.realpathSync(dir)
}
function profileData() {
  return fs.existsSync(config) ? JSON.parse(fs.readFileSync(config,'utf8')) : {}
}
const keyFor = dir=>createHash('sha256').update(dir).digest('hex')
function remember(dir, movedFrom) {
  const data = profileData()
  const recent = [...new Set([dir,...(data.recent || []),data.library])].filter(Boolean).slice(0,12)
  const partitions = {...data.partitions}
  if (movedFrom) {
    partitions[dir] = partitions[movedFrom] || keyFor(movedFrom)
    partitions[movedFrom] = keyFor(movedFrom + Date.now())
  }
  const next = {...data,library:dir,recent,partitions}
  fs.writeFileSync(config+'.tmp', JSON.stringify(next), {mode:0o600})
  fs.renameSync(config+'.tmp', config)
}
async function libraryAction({op, key, name}) {
  const recent = (profileData().recent || []).filter(dir=>dir!==library && dir!==standard)
  if (op==='list') return {standard:library===standard,recent:recent.map(dir=>({path:dir,key:keyFor(dir)}))}
  if (closing || restoring || transferring) return {cancelled:true}
  if (op==='restore') { await restoreLibrary(); return {} }
  if (op==='open') { change(selectLibrary()); return {} }
  if (op==='default') { change(standard); return {} }
  if (op==='recent') {
    const dir=recent.find(dir=>keyFor(dir)===key)
    if (!dir || !fs.existsSync(join(dir,'atlas.sqlite'))) return {unavailable:true}
    change(dir)
    return {}
  }
  if (!['create','move'].includes(op) || !name || /[\x00-\x1f/:]/.test(name) || name.startsWith('.') ||
      Buffer.byteLength(name)>200) throw Error('Invalid library name')
  const moving = op==='move'
  const chosen = await dialog.showOpenDialog(main,{
    title:t('Choose the parent folder','选择上级文件夹'),
    message:t('A new folder will be created here.','将在所选位置新建文件夹。')+' '+name,
    properties:['openDirectory','createDirectory']})
  if(chosen.canceled) return {cancelled:true}
  const dest=join(fs.realpathSync(chosen.filePaths[0]), name)
  if(fs.existsSync(dest) || dest.startsWith(library+path.sep)) return {occupied:true}
  const {response} = await dialog.showMessageBox(main,{
    message:moving ? t('Copy, verify and switch libraries?', '迁移、核验并切换资料库？') :
                     t('Create a library and restart?', '新建资料库并重新启动？'),
    detail:dest+'\n\n'+t('Save open files first. The original folder will be kept. External projects stay in place.',
                          '请先保存打开的文件。保留原资料库，外部项目位置不变。'),
    buttons:[t('Continue','继续'),t('Cancel','取消')],defaultId:1,cancelId:1})
  if(response || closing) return {cancelled:true}
  if(moving) migration=dest
  else {
    fs.mkdirSync(dest,{mode:0o700})
    await runFile(join(resources,'python/bin/python3.12'),['-I','-B','-m','atlas.mac_app','--new-library'],
      {cwd:dest,env:{...backendEnv,ATLAS_DESKTOP_HOME:dest,ATLAS_DATA:'.'}})
    switching=dest
  }
  setImmediate(()=>app.quit())
  return {restarting:true}
}
async function completeMigration() {
  if (transferring) return
  transferring=true
  try {
    if (main && !main.isDestroyed()) {
      main.setEnabled(false)
      main.setProgressBar(2)
    }
    const status=await childExited
    if (status!==0) throw Error('Service did not stop normally')
    await runFile(join(resources,'python/bin/python3.12'),
      ['-I','-B','-m','atlas.mac_app','--copy-library',migration,new URL(origin).port],
      {cwd:backendEnv.ATLAS_DESKTOP_HOME,env:backendEnv})
    remember(migration,library)
  } catch (err) {
    dialog.showErrorBox('Research Atlas',t('Migration failed. Reopening the original library.',
                                          '迁移失败，将重新打开原资料库。')+'\n'+String(err.message).split('\n').filter(Boolean).at(-1))
  }
  migration=undefined
  transferring=false
  app.relaunch()
  app.quit()
}
function change(dir) {
  if (!dir || library === dir || closing) return
  const ok = dialog.showMessageBoxSync({
    type:'question', message:t('Restart Atlas with this library?', '重新启动 Atlas 并打开此资料库？'),
    detail:dir+'\n\n'+t('Save open files first.', '请先保存打开的文件。'),
    buttons:[t('Restart','重新启动'),t('Cancel','取消')], defaultId:1, cancelId:1
  })
  if (!ok) { switching = dir; app.quit() }
}
async function restoreLibrary() {
  if (restoring) return
  restoring = true
  try {
    const archive = await dialog.showOpenDialog(main,{
      title:t('Restore Full Backup','恢复完整备份'), defaultPath:join(library,'backups'),
      properties:['openFile'], filters:[{name:'Atlas ZIP',extensions:['zip']}]
    })
    if (archive.canceled) return
    const parent = await dialog.showOpenDialog(main,{
      title:t('Choose a folder for the new library','选择新资料库的保存位置'),
      message:t('Atlas will create a new folder here. The current library will remain unchanged.',
                'Atlas 会在此创建新文件夹，当前资料库会保留。'),
      properties:['openDirectory','createDirectory']
    })
    if (parent.canceled) return
    const cwd = fs.realpathSync(parent.filePaths[0])
    const {stdout} = await runFile(join(resources,'python/bin/python3.12'),
      ['-I','-B','-m','atlas.mac_app','--restore',archive.filePaths[0]],{
        cwd,env:{...backendEnv,ATLAS_DESKTOP_HOME:cwd},maxBuffer:16*1024*1024
      })
    const result = JSON.parse(stdout)
    if (!/^Atlas-Restored-[a-f0-9]+$/.test(result.target)) throw Error('Restore failed')
    const dest = join(cwd,result.target)
    const {response} = await dialog.showMessageBox(main,{
      message:t('Backup verified and restored','已核验并恢复备份'),
      detail:dest+'\n'+t('Missing attachments: ','缺失附件数：')+result.missing_assets.length,
      buttons:[t('Show in Finder','在 Finder 中显示'),t('Open Library','打开资料库'),t('Done','完成')],cancelId:2
    })
    if (response===0) shell.showItemInFolder(dest)
    if (response===1) change(dest)
  } catch {
    dialog.showErrorBox('Research Atlas',t('Restore failed. Check the full backup and destination folder.',
                                         '恢复失败，请检查是否选择了完整备份，以及目标文件夹是否可写。'))
  } finally { restoring=false }
}
function menu() {
  const page = (hash) => { show(); main.loadURL(origin+'/#'+hash) }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {label:'Research Atlas', submenu:[
      {role:'about',label:t('About Research Atlas','关于 Research Atlas')+' '+app.getVersion()}, {type:'separator'},
      {label:t('Settings…','设置…'),accelerator:'Cmd+,',click:()=>page('settings')},
      {role:'services'},{type:'separator'},{role:'hide'},{role:'hideOthers'},{role:'unhide'},{type:'separator'},{role:'quit'}
    ]},
    {label:t('File','文件'),submenu:[
      {label:t('Open Existing Library…','打开已有资料库…'),click:()=>change(selectLibrary())},
      {label:t('Open Default Library','打开默认资料库'),enabled:library!==standard,click:()=>change(standard)},
      {label:t('Restore Full Backup…','恢复完整备份…'),click:restoreLibrary},
      {label:t('Show Library in Finder','在 Finder 中显示资料库'),click:()=>shell.showItemInFolder(library)},
      {type:'separator'}, {role:'close'}
    ]},
    {role:'editMenu'},
    {label:t('View','显示'),submenu:[
      {role:'reload'},{type:'separator'},{role:'resetZoom'},{role:'zoomIn'},{role:'zoomOut'},{type:'separator'},
      {label:t('Toggle Focus Mode','切换专注模式'),
       click:()=>{ if (main && !main.isDestroyed() && trusted(main.webContents.getURL())) main.webContents.send('atlas-toggle-focus') }},
      {label:t('Fill or Restore Current Display','铺满当前屏幕或还原'), accelerator:'Cmd+Ctrl+M',
       click:()=>{
         const win = BrowserWindow.getFocusedWindow()
         if (win && !win.isDestroyed()) native.setupWindow(win.getNativeWindowHandle(),true)
       }},
      {role:'togglefullscreen'}
    ]},
    {role:'windowMenu'}
  ]))
}
function trusted(url) {
  try { return new URL(url).origin === origin } catch { return false }
}
function external(url) {
  if (/^(?:https?:\/\/|mailto:)/i.test(url)) shell.openExternal(url).catch(()=>{})
}
ipcMain.handle('atlas-app-icon',(event,variant)=>{
  if (!main || main.isDestroyed() || (variant!=='day' && variant!=='night')) return false
  const wc=main.webContents
  if (event.sender!==wc || event.senderFrame!==wc.mainFrame || !trusted(wc.getURL())) return false
  return native.setAppIcon(variant==='night')
})
ipcMain.on('atlas-paste',event=>{
  if (!main || main.isDestroyed() || !main.isFocused()) return
  const wc=main.webContents
  if (event.sender!==wc || event.senderFrame!==wc.mainFrame || !trusted(wc.getURL())) return
  wc.paste()
})
// User-opened sites get neither the app preload nor the connected accounts'
// cookies, authorizations or automation controls.
let linkSession
function webURL(url) {
  try {
    const parsed = new URL(url)
    return ['https:','http:'].includes(parsed.protocol) && !parsed.username && !parsed.password && !trusted(url)
  } catch { return false }
}
function protectLink(contents) {
  for (const event of ['will-navigate','will-redirect']) {
    contents.on(event,(e,url)=>{ if (!webURL(url)) e.preventDefault() })
  }
  contents.setWindowOpenHandler(()=>({action:'deny'}))
  contents.on('context-menu',(_,info)=>{
    const items = []
    if (webURL(info.linkURL)) items.push(
      {label:t('Open in default browser','在默认浏览器中打开'),click:()=>external(info.linkURL)},
      {label:t('Copy link address','复制链接地址'),click:()=>require('electron').clipboard.writeText(info.linkURL)})
    if (info.isEditable) items.push({role:'cut'},{role:'copy'},{role:'paste'})
    else if (info.selectionText) items.push({role:'copy'})
    if (items.length) Menu.buildFromTemplate(items).popup({window:BrowserWindow.fromWebContents(contents)})
  })
}
ipcMain.on('atlas-open-web',(event,url)=>{
  if (!main || main.isDestroyed() || !main.isFocused()) return
  const wc=main.webContents
  if (event.sender!==wc || event.senderFrame!==wc.mainFrame || !trusted(wc.getURL()) || !webURL(url)) return
  if (!linkSession) {
    linkSession = require('electron').session.fromPartition('atlas-link-preview')
    linkSession.setPermissionRequestHandler((_wc,_permission,done)=>done(false))
    linkSession.setPermissionCheckHandler(()=>false)
    linkSession.webRequest.onBeforeRequest((details,done)=>done({cancel:trusted(details.url)}))
  }
  const win = new BrowserWindow({width:1060,height:820,title:new URL(url).host,
    webPreferences:{...secure,session:linkSession}})
  win.loadURL(url).catch(error=>{
    if (win.isDestroyed() || error.code==='ERR_ABORTED') return
    dialog.showMessageBox(win,{type:'warning',message:t('Could not open this website.','无法打开此网站。'),
      detail:new URL(url).host,buttons:[t('Open in default browser','在默认浏览器中打开'),t('Close','关闭')],cancelId:1})
      .then(({response})=>{ if (!response) external(url); if (!win.isDestroyed()) win.close() })
  })
})
function protect(contents) {
  // Unhandled text fields and rendered documents still need the system menu.
  contents.on('context-menu',(event,info)=>{
    if (!trusted(contents.getURL()) || (!info.isEditable && !info.selectionText)) return
    const f=info.editFlags
    const item=(role,flag)=>({role,enabled:!!f[flag]})
    const copy=item('copy','canCopy')
    const items=info.isEditable ? [
      item('undo','canUndo'),item('redo','canRedo'),{type:'separator'},
      item('cut','canCut'),copy,item('paste','canPaste'),{type:'separator'},
      item('selectAll','canSelectAll')
    ] : [copy]
    Menu.buildFromTemplate(items).popup({window:BrowserWindow.fromWebContents(contents)})
  })
  contents.on('will-attach-webview', event=>event.preventDefault())
  for (const event of ['will-navigate','will-redirect']) {
    contents.on(event,(e,url)=>{
      if (!trusted(url) && url !== 'about:blank') { e.preventDefault(); external(url) }
    })
  }
  contents.setWindowOpenHandler(details=>{
    const {url} = details
    if (trusted(url) || url === 'about:blank' || !url) {
      return {action:'allow', overrideBrowserWindowOptions:{webPreferences:secure}}
    }
    external(url)
    return {action:'deny'}
  })
}
function capture(session) {
  session.setDisplayMediaRequestHandler(async (req,done)=>{
    if (!req.userGesture || !trusted(req.securityOrigin)) return done({})
    try {
      const items = await desktopCapturer.getSources({types:['window','screen'], thumbnailSize:{width:0,height:0}})
      if (!items.length) return done({})
      let chosen
      const picker = Menu.buildFromTemplate(items.map(source=>({
        label:source.name,click:()=>{ chosen = source }
      })))
      picker.popup({window:main,callback:()=>setImmediate(()=>done(chosen ? {video:chosen} : {}))})
    } catch { done({}) }
  }, {useSystemPicker:true})
}
async function open(message) {
  const address = 'http://127.0.0.1:'+Number(message.port)
  const response = await fetch(address+'/api/v1/bootstrap',{redirect:'error'})
  const info = await response.json()
  if (!response.ok || info.token !== message.csrf || info.version !== app.getVersion())
    throw Error('This library is open in another version. Update or stop that service first.')
  origin = address
  zh = info.preferences.language === 'zh'
  const key = profileData().partitions?.[library] || keyFor(library)
  accountSites = require('./account_sites.cjs').create({electron:require('electron'),profile,library:key,secure,t,
    showHint:(win,text)=>native.siteHint(win.getNativeWindowHandle(),text),
    progress:data=>send({event:'site-transfer',...data})})
  app.on('web-contents-created',(_,contents)=>{
    if (linkSession && contents.session===linkSession) return protectLink(contents)
    if (!require('./atlas_controls.cjs').isTaskSession(contents.session) && !accountSites.owns(contents)) protect(contents)
  })
  // Attach before first show, including sign-in, verification, automated
  // browsing and document windows. Never reposition a reused site window.
  app.on('browser-window-created',(_,win)=>{
    if (require('./atlas_controls.cjs').isTaskSession(win.webContents.session)) return
    const preview = linkSession && win.webContents.session===linkSession
    const site = preview || accountSites.owns(win.webContents)
    const anchor = site && main && !main.isDestroyed() ? main : null
    const handle = win.getNativeWindowHandle()
    native.setupWindow(handle,false,anchor?.getNativeWindowHandle())
    if (site) native.sitePin(handle,zh,action=>{
      if (win.isDestroyed()) return
      if (action==='reload') return preview ? win.webContents.reload() : accountSites.reload(win)
      win.setAlwaysOnTop(!win.isAlwaysOnTop(),'floating')
      native.sitePin(handle,zh)
    })
  })
  main = new BrowserWindow({
    title:'Research Atlas',width:1450,height:940,minWidth:720,minHeight:480,
    titleBarStyle:'hiddenInset',trafficLightPosition:{x:12,y:10},
    show:false,backgroundColor:'#fafafa',
    webPreferences:{...secure,preload:join(__dirname,'editor_paste.cjs'),partition:'persist:atlas-'+key}
  })
  main.webContents.setUserAgent(main.webContents.getUserAgent()+' AtlasDesktop/'+app.getVersion())
  const session = main.webContents.session
  session.setPermissionCheckHandler((wc,permission,url)=>trusted(url) && ['clipboard-sanitized-write','fullscreen','display-capture','notifications'].includes(permission))
  session.setPermissionRequestHandler((wc,permission,done)=>done(trusted(wc.getURL()) && ['clipboard-sanitized-write','fullscreen','display-capture','notifications'].includes(permission)))
  capture(session)
  menu()
  main.on('close',e=>{ if (!leaving) { e.preventDefault(); main.hide() } })
  main.on('page-title-updated',e=>e.preventDefault())
  main.once('ready-to-show',show)
  await main.loadURL(origin+'/')
  remember(library)
}
async function action(name, o) {
  switch(name) {
    case 'siteAccount': return accountSites.handle(o)
    case 'atlasUI': return require('./atlas_controls.cjs').operateInBackground(main, o, trusted, secure)
    case 'libraries': return libraryAction(o)
    case 'fonts': return native.fonts()
    case 'share':
      show()
      return new Promise((resolve,reject)=>native.share(main.getNativeWindowHandle(),JSON.stringify(o),result=>{
        try { resolve(JSON.parse(result)) } catch (e) { reject(e) }
      }))
    case 'folder':
    case 'file': {
      show()
      const selection = await dialog.showOpenDialog(main,{
        properties:name==='folder'?['openDirectory','createDirectory']:['openFile'],
        defaultPath:o.initial||undefined
      })
      return selection.filePaths[0] || null
    }
    case 'save': {
      show()
      const result = await dialog.showSaveDialog(main,{
        title:o.title, defaultPath:path.basename(o.filename),
        filters:o.extension?[{name:o.extension.toUpperCase(), extensions:[o.extension]}]:undefined,
        properties:['createDirectory','showOverwriteConfirmation']
      })
      return result.filePath || null
    }
    case 'quickLook': {
      if (!main || main.isDestroyed() || !fs.lstatSync(o.path).isFile()) return false
      main.previewFile(o.path, o.filename)
      return true
    }
    case 'reveal': shell.showItemInFolder(o.path); return true
    case 'documentOpen': return /\.(?:pdf|png|jpe?g|webp|gif|avif)$/i.test(o.path) && fs.lstatSync(o.path).isFile() && !(await shell.openPath(o.path))
    case 'folderOpen': return fs.statSync(o.path).isDirectory() && !(await shell.openPath(o.path))
    default: throw Error('Unsupported action')
  }
}
function send(data) {
  channel?.send(data)
}
function quitPrompt(activity) {
  // Older services may only report "busy". Do not infer that their queue is empty.
  const {kernels,terminals,ssh,processes,tasks,storage,unknown} = activity || {unknown:true}
  const sessions = [
    kernels && t(`${kernels} kernel${kernels===1?'':'s'}`,`${kernels} 个内核`),
    terminals && t(`${terminals} terminal${terminals===1?'':'s'}`,`${terminals} 个终端`),
    ssh && t(`${ssh} SSH connection${ssh===1?'':'s'}`,`${ssh} 个 SSH 连接`),
    processes && t(`${processes} other process${processes===1?'':'es'}`,`${processes} 个其他进程`)
  ].filter(Boolean).join(t(', ','、'))
  const reasons = [
    sessions && t(`Atlas still has ${sessions} open.`,`仍有 ${sessions} 未关闭。`),
    tasks && t('Some tasks or chats are unfinished.','有尚未完成的任务或对话。'),
    storage && t('Library maintenance is in progress.','资料库正在备份或整理。'),
    unknown && t('Atlas could not verify all background activity.','未能确认所有后台活动。'),
    sessions && !unknown && !tasks && !storage && t('No pending tasks.','没有待完成的任务。')
  ].filter(Boolean).join('\n')
  const warning = t('Stopping the service ends sessions and interrupts running tasks. Unsaved kernel variables and terminal state will be lost.',
    '直接退出会结束会话并中断运行中的任务。未保存的内核变量和终端状态会丢失。')
  return {
    type:'question',message:t('Keep the Atlas service running?', '退出时保留后台服务吗？'),
    detail:[reasons,warning].filter(Boolean).join('\n\n'),
    buttons:[t('Keep running in background','保留后台服务'),
             t('Stop service and quit','不保留，直接退出'),t('Cancel','取消')],
    cancelId:2,defaultId:2
  }
}
function finish(message) {
  if (!closing || leaving) return
  if (migration && (message.busy || !message.owned)) {
    closing=false; migration=undefined
    dialog.showErrorBox('Research Atlas',t('Finish active tasks and close terminals, kernels or a separately running service before moving.',
      '请先结束任务并关闭终端、内核或独立运行的服务，再迁移资料库。'))
    show()
    return
  }
  let stopService = message.owned && !message.busy
  if (message.busy && message.owned) {
    const choice = dialog.showMessageBoxSync(quitPrompt(message.activity))
    if (failed || leaving) return
    if (choice !== 0 && choice !== 1) { closing=false; switching=undefined; show(); return }
    stopService = choice === 1
  }
  leaving = true
  if (switching) { remember(switching); app.relaunch() }
  channel.detach(stopService)
}
function fail(error) {
  if (failed || leaving) return
  failed=true
  const button=dialog.showMessageBoxSync({
    type:'error', message:t('Could not connect to the Atlas library.','无法连接 Atlas 资料库。'),
    detail:String(error.message || error)+'\n'+join(profile,'service.log'),
    buttons:[t('Quit','退出'),t('Choose Library…','选择资料库…'),t('Open Default Library','打开默认资料库')],cancelId:0
  })
  const dir = button===1?selectLibrary():button===2?standard:undefined
  if (dir) { remember(dir); app.relaunch() }
  leaving=true
  channel?.destroy()
  app.quit()
}
function run() {
  zh = app.getLocale().startsWith('zh')
  fs.mkdirSync(profile,{recursive:true,mode:0o700})
  library = fs.existsSync(config) ? JSON.parse(fs.readFileSync(config, 'utf8')).library : standard
  if (library !== standard && (!path.isAbsolute(library) || !fs.existsSync(join(library,'atlas.sqlite'))))
    throw Error(t('The selected library is unavailable.','所选资料库不可用。'))
  const parent = path.dirname(library)
  const root = library===standard || fs.existsSync(join(parent,'atlasctl')) ? parent : library
  const tmp = join(root,'.runtime','tmp')
  fs.mkdirSync(tmp,{recursive:true,mode:0o700})
  const python = join(resources,'python')
  const env = {...process.env}
  for (const key of Object.keys(env))
    if (/^(ATLAS_(DATA|DESKTOP_.*|WORKER_.*|LIVE_.*)|PYTHONHOME|PYTHONPATH|ELECTRON_.*|DYLD_.*|VIRTUAL_ENV)$/.test(key)) delete env[key]
  Object.assign(env,{
    TMPDIR:tmp, ATLAS_DESKTOP_HOME:root, ATLAS_DATA:root===library?'.':path.basename(library),
    PYTHONDONTWRITEBYTECODE:'1',
    SSL_CERT_FILE:env.SSL_CERT_FILE || '/etc/ssl/cert.pem',
    PYPANDOC_PANDOC:join(python,'lib/python3.12/site-packages/pypandoc/files/pandoc'),
    PATH:[env.PATH,join(os.homedir(),'.local/bin'),join(os.homedir(),'.npm-global/bin'),join(os.homedir(),'.cargo/bin'),
      '/opt/homebrew/bin','/usr/local/bin','/Library/TeX/texbin'].filter(Boolean).join(':')
  })
  backendEnv = env
  const log = join(profile,'service.log')
  if (fs.existsSync(log) && fs.statSync(log).size>2*1024*1024) fs.renameSync(log,log+'.1')
  const fd=fs.openSync(log,'a',0o600)
  const child=spawn(join(python,'bin','python3.12'),['-I','-B','-m','atlas.mac_app'],{
    cwd:root,env,detached:true,stdio:['ignore',fd,fd,'pipe']
  })
  fs.closeSync(fd)
  childExited = new Promise(resolve=>child.once('exit',resolve))
  child.once('error',fail)
  child.unref()
  channel=serviceChannel(child.stdio[3],msg=>{
    if (msg.event==='ready') open(msg).catch(fail)
    else if (msg.event==='activity') finish(msg)
    else if (msg.event==='language') {
      zh=msg.language==='zh'
      if (main) menu()
      if (accountSites) for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && accountSites.owns(win.webContents)) native.sitePin(win.getNativeWindowHandle(),zh)
      }
    }
    else if (msg.id) action(msg.action,msg.options).then(value=>send({id:msg.id,value}),()=>send({id:msg.id,error:true}))
  },fail,()=>{ if(leaving && migration) void completeMigration(); else app.quit() })
}
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance',show)
  app.on('activate',()=>{
    const focused=BrowserWindow.getFocusedWindow()
    if (!focused || focused===main) show()
  })
  app.on('window-all-closed',()=>{})
  app.on('before-quit',event=>{
    if (transferring) { event.preventDefault(); return }
    if (!leaving && origin && channel?.writable) {
      event.preventDefault()
      if (!closing) { closing=true; send({event:'closing'}) }
    }
  })
  app.whenReady().then(run).catch(fail)
}
