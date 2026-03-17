(function () {
  'use strict';

  var POLL_MS          = 100;
  var MSG_POLL_MS      = 500;
  var BATCH_FLUSH_MS   = 1200;
  var SIDEBAR_POLL_MS  = 1000;
  var INCOMING_POLL_MS = 800;
  var LINK_REFRESH_MS  = 10000;
  var LOG_PREFIX       = '[WA-Tracker]';

  var currentChat        = null;
  var isInit             = false;
  var msgStates          = {};
  var loadingChat        = false;
  var flushTimer         = null;
  var pendingFlushFor    = null;
  var prevStatus         = null;
  var prevSubtitleText   = null;
  var sidebarStates      = {};
  var sidebarLoaded      = false;
  var lastIncomingIds    = {};
  var chatEntryTime      = 0;
  var CHAT_LOAD_GRACE_MS = 5000;
  var headerObserver     = null;
  var selfTyping         = false;
  var activeProbes       = {};
  var pendingProbes      = {};
  var autoProbeEnabled   = true;
  var probeSending       = false;
  var lastProbeCountAt   = {};
  var PROBE_COUNT_COOLDOWN = 30000;
  var debugInfo          = { status: '-', outgoing: 0, incoming: 0, ticks: '-', lastEvent: '-', subtitle: '-' };

  var _dead       = false;
  var _intervals  = [];

  var CS_DB_KEY       = 'chatTracker_v9';
  var CS_SETTINGS_KEY = 'chatTrackerSettings_v9';
  var CS_PROBE_KEY    = 'chatProbeStates_v1';
  var CS_TICK_KEY     = 'chatTickStates_v1';
  var CS_SIDEBAR_KEY  = 'chatSidebarStates_v1';
  var CS_DEFAULTS     = { notifyOnStatus: true, notifyOnRead: true, statusCooldown: 1000, serverUrl: 'http://localhost:3847', autoTrackLinks: false, autoProbeMessages: true };

  function storageGet(keys) {
    return new Promise(function (resolve) {
      try { chrome.storage.local.get(keys, resolve); } catch (e) { resolve({}); }
    });
  }
  function storageSet(obj) {
    return new Promise(function (resolve) {
      try { chrome.storage.local.set(obj, resolve); } catch (e) { resolve(); }
    });
  }
  function toId(n) { return (n || '').toLowerCase().replace(/[^a-z0-9]/g, '_'); }

  function directGetDB() {
    return storageGet(CS_DB_KEY).then(function (r) { return r[CS_DB_KEY] || { contacts: {} }; });
  }
  function directSaveDB(d) { var o = {}; o[CS_DB_KEY] = d; return storageSet(o); }
  function directGetSettings() {
    return storageGet(CS_SETTINGS_KEY).then(function (r) {
      return Object.assign({}, CS_DEFAULTS, r[CS_SETTINGS_KEY] || {});
    });
  }
  function directGetProbes() {
    return storageGet(CS_PROBE_KEY).then(function (r) { return r[CS_PROBE_KEY] || {}; });
  }
  function directSaveProbes(p) { var o = {}; o[CS_PROBE_KEY] = p; return storageSet(o); }
  function directGetTickStates() {
    return storageGet(CS_TICK_KEY).then(function (r) { return r[CS_TICK_KEY] || {}; });
  }
  function directSaveTickStates(t) { var o = {}; o[CS_TICK_KEY] = t; return storageSet(o); }
  function directGetSidebarStates() {
    return storageGet(CS_SIDEBAR_KEY).then(function (r) { return r[CS_SIDEBAR_KEY] || {}; });
  }
  function directSaveSidebarStates(s) { var o = {}; o[CS_SIDEBAR_KEY] = s; return storageSet(o); }

  function findProbeKey(name) {
    if (!name) return null;
    if (activeProbes[name]) return name;
    var nid = toId(name);
    var keys = Object.keys(activeProbes);
    for (var i = 0; i < keys.length; i++) {
      if (toId(keys[i]) === nid && activeProbes[keys[i]]) return keys[i];
    }
    return null;
  }

  function canCountProbe(contactName) {
    var key = toId(contactName);
    var last = lastProbeCountAt[key] || 0;
    if (Date.now() - last < PROBE_COUNT_COOLDOWN) {
      log('Probe cooldown active for "' + contactName + '" (' + Math.round((Date.now() - last) / 1000) + 's ago)');
      return false;
    }
    return true;
  }

  function markProbeCounted(contactName) {
    lastProbeCountAt[toId(contactName)] = Date.now();
  }

  function directCountProbeRead(contactName) {
    return directGetDB().then(function (data) {
      if (!data.contacts) data.contacts = {};
      var cid = toId(contactName);
      if (!data.contacts[cid]) {
        data.contacts[cid] = { name: contactName, id: cid, firstSeen: Date.now(), messages: {}, statusOpens: 0, blueTickOpens: 0, linkOpens: 0, events: [], pendingReadBatch: null, lastStatusAt: 0, lastOpenAt: null };
      }
      var c = data.contacts[cid];
      c.statusOpens = (c.statusOpens || 0) + 1;
      c.lastOpenAt = Date.now();
      c.lastStatusAt = Date.now();
      c.events.push({ type: 'status', kind: 'probe_read', at: Date.now() });
      return directSaveDB(data).then(function () {
        log('COUNTED probe_read for "' + contactName + '" → total=' + c.statusOpens);
        return c.statusOpens;
      });
    });
  }

  function log() {
    var args = [LOG_PREFIX].concat(Array.prototype.slice.call(arguments));
    console.log.apply(console, args);
  }

  function killScript() {
    _dead = true;
    _intervals.forEach(function (id) { clearInterval(id); });
    _intervals = [];
    if (headerObserver) { headerObserver.disconnect(); headerObserver = null; }
    log('Extension context lost — script stopped');
  }

  function send(type, payload, _retry) {
    if (_dead) return Promise.resolve(null);
    try {
      return chrome.runtime.sendMessage({ type: type, payload: payload || {} })
        .then(function (r) {
          if (r === undefined || r === null) {
            if (!_retry) {
              return new Promise(function (resolve) {
                setTimeout(function () { resolve(send(type, payload, true)); }, 800);
              });
            }
            return null;
          }
          return r;
        })
        .catch(function (err) {
          var m = (err && err.message) || '';
          if (m.indexOf('context invalidated') >= 0 || m.indexOf('Extension context') >= 0) {
            killScript();
            return null;
          }
          if (!_retry) {
            return new Promise(function (resolve) {
              setTimeout(function () { resolve(send(type, payload, true)); }, 1000);
            });
          }
          return null;
        });
    } catch (e) {
      var m = (e && e.message) || '';
      if (m.indexOf('context invalidated') >= 0 || m.indexOf('Extension context') >= 0) killScript();
      return Promise.resolve(null);
    }
  }

  /* ── DOM helpers ────────────────────────────────────────────────────── */
  var STATUS_WORDS = ['typing', 'online', 'offline', 'recording', 'last seen',
    'click here', 'search', 'type a message', 'connecting',
    'no internet', 'phone not connected'];

  function isStatusText(text) {
    var lower = text.toLowerCase();
    for (var i = 0; i < STATUS_WORDS.length; i++) {
      if (lower.indexOf(STATUS_WORDS[i]) === 0 || lower === STATUS_WORDS[i]) return true;
    }
    return false;
  }

  /* ── CHAT NAME ─────────────────────────────────────────────────────── */
  function getChatName() {
    var header = document.querySelector('#main header');
    if (!header) return null;
    var byTestId = header.querySelector('span[data-testid="conversation-info-header-chat-title"]');
    if (byTestId) {
      var t = (byTestId.textContent || '').trim();
      if (t && !isStatusText(t)) return t;
    }
    var spansWithTitle = header.querySelectorAll('span[title]');
    for (var i = 0; i < spansWithTitle.length; i++) {
      var title = (spansWithTitle[i].getAttribute('title') || '').trim();
      if (title && !isStatusText(title) && title.length < 100) return title;
    }
    var allSpans = header.querySelectorAll('span[dir="auto"]');
    for (var j = 0; j < allSpans.length; j++) {
      var txt = (allSpans[j].textContent || '').trim();
      if (txt && !isStatusText(txt) && txt.length > 0 && txt.length < 80) return txt;
    }
    return null;
  }

  /* ══════════════════════════════════════════════════════════════════════
     SIGNAL 1: STATUS DETECTION — MAXIMALLY AGGRESSIVE
     Detects: online, typing, recording, last-seen changes.
     Every single appearance is counted. No gap requirements.
  ══════════════════════════════════════════════════════════════════════*/
  function readStatus() {
    var header = document.querySelector('#main header');
    if (!header) return null;
    var testId = header.querySelector('span[data-testid="conversation-info-header-chat-title"]');

    var subtitle = header.querySelector(
      '[data-testid="chat-subtitle"] span, [data-testid="chat-subtitle"]'
    );
    if (subtitle) {
      var st = (subtitle.textContent || '').trim().toLowerCase();
      if (st === 'online')               return 'online';
      if (st.indexOf('typing') >= 0)     return 'typing';
      if (st.indexOf('recording') >= 0)  return 'recording';
    }

    var spans = header.querySelectorAll('span');
    for (var i = 0; i < spans.length; i++) {
      var sp = spans[i];
      if (sp === testId) continue;
      var t = (sp.textContent || '').trim().toLowerCase();
      if (!t || t.length > 60) continue;
      if (t === 'online')               return 'online';
      if (t.indexOf('typing') >= 0)     return 'typing';
      if (t.indexOf('recording') >= 0)  return 'recording';
    }

    var allEls = header.querySelectorAll('[aria-label],[title],[data-testid]');
    for (var j = 0; j < allEls.length; j++) {
      var el = allEls[j];
      var attrs = [
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('data-testid')
      ];
      for (var k = 0; k < attrs.length; k++) {
        var attr = (attrs[k] || '').toLowerCase().trim();
        if (!attr) continue;
        if (attr === 'online')               return 'online';
        if (attr.indexOf('typing') >= 0)     return 'typing';
        if (attr.indexOf('recording') >= 0)  return 'recording';
      }
    }

    var main = document.querySelector('#main');
    if (main) {
      var typingBubble = main.querySelector(
        '[data-testid="typing-indicator"], [data-icon="typing"], ' +
        'span[data-testid="ptt-status"], div[class*="typing"]'
      );
      if (typingBubble) return 'typing';
    }

    return null;
  }

  function readSubtitleText() {
    var header = document.querySelector('#main header');
    if (!header) return null;
    var subtitle = header.querySelector(
      '[data-testid="chat-subtitle"] span, [data-testid="chat-subtitle"]'
    );
    if (subtitle) return (subtitle.textContent || '').trim();
    var testId = header.querySelector('span[data-testid="conversation-info-header-chat-title"]');
    var spans = header.querySelectorAll('span');
    for (var i = 0; i < spans.length; i++) {
      if (spans[i] === testId) continue;
      var t = (spans[i].textContent || '').trim();
      if (t && t.length > 3 && t.length < 80) return t;
    }
    return null;
  }

  function countStatus(status) {
    if (!status || !currentChat) return;
    var name = currentChat;
    log('COUNT:', status, 'for', name);
    debugInfo.lastEvent = status + ' @ ' + new Date().toLocaleTimeString();
    updateDebugOverlay();
    directCountProbeRead(name).then(function (total) {
      refreshBadge();
      var label = status === 'typing'     ? '⌨️ TYPING — in your chat!'
                : status === 'recording' ? '🎙️ RECORDING — in your chat!'
                : status === 'new_message' ? '💬 New message from friend!'
                : status === 'probe_read' ? '🎯 Friend opened your chat! (#' + total + ')'
                :                           '📡 Activity detected!';
      flashBadge(label);
    });
  }

  function pollStatus() {
    if (!currentChat) return;
    var status = readStatus();
    debugInfo.status = status || 'offline';

    if (status !== prevStatus) {
      var prev = prevStatus;
      prevStatus = status;

      if (status === 'typing' || status === 'recording') {
        countStatus(status);
      }
    }

    checkSubtitleChanges();
  }

  function checkSubtitleChanges() {
    if (!currentChat) return;
    var text = readSubtitleText();
    if (!text) return;
    debugInfo.subtitle = text;

    if (prevSubtitleText === null) {
      prevSubtitleText = text;
      return;
    }

    if (text === prevSubtitleText) return;
    var oldText = prevSubtitleText;
    prevSubtitleText = text;

    var lower = text.toLowerCase();

    if (lower.indexOf('typing') >= 0 || lower.indexOf('recording') >= 0) {
      return;
    }

    log('Subtitle changed:', oldText, '→', text);
  }

  function checkStatusNow() {
    prevStatus       = null;
    prevSubtitleText = null;
    var status = readStatus();
    if (status) {
      prevStatus = status;
      if (status === 'typing' || status === 'recording') {
        countStatus(status);
      }
    }
    var sub = readSubtitleText();
    if (sub) prevSubtitleText = sub;
    if (currentChat) {
      if (pendingProbes[currentChat]) {
        delete pendingProbes[currentChat];
        log('Probe: sending queued probe for "' + currentChat + '"');
        setTimeout(function () { sendProbeMessage(currentChat); }, 3000);
      } else {
        maybeAutoProbe(currentChat);
      }
    }
  }

  /* ══════════════════════════════════════════════════════════════════════
     SIGNAL 2: BLUE TICK SCANNER
  ══════════════════════════════════════════════════════════════════════*/
  var TICK_SELS = {
    read: [
      '[data-testid="msg-dblcheck-ack"]',
      '[data-icon="msg-dblcheck-ack"]',
      '[aria-label*="Read"]', '[aria-label*="read"]',
      '[aria-label*="Seen"]', '[aria-label*="seen"]'
    ],
    delivered: [
      '[data-testid="msg-dblcheck"]',
      '[data-icon="msg-dblcheck"]',
      '[aria-label="Delivered"]', '[aria-label="delivered"]'
    ],
    sent: [
      '[data-testid="msg-check"]',
      '[data-icon="msg-check"]',
      '[aria-label="Sent"]', '[aria-label="sent"]',
      '[aria-label="Pending"]', '[aria-label="pending"]'
    ]
  };

  function matchesAny(el, sels) {
    for (var i = 0; i < sels.length; i++) {
      try { if (el.querySelector(sels[i])) return true; } catch (e) {}
    }
    return false;
  }

  function getTickState(el) {
    if (matchesAny(el, TICK_SELS.read))      return 'read';
    if (matchesAny(el, TICK_SELS.delivered))  return 'delivered';
    if (matchesAny(el, TICK_SELS.sent))       return 'sent';

    var tickSpans = el.querySelectorAll(
      'span[data-testid^="msg-"], span[data-icon^="msg-"], ' +
      'span[aria-label*="check"], span[aria-label*="Check"]'
    );
    for (var i = 0; i < tickSpans.length; i++) {
      var svg = tickSpans[i].querySelector('svg');
      if (!svg) continue;
      var paths = svg.querySelectorAll('path');
      if (!paths.length) continue;
      var allSvgs = el.querySelectorAll('svg');
      for (var s = 0; s < allSvgs.length; s++) {
        var fill = allSvgs[s].getAttribute('fill') || '';
        var p = allSvgs[s].querySelector('path');
        var pathFill = p ? (p.getAttribute('fill') || '') : '';
        if (fill.indexOf('53bdeb') >= 0 || fill.indexOf('4fc3f7') >= 0 ||
            pathFill.indexOf('53bdeb') >= 0 || pathFill.indexOf('4fc3f7') >= 0) {
          return 'read';
        }
      }
      try {
        var style = window.getComputedStyle(tickSpans[i]);
        var color = style.color || '';
        if (color.indexOf('83, 189, 235') >= 0 || color.indexOf('79, 195, 247') >= 0 ||
            color.indexOf('34, 150, 199') >= 0) return 'read';
      } catch (e) {}
      if (paths.length >= 2) return 'delivered';
      return 'sent';
    }
    var allIcons = el.querySelectorAll('[data-icon]');
    for (var ai = 0; ai < allIcons.length; ai++) {
      var icon = allIcons[ai].getAttribute('data-icon') || '';
      if (icon.indexOf('dblcheck-ack') >= 0) return 'read';
      if (icon.indexOf('dblcheck') >= 0) return 'delivered';
      if (icon.indexOf('check') >= 0) return 'sent';
    }
    return null;
  }

  function getOutgoingMessages() {
    var main = document.querySelector('#main');
    if (!main) return [];
    var msgs = main.querySelectorAll('div[class*="message-out"]');
    if (msgs.length) { debugInfo.outgoing = msgs.length; return Array.from(msgs); }
    msgs = main.querySelectorAll('[data-id^="true_"]');
    if (msgs.length) { debugInfo.outgoing = msgs.length; return Array.from(msgs); }
    msgs = main.querySelectorAll('div[class*="msg-out"], div[class*="msgout"]');
    if (msgs.length) { debugInfo.outgoing = msgs.length; return Array.from(msgs); }
    var allTickSels = TICK_SELS.read.concat(TICK_SELS.delivered).concat(TICK_SELS.sent);
    var tickEls = [];
    for (var s = 0; s < allTickSels.length; s++) {
      try {
        var found = main.querySelectorAll(allTickSels[s]);
        if (found.length) { tickEls = Array.from(found); break; }
      } catch (e) {}
    }
    if (!tickEls.length) {
      var iconEls = main.querySelectorAll('[data-icon*="check"]');
      if (iconEls.length) tickEls = Array.from(iconEls);
    }
    if (!tickEls.length) { debugInfo.outgoing = 0; return []; }
    var containers = [], seen = {};
    for (var i = 0; i < tickEls.length; i++) {
      var container = tickEls[i].closest('[data-id]') || tickEls[i].closest('[role="row"]');
      if (!container) {
        var p = tickEls[i].parentElement;
        for (var depth = 0; p && depth < 10; depth++) {
          if (p.getAttribute('data-id') || p.getAttribute('role') === 'row' ||
              (p.className && (p.className.indexOf('message') >= 0 || p.className.indexOf('msg') >= 0))) {
            container = p; break;
          }
          p = p.parentElement;
        }
      }
      if (container) {
        var cid = container.getAttribute('data-id') || container.getAttribute('data-testid') || ('pos_' + i);
        if (!seen[cid]) { seen[cid] = true; containers.push(container); }
      }
    }
    debugInfo.outgoing = containers.length;
    return containers;
  }

  function fingerprint(el) {
    var id = el.getAttribute('data-id');
    if (id) return id;
    var timeEl = el.querySelector('[data-testid="msg-time"]') ||
                 el.querySelector('span[data-testid*="time"]');
    var time = timeEl ? (timeEl.textContent || '').trim() : '';
    var txt = '';
    var copyable = el.querySelector('.copyable-text, [class*="copyable-text"], [data-pre-plain-text]');
    if (copyable) {
      var prePlain = copyable.getAttribute('data-pre-plain-text') || '';
      if (prePlain) {
        txt = prePlain.substring(0, 80);
      } else {
        var clone = copyable.cloneNode(true);
        var ticks = clone.querySelectorAll(
          '[data-testid^="msg-"], [data-icon^="msg-"], [data-icon*="check"], ' +
          '[aria-label*="Read"], [aria-label*="Delivered"], [aria-label*="Sent"], [data-testid*="time"]'
        );
        for (var r = 0; r < ticks.length; r++) ticks[r].remove();
        txt = (clone.textContent || '').trim().substring(0, 80);
      }
    }
    if (!txt && !time) {
      var ancestor = el.querySelector('[data-pre-plain-text]');
      if (ancestor) txt = ancestor.getAttribute('data-pre-plain-text').substring(0, 80);
    }
    if (!txt && !time) return null;
    var h = 0, s = txt + '|' + time;
    for (var i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return 'fp_' + Math.abs(h).toString(36);
  }

  function preScanMessages(name) {
    loadingChat = true;
    var cid = toId(name);
    directGetTickStates().then(function (allTicks) {
      var stored = allTicks[cid] || {};
      var keys = Object.keys(stored);
      for (var k = 0; k < keys.length; k++) msgStates[keys[k]] = stored[keys[k]];
      var outgoing = getOutgoingMessages();
      log('Prescan "' + name + '": ' + outgoing.length + ' out, ' + keys.length + ' stored');
      for (var i = 0; i < outgoing.length; i++) {
        var el = outgoing[i];
        var fp = el.getAttribute('data-id') || fingerprint(el);
        if (!fp) continue;
        var domState = getTickState(el);
        if (!domState) continue;
        msgStates[fp] = domState;
      }

      var probe = activeProbes[name];
      if (probe && probe.state !== 'read' && Date.now() - probe.sentAt > 5000) {
        var lastOut = outgoing.length > 0 ? outgoing[outgoing.length - 1] : null;
        var lastTick = lastOut ? getTickState(lastOut) : null;
        if (lastTick === 'read' && canCountProbe(name)) {
          log('Prescan: probe read detected (last msg has blue ticks)!');
          activeProbes[name].state = 'read';
          saveProbes();
          markProbeCounted(name);
          directCountProbeRead(name).then(function (total) {
            refreshBadge();
            flashBadge('🎯 ' + name + ' opened your chat! (#' + total + ')');
          });
        }
      }

      saveTickStates(name);
      loadingChat = false;

      if (autoProbeEnabled) {
        var hasPending = activeProbes[name] && activeProbes[name].state !== 'read';
        if (!hasPending) {
          setTimeout(function () { maybeAutoProbe(name); }, 5000);
        }
      }
    });
  }

  function saveTickStates(name) {
    if (!name) return;
    var cid = toId(name);
    directGetTickStates().then(function (all) {
      all[cid] = msgStates;
      directSaveTickStates(all);
    });
  }

  function scanMessages() {
    if (loadingChat) return;
    var name = getChatName();
    if (!name) return;
    if (name !== currentChat) {
      if (currentChat) { log('Leaving "' + currentChat + '"'); saveTickStates(currentChat); }
      currentChat = name;
      msgStates = {};
      prevSubtitleText = null;
      chatEntryTime = Date.now();
      log('Entered "' + name + '"');
      preScanMessages(name);
      refreshBadge();
      setTimeout(checkStatusNow, 200);
      snapshotIncoming(name);
      setTimeout(function () { snapshotIncoming(name); }, 2000);
      setTimeout(function () { snapshotIncoming(name); }, 4000);
      attachHeaderObserver();
      interceptSend();
      return;
    }
    var outgoing = getOutgoingMessages();
    var changed = false, anyTick = '-';
    for (var i = 0; i < outgoing.length; i++) {
      var el = outgoing[i];
      var fp = el.getAttribute('data-id') || fingerprint(el);
      if (!fp) continue;
      var state = getTickState(el);
      if (!state) continue;
      anyTick = state;
      var prev = msgStates[fp];
      if (prev === state) continue;
      msgStates[fp] = state;
      changed = true;
      send('MSG_STATE', { contactName: currentChat, messageId: fp, newState: state });
    }
    if (anyTick !== '-') debugInfo.ticks = anyTick;
    if (changed) saveTickStates(currentChat);

    var probe = activeProbes[currentChat];
    if (probe && probe.state !== 'read' && !probeSending && Date.now() - probe.sentAt > 5000) {
      var lastOut = outgoing.length > 0 ? outgoing[outgoing.length - 1] : null;
      var lastTick = lastOut ? getTickState(lastOut) : null;
      if (lastTick === 'read' && canCountProbe(currentChat)) {
        log('PROBE READ: last outgoing message has blue ticks!');
        activeProbes[currentChat].state = 'read';
        saveProbes();
        markProbeCounted(currentChat);
        debugInfo.lastEvent = 'PROBE READ @ ' + new Date().toLocaleTimeString();
        updateDebugOverlay();
        countStatus('probe_read');
        if (autoProbeEnabled) {
          var nextChat = currentChat;
          setTimeout(function () { sendProbeMessage(nextChat); }, 3000);
        }
      }
    }
  }

  function scheduleFlush() {
    /* no-op — counting now done only via probe_read and typing/recording */
  }

  /* ══════════════════════════════════════════════════════════════════════
     SIGNAL 3: INCOMING MESSAGE DETECTION
  ══════════════════════════════════════════════════════════════════════*/
  function getIncomingIds() {
    var main = document.querySelector('#main');
    if (!main) return [];
    var inMsgs = main.querySelectorAll('[data-id^="false_"]');
    if (!inMsgs.length) inMsgs = main.querySelectorAll('div[class*="message-in"]');
    var ids = [];
    for (var i = 0; i < inMsgs.length; i++) {
      var id = inMsgs[i].getAttribute('data-id');
      if (id) ids.push(id);
    }
    return ids;
  }

  function snapshotIncoming(name) {
    var ids = getIncomingIds();
    lastIncomingIds[name] = {};
    for (var i = 0; i < ids.length; i++) lastIncomingIds[name][ids[i]] = true;
    debugInfo.incoming = ids.length;
  }

  function checkIncomingMessages() {
    if (!currentChat) return;

    if (Date.now() - chatEntryTime < CHAT_LOAD_GRACE_MS) {
      snapshotIncoming(currentChat);
      return;
    }

    var name = currentChat;
    var ids = getIncomingIds();
    debugInfo.incoming = ids.length;
    if (!lastIncomingIds[name]) { snapshotIncoming(name); return; }
    var newCount = 0;
    for (var i = 0; i < ids.length; i++) {
      if (!lastIncomingIds[name][ids[i]]) {
        lastIncomingIds[name][ids[i]] = true;
        newCount++;
      }
    }
    if (newCount > 0) {
      log('NEW INCOMING: +' + newCount + ' from "' + name + '"');
      debugInfo.lastEvent = newCount + ' incoming msg @ ' + new Date().toLocaleTimeString();
      updateDebugOverlay();
      countStatus('new_message');
    }
  }

  /* ══════════════════════════════════════════════════════════════════════
     SIGNAL 4: SIDEBAR SCANNER
  ══════════════════════════════════════════════════════════════════════*/
  function getChatRowName(row) {
    var titleEl = row.querySelector(
      '[data-testid="cell-frame-title"] span[dir="auto"][title], ' +
      '[data-testid="cell-frame-title"] span[title], ' +
      'span[data-testid="conversation-info-header-chat-title"]'
    );
    if (titleEl) {
      var t = (titleEl.getAttribute('title') || titleEl.textContent || '').trim();
      if (t && !isStatusText(t) && t.length < 100) return t;
    }
    var spans = row.querySelectorAll('span[title]');
    for (var i = 0; i < spans.length; i++) {
      var title = (spans[i].getAttribute('title') || '').trim();
      if (title && !isStatusText(title) && title.length > 0 && title.length < 80) return title;
    }
    return null;
  }

  function getChatRowTickState(row) {
    if (matchesAny(row, TICK_SELS.read))      return 'read';
    if (matchesAny(row, TICK_SELS.delivered))  return 'delivered';
    if (matchesAny(row, TICK_SELS.sent))       return 'sent';
    var allIcons = row.querySelectorAll('[data-icon], [data-testid^="msg-"]');
    for (var i = 0; i < allIcons.length; i++) {
      var icon = allIcons[i].getAttribute('data-icon') || allIcons[i].getAttribute('data-testid') || '';
      if (icon.indexOf('dblcheck-ack') >= 0) return 'read';
      if (icon.indexOf('dblcheck') >= 0) return 'delivered';
      if (icon.indexOf('check') >= 0) return 'sent';
    }
    var svgs = row.querySelectorAll('svg');
    for (var s = 0; s < svgs.length; s++) {
      var fill = (svgs[s].getAttribute('fill') || '').toLowerCase();
      var pathEl = svgs[s].querySelector('path');
      var pathFill = pathEl ? (pathEl.getAttribute('fill') || '').toLowerCase() : '';
      if (fill.indexOf('53bdeb') >= 0 || fill.indexOf('4fc3f7') >= 0 ||
          pathFill.indexOf('53bdeb') >= 0 || pathFill.indexOf('4fc3f7') >= 0) return 'read';
      try {
        var color = window.getComputedStyle(svgs[s]).color || '';
        if (color.indexOf('83, 189, 235') >= 0 || color.indexOf('79, 195, 247') >= 0) return 'read';
      } catch (e) {}
      var paths = svgs[s].querySelectorAll('path');
      if (paths.length >= 2) return 'delivered';
      if (paths.length === 1) return 'sent';
    }
    var ariaEls = row.querySelectorAll('[aria-label]');
    for (var a = 0; a < ariaEls.length; a++) {
      var label = (ariaEls[a].getAttribute('aria-label') || '').toLowerCase();
      if (label.indexOf('read') >= 0 || label.indexOf('seen') >= 0) return 'read';
      if (label.indexOf('delivered') >= 0) return 'delivered';
      if (label.indexOf('sent') >= 0 || label.indexOf('pending') >= 0) return 'sent';
    }
    return null;
  }

  function loadSidebarStates() {
    directGetSidebarStates().then(function (s) {
      sidebarStates = s;
      sidebarLoaded = true;
      log('Sidebar states loaded:', Object.keys(sidebarStates).length);
    });
  }

  var _sidebarDiagCount = 0;
  var _sidebarStats = { rows: 0, names: 0, ticks: 0, pending: 0 };
  function scanSidebar() {
    if (!sidebarLoaded) return;
    var pane = document.querySelector('#pane-side, [data-testid="chat-list"], [data-testid="chatlist"]');
    var searchRoot = pane || document;
    var rows = searchRoot.querySelectorAll(
      '[data-testid="cell-frame-container"], [role="listitem"], div[role="row"], ' +
      '[data-testid="chat-list"] > div > div, [role="grid"] > div > div, ' +
      '[aria-label*="Chat list"] div[tabindex], div[tabindex="-1"][data-testid]'
    );
    if (!rows.length) {
      rows = searchRoot.querySelectorAll('div[data-testid] > div > div[tabindex]');
    }
    _sidebarStats.rows = rows.length;
    if (!rows.length) return;
    var changed = false, newStates = {}, foundNames = 0, foundTicks = 0;
    for (var i = 0; i < rows.length; i++) {
      var name = getChatRowName(rows[i]);
      if (!name) continue;
      foundNames++;
      var tick = getChatRowTickState(rows[i]);
      if (tick) foundTicks++;
      if (tick) newStates[name] = tick;

      var probeKey = findProbeKey(name);
      if (probeKey) {
        var probe = activeProbes[probeKey];
        if (probe && probe.state !== 'read') {
          if (tick === 'read') {
            changed = true;
            log('Sidebar: PROBE READ for "' + name + '" (probeKey="' + probeKey + '") tick=' + tick);
            activeProbes[probeKey].state = 'read';
            saveProbes();
            countSidebarProbeRead(probeKey);
          } else if (!tick) {
            log('Sidebar: found "' + name + '" with probe but NO tick detected');
          }
        }
      }
    }
    _sidebarStats.names = foundNames;
    _sidebarStats.ticks = foundTicks;
    _sidebarStats.pending = Object.keys(activeProbes).filter(function (k) { return activeProbes[k] && activeProbes[k].state !== 'read'; }).length;
    _sidebarDiagCount++;
    if (_sidebarDiagCount % 30 === 1) {
      log('Sidebar scan: rows=' + rows.length + ' names=' + foundNames + ' ticks=' + foundTicks + ' pending=' + _sidebarStats.pending);
      var probeNames = Object.keys(activeProbes).filter(function (k) { return activeProbes[k] && activeProbes[k].state !== 'read'; });
      if (probeNames.length > 0) log('Sidebar: active probe contacts: ' + probeNames.join(', '));
    }
    var nk = Object.keys(newStates);
    for (var j = 0; j < nk.length; j++) sidebarStates[nk[j]] = newStates[nk[j]];
    if (changed) directSaveSidebarStates(sidebarStates);

    var stillPending = Object.keys(activeProbes).some(function (k) {
      return activeProbes[k] && activeProbes[k].state !== 'read';
    });
    if (stillPending) bottomUpTickScan();
  }

  function bottomUpTickScan() {
    var pane = document.querySelector('#pane-side, [data-testid="chatlist"], [data-testid="chat-list"]');
    if (!pane) pane = document;
    var blueIcons = pane.querySelectorAll(
      '[data-icon="msg-dblcheck-ack"], [data-testid="msg-dblcheck-ack"], ' +
      'span[data-icon*="dblcheck-ack"]'
    );
    for (var i = 0; i < blueIcons.length; i++) {
      var el = blueIcons[i];
      var name = null;
      var ancestor = el.parentElement;
      for (var depth = 0; ancestor && depth < 20; depth++) {
        name = getChatRowName(ancestor);
        if (name) break;
        ancestor = ancestor.parentElement;
      }
      if (!name) continue;
      var probeKey = findProbeKey(name);
      if (!probeKey) continue;
      var probe = activeProbes[probeKey];
      if (!probe || probe.state === 'read') continue;
      if (Date.now() - probe.sentAt < 5000) continue;
      if (!canCountProbe(probeKey)) continue;
      log('BottomUp: PROBE READ for "' + name + '" (probeKey="' + probeKey + '") via blue tick icon!');
      activeProbes[probeKey].state = 'read';
      saveProbes();
      countSidebarProbeRead(probeKey);
    }
  }

  var _stealthRunning = false;
  var STEALTH_INTERVAL = 45000;
  function stealthProbeCheck() {
    if (_stealthRunning || probeSending) return;
    var pending = Object.keys(activeProbes).filter(function (k) {
      var p = activeProbes[k];
      return p && p.state !== 'read' && Date.now() - p.sentAt > 15000 &&
             currentChat !== k && toId(currentChat || '') !== toId(k);
    });
    if (pending.length === 0) return;
    var target = pending[0];
    _stealthRunning = true;
    var prevChat = currentChat;
    log('Stealth: auto-checking "' + target + '" for blue ticks...');
    debugInfo.lastEvent = 'Stealth check: ' + target;
    updateDebugOverlay();
    clickSidebarRow(target, function (ok) {
      if (!ok) {
        log('Stealth: could not find sidebar row for "' + target + '"');
        _stealthRunning = false;
        return;
      }
      setTimeout(function () {
        var nowChat = getChatName();
        if (nowChat && toId(nowChat) === toId(target)) {
          var outgoing = getOutgoingMessages();
          if (outgoing.length > 0) {
            var lastTick = getTickState(outgoing[outgoing.length - 1]);
            log('Stealth: in "' + target + '" lastTick=' + lastTick + ' out=' + outgoing.length);
            var probe = activeProbes[target] || (findProbeKey(target) ? activeProbes[findProbeKey(target)] : null);
            var pKey = findProbeKey(target) || target;
            if (probe && probe.state !== 'read' && lastTick === 'read' &&
                Date.now() - probe.sentAt > 5000 && canCountProbe(pKey)) {
              log('Stealth: PROBE READ for "' + pKey + '"!');
              activeProbes[pKey].state = 'read';
              saveProbes();
              markProbeCounted(pKey);
              debugInfo.lastEvent = 'PROBE READ (stealth): ' + pKey + ' @ ' + new Date().toLocaleTimeString();
              updateDebugOverlay();
              directCountProbeRead(pKey).then(function (total) {
                refreshBadge();
                flashBadge('🎯 ' + pKey + ' opened your chat! (#' + total + ')');
              });
              if (autoProbeEnabled) {
                delete pendingProbes[pKey];
                sendProbeMessage(nowChat);
              }
            }
          }
        }
        setTimeout(function () {
          if (prevChat && prevChat !== target && toId(prevChat) !== toId(target)) {
            clickSidebarRow(prevChat, function () {
              _stealthRunning = false;
              log('Stealth: returned to "' + prevChat + '"');
            });
          } else {
            _stealthRunning = false;
          }
        }, 2000);
      }, 3000);
    });
  }

  function clickSidebarRow(contactName, callback) {
    var pane = document.querySelector('#pane-side, [data-testid="chatlist"], [data-testid="chat-list"]');
    var searchRoot = pane || document;
    var rows = searchRoot.querySelectorAll(
      '[data-testid="cell-frame-container"], [role="listitem"], div[role="row"], ' +
      '[data-testid="chat-list"] > div > div, [role="grid"] > div > div'
    );
    var cid = toId(contactName);
    for (var i = 0; i < rows.length; i++) {
      var name = getChatRowName(rows[i]);
      if (name && (name === contactName || toId(name) === cid)) {
        rows[i].click();
        setTimeout(function () { callback(true); }, 2000);
        return;
      }
    }
    callback(false);
  }

  function countSidebarProbeRead(contactName) {
    if (!canCountProbe(contactName)) return;
    markProbeCounted(contactName);
    log('Sidebar probe read for "' + contactName + '" — counting +1');
    debugInfo.lastEvent = 'PROBE READ (sidebar): ' + contactName + ' @ ' + new Date().toLocaleTimeString();
    updateDebugOverlay();
    directCountProbeRead(contactName).then(function (total) {
      refreshBadge();
      flashBadge('🎯 ' + contactName + ' opened your chat! (#' + total + ')');
    });
    if (autoProbeEnabled) {
      pendingProbes[contactName] = true;
      log('Probe: queued pending for "' + contactName + '"');
      if (currentChat === contactName) {
        delete pendingProbes[contactName];
        setTimeout(function () { sendProbeMessage(contactName); }, 2000);
      } else {
        navigateAndSendProbe(contactName);
      }
    }
  }

  function navigateAndSendProbe(contactName) {
    if (_stealthRunning) {
      log('Navigate: stealth check running, defer probe send');
      pendingProbes[contactName] = true;
      return;
    }
    log('Navigate: opening "' + contactName + '" to send probe...');
    var prevChat = currentChat;
    clickSidebarRow(contactName, function (ok) {
      if (!ok) {
        log('Navigate: could not find sidebar row for "' + contactName + '"');
        return;
      }
      var nowChat = getChatName();
      if (nowChat && toId(nowChat) === toId(contactName)) {
        delete pendingProbes[contactName];
        sendProbeMessage(nowChat);
        if (prevChat && toId(prevChat) !== toId(contactName)) {
          setTimeout(function () {
            clickSidebarRow(prevChat, function () {
              log('Navigate: returned to "' + prevChat + '"');
            });
          }, 5000);
        }
      } else {
        log('Navigate: click did not switch to "' + contactName + '"');
      }
    });
  }

  /* ── DEDICATED HEADER OBSERVER ──────────────────────────────────────
     Catches EVERY header change (status, last seen, typing, etc.)
  ────────────────────────────────────────────────────────────────────── */
  function attachHeaderObserver() {
    if (headerObserver) headerObserver.disconnect();
    var header = document.querySelector('#main header');
    if (!header) return;
    headerObserver = new MutationObserver(function () {
      pollStatus();
    });
    headerObserver.observe(header, {
      childList: true, subtree: true, characterData: true, attributes: true
    });
    log('Header observer attached');
  }

  /* ── AUTO TRACKING LINK ────────────────────────────────────────────────
     Intercepts the Send button click. Before each message is sent,
     it creates a tracking link via the server and appends a tiny
     invisible-looking URL at the end of the message. When the recipient
     taps/clicks the link, the server logs +1 count.
     Only works if tracking server is running and autoTrackLinks is on.
  ────────────────────────────────────────────────────────────────────── */
  var autoLinkEnabled = false;

  function loadAutoLinkSetting() {
    directGetSettings().then(function (s) {
      autoLinkEnabled = !!s.autoTrackLinks;
      autoProbeEnabled = !!s.autoProbeMessages;
      log('Settings loaded: autoProbe=' + autoProbeEnabled);
    });
    directGetProbes().then(function (p) {
      activeProbes = p;
      log('Probes loaded: ' + Object.keys(activeProbes).length + ' contacts');
    });
  }

  function saveProbes() {
    directSaveProbes(activeProbes);
  }

  function getComposeBox() {
    var main = document.querySelector('#main');
    if (!main) return null;
    return main.querySelector('[data-testid="conversation-compose-box-input"]') ||
           main.querySelector('div[contenteditable="true"][role="textbox"]') ||
           main.querySelector('div[contenteditable="true"]');
  }

  function getSendButton() {
    var main = document.querySelector('#main');
    if (!main) return null;

    var btn = main.querySelector('[data-testid="send"]');
    if (btn) return btn;

    btn = main.querySelector('[aria-label="Send"]');
    if (btn) return btn;

    var icon = main.querySelector('button span[data-icon="send"]');
    if (icon) return icon.closest('button');

    icon = main.querySelector('span[data-icon="send"]');
    if (icon) return icon.closest('button, div[role="button"]');

    return null;
  }

  function injectTrackingLink(composeBox, callback) {
    if (!currentChat || !autoLinkEnabled) { callback(); return; }

    send('CREATE_LINK', { contactName: currentChat, label: 'auto' }).then(function (r) {
      if (!r || !r.ok || !r.trackingUrl) {
        log('Auto-link: server unavailable, sending without link');
        callback();
        return;
      }

      var url = r.trackingUrl;
      var currentText = composeBox.textContent || '';

      var separator = currentText.length > 0 ? '\n' : '';
      var textToAppend = separator + url;

      composeBox.focus();
      document.execCommand('insertText', false, textToAppend);

      log('Auto-link injected:', url);
      setTimeout(callback, 100);
    }).catch(function () {
      callback();
    });
  }

  var sendIntercepted = false;

  function interceptSend() {
    if (sendIntercepted) return;
    var main = document.querySelector('#main');
    if (!main) return;

    main.addEventListener('click', function (e) {
      if (!autoLinkEnabled) return;

      var target = e.target;
      var sendBtn = target.closest('[data-testid="send"], [aria-label="Send"]');
      if (!sendBtn) {
        var icon = target.closest('span[data-icon="send"]');
        if (icon) sendBtn = icon.closest('button, div[role="button"]');
      }
      if (!sendBtn) return;

      var composeBox = getComposeBox();
      if (!composeBox) return;
      var text = (composeBox.textContent || '').trim();
      if (!text) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      injectTrackingLink(composeBox, function () {
        var realBtn = getSendButton();
        if (realBtn) {
          autoLinkEnabled = false;
          realBtn.click();
          setTimeout(function () { autoLinkEnabled = true; }, 500);
        }
      });
    }, true);

    main.addEventListener('keydown', function (e) {
      if (!autoLinkEnabled) return;
      if (e.key !== 'Enter' || e.shiftKey) return;

      var composeBox = getComposeBox();
      if (!composeBox) return;
      if (document.activeElement !== composeBox && !composeBox.contains(document.activeElement)) return;

      var text = (composeBox.textContent || '').trim();
      if (!text) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      injectTrackingLink(composeBox, function () {
        autoLinkEnabled = false;
        var enterEvent = new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
          bubbles: true, cancelable: true
        });
        composeBox.dispatchEvent(enterEvent);
        setTimeout(function () { autoLinkEnabled = true; }, 500);
      });
    }, true);

    sendIntercepted = true;
    log('Send button interceptor active (auto-tracking links)');
  }

  /* ── AUTO-PROBE SYSTEM ────────────────────────────────────────────────
     1. You open a chat → ONE probe '.' is sent (only if none pending)
     2. Probe sits there waiting (days, weeks — doesn't matter)
     3. Friend opens chat → blue tick on probe → count +1
     4. ONE new probe is sent (only when you are in that chat)
     5. Sidebar scanner detects probe read even when you're in another chat
  ────────────────────────────────────────────────────────────────────── */
  var PROBE_CHAR = '.';

  function sendProbeMessage(contactName) {
    if (probeSending) { log('Probe: already sending, skipping'); return; }
    if (!contactName) { log('Probe: no contact name'); return; }

    var currentName = getChatName();
    if (currentName !== contactName) {
      log('Probe: not in chat "' + contactName + '", skip');
      return;
    }

    if (activeProbes[contactName] && activeProbes[contactName].state !== 'read') {
      log('Probe: one already waiting for "' + contactName + '", NOT sending another');
      return;
    }

    probeSending = true;
    log('Probe: sending ONE for "' + contactName + '"');

    var composeBox = getComposeBox();
    if (!composeBox) {
      log('Probe: compose box not found, retrying in 2s');
      probeSending = false;
      setTimeout(function () { sendProbeMessage(contactName); }, 2000);
      return;
    }

    var prevAutoLink = autoLinkEnabled;
    autoLinkEnabled = false;
    var countBefore = getOutgoingMessages().length;

    composeBox.focus();
    composeBox.click();

    setTimeout(function () {
      composeBox.focus();
      document.execCommand('selectAll', false, null);
      document.execCommand('delete', false, null);
      document.execCommand('insertText', false, PROBE_CHAR);
      composeBox.dispatchEvent(new InputEvent('input', { bubbles: true, data: PROBE_CHAR }));
      log('Probe: "' + PROBE_CHAR + '" typed, waiting for Send button...');

      var sendAttempts = 0;
      var findSend = setInterval(function () {
        sendAttempts++;
        var sendBtn = getSendButton();
        if (sendBtn) {
          clearInterval(findSend);
          sendBtn.click();
          log('Probe: Send button clicked!');
          debugInfo.lastEvent = 'PROBE SENT @ ' + new Date().toLocaleTimeString();
          updateDebugOverlay();

          setTimeout(function () {
            var countAfter = getOutgoingMessages().length;
            log('Probe: msg count before=' + countBefore + ' after=' + countAfter);
            activeProbes[contactName] = { sentAt: Date.now(), state: 'sent' };
            saveProbes();
            autoLinkEnabled = prevAutoLink;
            probeSending = false;
            log('Probe: stored for "' + contactName + '" — now watching for blue ticks on last msg');
          }, 1500);

        } else if (sendAttempts >= 20) {
          clearInterval(findSend);
          log('Probe: Send button never appeared — send failed');
          autoLinkEnabled = prevAutoLink;
          probeSending = false;
        }
      }, 250);
    }, 600);
  }

  function maybeAutoProbe(contactName) {
    if (!autoProbeEnabled) return;
    if (probeSending) return;
    if (activeProbes[contactName] && activeProbes[contactName].state !== 'read') {
      log('Probe: already waiting for "' + contactName + '", no new probe');
      return;
    }
    sendProbeMessage(contactName);
  }

  /* ── DEDICATED PROBE STATE CHECKER ─────────────────────────────────────
     Runs every 2 seconds. Checks if the last outgoing message has blue
     ticks for any chat with a pending probe. Also verifies sidebar.
  ────────────────────────────────────────────────────────────────────── */
  function checkProbeStates() {
    var names = Object.keys(activeProbes);
    var anyPending = false;
    for (var n = 0; n < names.length; n++) {
      var name = names[n];
      var probe = activeProbes[name];
      if (!probe || probe.state === 'read') continue;
      anyPending = true;
      if (probeSending) continue;
      if (Date.now() - probe.sentAt < 5000) continue;
      if (!canCountProbe(name)) continue;

      if (currentChat === name || toId(currentChat || '') === toId(name)) {
        var outgoing = getOutgoingMessages();
        if (outgoing.length > 0) {
          var lastTick = getTickState(outgoing[outgoing.length - 1]);
          if (lastTick === 'read') {
            log('ProbeChecker: PROBE READ (last msg blue) for "' + name + '"');
            activeProbes[name].state = 'read';
            saveProbes();
            markProbeCounted(name);
            debugInfo.lastEvent = 'PROBE READ (checker) @ ' + new Date().toLocaleTimeString();
            updateDebugOverlay();
            (function (contactName) {
              directCountProbeRead(contactName).then(function (total) {
                refreshBadge();
                flashBadge('🎯 ' + contactName + ' opened your chat! (#' + total + ')');
              });
            })(name);
            if (autoProbeEnabled) {
              (function (contactName) {
                setTimeout(function () { sendProbeMessage(contactName); }, 3000);
              })(name);
            }
          }
        }
      }
    }
    if (anyPending) bottomUpTickScan();
  }

  /* ── DEBUG OVERLAY ──────────────────────────────────────────────────── */
  function updateDebugOverlay() {
    var el = document.getElementById('wa-debug-info');
    if (!el) return;
    var p = currentChat ? activeProbes[currentChat] : null;
    var probeInfo = p
      ? (p.state + ' (' + Math.round((Date.now() - p.sentAt) / 1000) + 's ago)')
      : 'none';
    var lastOutTick = '-';
    if (currentChat) {
      var _outs = getOutgoingMessages();
      if (_outs.length > 0) lastOutTick = getTickState(_outs[_outs.length - 1]) || '?';
    }
    el.innerHTML =
      '<b>Chat:</b> ' + esc(currentChat || '-') +
      ' | <b>St:</b> ' + esc(debugInfo.status) +
      ' | <b>Out:</b> ' + debugInfo.outgoing +
      ' | <b>LastTick:</b> ' + esc(lastOutTick) +
      '<br><b>Probe:</b> ' + esc(probeInfo) +
      ' | <b>Sidebar:</b> r=' + _sidebarStats.rows + ' n=' + _sidebarStats.names + ' t=' + _sidebarStats.ticks + ' p=' + _sidebarStats.pending +
      ' | <b>Stealth:</b> ' + (_stealthRunning ? 'RUNNING' : 'idle') +
      '<br><b>Last:</b> ' + esc(debugInfo.lastEvent);
  }

  /* ── BADGE ─────────────────────────────────────────────────────────── */
  function injectBadge() {
    if (document.getElementById('wa-tracker-badge')) return;
    var b = document.createElement('div');
    b.id = 'wa-tracker-badge';
    b.innerHTML =
      '<div style="display:flex;align-items:center;gap:6px">' +
        '<div class="wa-tracker-dot"></div>' +
        '<span id="wa-badge-label">Tracker ACTIVE</span>' +
      '</div>' +
      '<div id="wa-badge-counts"></div>' +
      '<div id="wa-debug-info" style="font-size:9px;color:rgba(255,255,255,.6);margin-top:4px;line-height:1.3;max-width:280px;word-break:break-all"></div>';
    b.addEventListener('click', togglePanel);
    document.body.appendChild(b);
    log('Badge injected');
  }

  function refreshBadge() {
    directGetDB().then(function (data) {
      var c = data && data.contacts ? data.contacts[toId(currentChat)] : null;
      var el = document.getElementById('wa-badge-counts');
      if (!el) return;
      if (!c) { el.innerHTML = '<span class="wa-bc-item">waiting…</span>'; return; }
      var st = c.statusOpens || 0, bt = c.blueTickOpens || 0, lk = c.linkOpens || 0;
      var total = st + bt + lk;
      el.innerHTML =
        '<span class="wa-bc-item wa-bc-total">' + total + ' opens</span>' +
        '<span class="wa-bc-item wa-bc-ty">🟢 ' + st + '</span>' +
        '<span class="wa-bc-item wa-bc-bt">✓✓ ' + bt + '</span>' +
        (lk > 0 ? '<span class="wa-bc-item wa-bc-lk">🔗 ' + lk + '</span>' : '');
      updateDebugOverlay();
    });
  }

  function flashBadge(text) {
    var lbl = document.getElementById('wa-badge-label');
    if (!lbl) return;
    lbl.textContent = text;
    lbl.style.color = '#ffd';
    setTimeout(function () { lbl.textContent = 'Tracker ACTIVE'; lbl.style.color = ''; }, 3500);
  }

  /* ── PANEL ─────────────────────────────────────────────────────────── */
  function togglePanel() {
    var p = document.getElementById('wa-tracker-panel');
    if (p) { p.remove(); return; }
    var panel = document.createElement('div');
    panel.id = 'wa-tracker-panel';
    panel.innerHTML =
      '<div class="wa-panel-header">' +
        '<h2>Chat Open Tracker</h2>' +
        '<button id="wa-panel-close">&times;</button>' +
      '</div>' +
      '<div class="wa-panel-tabs">' +
        '<button class="wa-tab active" data-tab="opens">Opens</button>' +
        '<button class="wa-tab" data-tab="links">Links</button>' +
        '<button class="wa-tab" data-tab="timeline">Timeline</button>' +
        '<button class="wa-tab" data-tab="messages">Messages</button>' +
        '<button class="wa-tab" data-tab="settings">Settings</button>' +
      '</div>' +
      '<div id="wa-panel-content" class="wa-panel-content"><div class="wa-loading">Loading…</div></div>';
    document.body.appendChild(panel);
    document.getElementById('wa-panel-close').addEventListener('click', function () { panel.remove(); });
    panel.querySelectorAll('.wa-tab').forEach(function (t) {
      t.addEventListener('click', function () {
        panel.querySelectorAll('.wa-tab').forEach(function (x) { x.classList.remove('active'); });
        t.classList.add('active');
        loadTab(t.dataset.tab);
      });
    });
    loadTab('opens');
  }

  function loadTab(tab) {
    var box = document.getElementById('wa-panel-content');
    if (!box) return;
    box.innerHTML = '<div class="wa-loading">Loading…</div>';
    Promise.all([directGetDB(), directGetSettings()]).then(function (results) {
      var data = results[0];
      var settings = results[1];
      var box2 = document.getElementById('wa-panel-content');
      if (!box2) return;
      if (tab === 'opens')    tabOpens(box2, data);
      if (tab === 'links')    tabLinks(box2, data, settings);
      if (tab === 'timeline') tabTimeline(box2, data);
      if (tab === 'messages') tabMessages(box2, data);
      if (tab === 'settings') tabSettings(box2, settings);
    });
  }

  /* ── TAB: Opens ────────────────────────────────────────────────────── */
  function tabOpens(box, data) {
    var contacts = Object.values(data.contacts || {});
    var total = function (c) { return (c.statusOpens || 0) + (c.blueTickOpens || 0) + (c.linkOpens || 0); };
    var sorted = contacts.slice().sort(function (a, b) { return total(b) - total(a); });
    var sumST = 0, sumBT = 0, sumLK = 0;
    contacts.forEach(function (c) { sumST += c.statusOpens || 0; sumBT += c.blueTickOpens || 0; sumLK += c.linkOpens || 0; });
    var grand = sumST + sumBT + sumLK;

    box.innerHTML =
      '<div class="wa-info-box" style="background:#e8f5e9;border:1px solid #c8e6c9">' +
        '<strong style="color:#2e7d32">Auto-Probe is ' + (autoProbeEnabled ? 'ON' : 'OFF') + '</strong> ' +
        (autoProbeEnabled
          ? 'ONE invisible char sent per chat. Waits until friend opens (blue tick = +1). Then sends ONE new probe. No timer, no spam.'
          : 'Enable Auto-Probe in Settings to detect every chat open.') +
      '</div>' +
      '<div class="wa-signal-legend">' +
        '<div class="wa-signal-row wa-sig-ty">' +
          '<span class="wa-sig-icon">🟢</span>' +
          '<div class="wa-sig-info">' +
            '<strong>Status / Typing / Incoming Messages</strong>' +
            '<span>Typing & recording = 100% in your chat. Online, last seen changes, and incoming messages also counted.</span>' +
          '</div>' +
        '</div>' +
        '<div class="wa-signal-row wa-sig-bt">' +
          '<span class="wa-sig-icon">✓✓</span>' +
          '<div class="wa-sig-info">' +
            '<strong>Blue Tick (Message Read)</strong>' +
            '<span>Ticks turn blue = they read it. One-time per message.</span>' +
          '</div>' +
        '</div>' +
        '<div class="wa-signal-row wa-sig-lk">' +
          '<span class="wa-sig-icon">🔗</span>' +
          '<div class="wa-sig-info">' +
            '<strong>Tracking Links (BEST for repeated opens)</strong>' +
            '<span>Send a tracking link. Every tap = +1. Only way to count every single open.</span>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="wa-stats-grid" style="grid-template-columns:1fr 1fr 1fr 1fr">' +
        '<div class="wa-stat-card wa-stat-big"><div class="wa-stat-number">' + grand + '</div><div class="wa-stat-label">Total Opens</div></div>' +
        '<div class="wa-stat-card wa-sig-ty-card"><div class="wa-stat-number">' + sumST + '</div><div class="wa-stat-label">Status</div></div>' +
        '<div class="wa-stat-card wa-sig-bt-card"><div class="wa-stat-number">' + sumBT + '</div><div class="wa-stat-label">Blue Tick</div></div>' +
        '<div class="wa-stat-card wa-sig-lk-card"><div class="wa-stat-number">' + sumLK + '</div><div class="wa-stat-label">Links</div></div>' +
      '</div>' +
      '<h3 class="wa-section-title">Per Contact</h3>' +
      '<div class="wa-contacts-list">' +
        (sorted.length === 0 ? '<p class="wa-empty">Open any chat to start tracking</p>' : '') +
        sorted.map(function (c) {
          var probe = activeProbes[c.name];
          var probeLabel = !probe ? '' :
            probe.state === 'read' ? '<span class="wa-probe-st wa-probe-read">Probe read</span>' :
            probe.state === 'delivered' ? '<span class="wa-probe-st wa-probe-wait">Probe waiting...</span>' :
            '<span class="wa-probe-st wa-probe-sent">Probe sent</span>';
          return '<div class="wa-contact-card" data-cid="' + c.id + '">' +
            '<div class="wa-contact-avatar">' + initials(c.name) + '</div>' +
            '<div class="wa-contact-details">' +
              '<div class="wa-contact-name">' + esc(c.name) + '</div>' +
              '<div class="wa-contact-meta">' +
                '<span class="wa-badge wa-sig-ty-badge">🟢 ' + (c.statusOpens || 0) + '</span>' +
                '<span class="wa-badge wa-sig-bt-badge">✓✓ ' + (c.blueTickOpens || 0) + '</span>' +
                (c.linkOpens ? '<span class="wa-badge wa-sig-lk-badge">🔗 ' + c.linkOpens + '</span>' : '') +
              '</div>' +
              probeLabel +
              '<div class="wa-contact-sub">Last: ' + (c.lastOpenAt ? fmtRel(c.lastOpenAt) : 'never') + '</div>' +
            '</div>' +
            '<div style="display:flex;flex-direction:column;align-items:center;gap:4px">' +
              '<div class="wa-open-count">' + total(c) + '</div>' +
              '<button class="wa-btn wa-btn-probe" data-name="' + esc(c.name) + '" title="Send probe message to detect next chat open">Probe</button>' +
            '</div>' +
          '</div>';
        }).join('') +
      '</div>';
    box.querySelectorAll('.wa-contact-card').forEach(function (card) {
      card.addEventListener('click', function (e) {
        if (e.target.closest('.wa-btn-probe')) return;
        showDetail(box, data, card.dataset.cid);
      });
    });
    box.querySelectorAll('.wa-btn-probe').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var name = btn.dataset.name;
        if (!name) return;
        var currentName = getChatName();
        if (currentName !== name) {
          toast('Open "' + name + '"\'s chat first, then click Probe');
          return;
        }
        sendProbeMessage(name);
        toast('Sending probe to ' + name + '...');
      });
    });
  }

  function showDetail(box, data, cid) {
    var c = data.contacts[cid]; if (!c) return;
    var events = (c.events || []).slice().sort(function (a, b) { return b.at - a.at; });
    var total = (c.statusOpens || 0) + (c.blueTickOpens || 0) + (c.linkOpens || 0);
    var hourly = new Array(24).fill(0);
    events.forEach(function (e) { hourly[new Date(e.at).getHours()]++; });
    var maxH = Math.max.apply(null, hourly.concat([1]));
    box.innerHTML =
      '<button class="wa-back-btn" id="wa-back">&larr; Back</button>' +
      '<div class="wa-detail-header"><div class="wa-detail-avatar">' + initials(c.name) + '</div>' +
        '<h3>' + esc(c.name) + '</h3><p>Since ' + fmtDate(c.firstSeen) + '</p></div>' +
      '<div class="wa-stats-grid" style="grid-template-columns:1fr 1fr 1fr 1fr">' +
        '<div class="wa-stat-card wa-stat-big"><div class="wa-stat-number">' + total + '</div><div class="wa-stat-label">Total</div></div>' +
        '<div class="wa-stat-card wa-sig-ty-card"><div class="wa-stat-number">' + (c.statusOpens || 0) + '</div><div class="wa-stat-label">Status</div></div>' +
        '<div class="wa-stat-card wa-sig-bt-card"><div class="wa-stat-number">' + (c.blueTickOpens || 0) + '</div><div class="wa-stat-label">Blue Tick</div></div>' +
        '<div class="wa-stat-card wa-sig-lk-card"><div class="wa-stat-number">' + (c.linkOpens || 0) + '</div><div class="wa-stat-label">Links</div></div>' +
      '</div>' +
      '<h4>Activity by Hour</h4>' +
      '<div class="wa-hourly-chart">' + hourly.map(function (n, h) {
        return '<div class="wa-hour-bar" title="' + h + ':00 — ' + n + '"><div class="wa-hour-fill" style="height:' + (n / maxH * 100) + '%"></div><span class="wa-hour-label">' + h + '</span></div>';
      }).join('') + '</div>' +
      '<h4>Events (' + events.length + ')</h4>' +
      '<div class="wa-opens-list">' +
        (events.length === 0 ? '<p class="wa-empty">No events yet</p>' : '') +
        events.map(function (e) {
          return '<div class="wa-open-item wa-ev-' + (e.kind || e.type) + '"><div class="wa-ev-icon">' + evIcon(e.type) + '</div>' +
            '<div class="wa-open-info"><div class="wa-open-time">' + fmtDateTime(e.at) + '</div>' +
            '<div class="wa-open-meta">' + evLabel(e.type, e.kind) + (e.count ? ' — ' + e.count + ' msgs' : '') + '</div></div></div>';
        }).join('') +
      '</div>';
    document.getElementById('wa-back').addEventListener('click', function () { loadTab('opens'); });
  }

  /* ── TAB: Links ────────────────────────────────────────────────────── */
  var _linkRefreshTimer = null;
  function tabLinks(box, data, settings) {
    var serverUrl = (settings.serverUrl || 'http://localhost:3847').replace(/\/+$/, '');
    var chatName = currentChat || '';
    box.innerHTML =
      '<div class="wa-info-box"><strong>🔗 Tracking Links — Guaranteed Detection</strong>' +
        'This is the ONLY way to count every single chat open. Create a link, send it in chat. ' +
        'Every time they tap it = +1 count. Requires the tracking server running (node server/server.js).</div>' +
      '<div class="wa-create-link-form"><h4>Create New Tracking Link</h4>' +
        '<div class="wa-form-row">' +
          '<input type="text" id="wa-link-contact" class="wa-input" style="flex:1" placeholder="Contact name" value="' + esc(chatName) + '"/>' +
          '<button id="wa-link-create" class="wa-btn wa-btn-primary">Create Link</button>' +
        '</div><div id="wa-link-result" style="margin-top:8px"></div></div>' +
      '<div id="wa-link-status" style="font-size:11px;color:#888;margin-bottom:8px">Loading…</div>' +
      '<div id="wa-links-list" class="wa-links-list"></div>';
    document.getElementById('wa-link-create').addEventListener('click', function () {
      var name = (document.getElementById('wa-link-contact').value || '').trim();
      if (!name) { toast('Enter a contact name'); return; }
      var resultEl = document.getElementById('wa-link-result');
      resultEl.innerHTML = '<span style="color:#888">Creating…</span>';
      send('CREATE_LINK', { contactName: name }).then(function (r) {
        if (!r || !r.ok) { resultEl.innerHTML = '<span class="wa-error-text">' + esc(r && r.error || 'Failed') + '</span>'; return; }
        resultEl.innerHTML = '<div class="wa-link-created"><input type="text" class="wa-input wa-input-wide wa-link-input" value="' + esc(r.trackingUrl) + '" readonly/>' +
          '<button class="wa-copy-btn" id="wa-copy-new-link">Copy</button></div><div class="wa-ok" style="margin-top:4px">Link created! Send it in the chat.</div>';
        document.getElementById('wa-copy-new-link').addEventListener('click', function () {
          navigator.clipboard.writeText(r.trackingUrl).then(function () { toast('Copied!'); });
        });
        refreshLinksList(serverUrl);
      });
    });
    refreshLinksList(serverUrl);
    if (_linkRefreshTimer) clearInterval(_linkRefreshTimer);
    _linkRefreshTimer = setInterval(function () {
      var panel = document.getElementById('wa-tracker-panel');
      if (!panel) { clearInterval(_linkRefreshTimer); _linkRefreshTimer = null; return; }
      var activeTab = panel.querySelector('.wa-tab.active');
      if (activeTab && activeTab.dataset.tab === 'links') refreshLinksList(serverUrl);
      else { clearInterval(_linkRefreshTimer); _linkRefreshTimer = null; }
    }, LINK_REFRESH_MS);
  }

  function refreshLinksList(serverUrl) {
    send('GET_LINK_STATS').then(function (r) {
      var statusEl = document.getElementById('wa-link-status');
      var listEl = document.getElementById('wa-links-list');
      if (!statusEl || !listEl) return;
      if (!r || !r.ok) { statusEl.innerHTML = '<span class="wa-error-text">Server unreachable — run: node server/server.js</span>'; listEl.innerHTML = ''; return; }
      var serverData = r.data;
      if (!serverData || !serverData.success) { statusEl.innerHTML = '<span class="wa-error-text">Server error</span>'; return; }
      var stats = serverData.stats || {}, allLinks = [], contacts = Object.keys(stats);
      for (var ci = 0; ci < contacts.length; ci++) {
        var links = stats[contacts[ci]].links || [];
        for (var li = 0; li < links.length; li++) allLinks.push(Object.assign({ contactName: contacts[ci] }, links[li]));
      }
      allLinks.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      statusEl.innerHTML = '<span class="wa-ok">Server connected — ' + allLinks.length + ' link(s)</span>';
      if (!allLinks.length) { listEl.innerHTML = '<p class="wa-empty">No tracking links yet.</p>'; return; }
      listEl.innerHTML = allLinks.map(function (link) {
        var linkUrl = serverUrl + '/t/' + link.id;
        return '<div class="wa-link-card"><div class="wa-link-info"><div class="wa-link-contact">' + esc(link.contactName) + '</div>' +
          '<div class="wa-link-url" title="' + esc(linkUrl) + '">' + esc(linkUrl) + '</div>' +
          '<div class="wa-link-meta">Created ' + fmtRel(link.createdAt) + (link.lastVisit ? ' · Last ' + fmtRel(link.lastVisit) : '') + '</div></div>' +
          '<div class="wa-link-opens"><div class="wa-link-count">' + (link.openCount || 0) + '</div><div class="wa-link-count-label">opens</div></div>' +
          '<button class="wa-copy-btn wa-copy-link" data-url="' + esc(linkUrl) + '">Copy</button></div>';
      }).join('');
      listEl.querySelectorAll('.wa-copy-link').forEach(function (btn) {
        btn.addEventListener('click', function () { navigator.clipboard.writeText(btn.dataset.url).then(function () { toast('Copied!'); }); });
      });
    });
  }

  /* ── TAB: Timeline ─────────────────────────────────────────────────── */
  function tabTimeline(box, data) {
    var all = [];
    Object.values(data.contacts || {}).forEach(function (c) {
      (c.events || []).forEach(function (e) { all.push(Object.assign({}, e, { contactName: c.name })); });
    });
    all.sort(function (a, b) { return b.at - a.at; });
    var grouped = {};
    all.slice(0, 300).forEach(function (e) { var dk = fmtDate(e.at); if (!grouped[dk]) grouped[dk] = []; grouped[dk].push(e); });
    box.innerHTML = '<div class="wa-timeline">' +
      (all.length === 0 ? '<p class="wa-empty">No events yet</p>' : '') +
      Object.keys(grouped).map(function (date) {
        return '<div class="wa-timeline-date">' + date + '</div>' +
          grouped[date].map(function (e) {
            return '<div class="wa-timeline-item"><div class="wa-timeline-dot wa-tdot-' + (e.kind || e.type) + '"></div>' +
              '<div class="wa-timeline-content"><strong>' + esc(e.contactName) + '</strong>' +
              '<span>' + evLabel(e.type, e.kind) + '</span><time>' + fmtTimeOnly(e.at) + '</time></div></div>';
          }).join('');
      }).join('') + '</div>';
  }

  /* ── TAB: Messages ─────────────────────────────────────────────────── */
  function tabMessages(box, data) {
    var all = [];
    Object.values(data.contacts || {}).forEach(function (c) {
      Object.keys(c.messages || {}).forEach(function (id) { all.push(Object.assign({ contact: c.name, id: id }, c.messages[id])); });
    });
    all.sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
    var rC = all.filter(function (m) { return m.state === 'read'; }).length;
    var dC = all.filter(function (m) { return m.state === 'delivered'; }).length;
    var sC = all.filter(function (m) { return m.state === 'sent'; }).length;
    box.innerHTML =
      '<div class="wa-stats-grid" style="grid-template-columns:1fr 1fr 1fr">' +
        '<div class="wa-stat-card wa-sig-bt-card"><div class="wa-stat-number">' + rC + '</div><div class="wa-stat-label">Read</div></div>' +
        '<div class="wa-stat-card"><div class="wa-stat-number">' + dC + '</div><div class="wa-stat-label">Delivered</div></div>' +
        '<div class="wa-stat-card"><div class="wa-stat-number">' + sC + '</div><div class="wa-stat-label">Sent</div></div>' +
      '</div>' +
      '<div class="wa-msg-list">' + all.slice(0, 200).map(function (m) {
        return '<div class="wa-msg-item"><div class="wa-msg-state wa-st-' + m.state + '">' +
          (m.state === 'read' ? '✓✓🔵' : m.state === 'delivered' ? '✓✓' : '✓') + '</div>' +
          '<div class="wa-msg-info"><div class="wa-msg-contact">' + esc(m.contact) + '</div></div>' +
          '<div class="wa-msg-time">' + fmtRel(m.updatedAt) + '</div></div>';
      }).join('') + '</div>';
  }

  /* ── TAB: Settings ─────────────────────────────────────────────────── */
  function tabSettings(box, s) {
    box.innerHTML =
      '<div class="wa-settings">' +
        '<div class="wa-setting-group"><h4>Detection</h4>' +
          '<div class="wa-setting-item">' +
            '<label>Cooldown (seconds): <input type="number" id="s-cool" value="' + Math.round((s.statusCooldown || 1000) / 1000) + '" min="1" max="60" class="wa-input" style="width:60px"/></label>' +
            '<div style="font-size:10px;color:#888;margin-top:2px">Lower = more sensitive (default: 1)</div></div>' +
          '<div class="wa-setting-item"><label><input type="checkbox" id="s-notify" ' + (s.notifyOnStatus !== false ? 'checked' : '') + '/> Notify on status/typing/incoming</label></div>' +
          '<div class="wa-setting-item"><label><input type="checkbox" id="s-notifyRead" ' + (s.notifyOnRead ? 'checked' : '') + '/> Notify on blue tick</label></div>' +
          '<div class="wa-setting-item"><label><input type="checkbox" id="s-autolink" ' + (s.autoTrackLinks ? 'checked' : '') + '/> Auto-append tracking link to every message</label>' +
            '<div style="font-size:10px;color:#e65100;margin-top:2px">Appends a short URL to each message you send. Requires tracking server running.</div></div>' +
          '<div class="wa-setting-item"><label><input type="checkbox" id="s-autoprobe" ' + (s.autoProbeMessages ? 'checked' : '') + '/> Auto-Probe: detect EVERY chat open</label>' +
            '<div style="font-size:10px;color:#c62828;margin-top:2px;font-weight:600">Sends ONE invisible char. Waits until friend opens chat (blue tick = +1). Then sends ONE new probe. No timer, no spam.</div></div></div>' +
        '<div class="wa-setting-group"><h4>Tracking Server</h4>' +
          '<div class="wa-setting-item"><label>Server URL:</label>' +
            '<input type="text" id="s-server-url" class="wa-input wa-input-wide" value="' + esc(s.serverUrl || 'http://localhost:3847') + '" placeholder="http://localhost:3847"/>' +
            '<div style="font-size:10px;color:#888;margin-top:2px">Use ngrok URL for tracking links to work from other phones</div></div>' +
          '<div class="wa-setting-item"><button id="s-test-server" class="wa-btn wa-btn-secondary" style="margin-top:4px">Test Connection</button>' +
            '<span id="s-server-status" style="margin-left:8px;font-size:12px"></span></div></div>' +
        '<div class="wa-settings-actions">' +
          '<button id="s-save" class="wa-btn wa-btn-primary">Save</button>' +
          '<button id="s-export" class="wa-btn wa-btn-secondary">Export</button>' +
          '<button id="s-clear" class="wa-btn wa-btn-danger">Clear All</button></div></div>';
    document.getElementById('s-save').addEventListener('click', function () {
      var newAutoLink = document.getElementById('s-autolink').checked;
      var newAutoProbe = document.getElementById('s-autoprobe').checked;
      var newSettings = {
        statusCooldown: (+document.getElementById('s-cool').value || 1) * 1000,
        notifyOnStatus: document.getElementById('s-notify').checked,
        notifyOnRead: document.getElementById('s-notifyRead').checked,
        serverUrl: (document.getElementById('s-server-url').value || '').trim() || 'http://localhost:3847',
        autoTrackLinks: newAutoLink,
        autoProbeMessages: newAutoProbe
      };
      var o = {}; o[CS_SETTINGS_KEY] = newSettings; storageSet(o);
      autoLinkEnabled = newAutoLink;
      autoProbeEnabled = newAutoProbe;
      toast('Saved');
    });
    document.getElementById('s-test-server').addEventListener('click', function () {
      var statusSpan = document.getElementById('s-server-status');
      var url = (document.getElementById('s-server-url').value || '').trim().replace(/\/+$/, '');
      if (!url) { statusSpan.innerHTML = '<span class="wa-error-text">Enter a URL</span>'; return; }
      statusSpan.innerHTML = '<span style="color:#888">Testing…</span>';
      fetch(url + '/api/ping').then(function (resp) { return resp.json(); }).then(function (json) {
        statusSpan.innerHTML = json.status === 'ok' ? '<span class="wa-ok">Connected! ' + json.links + ' link(s)</span>' : '<span class="wa-error-text">Unexpected response</span>';
      }).catch(function () { statusSpan.innerHTML = '<span class="wa-error-text">Cannot reach server</span>'; });
    });
    document.getElementById('s-export').addEventListener('click', function () {
      send('EXPORT_DATA').then(function (r) {
        if (r && r.ok) { var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(r.data, null, 2)])); a.download = 'wa-tracker-' + new Date().toISOString().split('T')[0] + '.json'; a.click(); toast('Exported'); }
      });
    });
    document.getElementById('s-clear').addEventListener('click', function () {
      if (confirm('Delete ALL tracking data?')) {
        directSaveDB({ contacts: {} });
        directSaveTickStates({});
        directSaveSidebarStates({});
        directSaveProbes({});
        activeProbes = {};
        sidebarStates = {};
        msgStates = {};
        toast('Cleared');
        loadTab('opens');
      }
    });
  }

  /* ── UTILS ─────────────────────────────────────────────────────────── */
  function esc(s) { var d = document.createElement('div'); d.textContent = s || ''; return d.innerHTML; }
  function initials(n) { return (n || '?').split(' ').map(function (w) { return w[0]; }).join('').substring(0, 2).toUpperCase(); }
  function evIcon(t) { return t === 'status' ? '🟢' : t === 'blue_tick' ? '✓✓' : t === 'link_open' ? '🔗' : '•'; }
  function evLabel(t, kind) {
    if (t === 'status') {
      if (kind === 'typing') return 'Typing — confirmed in your chat';
      if (kind === 'recording') return 'Recording — confirmed in your chat';
      if (kind === 'new_message') return 'Sent you a message';
      if (kind === 'probe_read') return 'Opened chat — probe read';
      return 'Activity detected';
    }
    if (t === 'link_open') return 'Opened tracking link';
    return t === 'blue_tick' ? 'Read your message — blue tick' : t;
  }
  function fmtRel(ts) { if (!ts) return 'never'; var d = Date.now() - ts; if (d < 60000) return 'just now'; if (d < 3600000) return Math.floor(d / 60000) + 'm ago'; if (d < 86400000) return Math.floor(d / 3600000) + 'h ago'; return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); }
  function fmtDate(ts) { return new Date(ts).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }); }
  function fmtTimeOnly(ts) { return new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  function fmtDateTime(ts) { return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' + new Date(ts).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  function toast(msg) { var old = document.querySelector('.wa-toast'); if (old) old.remove(); var t = document.createElement('div'); t.className = 'wa-toast'; t.textContent = msg; document.body.appendChild(t); setTimeout(function () { t.remove(); }, 3000); }

  /* ── OBSERVER + INIT ───────────────────────────────────────────────── */
  function setupObserver() {
    try {
      var obs = new MutationObserver(function () { pollStatus(); scanMessages(); });
      obs.observe(document.querySelector('#app') || document.body, {
        childList: true, subtree: true, characterData: true, attributes: true
      });
      log('Global MutationObserver attached');
    } catch (e) { log('MutationObserver error:', e.message); }
  }

  function keepSwAlive() {
    if (_dead) return;
    try {
      var port = chrome.runtime.connect({ name: 'keepalive' });
      port.onDisconnect.addListener(function () {
        if (!_dead) setTimeout(keepSwAlive, 2000);
      });
    } catch (e) {
      if (!_dead) setTimeout(keepSwAlive, 3000);
    }
  }

  function startTrackers() {
    log('Starting all trackers');
    keepSwAlive();
    injectBadge();
    setupObserver();
    loadSidebarStates();
    loadAutoLinkSetting();
    interceptSend();
    _intervals.push(setInterval(pollStatus,            POLL_MS));
    _intervals.push(setInterval(scanMessages,          MSG_POLL_MS));
    _intervals.push(setInterval(scanSidebar,           SIDEBAR_POLL_MS));
    _intervals.push(setInterval(checkIncomingMessages, INCOMING_POLL_MS));
    _intervals.push(setInterval(checkProbeStates,       2000));
    _intervals.push(setInterval(stealthProbeCheck,     STEALTH_INTERVAL));
    _intervals.push(setInterval(refreshBadge,          5000));
    _intervals.push(setInterval(updateDebugOverlay,    1500));
  }

  function init() {
    if (isInit) return;
    isInit = true;
    log('Waiting for WhatsApp Web…');
    var attempts = 0;
    var wait = setInterval(function () {
      attempts++;
      var app = document.querySelector('#app');
      if (!app && attempts < 60) return;
      var hasContent = app && document.querySelector(
        '#main, [role="grid"], [data-testid="chat-list"], [data-testid="chatlist-header"], #pane-side, [data-testid="default-user"]'
      );
      if (hasContent || attempts >= 8) {
        clearInterval(wait);
        log('WhatsApp Web detected (attempt ' + attempts + ')');
        startTrackers();
      }
    }, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
