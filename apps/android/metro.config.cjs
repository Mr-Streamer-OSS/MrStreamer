const { getDefaultConfig } = require("expo/metro-config");
const withSharedPackages = require("../../packages/mobile/metro-config.cjs");

module.exports = withSharedPackages(getDefaultConfig(__dirname), __dirname);
