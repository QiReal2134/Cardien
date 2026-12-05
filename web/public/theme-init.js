(function () {
  try {
    var raw = localStorage.getItem('rippling.theme.v2') || localStorage.getItem('rippling.theme.v1');
    var resolved = raw === 'dark' ? 'dark' : 'light';
    var root = document.documentElement;
    root.classList.toggle('dark', resolved === 'dark');
    root.setAttribute('data-theme', resolved);
    root.setAttribute('theme-mode', resolved);
    if (localStorage.getItem('rippling.motion.v2') === 'reduce') {
      root.setAttribute('data-motion', 'reduce');
    }
  } catch (e) {
    // Storage unavailable in restricted WebView
  }
})();
