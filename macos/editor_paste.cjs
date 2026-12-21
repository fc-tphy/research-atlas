'use strict'
// No window API and no access to clipboard contents. A web script cannot
// synthesize a trusted menu click. The editor regains focus in the React handler.
const {ipcRenderer}=require('electron')
// Route the native menu through the same visible, enabled control as the toolbar.
ipcRenderer.on('atlas-toggle-focus',()=>{
  if (document.querySelector('[role="dialog"]:not([hidden]), .modal')) return
  for (const button of document.querySelectorAll('button.workspace-focus:enabled')) {
    if (button.getClientRects().length) { button.click(); break }
  }
})
window.addEventListener('click',event=>{
  if (!event.isTrusted || !event.target.closest?.('.resource-menu.editor-menu > button[data-editor-paste]:enabled')) return
  setTimeout(()=>{
    if (document.hasFocus() && document.activeElement?.matches('.cm-content[contenteditable="true"]')) {
      ipcRenderer.send('atlas-paste')
    }
  },0)
},true)
