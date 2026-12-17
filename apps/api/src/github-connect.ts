import { GITHUB_APP_SETUP_PATH } from "@rakazo/contracts";

export function githubConnectPage(destination: string, state: string, nonce: string, zh: boolean) {
  const title = zh ? "连接 GitHub" : "Connect GitHub";
  return `<!doctype html><html lang="${zh ? "zh" : "en"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
        <style nonce="${nonce}">
          :root{color-scheme:light dark;font:15px/1.5 system-ui;--line:color-mix(in srgb,CanvasText 14%,transparent)}
          body{margin:0;padding:1rem;background:color-mix(in srgb,CanvasText 3%,Canvas)}
          main{max-width:24rem;margin:12vh auto;padding:clamp(1rem,5vw,2rem);border:1px solid var(--line);border-radius:1.25rem;background:Canvas}
          h1{font-size:1.55rem;letter-spacing:-.03em;margin:0 0 1.5rem}
          aside{margin-top:1.4rem;padding-top:1.25rem;border-top:1px solid var(--line)}
          p{margin:.75rem 0 0;font-size:.9rem;color:color-mix(in srgb,CanvasText 75%,Canvas)}
          form{margin-top:1rem}
          input,button,a{display:block;width:100%;box-sizing:border-box;font:inherit;border:1px solid var(--line);border-radius:.7rem;padding:.7rem;margin-top:.5rem}
          a,button{text-align:center;font-weight:550;text-decoration:none;cursor:pointer;color:CanvasText;background:Canvas}
          button{background:CanvasText;color:Canvas;margin-top:1rem}
          :focus-visible{outline:2px solid Highlight;outline-offset:2px}
        </style>
        <main><h1>${title}</h1>
        <form action="${GITHUB_APP_SETUP_PATH}" method="get"><input type="hidden" name="state" value="${state}">
        <label>${zh ? "GitHub 用户名或组织名" : "GitHub user or organization"}<input name="account" required autocomplete="off" maxlength="100" pattern="[a-zA-Z0-9][a-zA-Z0-9\\-]*"></label>
        <button>${zh ? "继续授权" : "Continue authorization"}</button></form>
        <aside>
        <a href="${destination}" target="_blank" rel="noopener noreferrer">${zh ? "安装 GitHub App 或管理仓库" : "Install GitHub App or manage repositories"} ↗</a>
        <p>${zh ? "如果 GitHub 保存后没有自动跳转，请回到此页，填写安装应用的用户名或组织名，继续授权。" : "If GitHub stays on the settings page after saving, return here and enter the user or organization that installed the app to continue."}</p>
        </aside></main></html>`;
}
