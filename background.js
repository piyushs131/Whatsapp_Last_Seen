/*  WhatsApp Chat Tracker — background service worker
    Signals: online status, typing/recording, blue tick, incoming messages, tracking links  */

var DB_KEY       = 'chatTracker_v9';
var OLD_DB_KEY   = 'chatTracker_v8';
var SETTINGS_KEY = 'chatTrackerSettings_v9';
var OLD_SET_KEY  = 'chatTrackerSettings_v8';
var TICK_KEY     = 'chatTickStates_v1';
var SIDEBAR_KEY  = 'chatSidebarStates_v1';
var PROBE_KEY    = 'chatProbeStates_v1';
var SYNC_ALARM   = 'syncServerStats';

var DEFAULTS = {
  notifyOnStatus: true,
  notifyOnRead:   true,
  statusCooldown: 1000,
  serverUrl:      'http://localhost:3847',
  autoTrackLinks: false,
  autoProbeMessages: true
};

function freshDB() { return { contacts: {} }; }

function ensureContact(data, cid, name) {
  if (!data.contacts[cid]) {
    data.contacts[cid] = {
      name: name, id: cid, firstSeen: Date.now(),
      messages: {},
      statusOpens: 0,
      blueTickOpens: 0,
      linkOpens: 0,
      events: [],
      pendingReadBatch: null,
      lastStatusAt: 0,
      lastOpenAt: null
    };
  }
  if (data.contacts[cid].linkOpens === undefined) {
    data.contacts[cid].linkOpens = 0;
  }
}

function toId(n) { return (n || '').toLowerCase().replace(/[^a-z0-9]/g, '_'); }

function safeFetch(url, opts, timeoutMs) {
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, timeoutMs || 5000);
  var merged = {};
  if (opts) {
    var keys = Object.keys(opts);
    for (var i = 0; i < keys.length; i++) merged[keys[i]] = opts[keys[i]];
  }
  merged.signal = controller.signal;
  return fetch(url, merged).then(function (r) {
    clearTimeout(timer);
    return r;
  }).catch(function (e) {
    clearTimeout(timer);
    throw e;
  });
}

async function getDB() {
  var r = await chrome.storage.local.get(DB_KEY);
  if (r[DB_KEY]) return r[DB_KEY];

  var old = await chrome.storage.local.get(OLD_DB_KEY);
  if (old[OLD_DB_KEY] && old[OLD_DB_KEY].contacts) {
    console.log('[WA-BG] Migrating data from v8 to v9');
    var migrated = old[OLD_DB_KEY];
    var cids = Object.keys(migrated.contacts);
    for (var i = 0; i < cids.length; i++) {
      if (migrated.contacts[cids[i]].linkOpens === undefined) {
        migrated.contacts[cids[i]].linkOpens = 0;
      }
    }
    await chrome.storage.local.set({ [DB_KEY]: migrated });
    return migrated;
  }

  return freshDB();
}

async function saveDB(d) {
  await chrome.storage.local.set({ [DB_KEY]: d });
}

async function getSettings() {
  var r = await chrome.storage.local.get(SETTINGS_KEY);
  if (r[SETTINGS_KEY]) return Object.assign({}, DEFAULTS, r[SETTINGS_KEY]);

  var old = await chrome.storage.local.get(OLD_SET_KEY);
  if (old[OLD_SET_KEY]) {
    console.log('[WA-BG] Migrating settings from v8 to v9');
    var merged = Object.assign({}, DEFAULTS, old[OLD_SET_KEY]);
    await chrome.storage.local.set({ [SETTINGS_KEY]: merged });
    return merged;
  }

  return Object.assign({}, DEFAULTS);
}

async function getAllTickStates() {
  var r = await chrome.storage.local.get(TICK_KEY);
  return r[TICK_KEY] || {};
}
async function saveAllTickStates(ts) {
  await chrome.storage.local.set({ [TICK_KEY]: ts });
}
async function getSidebarStates() {
  var r = await chrome.storage.local.get(SIDEBAR_KEY);
  return r[SIDEBAR_KEY] || {};
}
async function saveSidebarStates(ss) {
  await chrome.storage.local.set({ [SIDEBAR_KEY]: ss });
}

/* ── Server sync ─────────────────────────────────────────────────────── */
async function syncServerStats() {
  try {
    var s = await getSettings();
    var url = (s.serverUrl || DEFAULTS.serverUrl).replace(/\/+$/, '');
    var resp = await safeFetch(url + '/api/stats', {}, 5000);
    if (!resp.ok) return;
    var json = await resp.json();
    if (!json.success || !json.stats) return;

    var data = await getDB();
    var changed = false;
    var names = Object.keys(json.stats);

    for (var n = 0; n < names.length; n++) {
      var contactName = names[n];
      var serverContact = json.stats[contactName];
      var serverOpens = serverContact.totalOpens || 0;
      if (serverOpens <= 0) continue;

      var cid = toId(contactName);
      ensureContact(data, cid, contactName);
      var c = data.contacts[cid];
      var prev = c.linkOpens || 0;

      if (serverOpens > prev) {
        var diff = serverOpens - prev;
        c.linkOpens = serverOpens;
        c.lastOpenAt = Date.now();
        for (var j = 0; j < diff; j++) {
          c.events.push({ type: 'link_open', at: Date.now(), count: 1 });
        }
        changed = true;
      }
    }

    if (changed) await saveDB(data);
  } catch (e) {
    // Server unreachable — ignore
  }
}

