const { resolve } = require('node:path');

/**
 * Ark Code Electron entry shim.
 *
 * The plugins directory is the plugins folder of the release directory that contains this shim
 * at lib/backend/start.js, so a version snapshot loads the plugins link that belongs to the
 * snapshot. The path resolves from the shim location and does not depend on the process working
 * directory, which is the filesystem root when macOS launches the installed app from the Dock
 * or Finder. The shim carries no workspace or version constants.
 */
process.env.THEIA_DEFAULT_PLUGINS = `local-dir:${resolve(__dirname, '../../plugins')}`;

require('./electron-main.js');
