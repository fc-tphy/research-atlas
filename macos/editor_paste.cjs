'use strict'
// No window API and no access to clipboard contents. A web script cannot
// synthesize a trusted menu click. The editor regains focus in the React handler.
const {ipcRenderer}=require('electron')
// The renderer resolves system appearance, theme packs and previews in one place.
// Sync the Dock on changes, including an appearance applied before DOMContentLoaded.
window.addEventListener('DOMContentLoaded',()=>{
  const link=document.getElementById('atlas-app-icon')
  if (!link) return
  async function syncIcon() {
    const variant=link.dataset.variant
    if (variant!=='day' && variant!=='night') return
    try {
      const applied=await ipcRenderer.invoke('atlas-app-icon',variant)
      if (applied && link.dataset.variant===variant) link.dataset.dockVariant=variant
    } catch (error) { console.warn('Could not update Dock icon',error) }
  }
  new MutationObserver(syncIcon).observe(link,{attributeFilter:['data-variant']})
  syncIcon()
},{once:true})
// Route the native menu through the same visible, enabled control as the toolbar.
ipcRenderer.on('atlas-toggle-focus',()=>{
  if (document.querySelector('[role="dialog"]:not([hidden]), .modal')) return
  for (const button of document.querySelectorAll('button.workspace-focus:enabled')) {
    if (button.getClientRects().length) { button.click(); break }
  }
})
window.addEventListener('click',event=>{
  if (!event.isTrusted) return
  const url=event.target.closest?.('.resource-menu > button[data-atlas-web-url]:enabled')?.dataset.atlasWebUrl
  if (url) return ipcRenderer.send('atlas-open-web',url)
  if (!event.target.closest?.('.resource-menu.editor-menu > button[data-editor-paste]:enabled')) return
  setTimeout(()=>{
    if (document.hasFocus() && document.activeElement?.matches('.cm-content[contenteditable="true"]')) {
      ipcRenderer.send('atlas-paste')
    }
  },0)
},true)
