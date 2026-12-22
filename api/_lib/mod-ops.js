'use strict';
/* Overview metrics, system health, security center, audit logs, reports and
   cloud activity. Every number comes from a real query or a real report; a
   metric that can't be measured is returned as null with a reason, never
   made up. */
const { CPError, C } = require('./cp');
const { FEATURES, effective } = require('./features-core');
const { licenceStatus, msToDhakaDate } = require('./licence-core');
const { annState } = require('./mod-comms');
const K = { users: 'cpUserMeta', invites: 'cpInvites', ann: 'cpAnnouncements', errors: 'cpErrors', security: 'cpSecurity', events: 'cpEvents', sessions: 'cpAdminSessions',
  alerts: 'cpAlerts', admins: 'cpAdmins', plans: 'cpPlans', msgs: 'cpMessages', config: 'cpConfig' };
const bad = (m, s, c) => { throw new CPError(m, s, c); };
const DAY = 86400000, HOUR = 3600000;
/* Vercel region code → broad area, compared with the Firestore location. */
function sameArea(region, loc) {
  const a = { iad1: 'us', cle1: 'us', pdx1: 'us', sfo1: 'us', gru1: 'sa', lhr1: 'eu', cdg1: 'eu', fra1: 'eu', arn1: 'eu', dub1: 'eu', bom1: 'in', sin1: 'sea', hnd1: 'jp', kix1: 'jp', icn1: 'kr', hkg1: 'hk', syd1: 'au', cpt1: 'af' }[String(region).split(',')[0]];
  const l = String(loc).toLowerCase();
  const b = /^(nam|us-|northamerica)/.test(l) ? 'us' : /^(eur|europe)/.test(l) ? 'eu' : /^asia-south/.test(l) ? 'in' : /^asia-southeast/.test(l) ? 'sea' : /^asia-northeast1|asia-northeast2/.test(l) ? 'jp' : /^asia-northeast3/.test(l) ? 'kr' : /^asia-east2/.test(l) ? 'hk' : /^asia-east1/.test(l) ? 'hk' : /^australia/.test(l) ? 'au' : /^southamerica/.test(l) ? 'sa' : /^africa/.test(l) ? 'af' : null;
  return !a || !b || a === b || (a === 'sea' && b === 'in') || (a === 'in' && b === 'sea');
}

/** Health of an institution's server, from its own reports only.
    Healthy: reported within 3 check-in intervals, database ok, last config sync ok.
    Degraded: reporting, but its database or the last config sync reported a problem.
    Unknown: no report for longer than 3 intervals but less than 24 hours (could be offline or a network block; not confirmed).
    Offline: no report for over 24 hours.
    Not connected: no server has registered (or its registration was reset). */
function serverHealth(inst, now) {
  const s = inst.server;
  if (!s || !s.serverId) return { state: 'Not connected', why: 'No server has registered yet.' };
  if (s.reset) return { state: 'Not connected', why: 'The registration was reset; waiting for the server to register again.' };
  const interval = (s.interval || 300) * 1000;
  const age = s.lastSeenAt ? now - s.lastSeenAt : Infinity;
  if (age <= 3 * interval) {
    if (s.health && s.health.db && s.health.db !== 'ok') return { state: 'Degraded', why: 'The server reports its database as "' + s.health.db + '".', lastSeenAt: s.lastSeenAt };
    if (inst.sync && inst.sync.error) return { state: 'Degraded', why: 'The last configuration sync failed: ' + inst.sync.error, lastSeenAt: s.lastSeenAt };
    return { state: 'Healthy', why: 'Reported ' + Math.round(age / 60000) + ' min ago.', lastSeenAt: s.lastSeenAt };
  }
  if (age <= DAY) return { state: 'Unknown', why: 'No report for ' + Math.round(age / 60000) + ' min. It may be offline or blocked from reaching GHUM; this is not a confirmed outage.', lastSeenAt: s.lastSeenAt };
  return { state: 'Offline', why: s.lastSeenAt ? 'No report for ' + Math.round(age / HOUR) + ' hours.' : 'Registered, but it has never reported.', lastSeenAt: s.lastSeenAt || null };
}

async function securityAlerts(con, now) {
  const since = now - DAY;
  const [sec, ackList, recentAudit] = await Promise.all([con.store.recent(K.security, 't', since, 3000), con.store.all(K.alerts), con.store.recent(C.audit, 't', now - HOUR, 3000)]);
  const acks = new Map(ackList.map(a => [a.id, a]));
  const out = [];
  const bucket = t => Math.floor(t / HOUR);
  const group = {};
  for (const e of sec.filter(e => e.kind === 'admin.denied')) { const k = (e.ip || '?') + '|' + bucket(e.t); (group[k] = group[k] || []).push(e); }
  for (const [k, list] of Object.entries(group)) if (list.length >= 5) out.push({ id: 'denied_' + k.replace(/[^A-Za-z0-9]/g, '_'), level: 'high', kind: 'Repeated refused sign-ins',
    text: `${list.length} refused Admin Monitor attempts from ${list[0].ip || 'an unknown address'} within an hour (${Array.from(new Set(list.map(x => x.email || 'no email'))).slice(0, 3).join(', ')}).`, t: list[list.length - 1].t });
  for (const e of sec.filter(e => e.kind === 'admin.newLocation')) out.push({ id: 'newloc_' + e.email.replace(/[^A-Za-z0-9]/g, '_') + '_' + bucket(e.t), level: 'medium', kind: 'Admin sign-in from a new address',
    text: `${e.email} opened the Admin Monitor from a new address (${e.ip || 'unknown'}).`, t: e.t });
  // v49.5: blocked traffic. Each address is reported at most once per 10 minutes per route, so 3 reports in an hour
  // means it kept going for half an hour; 20 different addresses in an hour looks like a spread-out attack.
  const hourAgo = now - HOUR, blocks = sec.filter(e => (e.kind === 'rate.limited' || e.kind === 'appcheck.failed') && e.t > hourAgo);
  const perIp = {}; for (const e of blocks) (perIp[e.ip || '?'] = perIp[e.ip || '?'] || []).push(e);
  for (const [ip, list] of Object.entries(perIp)) if (list.length >= 3) out.push({ id: 'flood_' + ip.replace(/[^A-Za-z0-9]/g, '_') + '_' + bucket(now), level: 'high', kind: 'Possible bot or flood',
    text: `${ip} kept hitting the limits for 30+ minutes (${Array.from(new Set(list.map(x => x.route))).join(', ')}). If it continues, block it in Vercel → Firewall.`, t: list[0].t });
  if (Object.keys(perIp).length >= 20) out.push({ id: 'spread_' + bucket(now), level: 'high', kind: 'Many addresses blocked',
    text: `${Object.keys(perIp).length} different addresses were blocked in the last hour. Check Security → Blocked traffic, and consider APPCHECK=enforce.`, t: now });
  const risky = recentAudit.filter(a => a.risk === 'high' && a.result === 'ok');
  const by = {}; for (const a of risky) (by[a.actor] = by[a.actor] || []).push(a);
  for (const [who, list] of Object.entries(by)) if (list.length >= 10) out.push({ id: 'burst_' + String(who).replace(/[^A-Za-z0-9]/g, '_') + '_' + bucket(now), level: 'high', kind: 'Burst of high-risk changes',
    text: `${who} made ${list.length} high-risk changes in the last hour.`, t: list[0].t });
  return out.map(a => ({ ...a, acked: acks.has(a.id), ackedBy: acks.has(a.id) ? acks.get(a.id).by : null }));
}

