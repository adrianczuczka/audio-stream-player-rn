const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const config = getDefaultConfig(__dirname);

// Allow Metro to watch the parent package directory alongside example/.
config.watchFolders = [path.resolve(__dirname, '..')];

module.exports = config;
