# How to Try the WhatsApp Chat Tracker

## 1. Load the extension in Chrome

1. Open Chrome and go to **`chrome://extensions`**
2. Turn **Developer mode** ON (top-right toggle)
3. Click **Load unpacked**
4. Select this folder:  
   `c:\Users\Piyush Saxena\OneDrive\Desktop\whatsapp_last_seen`
5. The extension **WhatsApp Chat Tracker** should appear in the list. Keep it enabled.

---

## 2. (Optional) Start the tracking server for link clicks

Only needed if you want **tracking link** counts (when someone clicks the link in your message).

1. Open a terminal (PowerShell or Command Prompt)
2. Go to the server folder and start it:

```bash
cd "c:\Users\Piyush Saxena\OneDrive\Desktop\whatsapp_last_seen\server"
npm install
npm start
```

3. Leave the terminal open. You should see: `Server running on http://localhost:3847`

If you skip this step, compose + blue-tick tracking still works; only link-click counting won’t.

---

## 3. Open WhatsApp Web

1. Go to **https://web.whatsapp.com**
2. Log in by scanning the QR code with your phone if needed
3. Open **any chat** (e.g. a contact)

You should see a **green badge** at the bottom-right of the page saying **Tracker** and showing counts.

---

## 4. Use the tracker

- **Click the badge** → Opens the dashboard (Opens, Timeline, Links, Messages, Settings).
- **Extension icon** (puzzle piece → WhatsApp Chat Tracker) → Popup with quick stats.

Counts update when:

- **Compose event:** The other person opens your chat and their compose box is active (typing or recording). Count increases within about 200 ms.
- **Blue tick:** They read your unread message (grey ticks turn blue). Count increases after the batch flush (~3 s).

---

## 5. Quick test

**Option A – Compose (typing):**

1. You: Stay on WhatsApp Web with a chat open (e.g. with a friend).
2. Friend: On their phone, open **your** chat and **start typing** (or tap the message box so “typing…” appears).
3. You: Within 1–2 seconds the badge should flash (e.g. “⌨️ TYPING — chat opened!”) and the **Compose** count for that contact should increase.

**Option B – Blue tick:**

1. You: Send a **new message** to someone.
2. They: Open the chat and read it (ticks turn blue).
3. You: After a few seconds the **Blue tick** count for that contact should increase and the badge may show “✅ Read — chat opened!”.

**Option C – Dashboard:**

1. Click the green **Tracker** badge.
2. Open the **Opens** tab to see total opens and per-contact breakdown (Compose events, Blue tick reads, link clicks).
3. Click a contact row to see their event timeline and hourly activity.

---

## Troubleshooting

| Issue | What to do |
|-------|------------|
| No badge on WhatsApp Web | Reload the page (F5). Ensure the extension is enabled at `chrome://extensions`. |
| Counts don’t increase | Compose: other person must **open your chat and type/tap compose**. Blue tick: they must **read an unread message**. |
| “Sync Server” / link creation fails | Start the server (step 2). Check that nothing else is using port 3847. |
| Wrong folder for “Load unpacked” | Use the folder that contains `manifest.json`, `content.js`, `background.js`, and the `icons` folder. |

---

## Summary

1. Load unpacked extension from this folder.  
2. (Optional) Run `npm start` in the `server` folder.  
3. Open web.whatsapp.com and any chat.  
4. Use the badge and dashboard to see compose + blue-tick (and link) counts.
