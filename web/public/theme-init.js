(function () {
  try {
    var raw = localStorage.getItem('cardien.theme.v2') || localStorage.getItem('cardien.theme.v1');
    var osDark =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-color-scheme: dark)').matches;
    var resolved = raw === 'dark' || raw === 'light' ? raw : (osDark ? 'dark' : 'light');
    var root = document.documentElement;
    root.classList.toggle('dark', resolved === 'dark');
    root.setAttribute('data-theme', resolved);
    root.setAttribute('theme-mode', resolved);

    var hasBackdrop =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      (CSS.supports('backdrop-filter', 'blur(1px)') ||
        CSS.supports('-webkit-backdrop-filter', 'blur(1px)'));

    var perfPref = localStorage.getItem('cardien.perf.v2') || 'auto';
    var tier = 'high';
    if (perfPref === 'high' || perfPref === 'low') {
      tier = perfPref;
    } else {
      var nav = navigator || {};
      var saveData = nav.connection && nav.connection.saveData;
      var cores = typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : 4;
      var mem = typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined;
      if (saveData || !hasBackdrop || cores <= 2 || (mem !== undefined && mem <= 2)) {
        tier = 'low';
      } else if (cores <= 4 || (mem !== undefined && mem <= 4)) {
        tier = 'balanced';
      }
    }

    var reduceTrans =
      window.matchMedia &&
      (window.matchMedia('(prefers-reduced-transparency: reduce)').matches ||
        window.matchMedia('(prefers-contrast: more)').matches);
    var reduceMotion =
      localStorage.getItem('cardien.motion.v2') === 'reduce' ||
      (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) ||
      tier === 'low';

    root.setAttribute('data-perf', tier);
    root.setAttribute('data-glass', tier === 'low' || !hasBackdrop || reduceTrans ? 'off' : 'on');
    if (reduceMotion) {
      root.setAttribute('data-motion', 'reduce');
    } else if (tier === 'balanced') {
      root.setAttribute('data-motion', 'reduced');
    }
  } catch (e) {
    // Storage unavailable in restricted WebView
  }
})();
