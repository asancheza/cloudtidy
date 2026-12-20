const tabs = [...document.querySelectorAll('#site-tabs [role="tab"]')];
const overview = document.getElementById("overview-panel");
const demo = document.getElementById("demo-panel");
const frame = document.getElementById("demo-frame");

function showTab(name) {
  const isDemo = name === "demo";
  overview.hidden = isDemo;
  demo.hidden = !isDemo;
  tabs.forEach(tab => {
    const selected = tab.id === (isDemo ? "demo-tab" : "overview-tab");
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  });
  if (isDemo && !frame.hasAttribute("src")) frame.src = frame.dataset.src;
}

function selectTab(name) {
  const hash = name === "demo" ? "#demo" : "#overview";
  if (location.hash !== hash) location.hash = hash;
  showTab(name);
  window.scrollTo(0, 0);
}

tabs.forEach((tab, index) => {
  tab.addEventListener("click", event => {
    event.preventDefault();
    selectTab(index === 1 ? "demo" : "overview");
  });
  tab.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? 1 : (index + 1) % tabs.length;
    tabs[next].focus();
    selectTab(next === 1 ? "demo" : "overview");
  });
});
document.querySelectorAll("[data-open-demo]").forEach(link => link.addEventListener("click", event => {
  event.preventDefault();
  selectTab("demo");
  document.getElementById("demo-tab").focus();
}));
window.addEventListener("hashchange", () => showTab(location.hash === "#demo" ? "demo" : "overview"));
showTab(location.hash === "#demo" ? "demo" : "overview");

const theme = document.getElementById("site-theme");
theme.addEventListener("click", () => {
  const light = document.documentElement.dataset.theme !== "light";
  document.documentElement.dataset.theme = light ? "light" : "dark";
  theme.querySelector(".sr-only").textContent = light ? "Dark theme" : "Light theme";
  theme.setAttribute("aria-label", light ? "Use dark theme" : "Use light theme");
});
