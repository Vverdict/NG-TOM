// Weekly tournaments (!tournament 2): WOW and Weekly War presets.
// All times are IST.
const fs = require('fs');
const path = require('path');
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { getGuildStore, saveGuildStore, DATA_FILE } = require('./storage');
const { listTournaments, setActiveTournament, getTournamentStore, generateTournamentId } = require('./tournament-store');

// Match builder: first IDP "HH:MM", minutes from IDP to start, map.
const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const toTime = (n) => `${String(Math.floor(n / 60) % 24).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
const match = (idp, lead, map = null) => ({ idp: toTime(idp), start: toTime(idp + lead), map });
// One match per group, `gap` minutes apart.
const staggered = (first, gap, lead) => (i) => [match(toMin(first) + gap * i, lead)];
// Same list of matches for every group.
const fixed = (times, lead, maps) => () => times.map((t, i) => match(toMin(t), lead, maps[i]));
const MAPS = ['Rondo', 'Erangel', 'Miramar', 'Rondo'];

const KINDS = {
  wow: {
    name: 'NOBLE WOW BATTLE', short: 'WOW', openDay: 0, openAt: '12:00', cleanAt: '05:00', // Sunday
    roles: ['1581203799375216671'],
    rounds: [
      ['Round 1', staggered('17:00', 5, 5)],
      ['Round 2', staggered('15:00', 6, 6)],
      ['Pre Quarter Final', staggered('17:00', 6, 6)],
      ['Quarter Final', staggered('15:00', 6, 6)],
      ['Semi Final', staggered('17:00', 6, 6)],
      ['Grand Final', staggered('17:00', 6, 6)],
    ],
  },
  ww: {
    name: 'WEEKLY WAR', short: 'WW', openDay: 1, openAt: '12:00', cleanAt: '05:00', // Monday
    roles: ['1575221512674480238', '1575221553354768444'],
    rounds: [
      ['Round 1', staggered('19:02', 10, 8)],
      ['Pre Quarter Final', staggered('19:12', 40, 8)],
      ['Quarter Final', fixed(['19:12', '19:52', '20:32'], 6, MAPS)],
      ['Semi Final', fixed(['19:02', '19:42', '20:22'], 8, MAPS)],
      ['Grand Final', fixed(['21:22', '22:02', '22:42', '23:22'], 8, MAPS)],
    ],
  },
};

function newTournament(kind) {
  const k = KINDS[kind];
  const rounds = {};
  k.rounds.forEach(([displayName], i) => {
    const n = i + 1;
    // Separate names per kind so WOW and WW never share channels or roles.
    rounds[n] = {
      displayName, groupSize: 20, groups: {}, categoryId: null,
      roleFormat: n === 1 ? `${k.short} Group {number}` : `${k.short} R${n} Group {number}`,
      ...(n > 1 ? { channelFormat: `${kind}-r${n}-group-{number}`, categoryName: `🏆 ${k.short} ${displayName}` } : {}),
    };
  });
  return {
    id: generateTournamentId(), kind, name: k.name, open: false, groups: {}, qualified: [], bannedTeams: [],
    slotManagerChannelId: null, confirmChannelId: null,
    requiredMentions: 4, allowFakeTag: false, teamsPerGroup: 20, totalSlots: null,
    maxRounds: k.rounds.length, rounds,
  };
}

function buildPickerPayload() {
  return {
    embeds: [new EmbedBuilder().setTitle('🗓️ Weekly Tournaments').setColor(0x5865F2)
      .setDescription('**WOW** — registration opens Sunday 12 PM\n**WW** — registration opens Monday 12 PM\nIt closes when all Total Slots are filled.')],
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('weekly:wow').setLabel('WOW').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('weekly:ww').setLabel('WW').setStyle(ButtonStyle.Danger),
    )],
  };
}

async function handleButton(interaction) {
  const wizard = require('./tournament-wizard-handlers');
  const kind = interaction.customId.split(':')[1];
  if (!KINDS[kind] || !wizard.hasTournamentAdminAccess(interaction)) return interaction.deferUpdate();
  let t = listTournaments(interaction.guildId).find(x => x.kind === kind);
  if (!t) {
    const store = getGuildStore(interaction.guildId);
    if (!store.tournaments) store.tournaments = {};
    t = newTournament(kind);
    store.tournaments[t.id] = t;
    saveGuildStore(interaction.guildId, store);
  }
  setActiveTournament(interaction.guildId, interaction.user.id, t.id);
  const store = getTournamentStore(interaction.guildId, interaction.user.id);
  await interaction.update({ content: '', ...wizard.buildTournamentWizardPayload(store) });
}

// Lets a group role (possibly re-created after Reset) see its existing channel.
async function ensureRoleAccess(guild, group, role) {
  if (!role || !group.channelId) return;
  const channel = guild.channels.cache.get(group.channelId);
  if (!channel || channel.permissionOverwrites.cache.has(role.id)) return;
  await channel.permissionOverwrites.edit(role.id, { ViewChannel: true, ReadMessageHistory: true, SendMessages: false })
    .catch(err => console.error(`[weekly] group role access failed in ${channel.id}: ${err.message}`));
}

function groupsOf(t) {
  const out = [];
  KINDS[t.kind].rounds.forEach(([, schedule], i) => {
    const n = i + 1;
    const groups = n === 1 ? t.groups : (t.rounds[n] && t.rounds[n].groups) || {};
    for (const [key, group] of Object.entries(groups)) out.push({ n, key, group, schedule });
  });
  return out;
}

// Fills missing match timings and gives manager/staff roles channel access.
async function syncTournament(guild, t) {
  const wizard = require('./tournament-wizard-handlers');
  let changed = false;
  for (const { n, key, group, schedule } of groupsOf(t)) {
    const channel = group.channelId ? guild.channels.cache.get(group.channelId) : null;
    // Fill blank timings. Setting a date or match count in Config creates
    // "TBD" matches, which count as blank. Times an admin typed are kept.
    const current = group.schedule;
    const matches = (current && current.matches) || [];
    const blank = matches.length ? matches.every(m => !m.idp && !m.start) : !group.autoScheduled;
    if (blank) {
      const preset = schedule(Math.max(Number(key) - 1, 0));
      group.schedule = {
        date: (current && current.date) || null,
        matches: preset.map((m, i) => ({ ...m, map: (matches[i] && matches[i].map) || m.map })),
      };
      group.autoScheduled = true;
      delete group.timedPanelId;
      changed = true;
    }
    // Refresh each admin panel once, even if it was posted after the timings were set.
    if (channel && group.adminPanelMessageId && group.timedPanelId !== group.adminPanelMessageId) {
      const panel = await channel.messages.fetch(group.adminPanelMessageId).catch(() => null);
      const ok = panel && await panel.edit(wizard.buildTournamentGroupAdminPanelPayload(t, n, key)).then(() => true, () => false);
      if (ok) {
        group.timedPanelId = group.adminPanelMessageId;
        changed = true;
      }
    }
    if (!channel) continue;
    for (const roleId of KINDS[t.kind].roles) {
      if (!guild.roles.cache.has(roleId) || channel.permissionOverwrites.cache.has(roleId)) continue;
      const perms = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true };
      await channel.permissionOverwrites.edit(roleId, perms)
        .catch(err => console.error(`[weekly] staff role access failed in ${channel.id}: ${err.message}`));
    }
  }
  return changed;
}

function istNow() {
  const d = new Date(Date.now() + 5.5 * 3600 * 1000);
  return { day: d.getUTCDay(), time: d.toISOString().slice(11, 16), date: d.toISOString().slice(0, 10) };
}

const allGroups = (t) => [t.groups, ...Object.values(t.rounds || {}).map(r => r.groups)]
  .flatMap(groups => Object.values(groups || {}));

// Loads a fresh copy, applies `change` to the tournament and saves it.
// getGuildStore() returns a copy, so only the object saved here is kept.
function updateTournament(guildId, tid, change) {
  const store = getGuildStore(guildId);
  const t = store.tournaments && store.tournaments[tid];
  if (!t) return null;
  change(t);
  saveGuildStore(guildId, store);
  return t;
}

// Weekly clean-up, same effect as the Reset button: channels stay, chats are
// wiped (admin panel kept), teams and group roles are removed.
async function cleanTournament(guild, tid, date) {
  const wizard = require('./tournament-wizard-handlers');
  // Close registration first so nobody joins while things are being cleared.
  const t = updateTournament(guild.id, tid, x => { if (x.totalSlots) x.open = false; });
  if (!t) return;
  await wizard.refreshRegisterPanel(guild, t);

  // Keep a copy of last week's teams. If this fails, nothing is cleared.
  const dir = path.join(path.dirname(DATA_FILE), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${guild.id}-${t.kind}-${date}.json`), JSON.stringify(t, null, 2));

  await guild.members.fetch().catch(err => console.error(`[weekly] member fetch failed: ${err.message}`));
  const roleIds = new Set([t.confirmRoleId, t.registeredRoleId, t.winnerRoleId].filter(Boolean));
  const deletedRoles = new Set();
  let failed = 0;
  for (const group of allGroups(t)) {
    if (group.channelId) {
      const channel = guild.channels.cache.get(group.channelId)
        ?? await guild.channels.fetch(group.channelId).catch(() => null);
      if (channel && channel.isTextBased()) {
        failed += (await wizard.purgeChannelKeeping(channel, [group.adminPanelMessageId])).failed;
      }
    }
    if (group.slotListManagerMessageId && t.slotManagerChannelId) {
      const sm = guild.channels.cache.get(t.slotManagerChannelId);
      const msg = sm && await sm.messages.fetch(group.slotListManagerMessageId).catch(() => null);
      if (msg) await msg.delete().catch(() => { failed++; });
    }
  }
  for (const rid of roleIds) failed += (await wizard.stripRoleFromAllMembers(guild, rid, 'Weekly auto-clean')).failed;
  for (const group of allGroups(t)) {
    const role = group.roleId && guild.roles.cache.get(group.roleId);
    if (!role) continue;
    await role.delete('Weekly auto-clean').then(() => deletedRoles.add(group.roleId), () => { failed++; });
  }

  const cleaned = updateTournament(guild.id, tid, x => {
    for (const group of allGroups(x)) {
      group.teams = [];
      if (deletedRoles.has(group.roleId)) group.roleId = null;
      for (const key of ['slotListMessageId', 'slotListManagerMessageId', 'schedule', 'autoScheduled', 'resultPublished', 'timedPanelId']) delete group[key];
    }
    x.qualified = [];
    x.winnerTeam = null;
    if (x.closedReason === 'full') x.closedReason = null;
    x.lastAutoClean = date;
  });
  if (cleaned) await wizard.refreshRegisterPanel(guild, cleaned);
  console.log(`[weekly] cleaned ${t.name} in ${guild.id}${failed ? `, ${failed} item(s) failed` : ''}`);
}

