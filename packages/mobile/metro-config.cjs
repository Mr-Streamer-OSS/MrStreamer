// Metro bundles the shared packages from source. They are not installed in the mobile apps, so
// their own imports (arktype, effect) are resolved as if the app had made them: one copy of each,
// the version the app's lockfile holds, on the workbench and on the Mac alike.
const path = require("node:path");

function withSharedPackages(config, appDir) {
  const packages = path.resolve(appDir, "../../packages");
  const fromApp = path.join(appDir, "index.ts");

  config.watchFolders = [...config.watchFolders, packages];

  config.resolver.resolveRequest = (context, moduleName, platform) => {
    const bare = !moduleName.startsWith(".") && !path.isAbsolute(moduleName);
    const shared = context.originModulePath.startsWith(packages + path.sep);

    return context.resolveRequest(
      bare && shared ? { ...context, originModulePath: fromApp } : context,
      moduleName,
      platform,
    );
  };

  return config;
}

module.exports = withSharedPackages;
