'use strict';

const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('familyOS', {
  isDesktop: true,
  version: '0.2.0',
});
