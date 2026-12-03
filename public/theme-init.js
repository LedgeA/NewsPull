try {
  const chosen = localStorage.getItem('newspull:theme');
  if (chosen === 'light') document.documentElement.dataset.theme = 'light';
} catch {
  // Use the default theme if browser storage is unavailable.
}
