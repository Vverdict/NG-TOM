// !recover-teams [apply] [tournament name]
//
// Rebuilds a tournament's registered teams from the bot's own Log Channel
// (Edit Settings -> J). Every registration leaves a "Team Registered" card
// there, every removal/ban/cancel leaves its own card, and every Register Team
// form submit is logged with the IGN/UID/WhatsApp details — so the teams that
// existed just before a Reset can be put back.
//
//   !recover-teams            -> dry run: shows what would come back + a CSV
//   !recover-teams apply      -> puts the teams back (only if the tournament
//                                currently has NO teams)
//
// Recovers Round 1 teams. Slot order = registration order (admin Group Swaps
// are not in the log, so a swapped slot may differ). Needs the bot to have
// Read Message History in the log channel.
const { AttachmentBuilder, EmbedBuilder } = require('discord.js');
const { getGuildStore, saveGuildStore } = require('./storage');

const MAX_MESSAGES = 20000;
const mentionId = (s) => { const m = /<@!?(\d+)>/.exec(String(s || '')); return m ? m[1] : null; };
const mentionIds = (s) => [...String(s || '').matchAll(/<@!?(\d+)>/g)].map(m => m[1]);
const norm = (s) => String(s || '').trim().toLowerCase();
const groupKey = (s) => {
  const v = String(s || '');
  if (/round\s*(?!1\b)\d+/i.test(v)) return null; // Round 2+ — not recovered here
  const m = /group\s+(\S+)/i.exec(v);
  return m ? m[1] : null;
};

