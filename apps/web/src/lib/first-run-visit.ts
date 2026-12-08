const key = "rakazo.hasSignedIn";

export function hasSignedIn() {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function rememberSignedIn() {
  try {
    localStorage.setItem(key, "1");
  } catch {
    // Storage can be unavailable in a restricted browser.
  }
}
