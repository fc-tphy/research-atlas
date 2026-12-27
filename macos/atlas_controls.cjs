'use strict'

// Runs only in a private world of the Atlas main frame. The model gets opaque
// handles, never a JS interpreter, selectors or a global pointer.
async function interact({workspace, project, run, operation: action, data, connection}, expectedOrigin, background) {
  const error = message => ({status:'error', message})
  const root = document.querySelector('main[data-page]')
  const desk = root?.querySelector(':scope > .main-inner:not([hidden])')
  if (location.origin !== expectedOrigin || !desk || root.dataset.page !== workspace ||
      root.dataset.atlasProject !== project)
    return error('The active module or project changed. Return to the conversation’s workspace and read the controls again.')
  if (document.hidden && !background)
    return error('Atlas is not visible. Ask the user to bring the Atlas window to the front, then read the controls again.')
  const permissions = document.querySelector('body > dialog#ai-permissions[open]:not([hidden])')
  if (action === 'read' && permissions?.dataset.workspace === workspace &&
      !document.querySelector('dialog[open]:not([hidden]):not(#ai-permissions),[aria-modal="true"]:not([hidden]):not(#ai-permissions)')) {
    const tab = permissions.dataset.permissionTab
    const form = tab === 'online' && permissions.querySelector('[data-account-provider]')
    return {status:'ok', workspace, controls:[], ai_permissions:{
      tab, read_only:true, tabs:['defaults','records','files','online'],
      ...(tab === 'online' && {providers:['github','gitlab','overleaf','site']}),
      ...(form && {provider:form.dataset.accountProvider, method:form.dataset.accountMethod,
        methods:form.dataset.accountMethods?.split(' '), auth:form.dataset.accountAuth})
    }}
  }
  if (document.querySelector('dialog[open]:not([hidden]), [aria-modal="true"]:not([hidden])') ||
      document.body.classList.contains('atlas-moving-tab'))
    return error('Finish the active dialog or drag before using Atlas controls.')

  // Opt-in controls only. Document content, output, permissions and chat are
  // never targets, even if they contain markup that looks like the workbench.
  const excluded = '[hidden],[inert],[aria-hidden=true]:not([data-disclosure]),.rs-request,.module-assistant,.desk-ai,.cx-chat,.xterm,.cm-content,.cm-panels,[contenteditable],.markdown-body,.katex,.ex-preview *,.rs-output,.textLayer,svg,iframe'
  // Research mounts its toolbar and non-modal SSH form outside <main>.
  // Opt in only these two surfaces and only for their owning project.
  const sshButton = workspace === 'research' &&
    document.querySelector('header#workspace-topbar > .module-tools > .rs-runtime-tools > button.rs-ssh-button')
  const ssh = sshButton && sshButton.dataset.atlasProject === project ? sshButton : null
  const sshForm = ssh && Array.from(document.querySelectorAll(
    'body > .atlas-nearby.ssh-connect[role=dialog]:not([hidden]) > form[data-ssh-destination]'
  )).find(f=>f.dataset.atlasProject === project)
  const sshPanel = sshForm?.parentElement
  const sshRules = [
    ['ssh', 'button.rs-ssh-button', 'click'],
    ['ssh-connect', 'form > button[type=submit]', 'connect_ssh'],
    ['ssh-field', 'input[data-ssh-field=host],input[data-ssh-field=port],input[data-ssh-field=folder]', 'fill'],
    ['ssh-choice', 'select[data-ssh-field=recent],select[data-ssh-field=system]', 'select'],
    ['ssh-advanced', 'form > details > summary', 'click'],
    ['ssh-scroll', '.atlas-nearby.ssh-connect', 'scroll'],
  ]
  const sshLabels = {host:'SSH address',port:'SSH port',folder:'Remote folder',system:'Server system'}
  const tab = '.rs-tab > button[role=tab], .read-tab > button:first-child'
  const rules = [
    ['menu', '.resource-menu[data-atlas-menu] > button[data-atlas-navigation=true]', 'click'],
    ...(ssh ? sshRules : []),
    ['machine', '.rs-machine-heading > button[data-atlas-machine]', 'click'],
    ['toolbar', '.floating-reader-tools[data-visible=false] .reading-tools-trigger', 'click hover'],
    ['divider', '.split-handle,.desk-divider,.wa-divider,.rs-tree-sash,.rs-machine-divider,.ex-rail-handle,.dock-handle', 'drag'],
    ['divider', '.module-divider', 'drag'],
    ['tab', tab, 'click right_click drag hover'],
    ['tab', '.catalog-tab,.dock-tabs [role=tab]', 'click hover'],
    ['file', '.workspace-explorer-list .workspace-tree-row[role=treeitem]', 'click double_click right_click hover'],
    ['expand', '.workspace-tree-row > [data-disclosure],.tree-row .tree-chevron,.pc-folder > button:first-child', 'click'],
    ['folder', '.tree-row .tree-name,.pc-folder > button:last-child', 'click right_click hover'],
    ['paper', '.work-table .catalog-row[data-work]', 'click double_click right_click hover'],
    ['sort', '.work-table .grid-head [role=columnheader] > button', 'click'],
    ['view', '.pc-scheme > button,.list-pagination button,.library-home,.wa-outline,.ex-padhead .ex-choices > button,.pdf-pin,.pdf-find button,.wa-pdf-tools + .wa-file-find button,.wa-pdf-tools button[data-atlas-navigation]', 'click'],
    ['pdf', '.pdf-toolbar button[data-tool]', 'click'],
    ['page', '.pdf-page-index input,.wa-pdf-tools input[type=number]', 'fill'],
    ['search', '.catalog-search input,.pc-search input,.workspace-explorer-filter input,.pdf-find input,.wa-pdf-tools + .wa-file-find input', 'fill'],
    ['scheme', '.scheme-picker select', 'select'],
    ['scroll', '.rs-tab-scroll,.tab-strip,.workspace-explorer-list,.tree-scroll,.pc-folders,.work-table,.article-scroll,.wa-pages,.wa-scroll,.cm-scroller,.ex-scroll,.ex-reading,.paper-note-preview,.paper-note-editor textarea,.pdf-find,.rs-data-table,.rs-vscode-notebook,.rs-science-notebook,.rs-markdown,.wa-visual,.afp-scroll,.dock-content', 'scroll']
  ]
  const pdf = new Set(['pointer','outline','zoom-in','zoom-out','fit-width','fit-page','previous','next','back','rotate','continuous','find','annotations'])
  const menu = Array.from(document.querySelectorAll('body > .resource-menu[data-atlas-menu]'))
    .find(m => m.dataset.atlasMenu === workspace && m.dataset.atlasMenuProject === project && !m.classList.contains('editor-menu'))
  const dock = workspace === 'literature' && root.parentElement.querySelector(':scope > #workspace-details.literature-dock')
  const assistantDivider = root.parentElement.querySelector(':scope > #module-assistant:not([hidden]) > .module-divider')
  const currentTab = desk.querySelector('.rs-tab.active[data-tab],.read-tab.current[data-tab]')?.dataset.tab
  const surfaces = [desk, ...(dock ? [dock] : [])]
  const normalize = v => (v || '').replace(/\s+/g,' ').trim()
  const title = el => normalize(el?.getAttribute('aria-label') || el?.title || el?.placeholder)
  const clip = v => Array.from(v).slice(0,160).join('')
  const scope = el => el.closest('.split-track,.rs-pane')
  function visible(el, inSSH=false) {
    if (!el?.isConnected || el.matches(':disabled,[aria-disabled=true]') ||
        (el !== assistantDivider && el.closest(excluded))) return
    const dialog = el.closest('[role=dialog]')
    if (dialog && !(inSSH && dialog === sshPanel)) return
    const box = el.getBoundingClientRect()
    if (!box.width || !box.height || box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) return
    if (!el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return
    const x = Math.round((Math.max(box.left,0)+Math.min(box.right,innerWidth))/2)
    const y = Math.round((Math.max(box.top,0)+Math.min(box.bottom,innerHeight))/2)
    const hit = document.elementFromPoint(x,y)
    if (!el.contains(hit) || hit.closest('[inert],.rs-request') || hit.closest('[role=dialog]') !== dialog ||
        (el !== assistantDivider && hit.closest('.module-assistant'))) return
    return {x,y}
  }
  function describe(el, rule) {
    const [role,selector, verbs] = rule
    if (!el.matches(selector)) return
    const inSSH = role.startsWith('ssh-')
    if (role === 'ssh' ? el !== ssh : inSSH ? !sshPanel || (el !== sshPanel && !sshForm.contains(el)) :
        role === 'menu' ? !menu?.contains(el) :
        el !== assistantDivider && !surfaces.some(base => base.contains(el))) return
    const point = visible(el, inSSH)
    if (!point || (role === 'pdf' && !pdf.has(el.dataset.tool))) return
    const parent = el.closest('[data-tab],[data-work],[data-explorer-path],[data-node],.tree-row')
    const state = el.closest('[aria-expanded],[aria-selected],[aria-pressed],[aria-current]') || el
    let name = title(el)
    const info = {role, actions:verbs.split(' ')}
    if (role === 'ssh') {
      info.state = el.dataset.sshState
      if (el.dataset.sshHost) info.active = {host:el.dataset.sshHost, port:el.dataset.sshPort, folder:el.dataset.sshFolder}
      if (sshForm) info.dialog = sshForm.dataset.sshStage
    } else if (role === 'ssh-connect') {
      name = normalize(el.innerText)
      info.connection = JSON.parse(sshForm.dataset.sshDestination)
      if (!info.connection.host) return
    } else if (role === 'ssh-field') {
      if (el.type !== 'text') return
      name = sshLabels[el.dataset.sshField]
      info.value = el.value
    } else if (role === 'ssh-advanced') {
      name = normalize(el.innerText)
      info.expanded = String(el.parentElement.open)
    } else if (role === 'machine') {
      name = el.title || name
      info.machine = el.dataset.atlasMachine
    } else if (role === 'expand') {
      name = 'Toggle ' + (title(parent?.querySelector('.tree-name')) || title(parent) || title(el))
    } else if (role === 'scroll' || role === 'ssh-scroll') {
      const css = getComputedStyle(el)
      const maxX = /auto|scroll/.test(css.overflowX) ? el.scrollWidth-el.clientWidth : 0
      const maxY = /auto|scroll/.test(css.overflowY) ? el.scrollHeight-el.clientHeight : 0
      if (maxX <= 0 && maxY <= 0) return
      if (maxX > 0) info.horizontal = [Math.round(el.scrollLeft), maxX]
      if (maxY > 0) info.vertical = [Math.round(el.scrollTop), maxY]
      name ||= el.matches('.article-scroll,.wa-pages') ? 'PDF / document' :
        el.matches('.cm-scroller') ? 'Editor' : el.matches('.ex-reading,.paper-note-preview') ? 'Note preview' :
        el.matches('.rs-vscode-notebook,.rs-science-notebook') ? 'Notebook' :
        el.matches('.tab-strip,.rs-tab-scroll') ? 'Tabs' : el.matches('.tree-scroll,.pc-folders') ? 'Folders' : 'Document'
    } else if (role === 'scheme' || role === 'ssh-choice') {
      if (role === 'ssh-choice') name = sshLabels[el.dataset.sshField] || name
      const choices = [...el.options].filter(o => !o.disabled && o.value && !['__create__','rename_view','delete_view'].includes(o.value))
      info.options = choices.map(o=>o.text)
      info.selected = choices.find(o=>o.selected)?.text
    } else if (role === 'divider') {
      info.axis = el.getAttribute('aria-orientation') === 'horizontal' ? 'Y' : 'X'
      info.position = el.getAttribute('aria-valuenow')
      if (el.dataset.side) name += ' (' + el.dataset.side + ')'
    } else if (role === 'page') {
      info.page = el.value
      info.pages = Number(el.max || el.dataset.pages) || undefined
    } else if (role === 'search') {
      if (!['text','search'].includes(el.type)) return
    }
    if (!name && ['file','folder','tab','paper','menu','view','sort','pdf'].includes(role)) name = normalize(el.innerText)
    if (!name) name = role
    info.label = clip(name)
    for (const key of ['expanded','selected','pressed','current'])
      if (state.hasAttribute('aria-'+key)) info[key] = state.getAttribute('aria-'+key)
    if (scope(el)) info.pane = Array.from(desk.querySelectorAll('.split-track,.rs-pane')).indexOf(scope(el))+1
    const identity = JSON.stringify([workspace, project, currentTab, name, parent?.dataset.tab, parent?.dataset.work, parent?.dataset.explorerPath,
      parent?.dataset.node, el.closest('.split-track')?.dataset.track, el.dataset.tool, info.pane, info.axis, info.expanded, info.options, info.selected, info.pressed, info.page,
      info.connection, info.value, info.active, info.current, info.state])
    return {point, info, identity}
  }
  const cache = globalThis.atlasHandles ||= new Map()
  const now = performance.now()
  for (const [key, item] of cache)
    if (item.until < now || !item.el.deref()) cache.delete(key)
  if (action === 'read') {
    const controls = [], filter = (data.filter || '').toLowerCase(), offset = data.offset || 0
    const seen = new Set()
    let index = 0, next
    scan: for (const rule of rules) {
      const bases = rule[0] === 'menu' ? (menu ? [menu] : []) :
        rule[0].startsWith('ssh-') ? (sshForm ? [sshForm] : []) : surfaces
      const candidates = rule[0] === 'ssh' ? [ssh] : rule[0] === 'ssh-scroll' ? (sshPanel ? [sshPanel] : []) :
        bases.flatMap(base => Array.from(base.querySelectorAll(rule[1])))
      // Never scan chat contents.
      if (assistantDivider?.matches(rule[1]) && rule[0] === 'divider') candidates.push(assistantDivider)
      for (const el of candidates) {
        if (seen.has(el)) continue
        const item = describe(el,rule)
        if (!item) continue
        seen.add(el)
        const {info,identity} = item
        const alias = info.role.startsWith('ssh') ? ' 远程 '+(el.closest('label')?.firstChild?.textContent || '') : ''
        if (filter && !(info.role+' '+info.label+alias).toLowerCase().includes(filter)) continue
        if (index++ < offset) continue
        if (controls.length === 32) { next = index-1; break scan }
        const control = crypto.randomUUID().replaceAll('-','').slice(0,16)
        cache.set(control,{run, rule, identity, el:new WeakRef(el), until:now+300000})
        controls.push({control,...info})
      }
    }
    while (cache.size > 512) cache.delete(cache.keys().next().value)
    return {status:'ok', workspace, controls, next,
      ...(sshForm && {ssh:{stage:sshForm.dataset.sshStage, hint:sshForm.dataset.sshHint,
        ...(sshForm.dataset.sshStage === 'connecting' && {message:'Connection in progress. Wait for host verification or sign-in. Do not submit again.'})}}),
      ...(menu && {menu:'Only navigation commands are available. Use dedicated tools for other operations.'})}
  }
  function resolve(key,label) {
    const entry = cache.get(key)
    const el = entry?.el.deref()
    if (!el || entry.run !== run) return
    const current = describe(el,entry.rule)
    if (current && current.info.label === label && current.identity === entry.identity)
      return {...current, el}
  }
  const item = resolve(data.control,data.label)
  if (!item || !item.info.actions.includes(action))
    return error('Control changed, blocked or action unavailable. Read the current Atlas controls again.')
  const {point,info,el} = item
  const done = {status:'ok', controlLabel:info.label, dispatched:true, verify:'Read controls again to verify the resulting view.'}
  if (action === 'connect_ssh') {
    if (!connection || !info.connection || el.form !== sshForm || sshForm.dataset.sshStage === 'connecting' ||
        !Object.keys(info.connection).every(k=>connection[k] === info.connection[k]) ||
        Object.keys(connection).length !== Object.keys(info.connection).length || !sshForm.checkValidity())
      return error('The SSH destination or sharing changed. Read the form and request permission again.')
    sshForm.requestSubmit(el)
    return {...done, stage:'submitted', verify:'Read SSH again to verify the active host and folder. Host keys and login require user input. Never request passwords in chat.'}
  }
  const dx = data.deltaX || 0, dy = data.deltaY || 0
  if (action === 'scroll') {
    el.scrollBy({left:dx,top:dy,behavior:'instant'})
    return {...done, left:Math.round(el.scrollLeft), top:Math.round(el.scrollTop)}
  }
  if (action === 'select') {
    const choices = [...el.options].filter(o => o.text === data.option)
    if (choices.length !== 1 || !info.options.includes(data.option)) return error('Choose a unique listed option.')
    el.selectedIndex = choices[0].index
    el.dispatchEvent(new Event('change',{bubbles:true}))
    return done
  }
  if (action === 'fill') {
    if (info.role === 'page' && (!/^[1-9]\d*$/.test(data.text) || +data.text > (info.pages || 1e6)))
      return error('Enter a valid page number.')
    el.focus({preventScroll:true})
    el.value = data.text
    el.dispatchEvent(new Event('input',{bubbles:true}))
    if (info.role === 'page') {
      // React commits the controlled input state before the reader's blur.
      await Promise.resolve()
      if (el.isConnected && document.activeElement === el) el.blur()
    }
    return done
  }
  const button = action === 'right_click' ? 2 : 0
  function fire(type,p=point,buttons=0,detail=1) {
    const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent
    el.dispatchEvent(new EventType(type,{view:window,bubbles:true,cancelable:true,clientX:p.x,clientY:p.y,
      pointerId:49323,pointerType:'mouse',isPrimary:true,button,buttons,detail}))
  }
  if (action === 'hover') {
    fire('pointerover')
    fire('mouseover')
    fire('mousemove')
    return {...done, hoverPoint:point}
  }
  if (action === 'drag') {
    let end = {x:point.x+dx,y:point.y+dy}
    if (data.target) {
      const dest = resolve(data.target,data.targetLabel)
      if (!dest?.info.actions.includes('drag') || dest.info.role !== 'tab' || info.role !== 'tab' ||
          el.closest('.rs-tab-scroll,.tab-strip') !== dest.el.closest('.rs-tab-scroll,.tab-strip'))
        return error('Choose two visible tabs in the same strip.')
      const box = dest.el.getBoundingClientRect()
      end = {...dest.point,x:Math.round(box.left + box.width * (point.x < dest.point.x ? .8 : .2))}
    }
    if (info.role === 'divider' && !(info.axis === 'Y' ? dy : dx)) return error('Move this divider along '+info.axis+'.')
    if (info.role === 'tab' && !desk.contains(document.elementFromPoint(end.x,end.y)))
      return error('Drop tabs inside the current workspace.')
    fire('pointerdown',point,1)
    try { fire('pointermove',end,1) }
    finally { fire('pointerup',end); fire('lostpointercapture',end) }
    return done
  }
  for (let count=1;count<=(action==='double_click'?2:1);count++) {
    if (!el.isConnected) return error('The target changed after the first click. Read the current controls.')
    fire('pointerdown',point,button?2:1,count)
    fire('mousedown',point,button?2:1,count)
    fire('pointerup',point,0,count)
    fire('mouseup',point,0,count)
    fire(button?'contextmenu':'click',point,0,count)
  }
  if (action === 'double_click') fire('dblclick',point,0,2)
  return done
}

const tickets = new Set()
async function operate(win, request, trusted, background=false) {
  const error = message => ({status:'error',message})
  if (!win || win.isDestroyed() || (!background && (!win.isVisible() || win.isMinimized())))
    return error('Open the Atlas window to use workspace controls.')
  const wc = win.webContents, url = wc.getURL()
  if (!trusted(url) || new URL(url).pathname !== '/' || wc.isLoadingMainFrame())
    return error('Wait for the Atlas workspace to finish loading.')
  if (!request.ticket || !request.run || tickets.has(request.ticket)) return error('Expired or duplicate Atlas request.')
  tickets.add(request.ticket)
  if (tickets.size > 512) tickets.delete(tickets.values().next().value)
  try {
    const code = '('+interact.toString()+')('+JSON.stringify(request)+','+JSON.stringify(new URL(url).origin)+','+background+')'
    const result = await wc.executeJavaScriptInIsolatedWorld(9992,[{code}])
    if (result?.hoverPoint && !wc.isDestroyed() && wc.getURL() === url) {
      wc.sendInputEvent({type:'mouseMove',...result.hoverPoint})
      delete result.hoverPoint
    }
    return result || error('The workspace changed. Read the controls again.')
  } catch {
    return error('Atlas could not verify this interaction. Read the workspace before retrying.')
  }
}

// Never replay a gesture in the user's renderer. A task sees the same project
// data, with its own session storage, workbench layout and reader state.
const taskSessions = new WeakSet()
const isTaskSession = session => taskSessions.has(session)
const views = new Map()
const inspect = (win, code) => win.webContents.executeJavaScriptInIsolatedWorld(9992,[{code}])
function dispose(view) {
  clearTimeout(view.timer)
  view.main.removeListener('closed',view.release)
  if (views.get(view.slot) === view) views.delete(view.slot)
  if (view.win && !view.win.isDestroyed()) view.win.destroy()
}

async function createView(view, request, origin, secure) {
  const {BrowserWindow,session} = require('electron')
  const isolated = session.fromPartition('atlas-task-'+view.slot, {cache:false})
  taskSessions.add(isolated)
  await isolated.clearStorageData()
  if (views.get(view.slot)!==view || view.main.isDestroyed()) throw Error('Workspace closed during startup')
  isolated.setPermissionCheckHandler(()=>false)
  isolated.setPermissionRequestHandler((_wc,_perm,done)=>done(false))
  isolated.webRequest.onBeforeRequest(({url},done)=>{
    done({cancel:!url.startsWith(origin+'/') && !url.startsWith('blob:'+origin+'/') && !url.startsWith('data:')})
  })
  const {main} = view
  const {width,height} = main.getContentBounds()
  const win = view.win = new BrowserWindow({
    show:false, focusable:false, skipTaskbar:true, width, height,
    webPreferences:{...secure, session:isolated, backgroundThrottling:false, disableDialogs:true}
  })
  const wc = win.webContents
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',e=>e.preventDefault())
  wc.on('will-attach-webview',e=>e.preventDefault())
  win.once('closed',view.release)
  // Seed only layout keys. No cookies, drafts, credentials or chat history.
  const layout = await inspect(main, `(()=>{
    if (location.origin !== ${JSON.stringify(origin)}) return []
    const p = ${JSON.stringify(request.project)}
    const wa = 'wa-v1-'+p
    return Object.keys(localStorage).filter(k=>
      k.startsWith('atlas-workbench:') || (p && (
        (k.startsWith('atlas-research:') && k.split(':')[2]===p && !k.includes('draft')) ||
        (k.startsWith('ex:') && k.split(':')[2]===p && (k.endsWith(':'+p)||k.endsWith(':'+p+':panes'))) ||
        [wa,wa+'-workspace',wa+'-workspace-papers',wa+'-tabs'].includes(k)
      ))).map(k=>[k,localStorage.getItem(k)])
  })()`)
  if (layout.length) {
    await win.loadURL(origin+'/api/v1/workspaces')
    await inspect(win, 'if(location.origin==='+JSON.stringify(origin)+') for(const [k,v] of '+JSON.stringify(layout)+') localStorage.setItem(k,v)')
  }
  const dest = new URL(origin)
  dest.searchParams.set('atlasView',request.run)
  dest.searchParams.set('atlasProject',request.project)
  dest.hash = request.workspace
  await win.loadURL(dest.href)
  const deadline = Date.now()+8000
  do {
    const ready = await inspect(win, `(()=>{
      const root = document.querySelector('main[data-page]')
      return root?.dataset.page===${JSON.stringify(request.workspace)} &&
        root.dataset.atlasProject===${JSON.stringify(request.project)} &&
        !!root.querySelector(':scope > .main-inner:not([hidden]) button')
    })()`)
    if (ready) return
    await new Promise(resolve=>setTimeout(resolve,60))
  } while (Date.now()<deadline)
  throw new Error('Workspace unavailable')
}

async function operateInBackground(main, request, trusted, secure={}) {
  const error = message => ({status:'error',message})
  if (!main || main.isDestroyed() || !trusted(main.webContents.getURL()) || !request.ticket || !request.run ||
      !['literature','research','writing','learning'].includes(request.workspace))
    return error('Atlas workspace is unavailable.')
  const {origin} = new URL(main.webContents.getURL())
  const key = JSON.stringify([origin,request.run,request.workspace,request.project])
  // The foreground permissions dialog exposes only a read-only summary.
  if (request.operation==='read' && main.isVisible() && !main.isMinimized()) {
    const code = '('+interact.toString()+')('+JSON.stringify(request)+','+JSON.stringify(origin)+',false)'
    const summary = await inspect(main,'document.querySelector("body > dialog#ai-permissions[open]:not([hidden])") ? '+code+' : null').catch(()=>null)
    if (summary?.ai_permissions) return summary
  }
  let view = [...views.values()].find(v=>v.main===main && v.key===key)
  if (!view) {
    if (request.operation!=='read') return error('Read controls again to resume the private workspace.')
    let slot = [0,1].find(i=>!views.has(i))
    if (slot===undefined) {
      const oldest = [...views.values()].filter(v=>!v.busy).sort((a,b)=>a.used-b.used)[0]
      if (!oldest) return error('Other workspaces are starting. Retry reading controls.')
      slot=oldest.slot
      dispose(oldest)
    }
    view={slot,key,main}
    view.release=()=>dispose(view)
    views.set(slot,view)
    main.once('closed',view.release)
  }
  if (view.busy) return error('An interaction is still in progress. Read controls again.')
  view.busy=true
  clearTimeout(view.timer)
  try {
    if (!view.win) await createView(view,request,origin,secure)
    const result=await operate(view.win,request,trusted,true)
    return {...result,view:'private'}
  } catch {
    dispose(view)
    return error('Could not load a private workspace. Use the project tools or read controls again.')
  } finally {
    view.busy=false
    view.used=Date.now()
    if (views.get(view.slot)===view) view.timer=setTimeout(view.release,90000).unref()
  }
}
module.exports = {operate,operateInBackground,isTaskSession}
