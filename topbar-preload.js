'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('familyOsTopbar', {
  goHome: () => ipcRenderer.invoke('topbar:go-home'),
  goBack: () => ipcRenderer.invoke('topbar:go-back'),
  reload: () => ipcRenderer.invoke('topbar:reload'),
  hardReload: () => ipcRenderer.invoke('topbar:hard-reload'),
  onStateChange: (callback) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event, state) => {
      callback(state);
    };
    ipcRenderer.on('topbar:state', listener);
    return () => {
      ipcRenderer.removeListener('topbar:state', listener);
    };
  },
});
