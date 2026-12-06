/**
 * Ark Code Electron entry shim.
 *
 * The application directory's plugins folder is the default plugin location, so a version
 * snapshot loads the plugins link that belongs to the snapshot. The shim carries no workspace
 * or version constants; the application directory comes from the Electron app path.
 */
process.env.THEIA_DEFAULT_PLUGINS = 'local-dir:plugins';

require('./electron-main.js');
