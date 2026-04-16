import crypto from 'crypto';

const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN;
const SLACK_SIGNING_SECRET = process.env.SLACK_SIGNING_SECRET;
const SLACK_TODO_CHANNEL_ID = process.env.SLACK_TODO_CHANNEL_ID;

function verifySlackSignature(rawBody, timestamp, signature) {
  const base = `v0:${timestamp}:${rawBody}`;
  const hash = 'v0=' + crypto.createHmac('sha256', SLACK_SIGNING_SECRET).update(base).digest('hex');
  return hash === signature;
}

async function getTaskList() {
  const res = await fetch(`https://slack.com/api/pins.list?channel=${SLACK_TODO_CHANNEL_ID}`, {
    headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}` }
  });
  const data = await res.json();
  const pin = data.items?.find(i => i.message?.text?.startsWith('📋'));
  return { text: pin?.message?.text || null, ts: pin?.message?.ts || null };
}

async function updatePinnedList(tasks, existingTs) {
  const text = tasks.length === 0
    ? '📋 IT Quick Tasks\n_No open tasks_'
    : '📋 IT Quick Tasks\n' + tasks.map((t, i) => `${i + 1}. ${t}`).join('\n');

  if (existingTs) {
    await fetch('https://slack.com/api/chat.update', {
      method: 'POST',
      headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: SLACK_TODO_CHANNEL_ID, ts: existingTs, text })
    });
  } else {
    const res = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: SLACK_TODO_CHANNEL_ID, text })
    });
    const data = await res.json();
    await fetch('https://slack.com/api/pins.add', {
      method: 'POST',
      headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: SLACK_TODO_CHANNEL_ID, timestamp: data.ts })
    });
  }
}

function parseTasks(text) {
  if (!text || text.includes('_No open tasks_')) return [];
  return text.split('\n').slice(1).map(l => l.replace(/^\d+\.\s/, '').trim()).filter(Boolean);
}

async function postDM(userId, text) {
  await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: userId, text })
  });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();

  const rawBody = await new Promise((resolve) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => resolve(data));
  });

  const contentType = req.headers['content-type'] || '';
  const timestamp = req.headers['x-slack-request-timestamp'];
  const signature = req.headers['x-slack-signature'];

  // Handle JSON (events)
  if (contentType.includes('application/json')) {
    const body = JSON.parse(rawBody);

    // URL verification
    if (body.type === 'url_verification') {
      return res.json({ challenge: body.challenge });
    }

    if (!verifySlackSignature(rawBody, timestamp, signature)) {
      return res.status(401).end();
    }

    if (body.type === 'event_callback' && body.event?.type === 'message' && body.event?.channel_type === 'im' && !body.event?.bot_id) {
      const text = body.event.text?.trim().toLowerCase();
      const userId = body.event.user;
      const { text: pinnedText, ts } = await getTaskList();
      const tasks = parseTasks(pinnedText);

      if (text.startsWith('add ')) {
        const task = body.event.text.trim().slice(4).trim();
        tasks.push(task);
        await updatePinnedList(tasks, ts);
        await postDM(userId, `✅ Added: _${task}_`);
      } else if (text.startsWith('done ')) {
        const idx = parseInt(text.slice(5).trim()) - 1;
        if (idx >= 0 && idx < tasks.length) {
          const removed = tasks.splice(idx, 1)[0];
          await updatePinnedList(tasks, ts);
          await postDM(userId, `✅ Done: _${removed}_`);
        } else {
          await postDM(userId, `Couldn't find task #${idx + 1}. Try \`list\` to see current tasks.`);
        }
      } else if (text === 'list') {
        const reply = tasks.length === 0 ? 'No open tasks 🎉' : tasks.map((t, i) => `${i + 1}. ${t}`).join('\n');
        await postDM(userId, reply);
      } else {
        await postDM(userId, 'Commands:\n• `add <task>` — add a task\n• `done <number>` — complete a task\n• `list` — show all tasks');
      }
    }

    return res.json({ ok: true });
  }

  // Handle form-encoded (shortcuts)
  if (contentType.includes('application/x-www-form-urlencoded')) {
    if (!verifySlackSignature(rawBody, timestamp, signature)) {
      return res.status(401).end();
    }
    const params = new URLSearchParams(rawBody);
    const payload = JSON.parse(params.get('payload'));

    if (payload.type === 'message_action' && payload.callback_id === 'save_as_task') {
      const messageText = payload.message.text?.trim();
      const channelId = payload.channel.id;
      const messageTs = payload.message.ts.replace('.', '');
      const link = `https://angellist.slack.com/archives/${channelId}/p${messageTs}`;
      const task = `${messageText.slice(0, 80)} → ${link}`;

      const { text: pinnedText, ts } = await getTaskList();
      const tasks = parseTasks(pinnedText);
      tasks.push(task);
      await updatePinnedList(tasks, ts);

      await fetch('https://slack.com/api/views.open', {
        method: 'POST',
        headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trigger_id: payload.trigger_id,
          view: {
            type: 'modal',
            title: { type: 'plain_text', text: 'Task saved ✅' },
            close: { type: 'plain_text', text: 'Close' },
            blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `Added to *#tag-gsd*:\n_${messageText.slice(0, 80)}_` } }]
          }
        })
      });
    }

    return res.json({ ok: true });
  }

  res.status(400).end();
}
