// Keep Expo Router's singleton imperative router bound across Activity recreation
// (such as Android system text-size changes). Expo's ReactActivityDelegateWrapper
// defers delegate.onDestroy() onto a posted Main coroutine, while the recreated
// MainActivity starts its new React surface synchronously in onCreate(). Unloading
// the dying Activity's surface synchronously before super.onDestroy() queues
// stopSurface ahead of the new Activity's startSurface on ReactHost's single-thread
// executor, while leaving Android's standard fontScale Activity recreation intact so
// mounted text both grows and shrinks reliably.
const UNLOAD_CALL = "reactDelegate?.unloadApp()";
const SUPER_ON_DESTROY = "super.onDestroy()";

function findMatchingBrace(source, openBraceIndex) {
  let depth = 0;

  for (let i = openBraceIndex; i < source.length; i++) {
    const ch = source[i];

    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;

      if (depth === 0) return i;
    }
  }

  return -1;
}

function applyRouterConfigurationMainActivity(contents) {
  if (contents.includes(UNLOAD_CALL)) {
    return contents;
  }

  const onDestroyHeader = /override\s+(?:protected\s+)?fun\s+onDestroy\(\s*\)\s*\{/.exec(contents);

  if (onDestroyHeader) {
    const openBraceIndex = onDestroyHeader.index + onDestroyHeader[0].length - 1;
    const closeBraceIndex = findMatchingBrace(contents, openBraceIndex);

    if (closeBraceIndex === -1) {
      throw new Error("Could not find closing brace for MainActivity.onDestroy()");
    }

    const body = contents.slice(openBraceIndex + 1, closeBraceIndex);
    const superIndex = body.indexOf(SUPER_ON_DESTROY);

    if (superIndex === -1) {
      throw new Error(
        "MainActivity.onDestroy() must call super.onDestroy() so router-configuration can unload the surface before it.",
      );
    }

    const insertAt = openBraceIndex + 1 + superIndex;
    let updatedBody;

    if (!body.includes("\n")) {
      updatedBody = `${contents.slice(0, insertAt)}${UNLOAD_CALL}; ${contents.slice(insertAt)}`;
    } else {
      const lineStart = contents.lastIndexOf("\n", insertAt - 1) + 1;
      const indent = /^[\t ]*/.exec(contents.slice(lineStart, insertAt))?.[0] ?? "    ";
      updatedBody = `${contents.slice(0, insertAt)}${UNLOAD_CALL}\n${indent}${contents.slice(insertAt)}`;
    }

    return updatedBody;
  }

  const classClose = contents.lastIndexOf("}");

  if (classClose === -1) {
    throw new Error("Could not find closing brace for MainActivity");
  }

  const hook = `\n  override fun onDestroy() {\n    ${UNLOAD_CALL}\n    ${SUPER_ON_DESTROY}\n  }\n`;

  return `${contents.slice(0, classClose)}${hook}${contents.slice(classClose)}`;
}

module.exports = (config) => {
  // Load lazily so Vitest in the root workspace can test `applyRouterConfigurationMainActivity`
  // without installing `apps/android/node_modules`.
  const { withMainActivity } = require("expo/config-plugins");

  return withMainActivity(config, (mod) => {
    mod.modResults.contents = applyRouterConfigurationMainActivity(mod.modResults.contents);

    return mod;
  });
};

module.exports.applyRouterConfigurationMainActivity = applyRouterConfigurationMainActivity;
