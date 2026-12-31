// Both the isolated preload and the actual renderer must expose only these keys.
export const desktopBridgeKeys = {
  root: ["localSettings", "oauth", "platform", "pointAndAsk", "update", "window"],
  window: ["close", "minimize", "state", "toggleMaximize"],
  update: ["check", "download", "install", "state"],
  pointAndAsk: ["onRequest", "pick"],
};
