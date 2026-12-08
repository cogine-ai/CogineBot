/** Supply the shared colors before the browser runs any JavaScript. */
export function applyIndexHtmlTheme(html: string, lightBackground: string, darkBackground: string) {
  return html
    .replaceAll("__RAKAZO_LIGHT_BACKGROUND__", lightBackground.toLowerCase())
    .replaceAll("__RAKAZO_DARK_BACKGROUND__", darkBackground.toLowerCase());
}
