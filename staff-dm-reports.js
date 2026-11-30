// Staff daily report — posted in ONE channel (DAILY_REPORT_CHANNEL_ID), never DM'd.
//   • Daily : Active / Inactive / On-leave list for the day that just ended.
//       Active   = checked in AND checked out before midnight (the day counted).
//       Inactive = didn't check in, or checked in but never checked out.
//   • Weekly / monthly reports are no longer sent automatically (the weekly /
//     monthly cards are still available on demand via !staffreport).
// All times are STAFF_TZ (default Asia/Kolkata). The report goes out once per
// day; if the bot was down at the exact time it still sends later that day.
// Override the hour with STAFF_DM_REPORT_HOUR (0-23, default 0 = 12 AM) and the
// channel with STAFF_DAILY_REPORT_CHANNEL_ID.
const { EmbedBuilder } = require('discord.js');
const staffSystem = require('./staff-system');
const staffActivity = require('./staff-activity');

const REPORT_HOUR = Number.isInteger(+process.env.STAFF_DM_REPORT_HOUR) && process.env.STAFF_DM_REPORT_HOUR !== ''
  ? Math.min(23, Math.max(0, +process.env.STAFF_DM_REPORT_HOUR)) : 0;
const DAILY_REPORT_CHANNEL_ID = (process.env.STAFF_DAILY_REPORT_CHANNEL_ID || '1558572437736530043').trim();
const GREEN_DOT = '<a:885679180799422574:1548939840547061910>'; // animated green dot = active
const RED_DOT = '<a:836435400498741289:1548939837422309397>';   // animated red dot = inactive
const STATUS_EMOJI = { active: GREEN_DOT, inactive: RED_DOT, leave: '🏖️' };
const COLOR = { main: 0x5865F2, ok: 0x57F287, bad: 0xED4245, warn: 0xFEE75C };
const fmtDuration = staffActivity.formatDuration;
const ts = (ms, style = 'D') => `<t:${Math.floor(ms / 1000)}:${style}>`;

