'use strict'

// Runs in Chromium's isolated world, with no preload, Node or Electron access.
// Accept only opaque references to visible controls from the last observation.
// Never return HTML, field values, cookies, storage, script or hidden attributes.
function interact(input) {
  // Consume the handle even if the website now requires manual verification.
  // In particular, don't keep a staged file alive across a sign-in prompt.
  const acting = !['open','read','verify'].includes(input.method)
  const item = acting && globalThis.atlasControls?.get(input.control)
  const destination = acting && globalThis.atlasControls?.get(input.target)
  if (acting) globalThis.atlasControls?.clear()
  const denied = {status:'error', message:'Complete sign-in or verification yourself in Accounts & websites.', loginRequired:true}
  const visible = el => el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && el.getClientRects().length > 0
  const sensitive = /password|passcode|verification.code|one.time|captcha|authenticator|access.token|api.key|private.key|credit.card|payment|two.factor|security.code|(?:^|\W)(?:otp|mfa|2fa)(?:\W|$)|密码|验证码|口令|密钥|付款|授权登录/i
  const privatePage = /(?:^|\/)(?:log[-_]?in|sign[-_]?(?:in|up)|oauth2?|authorize|sessions?|password|two[-_]?factor|otp|mfa|verification|tokens?|security|billing|payment|auth|account\/settings)(?:\/|$)/i
  const privateQuery = /(?:^|[?&#])(?:code|state|access_token|id_token|token|secret)=/i
  const challenge = root => Array.from(root.querySelectorAll('input[type="password"],[autocomplete="one-time-code"],iframe[title*="captcha" i]')).some(visible)
  const restricted = url => url.origin !== input.origin || privatePage.test(url.pathname) || privateQuery.test(url.search + url.hash)
  if (restricted(location) || challenge(document)) return denied
  if (!document.body) return {status:'error',message:'Page loading. Read the page again.'}
  if (input.method === 'verify') return {status:'ok'}
  const redact = text => text.replace(/(?:gh[pousr]_|github_pat_|glpat-|sk-)[\w-]+/gi,'[redacted]')
  const clean = text => redact(text || '').replace(/\s+/g,' ').trim().slice(0,160)
  const view = el => el.ownerDocument?.defaultView || globalThis
  const field = el => el instanceof view(el).HTMLInputElement
  const fileInput = el => field(el) && el.type === 'file'
  const submit = el => field(el) && ['submit','button'].includes(el.type)
  const dialogSelector = '[role="dialog"],[aria-modal="true"],dialog[open]'
  const menuSelector = '[role="menu"],.dropdown-menu,[role="menuitem"],.dropdown-item,[role="listbox"],[role="option"],[popover]:popover-open'
  const projectDialog = '#upload-project-modal,.project-list-upload-project-modal-uppy-dashboard'
  // Upload widgets frequently hide their input behind a visible label or drop zone.
  const target = el => {
    if (visible(el)) return el
    if (!fileInput(el)) return null
    const label = Array.from(el.labels || []).find(visible)
    if (label) return label
    const box = el.parentElement
    if (!box || box === document.body) return null
    for (const zone of [box, box.closest?.('[role="button"],label,.uppy-Dashboard'),
                        box.closest?.(dialogSelector),box.closest?.(projectDialog)]) {
      if (zone && visible(zone) && /upload|select|choose|drop|browse|\.zip|上传|选择|拖放|浏览/i.test(zone.innerText))
        return zone
    }
    return null
  }
  // A submit input's displayed caption is its value. Never read editable values.
  const editable = el => (field(el) && ['text','search','url','number'].includes(el.type)) ||
    el instanceof view(el).HTMLTextAreaElement || el.isContentEditable
  const description = el => {
    const title = el.getAttribute('aria-labelledby')?.split(/\s+/).slice(0,4)
      .map(id=>el.getRootNode().getElementById?.(id)).filter(node=>node && visible(node)).map(node=>node.innerText).join(' ')
    return clean(el.getAttribute('aria-label') || title || el.labels?.[0]?.innerText || el.placeholder ||
      (!editable(el) && el.tagName !== 'SELECT' && el.tagName !== 'HTML' && el.innerText) ||
      (submit(el) && el.value) || el.getAttribute('title') || el.name ||
      (fileInput(el) && (target(el)?.innerText || 'Choose file')) ||
      (el.tagName==='CANVAS' && 'Canvas') || (el.tagName==='SELECT' && 'Select') ||
      (el.isContentEditable && 'Editor'))
  }
  const onSite = target => {
    try {
      const url = new URL(target,location.href)
      return !restricted(url) && !url.username && !url.password
    } catch { return false }
  }
  const downloadable = el => !fileInput(el) && !editable(el) && (
    el.hasAttribute?.('download') || /\bdownload\b|export (?:as )?(?:zip|pdf|file)|下载|导出(?:文件|项目|压缩包)/i.test(description(el)) ||
    (el.href && /\/download(?:[/?#]|$)/i.test(el.href)))
  const usable = (el,box=target(el)) => box && !el.disabled && !el.readOnly && !el.matches?.(':disabled,[aria-disabled="true"]') &&
    !el.closest('[inert]') && !box.closest('[inert],[aria-hidden="true"]') &&
    !sensitive.test([description(el), el.name, el.id, el.autocomplete].join(' ')) &&
    (!el.href || onSite(el.href)) && (!el.formAction || onSite(el.formAction)) &&
    (!el.form || (onSite(el.form.action) &&
      !el.form.querySelector('input[type=password]')))
  const href = location.href
  const publicUrl = location.origin + location.pathname
  const changed = {status:'error',message:'Page changed. Read the page again before acting.'}
  const obstructed = {status:'error',message:'The target is covered or outside the visible area. Scroll or dismiss the dialog and read again.'}
  const dispatched = {status:'ok',url:publicUrl,dispatched:true,verified:false,
    message:'Interaction dispatched. Read the page to verify the result. Do not repeat a submission.'}
  const choices = el => Array.from(el.options).filter(opt=>!opt.hidden && !opt.matches(':disabled,optgroup[hidden] option') &&
    !sensitive.test(opt.label) && clean(opt.label))
  const scrollable = el => el.clientHeight && ((el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(view(el).getComputedStyle(el).overflowY)) ||
    (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(view(el).getComputedStyle(el).overflowX)))
  const widget = el => el.matches?.('[role=combobox],[role=option],[role=menuitem],[role=tab],[role=slider],[role=listbox],[aria-haspopup],[aria-expanded]')
  const droppable = el => !fileInput(el) && !editable(el) && !el.href && !el.hasAttribute?.('download') &&
    el.matches?.('[draggable=true],[data-dropzone],[aria-dropeffect],[role=listitem],[role=treeitem],[role=gridcell],[role=list],[role=group],[role=option]')
  const modalFor = root => Array.from(root.querySelectorAll(dialogSelector)).filter(visible).at(-1)
  const frames = []
  const contexts = []
  function visit(root, chain) {
    const modal = modalFor(root)
    const scope = modal || root
    contexts.push({root,scope,chain})
    if (input.projectStep || !scope.querySelector) return
    // Only enter open shadow trees and documents readable by the containing
    // origin. Never execute in a site's own JS world, even for a child frame.
    for (const host of scope.querySelectorAll('*')) {
      if (host.shadowRoot && visible(host) && !challenge(host.shadowRoot))
        visit(host.shadowRoot,chain.concat({host,doc:host.shadowRoot}))
      if (host.tagName!=='IFRAME' || !visible(host) || host.closest('[inert],[aria-hidden=true]') ||
          sensitive.test([host.title,host.name,host.id].join(' '))) continue
      const doc = host.contentDocument
      if (doc?.body && !restricted(doc.location) && !challenge(doc)) {
        visit(doc,chain.concat({host,doc,url:doc.location.href}))
      } else if (!doc && !acting && frames.length < 12) {
        // Cross-site accounts are isolated. Offer the public address only
        // when it can be opened as a separate, independently approved page.
        try {
          const url = new URL(host.src)
          if (url.protocol==='https:' && url.origin!==input.origin && !url.username && !url.password &&
              !privatePage.test(url.pathname) && !sensitive.test(url.pathname) && !privateQuery.test(url.search+url.hash))
            frames.push({origin:url.origin,label:clean(host.title),
              ...(!url.search && !url.hash ? {url:url.origin+url.pathname} : {})})
        } catch { /* inline, sandboxed or incomplete frame */ }
      }
    }
  }
  // A mutation rechecks just the chosen document chain, not every frame on
  // the site. Reject newly opened dialogs, removed frames and navigations.
  const stillActive = entry => {
    let root = document
    for (const {host,doc,url} of entry.chain) {
      const modal = modalFor(root)
      if (!host.isConnected || !visible(host) || (modal && !modal.contains(host)) ||
          (url ? host.contentDocument!==doc || doc.location.href!==url || restricted(doc.location) :
            host.shadowRoot!==doc) || challenge(doc)) return false
      root = doc
    }
    const modal = modalFor(root)
    return (!entry.el.getRootNode || entry.el.getRootNode() === root) &&
      (!modal?.contains || modal.contains(entry.el))
  }
  const current = (entry,label) => entry && entry.href===href && entry.el.isConnected && stillActive(entry) &&
    entry.el.href===entry.link && entry.action===entry.el.form?.action && entry.formAction===entry.el.formAction &&
    label===entry.label && description(entry.el)===entry.description && usable(entry.el) &&
    entry.type===entry.el.type && entry.role===entry.el.getAttribute('role')
  function point(el,x=0.5,y=0.5) {
    const rect = el.getBoundingClientRect()
    const clientX = rect.left + .5 + (rect.width-1)*x
    const clientY = rect.top + .5 + (rect.height-1)*y
    const hit = el.getRootNode().elementFromPoint(clientX,clientY)
    if (!hit || !el.contains(hit)) return null
    // A visible frame may itself have been covered by another element in
    // its parent document. Check the same point all the way to the top.
    let doc = el.ownerDocument, px = clientX, py = clientY
    while (doc!==document) {
      const frame = doc.defaultView.frameElement
      if (!frame) return null
      const rect = frame.getBoundingClientRect()
      px = rect.left + (frame.clientLeft+px)*rect.width/frame.offsetWidth
      py = rect.top + (frame.clientTop+py)*rect.height/frame.offsetHeight
      if (frame.getRootNode().elementFromPoint(px,py)!==frame) return null
      doc = frame.ownerDocument
    }
    return {clientX,clientY}
  }
  function pointer(el,type,at,buttons=0) {
    const props = {...at,buttons,pointerId:1,pointerType:'mouse',isPrimary:true,view:view(el),
      bubbles:type!=='enter',composed:true,cancelable:true}
    const fire = (C,name)=>el.dispatchEvent(new C(name,props))
    if (type==='click') fire(view(el).MouseEvent,'click')
    else if (fire(view(el).PointerEvent,'pointer'+type)) fire(view(el).MouseEvent,'mouse'+type)
  }
  function move(el,from,to) {
    for (let i=1;i<=8;i++) pointer(el,'move',{
      clientX:from.clientX + (to.clientX-from.clientX)*i/8,
      clientY:from.clientY + (to.clientY-from.clientY)*i/8
    },1)
  }
  const dashboard = 'https://www.overleaf.com/project'
  const projectFile = el => fileInput(el) && !el.webkitdirectory && el.closest(projectDialog) &&
    el.accept?.split(',').some(v=>['.zip','application/zip','application/x-zip-compressed'].includes(v.trim().toLowerCase()))
  if (input.projectStep && publicUrl.replace(/\/$/,'') !== dashboard)
    return {status:'error',message:'Expected the Overleaf project list. No file selected.'}
  if (acting) {
    if (input.page && input.page!==publicUrl) return changed
    if (input.method==='scroll' && !input.control) {
      if (input.page !== publicUrl || modalFor(document)) return changed
      const before = [scrollX,scrollY]
      scrollBy({left:input.deltaX,top:input.deltaY,behavior:'instant'})
      return {...dispatched,scroll:[scrollX,scrollY],moved:before[0]!==scrollX || before[1]!==scrollY}
    }
    if (!current(item,input.label) || !(item.kind===input.method || item.also.includes(input.method))) return changed
    const el = item.el
    if (input.method === 'upload') {
      if (!fileInput(el) || item.accept !== el.accept || input.page !== publicUrl ||
          (input.projectStep && !projectFile(el)))
        return {status:'error',message:'Upload target changed. Read the page again.'}
      const files = input.files || [input.file]
      if (item.multiple !== !!el.multiple || item.directory !== !!el.webkitdirectory ||
          (files.length > 1 && !el.multiple && !el.webkitdirectory) || !!el.webkitdirectory !== !!input.folderEvent)
        return {status:'error',message:'Choose a matching single, multiple or folder input. Nothing was submitted.'}
      const accept = (el.accept || '').toLowerCase().split(',').map(v=>v.trim()).filter(Boolean)
      const transfer = new DataTransfer()
      for (const [i,{name,type,bytes}] of files.entries()) {
        if (accept.length && !accept.some(v=>v === '*/*' || v === type ||
            (v.startsWith('.') && name.toLowerCase().endsWith(v)) ||
            (v.endsWith('/*') && type.startsWith(v.slice(0,-1)))))
          return {status:'error',message:'This control does not accept that file type.'}
        const file = new File(item.parts?.[i] || [],name,{type})
        if (file.size !== bytes) return {status:'error',message:'Incomplete file. Nothing was submitted.'}
        transfer.items.add(file)
      }
      el.files = transfer.files
      if (input.folderEvent && el.dispatchEvent(new CustomEvent(input.folderEvent,{
        bubbles:true,cancelable:true,detail:JSON.stringify(files.map(f=>f.relative))
      }))) {
        el.value = ''
        return {status:'error',message:'The browser could not attach directory paths. Check the upload widget.'}
      }
      el.dispatchEvent(new Event('input',{bubbles:true}))
      el.dispatchEvent(new Event('change',{bubbles:true}))
      return {status:'ok',url:publicUrl,selected:files.length,message:'Files selected. Read the page to verify upload completion. Do not submit twice.'}
    } else if (input.method === 'download') {
      if (input.page !== publicUrl || !downloadable(el))
        return {status:'error',message:'Download target changed. Read the page again.'}
      // A blob belongs to its creating renderer. Let that renderer start it.
      if (el.href && !el.href.startsWith('blob:')) return {status:'ok', direct:el.href}
      el.click()
      return {status:'ok'}
    } else if (input.method === 'append') {
      // Keep existing markup, editor event handlers and the browser undo stack.
      // No HTML injection, synthetic paste or clipboard access.
      if (!el.isContentEditable || el.parentElement?.isContentEditable || !input.text) return changed
      const doc = el.ownerDocument
      el.focus({preventScroll:true})
      if (!current(item,input.label) || el.getRootNode().activeElement!==el) return changed
      const selection = doc.getSelection()
      selection.collapse(el,el.childNodes.length)
      if (selection.anchorNode!==el || !selection.isCollapsed || !current(item,input.label)) return changed
      if (!doc.execCommand('insertText',false,input.text))
        return {status:'error',message:'The editor did not confirm insertion. Inspect it before trying again.'}
    } else if (input.method === 'fill') {
      if (!editable(el)) return {status:'error',message:'This is not an editable text field.'}
      if (el.isContentEditable) {
        if (el.querySelector(':scope *:not(br)'))
          return {status:'error',message:'This rich editor contains formatting. Edit it manually to preserve the existing document.'}
        const props = {data:input.text,inputType:'insertReplacementText',bubbles:true,composed:true}
        if (!el.dispatchEvent(new (view(el).InputEvent)('beforeinput',{...props,cancelable:true}))) return dispatched
        if (!current(item,input.label) || !el.isContentEditable) return changed
        el.textContent=input.text
        el.dispatchEvent(new (view(el).InputEvent)('input',props))
      } else {
        const type = field(el) ? view(el).HTMLInputElement : view(el).HTMLTextAreaElement
        Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(el, input.text)
        el.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
        el.dispatchEvent(new Event('change',{bubbles:true}))
      }
    } else if (input.method==='select') {
      const matching = choices(el).filter(opt=>clean(opt.label)===input.option)
      const opt = matching[0]
      if (matching.length!==1 || item.options.get(opt)!==opt.value)
        return {status:'error',message:'Option unavailable, ambiguous or changed. Read the menu again.'}
      if (!opt.selected) {
        opt.selected = true
        el.dispatchEvent(new Event('input',{bubbles:true,composed:true}))
        el.dispatchEvent(new Event('change',{bubbles:true}))
      }
      return {...dispatched,selectionApplied:opt.selected && el.isConnected}
    } else if (input.method==='scroll') {
      const before = [el.scrollLeft,el.scrollTop]
      el.scrollBy({left:input.deltaX,top:input.deltaY,behavior:'instant'})
      return {...dispatched,scroll:[el.scrollLeft,el.scrollTop],moved:before[0]!==el.scrollLeft || before[1]!==el.scrollTop}
    } else if (input.method==='press') {
      const key = input.key
      if (!['ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Enter','Escape','Home','End','Space'].includes(key))
        return {status:'error',message:'Use a navigation key on the observed widget.'}
      el.focus({preventScroll:true})
      if (!current(item,input.label)) return changed
      const props = {key:key==='Space'?' ':key,code:key,bubbles:true,composed:true,cancelable:true}
      for (const type of ['keydown','keyup']) el.dispatchEvent(new (view(el).KeyboardEvent)(type,props))
    } else if (input.method==='hover') {
      el.scrollIntoView({behavior:'instant',block:'nearest',inline:'nearest'})
      const at = point(el)
      if (!at || !current(item,input.label)) return obstructed
      // Ask Electron to move the renderer's pointer for CSS :hover on the
      // top page. Embedded controls use local coordinates instead.
      if (!item.chain.length) return {...dispatched,hoverPoint:at}
      for (const type of ['over','enter','move']) pointer(el,type,at)
    } else if (input.method==='canvas') {
      const drag = input.toX!==undefined || input.toY!==undefined
      const coords = drag ? [input.x,input.y,input.toX,input.toY] : [input.x,input.y]
      const rect = el.getBoundingClientRect()
      if (el.tagName!=='CANVAS' || rect.width!==item.width || rect.height!==item.height ||
          !coords.every(v=>Number.isFinite(v) && v>=0 && v<=1)) return changed
      el.scrollIntoView({behavior:'instant',block:'nearest',inline:'nearest'})
      const start = point(el,input.x,input.y), end = drag ? point(el,input.toX,input.toY) : start
      if (!start || !end || !current(item,input.label)) return obstructed
      pointer(el,'move',start)
      pointer(el,'down',start,1)
      if (drag) move(el,start,end)
      pointer(el,'up',end)
      if (!drag) pointer(el,'click',end)
    } else if (input.method==='drag') {
      if (!current(destination,input.targetLabel) || !destination.drop || destination.el===el ||
          destination.el.ownerDocument!==el.ownerDocument || !el.draggable || !droppable(destination.el)) return changed
      const dest = destination.el, start = point(el), end = point(dest)
      if (!start || !end) return obstructed
      const dataTransfer = new DataTransfer()
      const fire = (node,type,at)=>node.dispatchEvent(new DragEvent(type,{
        ...at,bubbles:true,composed:true,cancelable:true,dataTransfer
      }))
      if (!fire(el,'dragstart',start)) return {status:'error',message:'The page declined this drag.'}
      try {
        fire(dest,'dragenter',end)
        if (fire(dest,'dragover',end)) return {status:'error',message:'The target did not accept this drag. No drop issued.'}
        if (!current(destination,input.targetLabel) || !current(item,input.label)) return changed
        fire(dest,'drop',end)
      } finally { fire(el,'dragend',end) }
    } else {
      if (input.method!=='click' || editable(el) || fileInput(el) || downloadable(el)) return changed
      if (el.getBoundingClientRect) {
        el.scrollIntoView({behavior:'instant',block:'nearest',inline:'nearest'})
        if (!point(el) || !current(item,input.label)) return obstructed
      }
      el.click()
    }
    return dispatched
  }
  const controls = []
  const lookup = new Map()
  visit(document,[])
  const modal = contexts[0].scope!==document ? contexts[0].scope : null
  // Restrict this path to the dashboard's new-project dropdown and ZIP dialog.
  // Never press a generic confirmation, submit, replace or delete button.
  if (input.projectStep) {
    const active = input.projectStep === 'verify' ? [] : Array.from((modal || document).querySelectorAll(
      'a[href],button,[role=button],[role=menuitem],.dropdown-item,textarea,input'))
    const zip = Array.from(document.querySelectorAll(projectDialog)).find(visible)
    if (modal && (!zip || !(modal.contains(zip) || zip.contains(modal)))) {
      if (input.projectStep === 'choose' && !zip) return {status:'waiting'}
      return {status:'error',message:'Another dialog is open. No file selected.'}
    }
    if (zip) {
      const issue = Array.from(zip.querySelectorAll('[role="alert"],.uppy-Informer p,.alert-danger')).find(
        el=>visible(el) && /error|failed|cannot|not allowed|too large|错误|失败|过大/i.test(el.innerText))
      if (issue) return {status:'error',message:clean(issue.innerText)}
    }
    if (input.projectStep === 'verify') return {status:'ok'}
    const only = active.filter(el=>{
      if (zip) return zip.contains(el) && projectFile(el) && usable(el)
      if (input.projectStep === 'choose') return false
      if (!el.matches('button,[role="button"],[role="menuitem"],.dropdown-item') || !usable(el)) return false
      if (input.projectStep === 'start') return el.matches('.new-project-button') ||
        (/^(new project|新建项目|新建專案)$/i.test(description(el)) && el.hasAttribute('aria-haspopup'))
      return el.closest(menuSelector + ',.new-project-dropdown') &&
        /^(existing project\s*\(\.zip\)|upload project|(?:上传项目|上傳專案|现有项目|现有工程|既有專案)(?:\s*[(（]\.zip[)）])?)$/i.test(description(el))
    })
    if (only.length > 1) return {status:'error',message:'Ambiguous project controls. No file selected.'}
    if (!only.length) return {status:'waiting'}
    contexts[0].only = only[0]
  }
  // Prefer newly opened controls and the current viewport. A filter can
  // locate an off-screen item even when the page has thousands of rows.
  const selector = [
    'a[href],button,textarea,input,select,summary,canvas,.dropdown-item,[aria-haspopup],[draggable=true]',
    '[contenteditable="true"],[contenteditable=""],[contenteditable="plaintext-only"]',
    '[role=button],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=tab],[role=switch]',
    '[role=checkbox],[role=radio],[role=combobox],[role=listbox],[role=option],[role=treeitem],[role=slider]',
    '[role=gridcell],[role=listitem],[role=list],[role=group],[data-dropzone],[aria-dropeffect]',
    '[role=region],[role=grid],[role=tree],[tabindex],[aria-label],[data-scrollable]'
  ].join(',')
  const filter = input.filter?.toLowerCase()
  const groups = [[],[],[],[],[]]
  for (const context of contexts) {
    const {scope,only,root} = context
    const nodes = only ? [only] : Array.from(scope.querySelectorAll(selector))
    if (!only && scope!==root && scope.getBoundingClientRect && scrollable(scope)) nodes.unshift(scope)
    if (root!==document && root.scrollingElement && scope===root && root.scrollingElement.scrollHeight>view(root.body).innerHeight)
      nodes.unshift(root.scrollingElement)
    for (const el of nodes) {
      if (field(el) && !editable(el) && !fileInput(el) && !submit(el) && !['checkbox','radio'].includes(el.type)) continue
      const rect = el.getBoundingClientRect?.()
      const seen = !rect || (rect.bottom>0 && rect.top<view(el).innerHeight && rect.right>0 && rect.left<view(el).innerWidth)
      const priority = fileInput(el) ? 0 : el.closest(menuSelector) ? 1 : el.matches?.('.new-project-button') ? 2 : seen ? 3 : 4
      groups[priority].push({el,context,rect})
    }
  }
  let truncated = false, optionBudget=250
  for (const {el,context,rect} of groups.flat()) {
    const {root,chain} = context
    const toggle = field(el) && ['checkbox','radio'].includes(el.type)
    const frameScroll = el===root.scrollingElement
    const scroll = frameScroll || !!scrollable(el)
    const select = el.tagName==='SELECT', canvas = el.tagName==='CANVAS'
    const drop = !!droppable(el)
    const click = !el.matches || submit(el) || toggle || el.matches('a[href],button,summary,.dropdown-item,[role=button],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=switch],[role=checkbox],[role=radio],[role=treeitem],[role=gridcell]') || widget(el)
    const rich = el.isContentEditable && el.querySelector(':scope *:not(br)')
    const kind = fileInput(el) ? 'upload' : rich ? 'append' : editable(el) ? 'fill' : select ? 'select' : canvas ? 'canvas' :
      click && downloadable(el) ? 'download' : el.draggable && !el.href ? 'drag' : click ? 'click' : scroll ? 'scroll' : drop ? 'drop' : null
    if (!kind || (el.webkitdirectory && chain.length)) continue
    const name = description(el)
    const prefix = chain.map(({host})=>clean(host.title || host.getAttribute('aria-label'))).filter(Boolean).join(' › ')
    const label = clean((prefix ? prefix.slice(0,50)+' › ' : '') + (name || (scroll ? 'Scroll area' : '')))
    if (!label || (!name && !scroll) || (filter && !label.toLowerCase().includes(filter)) || !usable(el)) continue
    if (controls.length >= 100) { truncated = true; break }
    const control = Array.from(crypto.getRandomValues(new Uint8Array(8)), v=>v.toString(16).padStart(2,'0')).join('')
    const also = []
    const record = {el,label,description:name,href,kind,also,drop,chain,role:el.getAttribute('role'),type:el.type,
      multiple:!!el.multiple,directory:!!el.webkitdirectory,accept:el.accept,link:el.href,action:el.form?.action,formAction:el.formAction}
    const info = {control,label,action:kind}
    if (kind==='upload') Object.assign(info,{multiple:!!el.multiple,directory:!!el.webkitdirectory},el.accept ? {accept:clean(el.accept)} : {})
    if (kind==='select') {
      const term = input.optionFilter?.toLowerCase()
      const options = choices(el).filter(opt=>!term || clean(opt.label).toLowerCase().includes(term))
      const shown = options.slice(0,optionBudget)
      record.options = new Map(shown.map(opt=>[opt,opt.value]))
      info.options = shown.map(opt=>clean(opt.label))
      if (options.length>shown.length) info.moreOptions = 'Use read with filter and optionFilter to find a specific choice.'
      optionBudget -= shown.length
      info.selected = shown.filter(opt=>opt.selected).map(opt=>clean(opt.label))
    }
    if (canvas) {
      record.width=rect.width
      record.height=rect.height
      info.size=[Math.round(rect.width),Math.round(rect.height)]
    }
    if (toggle) info.checked=el.checked
    for (const flag of ['expanded','selected','checked','pressed']) {
      const value = el.getAttribute('aria-'+flag)
      if (value==='true' || value==='false') info[flag]=value==='true'
    }
    if (!['download','upload'].includes(kind)) {
      if (drop && kind!=='drop') info.drop=true
      if (kind==='fill' && el.isContentEditable) also.push('append')
      if (click && kind==='drag') also.push('click')
      if (scroll && kind!=='scroll') also.push('scroll')
      if (widget(el)) also.push('press')
      if (kind==='click' && rect) also.push('hover')
    }
    if (also.length) info.also=also
    lookup.set(control,record)
    controls.push(info)
  }
  globalThis.atlasControls = lookup
  if (input.projectStep) return controls.length ? {status:'ok',control:controls[0]} : {status:'waiting'}
  const parts = contexts.map(({scope})=>{
    const box = scope.body || scope
    if (!box.querySelector?.('textarea,[contenteditable]') && box.innerText!==undefined) return box.innerText
    const lines = []
    // Don't read editable values (including rich text), even when a site
    // represents them as ordinary text nodes in a shadow tree.
    const tree = document.createTreeWalker(box,NodeFilter.SHOW_TEXT)
    for (let node=tree.nextNode();node;node=tree.nextNode()) {
      const el=node.parentElement
      if (el && !el.isContentEditable && !el.closest('textarea,style,script,noscript,[hidden],[aria-hidden=true]') &&
          node.data.trim() && visible(el)) lines.push(node.data.trim())
    }
    return lines.join('\n')
  })
  const text = redact(parts.join('\n').slice(0,24000).split('\n').filter(line=>!sensitive.test(line)).join('\n'))
  const result = {status:'ok',url:publicUrl,title:clean(document.title),text,controls}
  if (frames.length) {
    result.externalFrames = frames
    result.frameHelp = 'External pages require their own account and permission. Open the listed URL separately, or ask the user to handle the embedded widget.'
  }
  if (truncated) result.moreControls = 'Use read with a label filter or scroll, then read again.'
  if (input.waitFor) {
    const term = input.waitFor.toLowerCase()
    result.matched = text.toLowerCase().includes(term) || controls.some(c=>c.label.toLowerCase().includes(term))
  }
  return result
}

module.exports = {interact}
