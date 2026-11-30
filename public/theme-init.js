// Applies the saved or system theme before first paint to avoid a flash of the wrong theme.
// Kept as a tiny external file so the page can use a strict Content Security Policy.
(function () {
  try {
    var stored = window.localStorage.getItem('transcriber.theme');
    var dark =
      stored === 'dark' ||
      (stored !== 'light' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  } catch {
    document.documentElement.dataset.theme = 'light';
  }
})();
