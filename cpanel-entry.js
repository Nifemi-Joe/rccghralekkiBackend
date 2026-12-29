// cpanel-entry.js — startup file for cPanel "Setup Node.js App" (Passenger / LiteSpeed).
// The path aliases (@config, @services, …) are registered relative to this folder first:
// on cPanel node_modules is a symlink into ~/nodevenv, which confuses module-alias/register.
// The web server takes over app.listen() itself, so PORT doesn't matter on cPanel.
require('./dist/registerAliases.js');
require('./dist/index.js');
