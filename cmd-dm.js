const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { canManageBot } = require('./access');

// Same data folder rule as storage.js, so progress survives Railway redeploys.
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.DATA_DIR || __dirname;
const STATE_FILE = path.join(DATA_DIR, 'dm-queue-state.json');
// The whole role is spread over 11 hours, leaving an hour spare for pauses.
const WINDOW_MS = 11 * 60 * 60 * 1000;
const MIN_GAP_MS = 2000;
const MAX_GAP_MS = 60000;
const PAUSE_SECONDS = 60 * 60;
const MAX_PAUSES = 3;
// Retries for members whose DM did not go through, 30 minutes apart.
const RETRY_WAIT_SECONDS = 30 * 60;
const MAX_TRIES = 5;
// Closed DMs rarely change, and hammering them can get the bot flagged.
const MAX_TRIES_CLOSED = 2;
// 40003 = opening DMs too fast, 40004 = sending temporarily disabled.
// Carrying on puts the bot at risk, so the queue pauses, then stops if it keeps happening.
const STOP_CODES = new Set([40003, 40004]);

let activeJob = false;
let stopRequested = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Sleeps one second at a time so `stop: true` takes effect quickly.
async function wait(seconds) {
  for (let i = 0; i < seconds && !stopRequested; i++) await sleep(1000);
}

function gapSeconds(deadline, remaining) {
  const even = (deadline - Date.now()) / remaining;
  const gap = Math.min(MAX_GAP_MS, Math.max(MIN_GAP_MS, even > 0 ? even : 10000));
  return Math.max(2, Math.round((gap * (0.85 + Math.random() * 0.3)) / 1000));
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { campaigns: {} };
  // A damaged file throws on purpose: starting empty would DM everyone again.
  const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  if (!parsed || typeof parsed.campaigns !== 'object') throw new Error('dm-queue-state.json is damaged');
  return parsed;
}

function saveState(state) {
  const tmpFile = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpFile, STATE_FILE);
}

function getCampaignBucket(state, campaignKey) {
  if (!state.campaigns[campaignKey]) {
    state.campaigns[campaignKey] = { sent: [], failed: {}, updatedAt: new Date().toISOString() };
  }
  return state.campaigns[campaignKey];
}

async function sendWithBackoff(userOrMember, content, maxRetries = 2) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await userOrMember.send({ content });
      return { ok: true, reason: 'sent' };
    } catch (err) {
      const code = err?.code;
      const status = err?.status;

      if (code === 50007 || code === 50278) return { ok: false, reason: 'closed_dm' };
      if (STOP_CODES.has(code)) return { ok: false, reason: `error_${code}`, stop: true };

      if (status === 429 && attempt < maxRetries) {
        const retryAfterMs =
          Math.ceil((err?.retryAfter || err?.rawError?.retry_after || 5) * 1000) + 500;
        await sleep(retryAfterMs);
        continue;
      }
      return { ok: false, reason: `error_${code || status || 'unknown'}` };
    }
  }
  return { ok: false, reason: 'max_retries' };
}

// A run lasts hours, far past the 15 minutes an interaction reply stays open,
// so progress messages go to the admin's DMs.
async function notify(client, userId, text) {
  try {
    const user = await client.users.fetch(userId);
    await user.send(text);
  } catch {
    console.log(`[dm] ${text}`);
  }
}

