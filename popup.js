function send(type, payload) {
  return chrome.runtime.sendMessage({ type: type, payload: payload || {} });
}
function esc(s) { var d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }
function initials(n) { return (n || '?').split(' ').map(function (w) { return w[0]; }).join('').substring(0, 2).toUpperCase(); }

send('GET_DATA').then(function (r) {
  if (!r || !r.ok) return;
  var contacts = Object.values(r.data.contacts || {});
  var sumST = 0, sumBT = 0, sumLK = 0;
  contacts.forEach(function (c) {
    sumST += c.statusOpens || 0;
    sumBT += c.blueTickOpens || 0;
    sumLK += c.linkOpens || 0;
  });
  document.getElementById('s-st').textContent = sumST;
  document.getElementById('s-bt').textContent = sumBT;
  document.getElementById('s-lk').textContent = sumLK;
  document.getElementById('grand').textContent = sumST + sumBT + sumLK;
  document.getElementById('cc').textContent = contacts.length;

  var total = function (c) { return (c.statusOpens || 0) + (c.blueTickOpens || 0) + (c.linkOpens || 0); };
  var sorted = contacts.slice().sort(function (a, b) { return total(b) - total(a); }).slice(0, 8);
  var list = document.getElementById('clist');
  if (sorted.length === 0) { list.innerHTML = '<div class="empty">Open a chat on WhatsApp Web</div>'; return; }
  list.innerHTML = sorted.map(function (c) {
    return '<div class="contact">' +
      '<div class="avatar">' + esc(initials(c.name)) + '</div>' +
      '<div style="flex:1"><div class="cname">' + esc(c.name) + '</div>' +
      '<div class="cmeta">' +
        '<span class="cbadge cb-st">🟢 ' + (c.statusOpens || 0) + '</span>' +
        '<span class="cbadge cb-bt">✓✓ ' + (c.blueTickOpens || 0) + '</span>' +
        (c.linkOpens ? '<span class="cbadge cb-lk">🔗 ' + c.linkOpens + '</span>' : '') +
      '</div></div>' +
      '<div class="ctotal">' + total(c) + '</div></div>';
  }).join('');
});

document.getElementById('btn-open').addEventListener('click', function () {
  chrome.tabs.query({ url: 'https://web.whatsapp.com/*' }, function (tabs) {
    if (tabs.length) chrome.tabs.update(tabs[0].id, { active: true });
    else chrome.tabs.create({ url: 'https://web.whatsapp.com' });
  });
});
document.getElementById('btn-clear').addEventListener('click', function () {
  if (confirm('Delete all data?')) send('CLEAR_DATA').then(function () { location.reload(); });
});
