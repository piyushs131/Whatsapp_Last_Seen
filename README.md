# WhatsApp Chat Tracker

Track **how many times** someone opens your WhatsApp chat. **Only you** need this extension and the server — the other user needs nothing.

- A **tracking link is added automatically to every message** you send. When they click that link (on any device), the server counts it.
- You can still type your message as usual; the link is inserted automatically so each send includes it. After each send, the link is inserted again for the next message.

## Two Counting Methods

### Method 1: Blue-Tick Counting (built into extension)

When you send a message, it goes through three states:

```
Sent (single grey check)  →  Delivered (double grey check)  →  Read (double BLUE check)
```

The transition from **grey to blue** can ONLY happen when the recipient opens your chat. This is not a guess — it is a hard technical fact enforced by WhatsApp's protocol. There is no other mechanism that causes this.

**How it counts:**
- The extension tracks every outgoing message's tick state individually
- When message #1 goes blue at 10:00 AM → that's **Open #1**
- When messages #2, #3, #4 all go blue at the same instant → that's still **Open #1** (batch detection)
- When message #5 goes blue at 3:00 PM → that's **Open #2**
- Multiple messages read within 3 seconds = ONE open (not N opens)

**Limitation:** Each message can only transition to blue ONCE. To detect re-opens, you need to send new messages. Each new message is a fresh sensor.

### Method 2: Tracking link (auto-added to every message)

1. You run the tracking server and use the extension.
2. **The extension automatically adds a tracking link to every message** you send — when you open a chat, the link is inserted; after each send, it is inserted again for the next message.
3. The other user does **not** need the extension or any app. They just get your message (with the link).
4. Every time they **click** the link (e.g. on phone or desktop), the server gets the request and counts it. Count = how many times they opened that link (your message).

**Note:** The link loads only when they **click** it. WhatsApp does not load links when someone only opens the chat (no hidden image that reloads on open). So the count is “link opens,” which is how many times they opened your message.

## Setup

### Step 1: Install the Chrome Extension

1. Open `chrome://extensions/`
2. Enable **Developer mode** (toggle in top-right)
3. Click **Load unpacked**
4. Select the `whatsapp_last_seen` folder
5. Open [web.whatsapp.com](https://web.whatsapp.com)

### Step 2: Start the Tracking Server (for Method 2)

```bash
cd server
npm install
npm start
```

The server runs at `http://localhost:3847`. Keep it running while you want to track link opens.

**For remote access** (so links work when the contact is on their phone):
- Deploy the server to a cloud service (Render, Railway, Vercel, etc.)
- Or use a tunnel like [ngrok](https://ngrok.com): `ngrok http 3847`
- Update the server URL in the extension settings

## Usage

### Blue-Tick Tracking (automatic)

1. Open WhatsApp Web
2. Open a chat and send messages
3. The extension automatically monitors every outgoing message
4. When messages turn blue → the count increments
5. Click the green "Tracker Active" badge to see the dashboard

### Tracking Link Counting

1. Click the badge → go to "Tracking Links" tab
2. Enter the contact name and a label (e.g., "Check this out!")
3. Click "Create Link" → copy the URL
4. Paste the URL into a WhatsApp message and send it
5. Every time the contact clicks the link, the server counts it

## Dashboard Tabs

| Tab | What It Shows |
|-----|--------------|
| **Chat Opens** | Total confirmed opens per contact (blue-tick + link) |
| **Tracking Links** | Create/manage tracking links, see click counts |
| **Message States** | Every tracked message and its sent→delivered→read history |
| **Settings** | Server URL, notifications, data export/clear |

## Architecture

```
┌────────────────────────────────────────────────────────┐
│ Chrome Extension                                       │
│ ┌────────────────────────────────────────────────────┐ │
│ │ content.js                                         │ │
│ │ ├─ Scans every outgoing message's tick state       │ │
│ │ ├─ Detects grey→blue transitions (definitive open) │ │
│ │ ├─ Batches simultaneous reads (3s window)          │ │
│ │ ├─ MutationObserver for instant detection          │ │
│ │ └─ In-page dashboard UI                            │ │
│ └──────────────────┬─────────────────────────────────┘ │
│                    │                                   │
│ ┌──────────────────▼─────────────────────────────────┐ │
│ │ background.js                                      │ │
│ │ ├─ Stores per-message state machine                │ │
│ │ ├─ Counts distinct blue-tick opens                 │ │
│ │ ├─ Syncs tracking link counts from server          │ │
│ │ └─ Sends notifications                             │ │
│ └──────────────────┬─────────────────────────────────┘ │
│                    │                                   │
│ popup.html ────────┘ Quick stats popup                 │
└────────────────────────────────────────────────────────┘
                     │ HTTP (fetch /api/stats)
┌────────────────────▼───────────────────────────────────┐
│ Tracking Server (server/server.js)                     │
│ ├─ POST /api/create   → create tracking link           │
│ ├─ GET  /t/:id        → tracking page (logs visit)     │
│ ├─ GET  /px/:id.png   → 1x1 tracking pixel             │
│ ├─ GET  /api/stats    → all link click counts          │
│ └─ Data: server/tracking-data.json                     │
└────────────────────────────────────────────────────────┘
```

## File Structure

```
whatsapp_last_seen/
├── manifest.json          # Chrome extension manifest
├── background.js          # State machine + counts
├── content.js             # DOM scanner + dashboard
├── content-styles.css     # Dashboard styles
├── popup.html / popup.js  # Extension popup
├── icons/                 # PNG icons
├── server/
│   ├── package.json       # Node.js dependencies
│   ├── server.js          # Tracking beacon server
│   └── tracking-data.json # Visit logs (auto-created)
└── README.md
```

## FAQ

**Q: Can this detect re-opens after all messages are already blue?**
A: Method 1 (blue-tick): No — once blue, it stays blue. Send a new message to get a new sensor. Method 2 (tracking links): Yes — every link click is counted regardless of prior visits.

**Q: Does this work on mobile WhatsApp?**
A: The extension only runs on desktop (WhatsApp Web). However, tracking links work on any device — when the contact clicks the link on their phone, it still hits your server.

**Q: Is this a proxy/estimation?**
A: No. Blue-tick transitions are definitive (the chat was opened — period). Link clicks are real HTTP requests logged on your server. Zero guessing.

**Q: What if WhatsApp updates its UI?**
A: The extension uses multiple fallback DOM selectors. If selectors break, check the browser console for errors.

**Q: How do I make tracking links accessible from the internet?**
A: Use [ngrok](https://ngrok.com) (`ngrok http 3847`) or deploy the server folder to any Node.js hosting platform (Render, Railway, Fly.io, etc.).