function csvValue(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Reads one embed into { title, description, fields: {name: value}, at }.
function readEmbed(msg) {
  const e = msg.embeds && msg.embeds[0];
  if (!e) return null;
  const fields = {};
  for (const f of e.fields || []) fields[f.name] = f.value;
  return { title: e.title || '', description: e.description || '', fields, at: msg.createdTimestamp };
}

// "team: X\nowner: Y\nwhatsapp: Z\nplayers: a,1\nb,2 ..." (the form-submit card).
function parseFormDetails(text) {
  const out = {};
  const lines = String(text || '').split(/\r?\n/);
  let inPlayers = false;
  const playerLines = [];
  for (const line of lines) {
    const m = /^(team|owner|whatsapp|players):\s?(.*)$/.exec(line);
    if (m && !(inPlayers && m[1] !== 'players')) {
      if (m[1] === 'players') { inPlayers = true; if (m[2].trim()) playerLines.push(m[2].trim()); }
      else out[m[1]] = m[2].trim();
    } else if (inPlayers && line.trim()) {
      playerLines.push(line.trim());
    }
  }
  if (out.team === undefined) return null;
  out.igns = []; out.uids = [];
  for (const l of playerLines) {
    const p = /^(.*),\s*(\d{5,12})\s*$/.exec(l);
    if (p) { out.igns.push(p[1].trim()); out.uids.push(p[2]); }
  }
  return out;
}

// Replays the log (oldest first). Returns { groups, usedReset, resets, formsMatched }.
// `groups` is the state just before the last Reset that wiped real data, or the
// final state if the tournament was never reset.
function replay(events, tournament) {
  const idTag = `\`${tournament.id}\``;
  let state = {};                 // key -> [team]
  let snapshot = null;            // latest non-empty state seen right before a Reset
  let snapshotAt = null;
  let resets = 0;
  let formsMatched = 0;
  const forms = [];               // { at, userId, data }

  const total = (s) => Object.values(s).reduce((n, a) => n + a.length, 0);
  const clone = (s) => JSON.parse(JSON.stringify(s));
  const removeTeam = (name, key = null) => {
    const n = norm(name);
    const keys = key && state[key] ? [key] : Object.keys(state);
    for (const k of keys) {
      const i = state[k].findIndex(t => norm(t.team) === n);
      if (i >= 0) { state[k].splice(i, 1); return true; }
    }
    return false;
  };

  for (const ev of events) {
    const f = ev.fields;
    const t = ev.title;

    // Register Team form submits (carry IGN / UID / WhatsApp).
    if (/register team form/i.test(t) && f.Details) {
      const data = parseFormDetails(f.Details);
      const userId = mentionId(f.User);
      if (data && userId) forms.push({ at: ev.at, userId, data });
      continue;
    }
    // Everything below is a tournament card — only this tournament's.
    const forThis = (f['Event ID'] && f['Event ID'].includes(idTag)) || (ev.description && ev.description.includes(idTag));
    if (!forThis) continue;

    if (t === 'Tournament Reset') {
      resets++;
      if (total(state) > 0) { snapshot = clone(state); snapshotAt = ev.at; }
      state = {};
    } else if (t === 'Team Registered' || t === 'Slot Manually Added') {
      const key = groupKey(f.Group);
      const team = f.Team;
      const ownerId = mentionId(f.Owner);
      if (!key || !team) continue;
      const ids = [...new Set([ownerId, ...mentionIds(f.Players)].filter(Boolean))];
      const rec = {
        team, ownerId, playerIds: ids, players: ids.map(id => `<@${id}>`),
        ownerName: '', whatsapp: '', playerIgns: [], playerUids: [],
        registeredAt: new Date(ev.at).toISOString(), recovered: true,
      };
      // Latest form submit by this owner, for this team name, before the card.
      for (let i = forms.length - 1; i >= 0; i--) {
        const fm = forms[i];
        if (fm.at <= ev.at && fm.userId === ownerId && norm(fm.data.team) === norm(team)) {
          rec.ownerName = fm.data.owner || '';
          rec.whatsapp = fm.data.whatsapp || '';
          rec.playerIgns = fm.data.igns; rec.playerUids = fm.data.uids;
          formsMatched++;
          break;
        }
      }
      if (!state[key]) state[key] = [];
      removeTeam(team); // never two of the same name
      state[key].push(rec);
    } else if (t === 'Registration Cancelled' || t === 'Team Banned') {
      if (f.Team) removeTeam(f.Team, groupKey(f.Group || f['Removed From']));
    } else if (t === 'Slots Cancelled' || t === 'Team Punished') {
      for (const name of String(f.Teams || '').split(/\r?\n/).filter(Boolean)) removeTeam(name, groupKey(f.Group));
    } else if (t === 'Registration Removed') {
      if (/whole team/i.test(f.Removed || '')) { if (f.Team) removeTeam(f.Team); }
      else {
        const pid = mentionId(f.Player);
        const team = Object.values(state).flat().find(x => norm(x.team) === norm(f.Team));
        if (team && pid && pid !== team.ownerId) {
          team.playerIds = team.playerIds.filter(id => id !== pid);
          team.players = team.playerIds.map(id => `<@${id}>`);
        }
      }
    }
  }

  const useSnapshot = Boolean(snapshot) && total(snapshot) > 0;
  return {
    groups: useSnapshot ? snapshot : state,
    fromReset: useSnapshot ? snapshotAt : null,
    resets, formsMatched,
  };
}

function toCsv(groups) {
  const headers = ['Group', 'Slot', 'Team Name', 'Owner Name', 'Owner ID', 'WhatsApp', 'P1 IGN', 'P1 UID', 'P2 IGN', 'P2 UID', 'P3 IGN', 'P3 UID', 'P4 IGN', 'P4 UID', 'P5 IGN', 'P5 UID', 'Lineup Discord IDs', 'Registered At'];
  const rows = [];
  const keys = Object.keys(groups).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const k of keys) {
    groups[k].forEach((t, i) => {
      const r = [k, i + 1, t.team, t.ownerName, t.ownerId, t.whatsapp];
      for (let p = 0; p < 5; p++) r.push(t.playerIgns[p] || '', t.playerUids[p] || '');
      r.push((t.playerIds || []).join(' '), t.registeredAt);
      rows.push(r);
    });
  }
  return [headers, ...rows].map(r => r.map(csvValue).join(',')).join('\r\n');
}

async function loadLogEvents(channel) {
  const out = [];
  let before;
  while (out.length < MAX_MESSAGES) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!batch.size) break;
    before = batch.last().id;
    for (const m of batch.values()) {
      if (m.author?.id !== channel.client.user.id) continue;
      const ev = readEmbed(m);
      if (ev) out.push(ev);
    }
    if (batch.size < 100) break;
  }
  return out.sort((a, b) => a.at - b.at);
}