// ------------------------------------------------------------------ daily list
// dayKey defaults to today so far; the scheduler passes the day that just ended.
// Server display names (nickname) so the list shows real names, not raw IDs.
async function resolveNames(guild, rows) {
  const names = new Map();
  const ids = rows.map(r => r.userId);
  let members = new Map();
  try { members = await guild.members.fetch({ user: ids }); } catch { /* fall back one by one */ }
  for (const id of ids) {
    let m = members.get ? members.get(id) : null;
    if (!m) { try { m = await guild.members.fetch(id); } catch { /* left the server */ } }
    const row = rows.find(r => r.userId === id);
    const name = (m && m.displayName) || (row && row.name) || id;
    names.set(id, String(name).replace(/([*_~`|\\>])/g, '\\$1'));
  }
  return names;
}

async function buildDailyListEmbeds(guild, dayKey = staffSystem.tzParts().dayKey) {
  const rows = staffSystem.dailyAttendance(guild.id, dayKey);
  const names = await resolveNames(guild, rows);
  const by = (status) => rows.filter(r => r.status === status);
  const line = (r) => `${STATUS_EMOJI[r.status]} **${names.get(r.userId)}** — ${/^trial staff$/i.test(r.rankName) ? 'Staff' : r.rankName}${r.status === 'active' ? '' : ` • ${r.reason}`}`;
  // Splits a long list over several fields (1024-char limit each).
  const section = (title, list, empty) => {
    if (!list.length) return [{ name: `${title} (0)`, value: empty }];
    const fields = [];
    let text = '';
    for (const r of list) {
      const l = line(r) + '\n';
      if ((text + l).length > 1000) { fields.push(text); text = ''; }
      text += l;
    }
    if (text) fields.push(text);
    return fields.map((value, i) => ({ name: i === 0 ? `${title} (${list.length})` : `${title} (cont.)`, value }));
  };
  return [new EmbedBuilder()
    .setTitle(`📋 Daily Staff Report — ${guild.name}`)
    .setColor(by('inactive').length ? COLOR.warn : COLOR.ok)
    .setDescription(`${rows.length} staff • **${dayKey}**`)
    .addFields(
      ...section(`${GREEN_DOT} Active Staff`, by('active'), 'Nobody was active.'),
      ...section(`${RED_DOT} Inactive Staff`, by('inactive'), '🎉 Nobody was inactive.'),
      ...section('🏖️ Staff On Leave', by('leave'), 'Nobody was on leave.'),
    )
    .setFooter({ text: 'Active = checked in and checked out before 12 AM. No check-in, or no check-out, = inactive for the day.' })
    .setTimestamp()];
}

// ------------------------------------------------------------ per-staff cards
function memberCard(row, title, periodText, extra = {}) {
  const messages = extra.messages ?? row.messages;
  const voiceSeconds = extra.voiceSeconds ?? row.voiceSeconds;
  return new EmbedBuilder()
    .setTitle(`${STATUS_EMOJI[row.status] || ''} ${title} — ${row.name || row.userId}`)
    .setColor(row.status === 'inactive' ? COLOR.bad : row.status === 'leave' ? COLOR.warn : COLOR.ok)
    .setDescription(`<@${row.userId}> • ${row.rankName || ''}\n${periodText}`)
    .addFields(
      { name: '✅ Check-ins', value: String(row.checkins), inline: true },
      { name: '🛠️ Tasks done', value: `${row.tasksDone} (+${row.tasksOpen} open)`, inline: true },
      { name: '🧾 Reports', value: String(row.reports), inline: true },
      { name: '💬 Messages', value: String(messages), inline: true },
      { name: '🎙️ Voice', value: fmtDuration(voiceSeconds), inline: true },
      { name: 'Status', value: row.status, inline: true },
    );
}

function weeklyCards(guild, userId = null) {
  const { since, now, rows } = staffSystem.weeklyData(guild.id, 7);
  const period = `${ts(since)} → ${ts(now)} (last 7 days)`;
  return rows.filter(r => !userId || r.userId === userId).map(r => memberCard(r, 'Weekly Report', period));
}

// Previous calendar month in STAFF_TZ, e.g. "2026-09". Activity stores are keyed by UTC month.
function previousMonth(dayKey) {
  let [y, m] = dayKey.split('-').map(Number);
  m -= 1;
  if (m === 0) { m = 12; y -= 1; }
  return { key: `${y}-${String(m).padStart(2, '0')}`, days: new Date(Date.UTC(y, m, 0)).getUTCDate() };
}

function monthlyCards(guild, monthKey, daysInMonth, userId = null) {
  const { rows } = staffSystem.weeklyData(guild.id, daysInMonth);
  return rows.filter(r => !userId || r.userId === userId).map(r => {
    const act = staffActivity.getUserMonthStats(guild.id, r.userId, monthKey);
    return memberCard(r, 'Monthly Report', `Month: **${monthKey}**`, { messages: act.messageTotal, voiceSeconds: act.voiceSeconds });
  });
}

// ----------------------------------------------------------------- scheduler
// The day before `dayKey` (YYYY-MM-DD), as a plain date string.
function previousDay(dayKey) {
  const [y, m, d] = dayKey.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
}

function startStaffDmReports(client) {
  let running = false;
  let warnedDay = null;
  const tick = async () => {
    if (running) return;
    const now = staffSystem.tzParts();
    if (now.hour < REPORT_HOUR) return;
    running = true;
    try {
      let channel = null;
      try { channel = await client.channels.fetch(DAILY_REPORT_CHANNEL_ID); } catch { /* handled below */ }
      if (!channel || !channel.guild || !channel.isTextBased()) {
        if (warnedDay !== now.dayKey) { warnedDay = now.dayKey; console.warn(`[staff-report] Can't use daily report channel ${DAILY_REPORT_CHANNEL_ID} — check the ID and the bot's access.`); }
        return;
      }
      const guild = channel.guild;
      if (!staffSystem.listMembers(guild.id).length) return;

      if (staffSystem.getDmReportMark(guild.id, 'daily') !== now.dayKey) {
        staffSystem.setDmReportMark(guild.id, 'daily', now.dayKey); // mark first: a crash can't double-send
        const reportDay = previousDay(now.dayKey); // the day that just ended
        await channel.send({ embeds: await buildDailyListEmbeds(guild, reportDay), allowedMentions: { parse: [] } });
        console.log(`[staff-report] Daily report for ${reportDay} posted in #${channel.name} (guild ${guild.id}).`);
      }
    } catch (err) {
      console.error('[staff-report] daily report failed:', err);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 45 * 1000).unref?.();
  setInterval(tick, 60 * 1000).unref?.();
}

module.exports = { startStaffDmReports, buildDailyListEmbeds, weeklyCards, monthlyCards, previousMonth };
