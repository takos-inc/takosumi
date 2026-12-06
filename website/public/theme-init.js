(function () {
  var root = document.documentElement;
  root.classList.add("js");

  var media = window.matchMedia("(prefers-color-scheme: dark)");
  function applyTheme() {
    var theme = media.matches ? "dark" : "light";
    root.dataset.theme = theme;
  }

  applyTheme();
  if (media.addEventListener) media.addEventListener("change", applyTheme);
  else if (media.addListener) media.addListener(applyTheme);
})();
