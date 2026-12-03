const path = require("node:path");
const { build } = require("../package.json");

if (!process.env.COGINEBOT_OFFLINE_RESOURCES) {
  throw new Error(
    "Set COGINEBOT_OFFLINE_RESOURCES to the directory made by prepare-macos-full.py.",
  );
}

module.exports = {
  ...build,
  appId: "ai.cogine.coginebot.desktop.full",
  productName: "CogineBot Full",
  extraMetadata: {
    ...build.extraMetadata,
    name: "coginebot-desktop-full",
    productName: "CogineBot Full",
    coginebotEdition: "full",
  },
  extraResources: [
    ...build.extraResources,
    {
      from: path.resolve(process.env.COGINEBOT_OFFLINE_RESOURCES),
      to: "offline",
    },
  ],
  // The local prototype is built without accessing a signing identity or a release feed.
  mac: {
    ...build.mac,
    icon: "assets/icon.png",
    target: ["dmg"],
    notarize: false,
    identity: "-",
    hardenedRuntime: false,
    // Keep the Lima executable's Virtualization.framework entitlement.
    signIgnore: ["/Contents/Resources/offline/"],
  },
  publish: null,
};
