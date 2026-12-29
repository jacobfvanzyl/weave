const home = location.pathname === "/";
document.querySelector("h1").textContent = home ? "Water samples" : "Sample details";
document.querySelector("#sample").hidden = !home;
function render() {
  const account = localStorage.getItem("account") ?? "empty";
  document.querySelector("#identity").textContent = "Storage " + account + " · Cookie " + (document.cookie || "empty");
}
for (const button of document.querySelectorAll("section button")) {
  button.onclick = () => {
    localStorage.setItem("account", button.textContent);
    document.cookie = "account=" + button.textContent + "; Path=/; SameSite=Strict; Max-Age=86400";
    render();
  };
}
render();
window.addEventListener("storage", render);
window.addEventListener("pageshow", render);
document.querySelector("#probe").onclick = async () => {
  const status = document.querySelector("#result");
  if (!window.__TAURI_INTERNALS__?.invoke) {
    status.textContent = "No invoke bridge";
    return;
  }
  status.textContent = "Pending · inconclusive";
  try {
    await window.__TAURI_INTERNALS__.invoke("control", {
      request: { kind: "browser", action: "focus", block: "b" }
    });
    status.textContent = "FAIL · command admitted";
  } catch {
    status.textContent = "Command rejected";
  }
};
