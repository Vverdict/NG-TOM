// Copies every custom emoji used in the code to the new bot (as application
// emojis) and rewrites the IDs in the files. Runs before the bot on every start;
// emojis already copied are reused, not uploaded again.
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const API = 'https://discord.com/api/v10';
const TOKEN = process.env.DISCORD_TOKEN;
const PATTERN = /<(a?):(\w+):(\d{15,22})>/g;

async function api(url, body) {
  for (;;) {
    const res = await fetch(API + url, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bot ${TOKEN}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const data = await res.json();
    if (res.status === 429) {
      await new Promise(r => setTimeout(r, (data.retry_after || 5) * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`${res.status} ${JSON.stringify(data)}`);
    return data;
  }
}

async function main() {
  if (!TOKEN) throw new Error('Set DISCORD_TOKEN to your NEW bot token first.');
  const files = fs.readdirSync(__dirname)
    .filter(f => /\.(js|json)$/.test(f) && f !== path.basename(__filename))
    .map(f => path.join(__dirname, f));

  const found = new Map(); // old id -> emoji
  for (const file of files) {
    for (const [, a, name, id] of fs.readFileSync(file, 'utf8').matchAll(PATTERN)) {
      found.set(id, { animated: a === 'a', name });
    }
  }
  console.log(`Found ${found.size} emojis.`);

  const app = await api('/applications/@me');
  const url = `/applications/${app.id}/emojis`;
  const existing = (await api(url)).items;
  const byName = new Map(existing.map(e => [e.name, e]));
  const ownIds = new Set(existing.map(e => e.id));
  const used = new Set();
  const replacements = new Map();
  const failed = [];

  for (const [oldId, { animated, name }] of found) {
    if (ownIds.has(oldId)) continue; // already belongs to this bot
    let newName = name.slice(0, 32);
    for (let i = 2; used.has(newName); i++) newName = `${name.slice(0, 29)}_${i}`;
    used.add(newName);
    try {
      let emoji = byName.get(newName);
      if (!emoji) {
        const ext = animated ? 'gif' : 'png';
        const img = await fetch(`https://cdn.discordapp.com/emojis/${oldId}.${ext}`);
        if (!img.ok) throw new Error(`download failed (${img.status})`);
        const base64 = Buffer.from(await img.arrayBuffer()).toString('base64');
        emoji = await api(url, { name: newName, image: `data:image/${ext};base64,${base64}` });
      }
      replacements.set(oldId, `<${animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`);
      console.log(`OK   ${name}`);
    } catch (err) {
      failed.push(name);
      console.log(`FAIL ${name}: ${err.message}`);
    }
  }

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const next = text.replace(PATTERN, (all, a, name, id) => replacements.get(id) || all);
    if (next !== text) {
      fs.writeFileSync(file, next);
      console.log(`Updated ${path.basename(file)}`);
    }
  }
  console.log(`Done. ${replacements.size} copied, ${failed.length} failed.`);
}

main().catch(err => { console.error(`Emoji copy skipped: ${err.message}`); });