// Runs in the background. The job is kept in the state file until it ends, so
// a restart picks it up again (see resume below).
async function runQueue(client) {
  let sent = 0;
  let pauses = 0;
  let job = null;

  try {
    const state = loadState();
    job = state.job;
    if (!job) return;

    const guild = client.guilds.cache.get(job.guildId);
    if (!guild) throw new Error('the bot is no longer in that server');
    await guild.members.fetch();
    const role = guild.roles.cache.get(job.roleId);
    if (!role) throw new Error('the role was deleted');

    const bucket = getCampaignBucket(state, `${job.guildId}:${job.campaignKey}`);
    const sentSet = new Set(bucket.sent);
    const targets = [...role.members.values()].filter((m) => !m.user.bot);
    const canTry = (m) => {
      if (sentSet.has(m.id)) return false;
      const f = bucket.failed[m.id];
      return !f || f.tries < (f.reason === 'closed_dm' ? MAX_TRIES_CLOSED : MAX_TRIES);
    };

    let stopReason = null;
    let queue = targets.filter(canTry);
    // Each pass over the queue is one round; the next round is the retries.
    while (queue.length && !stopReason && !stopRequested) {
      let i = 0;
      while (i < queue.length && !stopRequested) {
        const member = queue[i];
        const res = await sendWithBackoff(member, job.message);

        if (res.stop) {
          if (++pauses > MAX_PAUSES) { stopReason = res.reason; break; }
          await notify(client, job.userId, `⏸️ Discord returned \`${res.reason}\`. Pausing for 1 hour, then carrying on.`);
          await wait(PAUSE_SECONDS);
          continue; // same member again
        }

        if (res.ok) {
          sent++;
          sentSet.add(member.id);
          delete bucket.failed[member.id];
        } else {
          const tries = (bucket.failed[member.id]?.tries || 0) + 1;
          bucket.failed[member.id] = { reason: res.reason, tries, at: new Date().toISOString() };
        }

        // Persist after each member so restarts keep accurate progress
        bucket.sent = [...sentSet];
        bucket.updatedAt = new Date().toISOString();
        saveState(state);

        if (++i < queue.length) await wait(gapSeconds(job.deadline, queue.length - i));
      }

      queue = targets.filter(canTry);
      if (queue.length && !stopReason) await wait(RETRY_WAIT_SECONDS);
    }

    const missed = targets.filter((m) => !sentSet.has(m.id)).map((m) => m.id);
    delete state.job;
    saveState(state);
    const title = stopReason
      ? `⚠️ DM run stopped: Discord kept returning \`${stopReason}\`. Wait a day before sending again.`
      : stopRequested ? '🛑 DM run stopped.' : '✅ DM run finished.';
    await notify(client, job.userId,
      `${title}\n**${sent}** sent, **${missed.length}** not delivered.`);
  } catch (err) {
    console.error('[dm] queue failed:', err);
    if (job) await notify(client, job.userId, `❌ DM run paused after ${sent} sent: ${err.message}. It will retry when the bot restarts.`);
  } finally {
    activeJob = false;
    stopRequested = false;
  }
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName('dm')
    .setDescription('DM a user, or a whole role spread over several hours')
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((o) =>
      o.setName('message').setDescription('Message to send (type \\n for a new line)').setMaxLength(1900))
    .addUserOption((o) => o.setName('user').setDescription('Send to a single user'))
    .addRoleOption((o) => o.setName('role').setDescription('Send to non-bot members with this role'))
    .addStringOption((o) =>
      o.setName('campaign').setDescription('Name for this send, to avoid repeats').setMaxLength(64))
    .addBooleanOption((o) => o.setName('confirm').setDescription('Set true to confirm sending to a role'))
    .addBooleanOption((o) => o.setName('stop').setDescription('Stop the role run that is in progress')),

  // Called once from index.js when the bot comes online.
  resume(client) {
    let job = null;
    try { job = loadState().job; } catch (err) { console.error('[dm] cannot read progress:', err.message); }
    if (!job || activeJob) return;
    activeJob = true;
    console.log('[dm] resuming unfinished DM run');
    runQueue(client);
  },

  async execute(interaction) {
    const deny = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

    if (!interaction.guild) return deny('Use this inside a server.');
    if (!canManageBot(interaction.member)) return deny('❌ Only admins can use /dm.');

    if (interaction.options.getBoolean('stop')) {
      if (!activeJob) return deny('No DM run is in progress.');
      stopRequested = true;
      return deny('Stopping the DM run.');
    }

    const message = interaction.options.getString('message')?.replace(/\\n/g, '\n');
    const targetUser = interaction.options.getUser('user');
    const targetRole = interaction.options.getRole('role');
    const confirm = interaction.options.getBoolean('confirm') || false;

    if (!message) return deny('Type a `message`.');
    if (!targetUser && !targetRole) return deny('Pick either a `user` or a `role` to DM.');
    if (targetUser && targetRole) return deny('Pick only one: `user` OR `role`.');

    // --- Single user flow ---
    if (targetUser) {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (targetUser.bot) return interaction.editReply('Cannot DM a bot account.');
      const result = await sendWithBackoff(targetUser, message);
      return interaction.editReply(result.ok
        ? `Sent DM to <@${targetUser.id}>.`
        : `Could not DM <@${targetUser.id}> (\`${result.reason}\`).`);
    }

    // --- Role flow (background queue) ---
    if (targetRole.id === interaction.guild.id) return deny('❌ DMing @everyone is blocked. Pick a specific role.');
    if (!confirm) return deny(`Safety check: re-run with \`confirm: true\` to queue DMs for <@&${targetRole.id}>.`);
    if (activeJob) return deny('A DM run is already going. Wait for it, or use `/dm stop: True`.');

    activeJob = true; // set before the first await so two runs can't both start
    let started = false;
    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      // By default each different message is its own campaign.
      const campaignKey = interaction.options.getString('campaign')?.trim()
        || `role-${targetRole.id}-${createHash('sha1').update(message).digest('hex').slice(0, 8)}`;
      const state = loadState();
      state.job = {
        guildId: interaction.guild.id,
        roleId: targetRole.id,
        userId: interaction.user.id,
        campaignKey,
        message,
        deadline: Date.now() + WINDOW_MS,
      };
      // A fresh command gives everyone who missed out a new set of tries.
      getCampaignBucket(state, `${interaction.guild.id}:${campaignKey}`).failed = {};
      saveState(state);
      await interaction.editReply('Started. The DMs will go out within 12 hours while the bot keeps working. I will DM you when it ends.');
      started = true;
      runQueue(interaction.client); // not awaited on purpose
    } finally {
      if (!started) activeJob = false;
    }
  },
};
