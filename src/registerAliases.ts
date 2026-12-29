// src/registerAliases.ts
// Registers the @config, @services, … path aliases relative to THIS project's folder.
//
// Why not `import 'module-alias/register'`: that looks for package.json next to the
// node_modules folder it was loaded from. On cPanel/CloudLinux, node_modules is a
// symlink into ~/nodevenv/<app>/<version>/lib, so it picked up the package.json there
// and every alias pointed into ~/nodevenv/... ("Cannot find module …/lib/dist/utils/…").
//
// Compiled, this file lives in <project>/dist, so the project root is one level up.
// Under ts-node (npm run dev) it lives in <project>/src and tsconfig-paths does the job.
import path from 'path';

if (path.basename(__dirname) === 'dist') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const moduleAlias = require('module-alias');
    moduleAlias({ base: path.resolve(__dirname, '..') });
}

export {};