/* ── Alarm ────────────────────────────────────────────────────────── */
try {
  chrome.alarms.create(SYNC_ALARM, { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener(function (alarm) {
    if (alarm.name === SYNC_ALARM) syncServerStats();
  });
} catch (e) {
  console.log('[WA-BG] Alarms not available:', e.message);
}

/* ── Message handler ─────────────────────────────────────────────────── */
async function handleMsg(msg) {
  if (!msg || !msg.type) return { ok: false, error: 'no message type' };
  if (!msg.payload) msg.payload = {};
  var s = await getSettings();

  switch (msg.type) {

    case 'STATUS_SEEN': {
      var contactName = msg.payload.contactName;
      var kind = msg.payload.kind;
      if (!contactName) return { ok: false };
      var data = await getDB();
      var cid = toId(contactName);
      ensureContact(data, cid, contactName);
      var c = data.contacts[cid];
      var now = Date.now();
      var isProbeRead = (kind === 'probe_read');
      if (!isProbeRead && now - (c.lastStatusAt || 0) < (s.statusCooldown || 2000)) {
        return { ok: true, dup: true };
      }
      c.lastStatusAt = now;
      c.lastOpenAt = now;
      c.statusOpens = (c.statusOpens || 0) + 1;
      c.events.push({ type: 'status', kind: kind || 'online', at: now });
      await saveDB(data);
      if (s.notifyOnStatus) {
        var label = kind === 'typing' ? 'typing in your chat'
                  : kind === 'recording' ? 'recording a voice note'
                  : kind === 'new_message' ? 'sent you a new message'
                  : isProbeRead ? 'opened your chat (probe read)'
                  : 'activity detected';
        try {
          chrome.notifications.create('st_' + cid + '_' + now, {
            type: 'basic', iconUrl: 'icons/icon128.png',
            title: contactName + ' — ' + (isProbeRead ? 'Chat Opened!' : (kind || 'activity')),
            message: contactName + ' ' + label + ' (count #' + c.statusOpens + ')'
          });
        } catch (e) {}
      }
      return { ok: true, statusOpens: c.statusOpens };
    }

    case 'MSG_STATE': {
      var contactName = msg.payload.contactName;
      var messageId = msg.payload.messageId;
      var newState = msg.payload.newState;
      if (!contactName || !messageId) return { ok: false };
      var data = await getDB();
      var cid = toId(contactName);
      ensureContact(data, cid, contactName);
      var c = data.contacts[cid];
      var prev = c.messages[messageId];
      var rank = { sent: 1, delivered: 2, read: 3 };
      if (prev && (rank[prev.state] || 0) >= (rank[newState] || 0)) {
        return { ok: true, dup: true };
      }
      var wasRead = prev && prev.state === 'read';
      c.messages[messageId] = {
        state: newState, updatedAt: Date.now(),
        history: (prev ? prev.history || [] : []).concat([{ state: newState, at: Date.now() }])
      };
      if (newState === 'read' && !wasRead) {
        if (!c.pendingReadBatch) c.pendingReadBatch = { ids: [] };
        c.pendingReadBatch.ids.push(messageId);
      }
      await saveDB(data);
      return { ok: true };
    }

    case 'FLUSH_READS': {
      var contactName = msg.payload.contactName;
      var data = await getDB();
      var cid = toId(contactName);
      var c = data.contacts[cid];
      if (!c || !c.pendingReadBatch || !c.pendingReadBatch.ids || !c.pendingReadBatch.ids.length) {
        return { ok: true };
      }
      c.blueTickOpens = (c.blueTickOpens || 0) + 1;
      c.lastOpenAt = Date.now();
      c.events.push({ type: 'blue_tick', at: Date.now(), count: c.pendingReadBatch.ids.length });
      c.pendingReadBatch = null;
      await saveDB(data);
      if (s.notifyOnRead) {
        try {
          chrome.notifications.create('bt_' + cid + '_' + Date.now(), {
            type: 'basic', iconUrl: 'icons/icon128.png',
            title: 'Message Read',
            message: contactName + ' read your message (read #' + c.blueTickOpens + ')'
          });
        } catch (e) {}
      }
      return { ok: true, blueTickOpens: c.blueTickOpens };
    }

    case 'GET_DATA': {
      var data = await getDB();
      if (!data) data = freshDB();
      if (!data.contacts) data.contacts = {};
      return { ok: true, data: data, settings: s };
    }

    case 'GET_SETTINGS':
      return { ok: true, settings: s };

    case 'UPDATE_SETTINGS': {
      var cur = await getSettings();
      await chrome.storage.local.set({ [SETTINGS_KEY]: Object.assign({}, cur, msg.payload) });
      return { ok: true };
    }

    case 'GET_MSG_STATES': {
      if (!msg.payload.contactName) return { ok: true, states: {} };
      var cid = toId(msg.payload.contactName);
      var all = await getAllTickStates();
      return { ok: true, states: all[cid] || {} };
    }

    case 'SAVE_MSG_STATES': {
      if (!msg.payload.contactName) return { ok: false };
      var cid = toId(msg.payload.contactName);
      var all = await getAllTickStates();
      all[cid] = msg.payload.states || {};
      await saveAllTickStates(all);
      return { ok: true };
    }

    case 'SAVE_PROBES': {
      var probes = msg.payload.probes || {};
      await chrome.storage.local.set({ [PROBE_KEY]: probes });
      return { ok: true };
    }

    case 'GET_PROBES': {
      var r = await chrome.storage.local.get(PROBE_KEY);
      return { ok: true, probes: r[PROBE_KEY] || {} };
    }

    case 'BULK_READ_DETECTED': {
      return { ok: true };
    }

    case 'GET_SIDEBAR_STATES': {
      var ss = await getSidebarStates();
      return { ok: true, states: ss };
    }

    case 'SAVE_SIDEBAR_STATES': {
      await saveSidebarStates(msg.payload.states || {});
      return { ok: true };
    }

    case 'SIDEBAR_READ_DETECTED': {
      var contactName = msg.payload.contactName;
      if (!contactName) return { ok: true };
      var data = await getDB();
      var cid = toId(contactName);
      ensureContact(data, cid, contactName);
      var c = data.contacts[cid];
      c.blueTickOpens = (c.blueTickOpens || 0) + 1;
      c.lastOpenAt = Date.now();
      c.events.push({ type: 'blue_tick', at: Date.now(), count: 1 });
      await saveDB(data);
      if (s.notifyOnRead) {
        try {
          chrome.notifications.create('sbr_' + cid + '_' + Date.now(), {
            type: 'basic', iconUrl: 'icons/icon128.png',
            title: 'Message Read (sidebar)',
            message: contactName + ' read your message (read #' + c.blueTickOpens + ')'
          });
        } catch (e) {}
      }
      return { ok: true, blueTickOpens: c.blueTickOpens };
    }

    case 'CREATE_LINK': {
      var contactName = msg.payload.contactName;
      var label = msg.payload.label || '';
      if (!contactName) return { ok: false, error: 'contactName required' };
      var url = (s.serverUrl || DEFAULTS.serverUrl).replace(/\/+$/, '');
      try {
        var resp = await safeFetch(url + '/api/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contactName: contactName, label: label })
        }, 5000);
        var json = await resp.json();
        if (json.success) {
          var trackingUrl = json.trackingUrl;
          if (s.serverUrl && s.serverUrl !== DEFAULTS.serverUrl) {
            trackingUrl = s.serverUrl.replace(/\/+$/, '') + '/t/' + json.id;
          }
          return { ok: true, id: json.id, trackingUrl: trackingUrl };
        }
        return { ok: false, error: json.error || 'Server error' };
      } catch (e) {
        return { ok: false, error: 'Server unreachable: ' + (e.message || '') };
      }
    }

    case 'GET_LINK_STATS': {
      var contactName = msg.payload.contactName;
      var url = (s.serverUrl || DEFAULTS.serverUrl).replace(/\/+$/, '');
      try {
        var endpoint = contactName
          ? url + '/api/stats/' + encodeURIComponent(contactName)
          : url + '/api/stats';
        var resp = await safeFetch(endpoint, {}, 5000);
        var json = await resp.json();
        return { ok: true, data: json };
      } catch (e) {
        return { ok: false, error: 'Server unreachable: ' + (e.message || '') };
      }
    }

    case 'SYNC_SERVER': {
      await syncServerStats();
      return { ok: true };
    }

    case 'CLEAR_DATA':
      await saveDB(freshDB());
      await saveAllTickStates({});
      await saveSidebarStates({});
      return { ok: true };

    case 'EXPORT_DATA': {
      var data = await getDB();
      return { ok: true, data: data };
    }

    default:
      return { ok: false, error: 'unknown: ' + msg.type };
  }
}

chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
  handleMsg(msg)
    .then(sendResponse)
    .catch(function (err) {
      console.error('[WA-BG] handleMsg error:', err);
      sendResponse({ ok: false, error: err && err.message });
    });
  return true;
});

chrome.runtime.onConnect.addListener(function (port) {
  if (port.name === 'keepalive') {
    port.onDisconnect.addListener(function () {});
  }
});

console.log('[WA-BG] Service worker loaded successfully');