async function tick(client) {
  const wizard = require('./tournament-wizard-handlers');
  const now = istNow();
  for (const guild of client.guilds.cache.values()) {
    for (const { id: tid, kind, name } of listTournaments(guild.id).filter(x => KINDS[x.kind])) {
      try {
        const k = KINDS[kind];
        const weekly = listTournaments(guild.id).find(x => x.id === tid);
        // Only between clean time and opening time, so a late restart can
        // never wipe this week's registrations.
        if (now.day === k.openDay && now.time >= k.cleanAt && now.time < k.openAt && weekly.lastAutoClean !== now.date) {
          await cleanTournament(guild, tid, now.date);
        }

        const store = getGuildStore(guild.id);
        const t = store.tournaments[tid];
        if (!t) continue;
        let changed = await syncTournament(guild, t);
        let opened = false;
        // Needs Total Slots, otherwise registration would never close.
        if (now.day === k.openDay && now.time >= k.openAt && t.lastAutoOpen !== now.date && t.totalSlots) {
          const teams = Object.values(t.groups).reduce((s, g) => s + g.teams.length, 0);
          if (teams < t.totalSlots) { // still full = not cleaned yet; retry later
            t.open = true;
            t.closedReason = null;
            t.lastAutoOpen = now.date;
            changed = opened = true;
          }
        }
        if (changed) saveGuildStore(guild.id, store);
        if (opened) {
          await wizard.refreshRegisterPanel(guild, t);
          wizard.logRegistrationState(guild, t, { open: true, reason: 'Weekly auto-open' });
        }
      } catch (err) {
        console.error(`[weekly] ${name} in ${guild.id}: ${err.message}`);
      }
    }
  }
}

function start(client) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try { await tick(client); } finally { busy = false; }
  }, 30 * 1000);
}

module.exports = { KINDS, newTournament, buildPickerPayload, handleButton, ensureRoleAccess, syncTournament, start, tick };