function period(b, now) {
  if (b.from || b.to) {
    const from = Date.parse(b.from), to = b.to ? Date.parse(b.to) + DAY : now;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) bad('Choose a valid date range.');
    if (to - from > 366 * DAY) bad('The range can be at most a year.');
    return { from, to, label: msToDhakaDate(from) + ' – ' + msToDhakaDate(to - 1) };
  }
  const days = [7, 30, 90].includes(Number(b.days)) ? Number(b.days) : 30;
  return { from: now - days * DAY, to: now, label: 'last ' + days + ' days', days };
}
function perDay(times, p) {
  const n = Math.min(Math.ceil((p.to - p.from) / DAY), 366); const out = [];
  for (let i = 0; i < n; i++) out.push({ day: msToDhakaDate(p.from + i * DAY), n: 0 });
  for (const t of times) { if (t == null || t < p.from || t >= p.to) continue; const i = Math.floor((t - p.from) / DAY); if (out[i]) out[i].n++; }
  return out;
}

const methods = {
  /* ── Overview ── */
  async x_overview_metrics(admin, b) {
    const now = this.now(); const p = period(b || {}, now);
    const can = x => this.can(admin, x);
    const out = { period: p, serverTime: now, definitions: {
      activeUser: 'Signed in or refreshed their sign-in in the last 30 days (Firebase Authentication).',
      activeExam: 'Published (not a draft, not in the trash) and open right now: its start time has passed and its end time has not.',
      activeLicence: 'Status Active, Expiring Soon or Grace Period (new exams allowed).' } };
    let users = null, exams = null;
    const none = Promise.resolve(null);
    const [U, metas, invites, s, allows, E, insts, anns, au, errs, alerts] = await Promise.all([
      can('users.view') ? this.platform.listUsers() : none, can('users.view') ? this.store.all(K.users) : none, can('users.view') ? this.store.all(K.invites) : none, this.settings(),
      can('users.view') ? this.store.all(C.allow) : none,
      can('activity.view') || can('overview.view') ? this.platform.exams().catch(e => ({ __err: e })) : none,
      can('institutions.view') || can('licences.view') ? this.store.all(C.inst) : none,
      can('announcements.view') ? this.store.all(K.ann) : none,
      can('audit.view') ? this.store.recent(C.audit, 't', p.from, 20000) : none,
      can('health.view') ? this.store.recent(K.errors, 't', p.from, 20000) : none,
      can('security.view') ? securityAlerts(this, now) : none]);
    if (U) {
      users = U;
      const sus = new Set(metas.filter(m => m.status === 'suspended').map(m => m.uid));
      out.users = { total: users.length, cloud: users.length, institutionRoster: allows.reduce((n, a) => n + (a.teachers || []).length, 0),
        active: users.filter(u => !u.disabled && Math.max(u.lastSignInAt || 0, u.lastActiveAt || 0) >= now - 30 * DAY).length,
        suspended: users.filter(u => sus.has(u.uid)).length, disabled: users.filter(u => u.disabled && !sus.has(u.uid)).length,
        newInPeriod: users.filter(u => u.createdAt >= p.from && u.createdAt < p.to).length,
        pendingInvites: invites.filter(i => { const u = users.find(x => x.uid === i.uid); return u && !u.lastSignInAt && i.status === 'Sent' && (i.sentAt || 0) + s.security.inviteExpiryDays * DAY > now; }).length };
    }
    if (E) {
      try {
        if (E.__err) throw E.__err;
        exams = E;
        const live = exams.filter(e => !e.trashed && !e.draft && e.startTime && e.startTime <= now && (e.endTime > now || e.reopened));
        out.exams = { total: exams.filter(e => !e.trashed).length, activeNow: live.length, createdInPeriod: exams.filter(e => e.createdAt >= p.from && e.createdAt < p.to).length };
      } catch (e) { out.exams = { unavailable: 'Could not read exams: ' + e.message }; }
    }
    if (insts) {
      const st = insts.map(i => ({ i, l: this.cp.view(i, now).licenceState, h: serverHealth(i, now) }));
      const c = s => st.filter(x => x.l.status === s).length;
      out.institutions = { total: insts.length, activeLicences: st.filter(x => x.l.canCreateExams).length, expiringSoon: c('Expiring Soon'), grace: c('Grace Period'), expired: c('Expired'),
        suspended: c('Suspended') + c('Revoked'), pending: c('Pending'), notSet: c('Not set'),
        health: ['Healthy', 'Degraded', 'Unknown', 'Offline', 'Not connected'].reduce((o, k) => (o[k] = st.filter(x => x.h.state === k).length, o), {}),
        syncPending: insts.filter(i => i.sync && i.sync.currentVersion && i.sync.appliedVersion !== i.sync.currentVersion && i.server && i.server.serverId).length,
        versions: insts.filter(i => i.server && i.server.serverVersion).map(i => ({ id: i.id, name: i.name, serverVersion: i.server.serverVersion, packageVersion: i.server.packageVersion, lastSeenAt: i.server.lastSeenAt })),
        upcoming: st.filter(x => Number.isFinite(x.i.licence && x.i.licence.expiresAt) && x.i.licence.expiresAt > now && x.i.licence.expiresAt - now <= 60 * DAY)
          .sort((a, b2) => a.i.licence.expiresAt - b2.i.licence.expiresAt).map(x => ({ id: x.i.id, name: x.i.name, expiryDate: x.l.expiryDate, remainingDays: x.l.remainingDays, status: x.l.status })),
        serverRows: st.map(x => ({ id: x.i.id, name: x.i.name, state: x.h.state, why: x.h.why, lastSeenAt: x.h.lastSeenAt || null })) };
    }
    if (anns) { anns.forEach(a => { a.state = annState(a, now); });
      out.announcements = { live: anns.filter(a => a.state === 'Live').length, scheduled: anns.filter(a => a.state === 'Scheduled').length,
        recent: anns.filter(a => a.publishedAt).sort((a, c) => c.publishedAt - a.publishedAt).slice(0, 5).map(a => ({ id: a.id, heading: a.heading, state: a.state, publishedAt: a.publishedAt, audience: a.audience })) }; }
    if (au) { const inP = au.filter(a => a.t < p.to);
      out.admin = { actions: inP.length, failed: inP.filter(a => a.result === 'failed' || a.result === 'denied').length,
        recent: inP.slice().sort((a, c) => c.t - a.t).slice(0, 8).map(a => ({ t: a.t, actor: a.actor, action: a.action, target: a.target, result: a.result })) }; }
    if (errs) out.errors = { inPeriod: errs.filter(e => e.t < p.to).length };
    if (alerts) out.security = { openAlerts: alerts.filter(a => !a.acked).length };
    out.charts = {};
    if (users) out.charts.signups = perDay(users.map(u => u.createdAt), p);
    if (exams) out.charts.exams = perDay(exams.map(e => e.createdAt), p);
    if (out.admin) out.charts.adminActions = perDay(au.map(a => a.t), p);
    return out;
  },

  /* ── Institutions (wrappers over cp.js that add packages, limits, sync and settings defaults) ── */
  async x_overview(admin, b) {
    const [r, all, s] = await Promise.all([this.cp.act(this.cpActor(admin), { action: 'overview' }), this.store.all(C.inst), this.settings()]);
    const insts = new Map(all.map(i => [i.id, i])); const now = this.now();
    r.institutions = r.institutions.map(x => { const i = insts.get(x.id) || {}; return { ...x, contact: i.contact || null, plan: i.entitlement ? { id: i.entitlement.planId, name: i.entitlement.planName, version: i.entitlement.version } : null,
      health: serverHealth(i, now), sync: i.sync ? { pending: !!i.sync.currentVersion && i.sync.appliedVersion !== i.sync.currentVersion, appliedAt: i.sync.appliedAt || null } : null }; });
    r.licenceDefaults = s.licence; r.perms = admin.perms;
    return r;
  },
  async x_inst_get(admin, b) {
    const id = String(b.id || '');
    const [r, i, sync, cfg, plans, msgs, anns, metas, events, settings] = await Promise.all([this.cp.act(this.cpActor(admin), { action: 'inst.get', id }), this.store.get(C.inst, id), this.syncState(id),
      this.featureConfig(), this.plans(), this.store.where(K.msgs, 'institutionId', id), this.store.all(K.ann), this.store.where(K.users, 'institutionId', id), this.store.where(K.events, 'institutionId', id), this.settings()]);
    const now = this.now();
    r.entitlement = i.entitlement || null; r.featureOverrides = i.featureOverrides || {}; r.health = serverHealth(i, now); r.sync = sync;
    r.effectiveFeatures = effective(cfg, { kind: 'institution', entitled: i.entitlement ? i.entitlement.features : null, overrides: i.featureOverrides || {} });
    r.features = FEATURES; r.plans = plans.map(p => ({ id: p.id, name: p.name, version: p.version, status: p.status }));
    r.messages = msgs.sort((a, c) => c.sentAt - a.sentAt).slice(0, 20).map(m => ({ id: m.id, subject: m.subject, sentAt: m.sentAt, label: m.recipients.label, status: m.status }));
    r.announcements = anns.filter(a => a.audience === 'everyone' || (a.audience === 'institutions' && (a.institutionIds || []).includes(i.id))).map(a => ({ id: a.id, heading: a.heading, state: annState(a, now), audience: a.audience }));
    r.cloudMembers = metas.length;
    r.events = events.sort((a, c) => c.t - a.t).slice(0, 50);
    r.licenceDefaults = settings.licence; r.perms = admin.perms;
    return r;
  },
  async x_inst_create(admin, b) {
    const deployment = b.deploymentType || 'institution-hosted';
    if (deployment !== 'institution-hosted') bad('Only institution-hosted deployments are supported today. GHUM-managed hosting is not available yet.', 400, 'unsupported');
    const r = await this.cp.act(this.cpActor(admin), { ...b, action: 'inst.create' });
    const id = r.institution.id;
    if (b.planId) { this.need(admin, 'packages.assign'); await this.x_plans_assign(admin, { id, planId: b.planId, confirm: true }); }
    if (b.licence && b.licence.duration) { this.need(admin, 'licences.manage'); await this.x_licence_set(admin, { ...b.licence, id, confirm: true }); }
    await this.markSyncPending(id);
    return { institution: (await this.x_inst_get(admin, { id })).institution, checklist: (await this.x_inst_readiness(admin, { id })).checklist };
  },
  /** Deletes an institution's record from GHUM: its roster, licence, install packages, registration codes and server
      registration. The audit log keeps what happened. The institution's own server and its exam data are not touched
      (GHUM can't reach them); a registered server stops being able to check in and pauses new exams after its grace period. */
  async x_inst_delete(admin, b) {
    if (b.confirm !== true) bad('Confirm first.', 400, 'confirm');
    const inst = await this.cp.instOr404(b.id);
    if (String(b.confirmName || '').trim() !== inst.name) bad('Type the institution\'s name exactly to delete it.', 400, 'confirm_name');
    const reason = String(b.reason || '').trim(); if (!reason) bad('Give a reason.');
    const id = inst.id;
    const [pkgs, lics, codes, srvs, anns, metas, msgs, al] = await Promise.all([this.store.where(C.pkg, 'institutionId', id), this.store.where(C.lic, 'institutionId', id),
      this.store.where(C.reg, 'institutionId', id), this.store.where(C.srv, 'institutionId', id), this.store.all(K.ann), this.store.where(K.users, 'institutionId', id),
      this.store.where(K.msgs, 'institutionId', id), this.store.get(C.allow, id)]);
    const registered = !!(inst.server && inst.server.serverId && !inst.server.reset);
    await this.audit(admin, 'inst.delete', { type: 'institution', id, inst: id }, 'ok', { reason, name: inst.name, teachers: al ? (al.teachers || []).length : 0, packages: pkgs.length,
      licence: this.cp.view(inst).licenceState.status, serverRegistered: registered });
    const del = (c, rows, key = 'id') => Promise.all(rows.map(r => r[key] ? this.store.del(c, r[key]) : null));
    await Promise.all([del(C.pkg, pkgs), del(C.reg, codes), del(C.srv, srvs), this.store.del(C.allow, id)]);
    // licence events (lics) and messages are kept as history, detached from the deleted record
    for (const m of msgs) if (m.status !== 'archived') await this.store.set(K.msgs, m.id, { ...m, status: 'archived', archivedAt: this.now(), archivedBy: admin.email, archivedReason: 'institution deleted' });
    for (const a of anns) if ((a.institutionIds || []).includes(id)) {
      const ids = a.institutionIds.filter(x => x !== id);
      await this.store.set(K.ann, a.id, { ...a, institutionIds: ids, ...(a.audience === 'institutions' && !ids.length ? { status: a.status === 'published' ? 'withdrawn' : a.status } : {}), updatedAt: this.now(), updatedBy: admin.email });
    }
    for (const m of metas) await this.store.set(K.users, m.uid, { ...m, institutionId: null });
    await this.store.del(C.inst, id);
    return { ok: true, note: registered ? `${inst.name} was deleted from GHUM. Its server can no longer check in: after its offline grace period it pauses new exams. Its exams and results stay on its own server.` : `${inst.name} was deleted.` };
  },
  /** Setup checklist: each item is checked against real records, never assumed. */
  async x_inst_readiness(admin, b) {
    const i = await this.cp.instOr404(b.id); const now = this.now();
    const [al0, pks, sy] = await Promise.all([this.store.get(C.allow, i.id), this.store.where(C.pkg, 'institutionId', i.id), this.syncState(i.id)]);
    const al = al0 || { teachers: [] }; const pk = pks.sort((a, c) => c.seq - a.seq)[0];
    const L = this.cp.view(i, now).licenceState; const h = serverHealth(i, now);
    const items = [
      { key: 'contact', label: 'Contact and technical contact recorded', ok: !!(i.contact && i.contact.email && i.technicalContact && i.technicalContact.email) },
      { key: 'plan', label: 'Package (entitlements) assigned', ok: !!i.entitlement, detail: i.entitlement ? i.entitlement.planName + ' v' + i.entitlement.version : null },
      { key: 'roster', label: 'Teacher roster imported', ok: al.teachers.length > 0, detail: al.teachers.length + ' teachers' },
      { key: 'licence', label: 'Licence set', ok: !!(i.licence && Number.isFinite(i.licence.expiresAt)), detail: L.status },
      { key: 'install', label: 'Install package generated', ok: !!pk, detail: pk ? pk.version + ' · ' + pk.adminStatus : null },
      { key: 'server', label: 'Server registered and reporting', ok: h.state === 'Healthy', detail: h.state + ' — ' + h.why },
      { key: 'sync', label: 'Server has applied the current configuration', ok: sy.registered && !sy.pending, detail: !sy.registered ? 'No server yet' : sy.pending ? 'Waiting for the server' : 'Up to date' },
      { key: 'active', label: 'Licence allows exams now', ok: !!L.canCreateExams, detail: L.status }
    ];
    return { checklist: items, ready: items.every(x => x.ok) };
  },
  async x_allowlist_save(admin, b) {
    const i = await this.cp.instOr404(b.id);
    const max = i.entitlement && i.entitlement.limits && i.entitlement.limits.maxTeachers;
    if (max && Array.isArray(b.teachers) && b.teachers.length > max) bad(`${i.name}'s package (${i.entitlement.planName}) allows ${max} teachers; this list has ${b.teachers.length}. Remove some, or assign a larger package.`, 409, 'limit');
    const r = await this.cp.act(this.cpActor(admin), { ...b, action: 'allowlist.save' });
    if (!r.unchanged) await this.markSyncPending(i.id);
    return { ...r, sync: await this.syncState(i.id) };
  },
  async licenceDefaults(b) { const s = await this.settings(); return { ...b, _defaultGraceDays: s.licence.graceDays, _defaultWarnDays: Math.max(...s.licence.warnSchedule) }; },
  async x_licence_set(admin, b) { const r = await this.cp.act(this.cpActor(admin), { ...(await this.licenceDefaults(b)), action: 'licence.set' }); await this.markSyncPending(b.id); return { ...r, sync: await this.syncState(b.id) }; },
  async x_licence_renew(admin, b) { const r = await this.cp.act(this.cpActor(admin), { ...(await this.licenceDefaults(b)), action: 'licence.renew' }); return { ...r, sync: await this.syncState(b.id) }; },
  async x_licence_reactivate(admin, b) { return this.cp.act(this.cpActor(admin), { ...b, action: 'licence.reactivate', _mayUnrevoke: this.can(admin, 'licences.revoke') }); },
  async x_licence_unblock(admin, b) { return this.x_licence_reactivate(admin, b); },
  async x_licence_list(admin, b) {
    const now = this.now(); const [insts, ev, s] = await Promise.all([this.store.all(C.inst), this.store.all(C.lic), this.settings()]);
    const rows = insts.map(i => { const v = this.cp.view(i, now).licenceState; return { id: i.id, name: i.name, ...v, plan: i.entitlement ? i.entitlement.planName : null, events: ev.filter(e => e.institutionId === i.id).length,
      lastEvent: ev.filter(e => e.institutionId === i.id).sort((a, c) => c.t - a.t)[0] || null, activation: i.licence && i.licence.activation || null }; });
    return { licences: rows, defaults: s.licence, durations: require('./licence-core').DURATIONS, statuses: require('./licence-core').STATUSES,
      transitions: { set: 'Not set or Pending → Pending / Active', renew: 'Active, Expiring Soon, Grace Period, Expired, Pending → new term (Suspended stays suspended)', suspend: 'any except Revoked → Suspended',
        reactivate: 'Suspended → status from the dates', revoke: 'any → Revoked', unrevoke: 'Revoked → status from the dates (needs licences.revoke)' },
      renewalRule: 'Active, Expiring Soon or Pending: extend from the current expiry (or start a new term from today or a date). Grace Period or Expired: a new term from today or a chosen date. The new term can\'t end sooner than the current one.' };
  },

  /* ── System health ── */
  async x_health_get(admin) {
    const now = this.now(); const checks = [];
    const t0 = Date.now(); checks.push({ name: 'Control plane API', state: 'Healthy', detail: 'This request reached the server.' });
    const base = this.cp.env && this.cp.env.publicBaseUrl;
    const settle = p => Promise.resolve().then(() => p).then(v => ({ v }), e => ({ e }));
    const [fsPing, authPing, rulesP, frontP, insts, errorsP, auditP, eventsP, locP] = await Promise.all([settle(this.platform.ping()), settle(this.platform.authPing()), settle(this.rulesEnforce()),
      base && this.fetchImpl ? settle(this.fetchImpl(base + '/', { headers: { range: 'bytes=0-30000' } }).then(r => r.text())) : null, this.store.all(C.inst),
      this.store.recent(K.errors, 't', now - 30 * DAY, 50), this.store.recent(C.audit, 't', now - 30 * DAY, 3000), this.store.recent(K.events, 't', now - 30 * DAY, 100),
      this.platform.firestoreLocation ? settle(this.platform.firestoreLocation()) : null]);
    if (fsPing.e) checks.push({ name: 'Firestore (your Firebase database)', state: 'Degraded', detail: fsPing.e.message });
    else checks.push({ name: 'Firestore (your Firebase database)', state: fsPing.v < 2000 ? 'Healthy' : 'Degraded', detail: 'Read in ' + fsPing.v + ' ms.' + (locP && locP.v ? ' Location: ' + locP.v + '.' : '') });
    if (authPing.e) checks.push({ name: 'Firebase Authentication', state: 'Degraded', detail: authPing.e.message });
    else checks.push({ name: 'Firebase Authentication', state: authPing.v < 2000 ? 'Healthy' : 'Degraded', detail: 'Answered in ' + authPing.v + ' ms.' });
    checks.push({ name: 'Package and licence signing key', state: this.cp.keys && this.cp.keys.privatePem ? 'Healthy' : 'Not connected', detail: this.cp.keys && this.cp.keys.privatePem ? 'Loaded. Fingerprint ' + this.cp.fingerprint : 'GHUM_SIGNING_PRIVATE_KEY is not set on Vercel.' });
    checks.push({ name: 'Public address for institution servers', state: base ? 'Healthy' : 'Not connected', detail: base || 'PUBLIC_BASE_URL is not set.' });
    const rules = rulesP.v || 'unknown';
    checks.push({ name: 'Firestore rules (v47 feature checks)', state: rules === 'yes' ? 'Healthy' : rules === 'no' ? 'Degraded' : 'Unknown', detail: rules === 'yes' ? 'Published rules include the v47 feature checks.' : rules === 'no' ? 'Published rules are older than v47: feature switches are only hidden in the app until you publish firestore.rules.' : 'Could not read the published rules: the service account needs the "Firebase Rules Viewer" role (Google Cloud console → IAM). The rules themselves may well be published; this only affects this check.' });
    const region = (this.env || {}).VERCEL_REGION || null; const loc = locP && locP.v || null;
    if (region || loc) checks.push({ name: 'Server location', state: region && loc && !sameArea(region, loc) ? 'Degraded' : 'Healthy',
      detail: `Functions run in ${region || 'an unknown region'}; Firestore is in ${loc || 'an unknown location'}.` + (region && loc && !sameArea(region, loc) ? ' They are far apart, which makes every page slower. Set "regions" in vercel.json to the region nearest your Firestore.' : '') });
    const env = this.env || {};
    const deploy = { environment: env.VERCEL_ENV || null, commit: env.VERCEL_GIT_COMMIT_SHA ? env.VERCEL_GIT_COMMIT_SHA.slice(0, 7) : null, branch: env.VERCEL_GIT_COMMIT_REF || null,
      message: env.VERCEL_GIT_COMMIT_MESSAGE ? env.VERCEL_GIT_COMMIT_MESSAGE.slice(0, 120) : null, url: env.VERCEL_URL || null, deploymentId: env.VERCEL_DEPLOYMENT_ID || null,
      note: env.VERCEL_ENV ? null : 'Vercel deployment details are not available (they are filled in automatically on Vercel).' };
    let frontend = null;
    if (frontP) { if (frontP.e) frontend = 'could not fetch: ' + frontP.e.message; else { const m = /name="examflow-version" content="([^"]+)"/.exec(frontP.v); frontend = m ? m[1] : 'not found'; } }
    let sw = null; try { sw = require('./builder').softwareInfo(this.cp.sw()); } catch (e) { sw = { error: e.message }; }
    const servers = insts.map(i => { const h = serverHealth(i, now); return { id: i.id, name: i.name, ...h, serverVersion: i.server && i.server.serverVersion || null, packageVersion: i.server && i.server.packageVersion || null,
      compatible: !i.server || !i.server.serverVersion ? null : sw && sw.serverVersion ? (String(i.server.serverVersion).split('.')[0] === String(sw.serverVersion).split('.')[0]) : null,
      needsMaintenance: !!(i.server && i.server.serverVersion && sw && sw.serverVersion && i.server.serverVersion !== sw.serverVersion), sync: i.sync || null,
      load: i.server && i.server.load && i.server.load.at > now - 15 * 60000 ? i.server.load : null }; });
    const errors = errorsP; const failed = auditP.filter(a => a.result === 'failed').slice(0, 30); const events = eventsP;
    return { checks, deploy, frontendVersion: frontend, software: sw, servers, errors, failedOps: failed, events, serverTime: now, tookMs: Date.now() - t0,
      definitions: { Healthy: 'Reported within 3 check-in intervals; database and last configuration sync OK.', Degraded: 'Reporting, but something it reports is wrong.', Unknown: 'No report for more than 3 intervals but less than 24 hours. Not a confirmed outage.', Offline: 'No report for over 24 hours.', 'Not connected': 'No server registered.' },
      policy: { frontend: 'The app itself updates through GitHub → Vercel, for cloud users and every institution app that loads it.', configuration: 'Feature switches, settings, announcements and messages reach institution servers in their signed check-in; this page shows whether each has applied them.', backend: 'Institution server software changes only when their IT installs a new install package. Nothing here downloads or installs code on their server.' } };
  },

  /* ── Security center ── */
  async x_security_get(admin) {
    const now = this.now();
    const [team, sessions0, sec0, audit, s, rules, src] = await Promise.all([this.x_admins_list(admin), this.store.recent(K.sessions, 'lastAt', now - 30 * DAY, 500),
      this.store.recent(K.security, 't', now - 7 * DAY, 3000), this.store.recent(C.audit, 't', now - 90 * DAY, 5000), this.settings(), this.rulesEnforce(), this.platform.rulesSource()]);
    const all = [...team.owners, ...team.team.filter(a => a.status === 'active')];
    const mfa = await Promise.all(all.map(async a => { const u = await this.platform.getUserByEmail(a.email);
      return { email: a.email, role: a.roleName, account: !!u, verified: u ? u.emailVerified : null, providers: u ? u.providers : [], factors: u ? u.mfaFactors : [],
        note: !u ? 'No account yet.' : u.mfaFactors.length ? 'Second factor enrolled in Firebase.' : u.providers.includes('google.com') ? 'Signs in with Google: 2-step verification is managed in the Google account and isn\'t visible to ExamFlow.' : 'Password only, no second factor. Use Google sign-in with 2-step verification for admins.' }; }));
    const sessions = sessions0; const sec = sec0;
    const appCheck = ['monitor', 'enforce'].includes(String((this.env && this.env.APPCHECK) || '').toLowerCase()) ? String(this.env.APPCHECK).toLowerCase() : 'off';
    const bl = {}; for (const e of sec.filter(e => e.kind === 'rate.limited' || e.kind === 'appcheck.failed')) {
      const why = e.kind === 'rate.limited' ? 'too many requests' : 'bot check: ' + (e.reason || 'failed'), k = (e.ip || '?') + '|' + (e.route || '') + '|' + why;
      const b = bl[k] = bl[k] || { ip: e.ip || null, route: e.route || '', why, n: 0, last: 0, ua: e.ua || '' }; b.n++; if (e.t > b.last) { b.last = e.t; b.ua = e.ua || b.ua; } }
    const blocked = { appCheck, rows: Object.values(bl).sort((a, b) => b.last - a.last).slice(0, 50) };
    const denied = {}; for (const e of sec.filter(e => e.kind === 'admin.denied')) { const k = (e.email || 'no email') + ' · ' + (e.ip || '?'); denied[k] = denied[k] || { who: e.email || null, ip: e.ip || null, n: 0, last: 0, codes: {} }; denied[k].n++; denied[k].last = Math.max(denied[k].last, e.t); denied[k].codes[e.code] = (denied[k].codes[e.code] || 0) + 1; }

    let rulesAdmins = null; if (typeof src === 'string') { const m = /function adminEmails\(\)\s*\{\s*return\s*\[([^\]]*)\]/.exec(src); if (m) rulesAdmins = (m[1].match(/'([^']+)'|"([^"]+)"/g) || []).map(x => x.replace(/['"]/g, '').toLowerCase()); }
    const review = [
      this.cp.keys && this.cp.keys.privatePem ? { item: 'Package signing key on the server only', ok: true, detail: 'Stored in Vercel environment variables, never sent to browsers.' }
        : { item: 'Package signing key on the server only', ok: null, state: 'Not set', detail: 'Only needed to make install packages for institutions. Add GHUM_SIGNING_PRIVATE_KEY on Vercel when you need it.' },
      { item: 'Admin emails must be verified', ok: true, detail: 'Enforced on every Admin Monitor request.' },
      { item: 'Sensitive changes need a recent sign-in', ok: s.security.reauthMinutes <= 30, detail: 'Within ' + s.security.reauthMinutes + ' minutes.' },
      { item: 'Platform owners match the Firestore rules', ok: rulesAdmins ? this.owners.every(o => rulesAdmins.includes(o)) && rulesAdmins.every(o => this.owners.includes(o)) : null,
        detail: rulesAdmins ? 'Rules: ' + rulesAdmins.join(', ') + ' · Server: ' + this.owners.join(', ') : 'Could not read the published rules (give the service account the "Firebase Rules Viewer" role to check this).' },
      { item: 'Firestore rules include the v47 feature checks', ok: rules === 'yes' ? true : rules === 'no' ? false : null, detail: rules === 'unknown' ? 'Could not read the published rules (give the service account the "Firebase Rules Viewer" role to check this).' : '' },
      { item: 'Firestore rules include the v48 security update', ok: typeof src === 'string' ? src.includes('ef-security-v48') : null, detail: typeof src === 'string' ? (src.includes('ef-security-v48') ? 'Answer keys and attempts are protected.' : 'Publish the v48 firestore.rules (Firebase Console → Firestore → Rules).') : 'Could not read the published rules (give the service account the "Firebase Rules Viewer" role to check this).' },
      await (async () => { const st = await this.store.get(K.config, 'v48secure'); return { item: 'Existing data secured (v48)', ok: st && st.done ? true : null, state: st ? 'In progress' : 'Not run yet',
        detail: st && st.done ? `Done ${new Date(st.updatedAt).toISOString().slice(0, 10)}: ${st.counts.keys} answer keys moved, ${st.counts.passwords} passwords hashed, ${st.counts.attempts} attempts stamped.` : 'Run "Secure existing data" below once, outside exam times.' }; })(),
      { item: 'Bot check (Firebase App Check) on ExamFlow\'s APIs', ok: appCheck === 'enforce' ? true : appCheck === 'monitor' ? null : false, state: appCheck === 'monitor' ? 'Watch only' : undefined,
        detail: appCheck === 'enforce' ? 'Requests that don\'t come from the ExamFlow page are refused.' : appCheck === 'monitor' ? 'Checked and reported below, not refused yet. Switch APPCHECK to enforce when the page shows no real users being reported.' : 'Off. See docs/SECURITY-v48.md → v49.5 (free).' },
      { item: 'Firestore rules include the v49.5 limits', ok: typeof src === 'string' ? src.includes('ef-security-v49.5') : null, detail: typeof src === 'string' ? (src.includes('ef-security-v49.5') ? 'Attempt size limits, short feedback fields, a counter that only counts.' : 'Publish firestore.rules from the v49.5 update.') : 'Could not read the published rules.' },
      { item: 'Every owner signs in with a verified account', ok: mfa.filter(m => m.role === 'Platform Owner').every(m => m.verified), detail: '' }
    ];
    return { blocked, team: all.map(a => ({ email: a.email, role: a.roleName, perms: a.perms || null, lastSeenAt: a.lastSeenAt })), roles: team.roles, mfa, sessions, failedAuth: Object.values(denied).sort((a, b) => b.n - a.n).slice(0, 30),
      permissionDenials: sec.filter(e => e.kind === 'permission.denied').slice(0, 30), permissionChanges: audit.filter(a => /^(admins|roles)\./.test(a.action)).sort((a, b) => b.t - a.t).slice(0, 30),
      highRisk: audit.filter(a => a.risk === 'high').sort((a, b) => b.t - a.t).slice(0, 50), alerts: await securityAlerts(this, now), review, serverTime: now };
  },
  /* v49: the exam calendar — exams opening in the next days, how many students to expect in each hour, and
     peaks to prepare for (no releases while large exams run). Expected students per exam = the class list
     when known, otherwise that teacher's average attempts per exam (at least 1). */
  async x_calendar_get(admin, b) {
    const now = this.now(), HOUR = 3600000, days = Math.min(Math.max(Number(b.days) || 7, 1), 31);
    const [exams, sessions, teachers] = await Promise.all([this.platform.exams(), this.platform.sessions(), this.platform.teachers()]);
    const perExam = new Map(); for (const s of sessions) perExam.set(s.examToken, (perExam.get(s.examToken) || 0) + 1);
    const byTeacher = new Map(); for (const e of exams) { const n = perExam.get(e.token); if (n) { const t = byTeacher.get(e.teacherUid) || { n: 0, k: 0 }; t.n += n; t.k++; byTeacher.set(e.teacherUid, t); } }
    const tname = new Map(teachers.map(t => [t.uid, t.name || t.email || t.uid]));
    const expect = e => e.students || Math.max(1, Math.round(((byTeacher.get(e.teacherUid) || {}).n || 0) / (((byTeacher.get(e.teacherUid) || {}).k) || 1)));
    const live = exams.filter(e => !e.trashed && !e.draft && e.startTime && e.endTime && e.startTime <= now && (e.endTime > now || e.reopened));
    const soon = exams.filter(e => !e.trashed && !e.draft && e.startTime && e.startTime > now && e.startTime < now + days * 86400000).sort((x, y) => x.startTime - y.startTime);
    const slots = new Map();
    for (const e of soon) { const k = Math.floor(e.startTime / HOUR) * HOUR; const s = slots.get(k) || { start: k, exams: 0, expected: 0 }; s.exams++; s.expected += expect(e); slots.set(k, s); }
    const hours = [...slots.values()].sort((x, y) => x.start - y.start);
    const peak = hours.reduce((m, h) => h.expected > (m ? m.expected : -1) ? h : m, null);
    const activeNow = sessions.filter(s => !s.submitted && s.startedAt && s.startedAt > now - 6 * HOUR).length;
    // v49.4: right now — students who saved in the last 2 minutes, starts and submits in the last 10, app errors in the
    // last hour, and what institution servers reported at their last check-in
    const MIN = 60000, errs = await this.store.recent(K.errors, 't', now - HOUR, 5000).catch(() => []);
    const insts = await this.store.all(C.inst).catch(() => []);
    const instLoad = insts.filter(i => i.server && i.server.load && i.server.load.at > now - 15 * MIN).map(i => ({ name: i.name, ...i.server.load }));
    const live2 = { saving: sessions.filter(s => !s.submitted && s.lastSeen && s.lastSeen > now - 2 * MIN).length,
      started10: sessions.filter(s => s.startedAt && s.startedAt > now - 10 * MIN).length, submitted10: sessions.filter(s => s.submittedAt && s.submittedAt > now - 10 * MIN).length,
      errors1h: errs.length, institutions: instLoad, instStudents: instLoad.reduce((a, l) => a + (l.students || 0), 0) };
    const big = Number(b.bigThreshold) || 500;
    return { serverTime: now, days, now2: live2, live: live.map(e => ({ token: e.token, course: e.course, teacher: tname.get(e.teacherUid) || null, endTime: e.endTime, expected: expect(e) })), activeNow,
      upcoming: soon.slice(0, 300).map(e => ({ token: e.token, course: e.course, teacher: tname.get(e.teacherUid) || null, startTime: e.startTime, endTime: e.endTime, expected: expect(e), camera: !!e.camOn })),
      hours, peak, bigThreshold: big, warnings: hours.filter(h => h.expected >= big).map(h => ({ start: h.start, expected: h.expected, text: `About ${h.expected} students start in the hour from ${new Date(h.start).toISOString().slice(0, 16).replace('T', ' ')} UTC. Don't deploy changes around then.` })) };
  },
  /* v48: moves answer keys out of every exam, hashes old plain-text attempt passwords and stamps attempts with
     their teacher. Works in steps (about 20 seconds each) so it never times out; the page calls it again with
     `after` until done. Safe to run again. Nothing is deleted. */
  async x_security_secureData(admin, b) {
    if (b.confirm !== true) bad('Confirm first.', 400, 'confirm');
    if (!this.attempts) bad('The attempt service is not available on this server.', 503, 'not_configured');
    const { secureExam } = require('./attempt-core');
    const t0 = Date.now(); const after = String(b.after || '');
    const tokens = (await this.platform.exams()).map(e => e.token).filter(Boolean).sort();
    const prev = (after && await this.store.get(K.config, 'v48secure')) || null;
    const counts = prev && prev.counts ? { ...prev.counts } : { exams: 0, keys: 0, passwords: 0, attempts: 0, snapshots: 0 };
    let next = null, n = 0, last = after;
    for (const tok of tokens) {
      if (after && tok <= after) continue;
      if (n >= 300 || Date.now() - t0 > 20000) { next = last; break; }
      const exam = await this.attempts.getExam(tok); n++; last = tok;
      if (exam) { counts.exams++; await secureExam(this.attempts, { ...exam, token: tok }, counts); }
    }
    const done = next === null;
    await this.store.set(K.config, 'v48secure', { done, counts, updatedAt: this.now(), by: admin.email, total: tokens.length });
    if (done) await this.audit(admin, 'security.secureData', { type: 'data', id: 'v48' }, 'ok', counts);
    return { done, next, counts, total: tokens.length };
  },
  async x_security_revokeSession(admin, b) {
    if (b.confirm !== true) bad('Confirm first.', 400, 'confirm');
    const s = await this.store.get(K.sessions, String(b.id || '')); if (!s) bad('Session not found.', 404, 'not_found');
    if (s.email === admin.email) bad('Use "Sign out everywhere" in Admin Settings for your own sessions.', 403, 'self');
    if (this.owners.includes(s.email) && !admin.owner) bad('Only a platform owner can sign out an owner.', 403, 'owner_locked');
    for (const x of await this.store.where(K.sessions, 'email', s.email)) await this.store.set(K.sessions, x.id, { ...x, revokedAt: this.now(), revokedBy: admin.email });
    let tokens = 'revoked'; try { if (s.uid) await this.platform.revokeTokens(s.uid); } catch (e) { tokens = 'failed: ' + e.message; }
    await this.audit(admin, 'security.revokeSession', { type: 'admin', id: s.email }, tokens === 'revoked' ? 'ok' : 'failed', { sessionId: s.id, tokens });
    // v48: say so plainly when their Firebase sign-in could not be ended (the Admin Monitor sessions still are).
    if (tokens !== 'revoked') bad('Their Admin Monitor sessions were ended, but their Firebase sign-in could not be revoked (' + tokens.slice(8, 200) + '). Try again, or disable the account under Users.', 502, 'revoke_failed');
    return { ok: true, note: 'Signed out of the Admin Monitor everywhere. Firebase sign-in tokens were ' + tokens + '; any other ExamFlow tab of theirs ends within about an hour.' };
  },
  async x_security_ackAlert(admin, b) {
    const idv = String(b.id || ''); if (!/^[A-Za-z0-9_.-]{3,120}$/.test(idv)) bad('Invalid alert.');
    await this.store.set(K.alerts, idv, { id: idv, by: admin.email, at: this.now(), note: String(b.note || '').slice(0, 300) });
    await this.audit(admin, 'security.ackAlert', { type: 'alert', id: idv }, 'ok', { note: b.note || null });
    return { ok: true };
  },

  /* ── Audit logs ── */
  async auditRows(b) {
    const from = b.from ? Date.parse(b.from) : null, to = b.to ? Date.parse(b.to) + DAY : null;
    let rows = b.institutionId ? await this.store.where(C.audit, 'institutionId', String(b.institutionId)) : await this.store.recent(C.audit, 't', Number.isFinite(from) ? from : 0, 10000);
    if (from) rows = rows.filter(a => a.t >= from); if (to) rows = rows.filter(a => a.t < to);
    if (b.actor) rows = rows.filter(a => String(a.actor || '').toLowerCase().includes(String(b.actor).toLowerCase()));
    if (b.actionPrefix) rows = rows.filter(a => String(a.action || '').startsWith(b.actionPrefix));
    if (b.target) rows = rows.filter(a => String(a.target || '').includes(String(b.target)));
    if (b.institutionId) rows = rows.filter(a => a.institutionId === b.institutionId);
    if (b.result) rows = rows.filter(a => a.result === b.result);
    if (b.risk) rows = rows.filter(a => a.risk === b.risk);
    return rows.sort((x, y) => y.t - x.t);
  },
  async x_audit_list(admin, b) {
    const rows = await this.auditRows(b); const size = Math.min(Math.max(Number(b.pageSize) || 50, 10), 200), page = Math.max(Number(b.page) || 1, 1);
    const areas = ['activity', 'admin', 'admins', 'allowlist', 'ann', 'audit', 'console', 'features', 'inst', 'licence', 'msg', 'package', 'plans', 'regcode', 'roles', 'security', 'server', 'settings', 'users'];
    return { rows: rows.slice((page - 1) * size, page * size), total: rows.length, page, pageSize: size, actions: areas,
      audit: rows.slice(0, Math.min(Number(b.limit) || size, 1000)) };
  },
  async x_audit_export(admin, b) {
    const rows = (await this.auditRows(b)).slice(0, 5000);
    await this.audit(admin, 'audit.export', { type: 'audit', id: 'export' }, 'ok', { rows: rows.length, filters: { from: b.from || null, to: b.to || null, actor: b.actor || null, actionPrefix: b.actionPrefix || null } });
    return { columns: ['time', 'actor', 'role', 'action', 'targetType', 'target', 'institutionId', 'result', 'reason', 'requestId', 'ip'],
      rows: rows.map(a => [new Date(a.t).toISOString(), a.actor, a.role, a.action, a.targetType, a.target, a.institutionId, a.result, a.detail && (a.detail.reason || a.detail.error) || '', a.requestId, a.ip]) };
  },

  /* ── Reports ── */
  async x_reports_run(admin, b) {
    const now = this.now(); const type = String(b.type || ''); const need = p => this.need(admin, p);
    const insts = async () => { need('institutions.view'); return this.store.all(C.inst); };
    const d = t => t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '';
    switch (type) {
      case 'institutions': { const I = await insts(); return { title: 'Institution directory', columns: ['ID', 'Name', 'Deployment', 'Package', 'Licence', 'Expiry', 'Teachers', 'Server', 'Server version', 'Contact', 'Created'],
        rows: I.map(i => { const v = this.cp.view(i, now).licenceState; return [i.id, i.name, i.deploymentType, i.entitlement ? i.entitlement.planName + ' v' + i.entitlement.version : '', v.status, v.expiryDate || '', i.allowlistCount || 0, serverHealth(i, now).state, i.server && i.server.serverVersion || '', i.contact && i.contact.email || '', d(i.createdAt)]; }) }; }
      case 'licences': case 'expiring': { need('licences.view'); const I = await this.store.all(C.inst); let r = I.map(i => ({ i, v: this.cp.view(i, now).licenceState }));
        if (type === 'expiring') r = r.filter(x => Number.isFinite(x.i.licence && x.i.licence.expiresAt) && x.i.licence.expiresAt > now && x.i.licence.expiresAt - now <= 90 * DAY).sort((a, c) => a.i.licence.expiresAt - c.i.licence.expiresAt);
        return { title: type === 'expiring' ? 'Licences ending in the next 90 days' : 'Licence status', columns: ['Institution', 'Status', 'Activation', 'Expiry', 'Days left', 'Grace days', 'Length', 'Suspended reason'],
          rows: r.map(x => [x.i.name, x.v.status, x.v.activationDate || '', x.v.expiryDate || '', x.v.remainingDays ?? '', x.v.graceDays || 0, x.v.durationLabel || '', x.v.suspendedReason || '']) }; }
      case 'packages': { need('packages.view'); const P = await this.plans(); const I = await this.store.all(C.inst);
        return { title: 'Package distribution', columns: ['Package', 'Current version', 'Status', 'Institutions', 'On an older version'], rows: P.map(p => { const on = I.filter(i => i.entitlement && i.entitlement.planId === p.id); return [p.name, p.version, p.status, on.length, on.filter(i => i.entitlement.version !== p.version).length]; }) }; }
      case 'users': { need('users.view'); const R = (await this.userRows()).filter(r => r.accountType === 'cloud');
        return { title: 'User account status', columns: ['Name', 'Email', 'Role', 'Status', 'Institution', 'Exams', 'Joined', 'Last active'], rows: R.map(r => [r.name, r.email, r.role, r.status, r.institutionName, r.exams, d(r.createdAt), d(r.lastActiveAt)]) }; }
      case 'entitlements': { const I = await insts(); const cfg = await this.featureConfig();
        return { title: 'Feature entitlements by institution', columns: ['Institution', 'Package', ...FEATURES.map(f => f.name)],
          rows: I.map(i => { const e = effective(cfg, { kind: 'institution', entitled: i.entitlement ? i.entitlement.features : null, overrides: i.featureOverrides || {} }); return [i.name, i.entitlement ? i.entitlement.planName : '(none: global defaults)', ...FEATURES.map(f => e[f.key].on ? 'on' : 'off (' + e[f.key].source + ')')]; }) }; }
      case 'admin-activity': { need('audit.view'); const R = await this.auditRows(b); return { title: 'Administrative activity', columns: ['Time', 'Admin', 'Action', 'Target', 'Result'], rows: R.slice(0, 5000).map(a => [d(a.t), a.actor, a.action, a.target || '', a.result]) }; }
      case 'server-health': { const I = await insts(); return { title: 'Server health summary', columns: ['Institution', 'State', 'Why', 'Last report', 'Server version', 'Config applied'],
        rows: I.map(i => { const h = serverHealth(i, now); return [i.name, h.state, h.why, d(h.lastSeenAt), i.server && i.server.serverVersion || '', i.sync && i.sync.appliedVersion && i.sync.appliedVersion === i.sync.currentVersion ? 'yes' : i.server && i.server.serverId ? 'pending' : 'no server']; }) }; }
      case 'announcements': { need('announcements.view'); const A = await this.store.all(K.ann);
        return { title: 'Announcement history', columns: ['Heading', 'State', 'Audience', 'Category', 'Priority', 'Start', 'End', 'Published', 'By'], rows: A.sort((a, c) => (c.updatedAt || 0) - (a.updatedAt || 0)).map(a => [a.heading, annState(a, now), a.audience, a.category, a.priority, d(a.startAt), d(a.endAt), d(a.publishedAt), a.publishedBy || a.createdBy]) }; }
    }
    bad('Unknown report.');
  },

  /* ── Cloud activity: exams, live sessions, feedback (the v45 Admin Monitor tabs) ── */
  async x_activity_get(admin) {
    const [teachers, exams, sessions, feedback] = await Promise.all([this.platform.teachers(), this.platform.exams(), this.platform.sessions(), this.platform.feedback()]);
    return { teachers, exams, sessions, feedback, owner: admin.owner };
  },
  async x_activity_deleteExam(admin, b) {
    if (b.confirm !== true) bad('Confirm first.', 400, 'confirm');
    const token = String(b.token || ''); if (!token) bad('Which exam?');
    await this.platform.deleteExam(token);
    await this.audit(admin, 'activity.deleteExam', { type: 'exam', id: token }, 'ok', { reason: b.reason || null });
    return { ok: true };
  },
  async x_activity_deleteFeedback(admin, b) {
    if (b.confirm !== true) bad('Confirm first.', 400, 'confirm');
    await this.platform.deleteFeedback(String(b.id || ''));
    await this.audit(admin, 'activity.deleteFeedback', { type: 'feedback', id: String(b.id || '') }, 'ok', {});
    return { ok: true };
  }
};
module.exports = { methods, serverHealth, securityAlerts };
