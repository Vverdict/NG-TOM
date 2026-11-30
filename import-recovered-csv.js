// Imports a recovered-teams CSV (the format !recover-teams produces:
//   Group,Slot,Team Name,Owner Name,Owner ID,WhatsApp,P1 IGN,P1 UID,...,P5 UID,
//   Lineup Discord IDs,Registered At)
// and puts every team into your Google Sheet.
//
// MODE A - new tournament in the bot (the bot's live sync then fills its own tab):
//   node import-recovered-csv.js Weekly_War-recovered.csv <guildId> "Weekly War"
//
// MODE B - straight into a tab of the sheet, bot data untouched:
//   node import-recovered-csv.js Weekly_War-recovered.csv --tab "Sheet2"
//   (creates the tab if missing; needs GOOGLE_SHEET_ID + GOOGLE_SERVICE_ACCOUNT_JSON)
//
// Add --dry-run to only print what would happen.
try { require('dotenv').config(); } catch {}
const fs = require('fs');

function parseCsv(text) {
  const rows = []; let row = [], cur = '', q = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some(v => v !== '')) rows.push(row);
      row = [];
    } else cur += c;
  }
  row.push(cur);
  if (row.some(v => v !== '')) rows.push(row);
  const head = rows.shift().map(h => h.trim());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

function buildGroups(rows, perGroup) {
  const groups = {};
  rows.forEach((r, i) => {
    if (!r['Team Name']) return;
    const g = r['Group'] || '1';
    const ids = (r['Lineup Discord IDs'] || '').split(/[\s,]+/).filter(Boolean);
    const igns = [], uids = [];
    for (let p = 1; p <= 5; p++) { igns.push(r[`P${p} IGN`] || ''); uids.push(r[`P${p} UID`] || ''); }
    while (igns.length && !igns[igns.length - 1] && !uids[uids.length - 1]) { igns.pop(); uids.pop(); }
    (groups[g] = groups[g] || { capacity: perGroup, order: [], teams: [] }).order.push({
      slot: parseInt(r['Slot'], 10) || i + 1,
      team: {
        team: r['Team Name'], ownerId: r['Owner ID'], ownerName: r['Owner Name'],
        whatsapp: r['WhatsApp'], playerIds: ids, players: ids.map(id => `<@${id}>`),
        playerIgns: igns, playerUids: uids, registeredAt: r['Registered At'] || null, recovered: true,
      },
    });
  });
  for (const g of Object.values(groups)) {
    g.teams = g.order.sort((a, b) => a.slot - b.slot).map(o => o.team);
    delete g.order;
    g.capacity = Math.max(g.capacity, g.teams.length);
  }
  return groups;
}

async function main() {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry-run');
  const ti = args.indexOf('--tab');
  const tab = ti >= 0 ? args[ti + 1] : null;
  const pos = args.filter((a, i) => !a.startsWith('--') && !(ti >= 0 && i === ti + 1));
  const [csvPath, guildId, name] = pos;
  if (!csvPath || (!tab && (!guildId || !name))) {
    console.error('Usage:\n  node import-recovered-csv.js <csv> <guildId> "<tournament name>" [--dry-run]\n  node import-recovered-csv.js <csv> --tab "<tab name>" [--dry-run]');
    process.exit(1);
  }
  const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  const groups = buildGroups(rows, 20);
  const total = Object.values(groups).reduce((n, g) => n + g.teams.length, 0);
  console.log(`Read ${rows.length} rows -> ${total} teams in ${Object.keys(groups).length} groups.`);
  for (const [g, v] of Object.entries(groups)) console.log(`  Group ${g}: ${v.teams.length} teams`);

  const { generateTournamentId } = require('./tournament-store');
  const tournament = {
    id: generateTournamentId(), name: name || tab, open: false, groups, qualified: [],
    bannedTeams: [], slotManagerChannelId: null, confirmChannelId: null, requiredMentions: 4,
    allowFakeTag: false, teamsPerGroup: 20, totalSlots: null, rounds: {},
  };

  if (tab) {
    const sheets = require('./sheets-sync');
    if (!sheets.isEnabled()) { console.error('Set GOOGLE_SHEET_ID and GOOGLE_SERVICE_ACCOUNT_JSON first.'); process.exit(1); }
    const sheetRows = sheets.buildRows(tournament);
    console.log(`Sheet rows to write: ${sheetRows.length - 1} (+ header) -> tab "${tab}"`);
    if (dry) return console.log('--dry-run: nothing written.');
    await sheets.writeTab(tab, sheetRows);
    return console.log(`Done. Tab "${tab}" updated.`);
  }

  if (dry) return console.log('--dry-run: nothing saved.');
  const { initStorage, flushStorage, getGuildStore, saveGuildStore } = require('./storage');
  await initStorage();
  const store = getGuildStore(guildId);
  store.tournaments[tournament.id] = tournament;
  saveGuildStore(guildId, store);
  await flushStorage();
  console.log(`Saved tournament "${name}" (id ${tournament.id}) into guild ${guildId}. Start the bot - its Sheets sync will create the tab.`);
}
main().catch(e => { console.error('Import failed:', e); process.exit(1); });