module.exports = {
  name: 'recover-teams',
  aliases: ['recoverteams'],
  description: 'Rebuild a tournament\'s lost teams from the Log Channel — usage: !recover-teams [apply] [tournament name]',
  adminOnly: true,
  _test: { replay, parseFormDetails, toCsv },

  async execute(message, args) {
    const guildId = message.guildId;
    const apply = norm(args[0]) === 'apply';
    const nameArg = (apply ? args.slice(1) : args).join(' ').trim().toLowerCase();

    const store = getGuildStore(guildId);
    const tournaments = Object.values(store.tournaments || {});
    if (!tournaments.length) return message.reply('❌ No tournament is set up yet.').catch(() => {});
    let tournament;
    if (nameArg) tournament = tournaments.find(t => norm(t.name) === nameArg);
    else if (tournaments.length === 1) tournament = tournaments[0];
    if (!tournament) {
      const names = tournaments.map(t => `\`${t.name}\``).join(', ');
      return message.reply(`❌ Say which tournament: \`!recover-teams [apply] <name>\`. Available: ${names}`).catch(() => {});
    }
    if (!tournament.logChannelId) {
      return message.reply('❌ This tournament has no Log Channel set (Edit Settings → J), so there is nothing to recover from.').catch(() => {});
    }
    const logChannel = message.guild.channels.cache.get(tournament.logChannelId)
      ?? await message.guild.channels.fetch(tournament.logChannelId).catch(() => null);
    if (!logChannel || !logChannel.isTextBased()) {
      return message.reply('❌ I can\'t open the Log Channel — check it still exists and that I can read its history.').catch(() => {});
    }

    const working = await message.reply(`⏳ Reading <#${logChannel.id}> history for **${tournament.name}**… this can take a minute.`).catch(() => null);
    let events;
    try {
      events = await loadLogEvents(logChannel);
    } catch (err) {
      return (working || message).reply(`❌ Couldn't read the log channel: ${err.message}. I need **View Channel** + **Read Message History** there.`).catch(() => {});
    }

    const result = replay(events, tournament);
    const groups = result.groups;
    const keys = Object.keys(groups).filter(k => groups[k].length);
    const teamCount = keys.reduce((n, k) => n + groups[k].length, 0);
    if (!teamCount) {
      return (working || message).reply(`❌ Found no registrations for **${tournament.name}** in the log (scanned ${events.length} log cards).`).catch(() => {});
    }
    const withDetails = keys.reduce((n, k) => n + groups[k].filter(t => t.playerUids.length).length, 0);

    const currentTeams = Object.values(tournament.groups || {}).reduce((n, g) => n + (g.teams || []).length, 0);
    const csv = new AttachmentBuilder(Buffer.from('﻿' + toCsv(groups), 'utf8'), { name: `${tournament.name.replace(/[^\w-]+/g, '_')}-recovered.csv` });
    const when = result.fromReset ? `state just before the reset at <t:${Math.floor(result.fromReset / 1000)}:f>` : 'all registrations in the log (no reset found)';

    if (!apply) {
      const embed = new EmbedBuilder().setColor(0x5865F2)
        .setTitle(`🔎 Recovery preview — ${tournament.name}`)
        .setDescription(`Found **${teamCount}** team(s) in **${keys.length}** group(s) — ${when}.\n` +
          `With full IGN / UID / WhatsApp details: **${withDetails}** of ${teamCount}.\n\n` +
          (currentTeams ? `⚠️ The tournament already has **${currentTeams}** team(s), so **apply** will refuse. Reset/empty it first.\n\n` : '') +
          `Check the attached CSV, then run **\`!recover-teams apply${nameArg ? ' ' + tournament.name : ''}\`** to put them back.`);
      return (working || message).reply({ embeds: [embed], files: [csv] }).catch(() => {});
    }

    if (currentTeams) {
      return (working || message).reply(`❌ **${tournament.name}** already has ${currentTeams} registered team(s). Recovery only runs on an empty tournament, so nothing was changed.`).catch(() => {});
    }

    // ---- apply ----
    const fresh = getGuildStore(guildId);
    const live = fresh.tournaments[tournament.id];
    if (!live) return (working || message).reply('❌ That tournament no longer exists.').catch(() => {});
    if (!live.groups) live.groups = {};
    const perGroup = Number(live.teamsPerGroup) || 20;
    for (const k of keys) {
      if (!live.groups[k]) live.groups[k] = { capacity: Math.max(perGroup, groups[k].length), teams: [] };
      live.groups[k].capacity = Math.max(Number(live.groups[k].capacity) || 0, groups[k].length);
      live.groups[k].teams = groups[k];
    }
    saveGuildStore(guildId, fresh);

    // Hand the registration role back to every team owner (best effort).
    let rolesGiven = 0;
    const roleId = live.confirmRoleId || live.registeredRoleId;
    if (roleId && message.guild.roles.cache.has(roleId)) {
      for (const k of keys) {
        for (const t of groups[k]) {
          const member = t.ownerId ? (message.guild.members.cache.get(t.ownerId) ?? await message.guild.members.fetch(t.ownerId).catch(() => null)) : null;
          if (member && !member.roles.cache.has(roleId)) {
            await member.roles.add(roleId, 'Tournament recovery').then(() => rolesGiven++).catch(() => {});
          }
        }
      }
    }

    return (working || message).reply({
      content: `✅ Restored **${teamCount}** team(s) in **${keys.length}** group(s) for **${tournament.name}**` +
        `${roleId ? ` and gave the registration role back to ${rolesGiven} owner(s)` : ''}.\n` +
        `Next: press **Refresh Panel** in \`!tournament\`, then **Create Channels** to hand group roles back. The Google Sheet fills itself in within a few seconds.`,
      files: [csv],
    }).catch(() => {});
  },
};
