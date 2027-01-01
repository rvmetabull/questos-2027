/**
 * QuestOS 2027 — Free 15-Minute Fitbit / Google Health API v4 -> Private GitHub data.json Sync
 * (Also retains optional HC Webhook doPost support.)
 *
 * Zero phone apps · Zero APK sideloading · $0 forever on Google Apps Script.
 *
 * Required Script Properties (Project Settings -> Script Properties):
 *   WEBHOOK_SECRET        - Random secret string (used for ?secret=... and OAuth state)
 *   GH_OWNER              - Your GitHub username
 *   GH_REPO               - Your private QuestOS data repo name
 *   GH_TOKEN              - Fine-grained GitHub PAT (Contents: Read & Write on data repo)
 *   GHEALTH_CLIENT_ID     - Google Cloud OAuth 2.0 Web Client ID (Google Health API enabled)
 *   GHEALTH_CLIENT_SECRET - Google Cloud OAuth 2.0 Web Client Secret
 *   WEBAPP_URL            - Your deployed Apps Script Web App URL (https://script.google.com/macros/s/.../exec)
 *
 * Auto-populated after 1-click OAuth (?secret=...&action=auth):
 *   GHEALTH_REFRESH_TOKEN - Stored automatically by Apps Script
 *
 * Optional Script Properties:
 *   GH_BRANCH             - Defaults to "main"
 *   GH_PATH               - Defaults to "data.json"
 *   TIMEZONE              - Defaults to "Asia/Kolkata"
 *   LOOKBACK_DAYS         - Defaults to "3" (set up to "14" for backfill)
 *
 * Schedule:
 *   In Apps Script -> Triggers -> Add Trigger:
 *     Function: syncGoogleHealthNow | Event: Time-driven | Minutes timer | Every 15 minutes
 */

var GHEALTH_SCOPES = [
  'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
  'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
  'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly'
];

// ---------- Web App Endpoints (Status, 1-Click OAuth, Manual Sync, Optional Webhook) ----------

function doGet(e) {
  var cfg = getConfig_();
  var params = (e && e.parameter) || {};

  // 1. OAuth 2.0 Callback from Google (?code=...&state=WEBHOOK_SECRET)
  if (params.code) {
    if (!cfg.secret || params.state !== cfg.secret) {
      return htmlResponse_('<h2>Unauthorized OAuth state</h2><p>Secret mismatch. Retry ?secret=...&action=auth.</p>');
    }
    var tokenRes = exchangeAuthCode_(cfg, params.code);
    if (!tokenRes.ok) {
      return htmlResponse_('<h2>Google Health Auth Failed</h2><pre>' + escapeHtml_(tokenRes.error) + '</pre>');
    }
    var firstSync = syncGoogleHealthInternal_(7);
    return htmlResponse_(
      '<h2>QuestOS × Google Health Connected!</h2>' +
      '<p>Refresh token saved securely in Script Properties.</p>' +
      '<p><strong>First sync result:</strong></p>' +
      '<pre>' + escapeHtml_(JSON.stringify(firstSync, null, 2)) + '</pre>' +
      '<p>Now add a <strong>15-minute Time-driven Trigger</strong> for <code>syncGoogleHealthNow</code> in Apps Script.</p>'
    );
  }

  if (params.error) {
    return htmlResponse_('<h2>Google OAuth Error</h2><pre>' + escapeHtml_(params.error) + '</pre>');
  }

  // All other GET actions require ?secret=WEBHOOK_SECRET
  if (!cfg.secret || params.secret !== cfg.secret) {
    return jsonResponse_({ ok: false, error: 'Unauthorized' });
  }

  var action = String(params.action || 'status').toLowerCase();

  // 2. Start Google Health OAuth Flow (?secret=...&action=auth)
  if (action === 'auth') {
    if (!cfg.ghClientId || !cfg.ghClientSecret || !cfg.webAppUrl) {
      return jsonResponse_({
        ok: false,
        error: 'Set GHEALTH_CLIENT_ID, GHEALTH_CLIENT_SECRET, and WEBAPP_URL in Script Properties first.'
      });
    }
    var authUrl = buildGoogleAuthUrl_(cfg);
    return htmlResponse_(
      '<h2>Connect Fitbit / Google Health</h2>' +
      '<p>Click below to authorize read-only access (Sleep, Weight, Steps, Resting HR, Exercise):</p>' +
      '<p><a href="' + escapeHtml_(authUrl) + '" style="display:inline-block;padding:12px 20px;background:#0f766e;color:#fff;border-radius:8px;text-decoration:none;font-weight:bold;">Authorize Google Health API</a></p>' +
      '<p style="color:#666;font-size:12px;">If Google shows an "unverified app" screen for your personal project, click <strong>Advanced → Go to QuestOS</strong>.</p>'
    );
  }

  // 3. Run Manual Sync (?secret=...&action=sync&days=7)
  if (action === 'sync') {
    var days = parseInt(params.days, 10) || 7;
    return jsonResponse_(syncGoogleHealthInternal_(Math.min(Math.max(days, 1), 30)));
  }

  // 4. Default health status check
  return jsonResponse_({
    ok: true,
    service: 'QuestOS Google Health v4 Sync Bridge',
    timezone: cfg.timezone,
    target: cfg.owner && cfg.repo ? cfg.owner + '/' + cfg.repo + '/' + cfg.path : 'unconfigured',
    googleHealthConfigured: Boolean(cfg.ghClientId && cfg.ghClientSecret && cfg.webAppUrl),
    googleHealthAuthorized: Boolean(cfg.ghRefreshToken)
  });
}

/**
 * Attach this function to a 15-minute Time-driven Trigger in Apps Script!
 */
function syncGoogleHealthNow() {
  var cfg = getConfig_();
  var res = syncGoogleHealthInternal_(cfg.lookbackDays);
  Logger.log(JSON.stringify(res));
  if (!res.ok) {
    throw new Error(res.error || 'Google Health sync failed');
  }
  return res;
}

/**
 * Optional: still accepts HC Webhook POST payloads if ever used.
 */
function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    var cfg = getConfig_();
    var secret = (e && e.parameter && e.parameter.secret) || '';
    if (!cfg.secret || secret !== cfg.secret) {
      return jsonResponse_({ ok: false, error: 'Unauthorized: invalid or missing ?secret=' });
    }
    if (!cfg.owner || !cfg.repo || !cfg.token) {
      return jsonResponse_({ ok: false, error: 'Missing GH_OWNER, GH_REPO, or GH_TOKEN in Script Properties' });
    }
    var raw = (e && e.postData && e.postData.contents) || '';
    if (!raw) return jsonResponse_({ ok: false, error: 'Empty POST body' });

    var payload = JSON.parse(raw);
    if (payload && payload.body && typeof payload.body === 'object' && !Array.isArray(payload.body)) {
      payload = payload.body;
    }
    var snapshots = extractHcWebhookSnapshots_(payload, cfg.timezone);
    return jsonResponse_(commitSnapshotsToGitHub_(cfg, snapshots, lock, 'sync(health): HC Webhook update'));
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

// ---------- Google Health API v4 Sync Engine ----------

function syncGoogleHealthInternal_(lookbackDays) {
  var lock = LockService.getScriptLock();
  try {
    var cfg = getConfig_();
    if (!cfg.owner || !cfg.repo || !cfg.token) {
      return { ok: false, error: 'Missing GH_OWNER, GH_REPO, or GH_TOKEN in Script Properties.' };
    }
    if (!cfg.ghClientId || !cfg.ghClientSecret || !cfg.ghRefreshToken) {
      return { ok: false, error: 'Google Health not authorized yet. Open WEBAPP_URL?secret=...&action=auth' };
    }

    var tokenRes = refreshAccessToken_(cfg);
    if (!tokenRes.ok) {
      return { ok: false, error: 'OAuth refresh failed: ' + tokenRes.error };
    }
    var accessToken = tokenRes.accessToken;

    var days = Math.min(Math.max(Number(lookbackDays) || 3, 1), 30);
    var now = new Date();
    var startDate = new Date(now.getTime() - (days - 1) * 86400000);
    var tomorrowDate = new Date(now.getTime() + 86400000);

    var startStr = formatDateInTz_(startDate, cfg.timezone, 'yyyy-MM-dd');
    var endExclusiveStr = formatDateInTz_(tomorrowDate, cfg.timezone, 'yyyy-MM-dd');

    var byDate = {};
    var errors = [];

    function getDay(dateKey) {
      if (!byDate[dateKey]) byDate[dateKey] = { date: dateKey };
      return byDate[dateKey];
    }

    // 1. Steps via dailyRollUp (reconciled daily totals in civil time)
    try {
      var stepsBody = {
        range: {
          start: { date: parseYmdParts_(startStr), time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 } },
          end: { date: parseYmdParts_(endExclusiveStr), time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 } }
        },
        windowSizeDays: 1,
        dataSourceFamily: 'users/me/dataSourceFamilies/all-sources'
      };
      var stepsRes = ghealthFetch_(accessToken, 'POST', '/users/me/dataTypes/steps/dataPoints:dailyRollUp', stepsBody);
      (stepsRes.rollupDataPoints || []).forEach(function (pt) {
        var dateObj = (pt.civilStartTime && pt.civilStartTime.date) || (pt.start && pt.start.date);
        var count = pt.steps && pt.steps.countSum ? parseInt(pt.steps.countSum, 10) : 0;
        if (dateObj && count > 0) {
          var dk = ymdObjToStr_(dateObj);
          var day = getDay(dk);
          if (!day.steps || count > day.steps) day.steps = count;
        }
      });
    } catch (e1) { errors.push('steps: ' + e1.message); }

    // 2. Sleep via reconcile (prefers mainSleep, handles civil_end_time)
    try {
      var sleepFilter = 'sleep.interval.civil_end_time >= "' + startStr + '" AND sleep.interval.civil_end_time < "' + endExclusiveStr + '"';
      var sleepPts = ghealthListAll_(accessToken, '/users/me/dataTypes/sleep/dataPoints:reconcile', sleepFilter, 25);
      var bestSleepMeta = {};
      sleepPts.forEach(function (dp) {
        var s = dp.sleep;
        if (!s || !s.interval) return;
        var isMain = Boolean(s.metadata && s.metadata.mainSleep);
        var isNap = Boolean(s.metadata && s.metadata.nap);
        if (isNap && !isMain) return;

        var startMs = s.interval.startTime ? new Date(s.interval.startTime).getTime() : NaN;
        var endMs = s.interval.endTime ? new Date(s.interval.endTime).getTime() : NaN;
        var minsAsleep = s.summary && s.summary.minutesAsleep ? parseInt(s.summary.minutesAsleep, 10) : 0;
        var minsPeriod = s.summary && s.summary.minutesInSleepPeriod ? parseInt(s.summary.minutesInSleepPeriod, 10) : 0;
        var durationMins = minsAsleep || minsPeriod || (!isNaN(startMs) && !isNaN(endMs) ? Math.round((endMs - startMs) / 60000) : 0);
        if (durationMins < 60) return;

        var wakeDateKey = civilDateOrFormat_(s.interval.civilEndTime, s.interval.endTime, cfg.timezone);
        if (!wakeDateKey) return;

        var prev = bestSleepMeta[wakeDateKey];
        var shouldReplace = !prev || (isMain && !prev.isMain) || (isMain === prev.isMain && durationMins > prev.durationMins);
        if (shouldReplace) {
          bestSleepMeta[wakeDateKey] = { isMain: isMain, durationMins: durationMins };
          var day = getDay(wakeDateKey);
          day.sleepBedtime = civilTimeOrFormat_(s.interval.civilStartTime, s.interval.startTime, cfg.timezone);
          day.sleepWakeTime = civilTimeOrFormat_(s.interval.civilEndTime, s.interval.endTime, cfg.timezone);
          day.sleepHours = round1_(durationMins / 60);
        }
      });
    } catch (e2) { errors.push('sleep: ' + e2.message); }

    // 3. Weight (weightGrams -> kg)
    try {
      var weightFilter = 'weight.sample_time.civil_time >= "' + startStr + '" AND weight.sample_time.civil_time < "' + endExclusiveStr + '"';
      var weightPts = ghealthListAll_(accessToken, '/users/me/dataTypes/weight/dataPoints', weightFilter, 200);
      var latestWeightTs = {};
      weightPts.forEach(function (dp) {
        var w = dp.weight;
        if (!w || !w.sampleTime) return;
        var grams = Number(w.weightGrams || 0);
        var kg = grams / 1000;
        if (!(kg >= 25 && kg <= 300)) return;
        var dk = civilDateOrFormat_(w.sampleTime.civilTime, w.sampleTime.physicalTime, cfg.timezone);
        if (!dk) return;
        var ts = w.sampleTime.physicalTime ? new Date(w.sampleTime.physicalTime).getTime() : 0;
        if (!latestWeightTs[dk] || ts >= latestWeightTs[dk]) {
          latestWeightTs[dk] = ts;
          getDay(dk).weightKg = round1_(kg);
        }
      });
    } catch (e3) { errors.push('weight: ' + e3.message); }

    // 4. Daily Resting Heart Rate
    try {
      var rhrFilter = 'daily_resting_heart_rate.date >= "' + startStr + '" AND daily_resting_heart_rate.date < "' + endExclusiveStr + '"';
      var rhrPts = ghealthListAll_(accessToken, '/users/me/dataTypes/daily-resting-heart-rate/dataPoints', rhrFilter, 100);
      rhrPts.forEach(function (dp) {
        var r = dp.dailyRestingHeartRate;
        if (!r || !r.date) return;
        var bpm = parseInt(r.beatsPerMinute, 10);
        if (bpm >= 30 && bpm <= 180) {
          getDay(ymdObjToStr_(r.date)).restingHr = bpm;
        }
      });
    } catch (e4) { errors.push('rhr: ' + e4.message); }

    // 5. Exercise Sessions
    try {
      var exFilter = 'exercise.interval.civil_start_time >= "' + startStr + '" AND exercise.interval.civil_start_time < "' + endExclusiveStr + '"';
      var exPts = ghealthListAll_(accessToken, '/users/me/dataTypes/exercise/dataPoints', exFilter, 25);
      var typeSets = {};
      exPts.forEach(function (dp) {
        var ex = dp.exercise;
        if (!ex || !ex.interval) return;
        var dk = civilDateOrFormat_(ex.interval.civilStartTime, ex.interval.startTime, cfg.timezone);
        if (!dk) return;

        var mins = parseDurationSeconds_(ex.activeDuration) / 60;
        if (!mins && ex.interval.startTime && ex.interval.endTime) {
          mins = Math.max(0, (new Date(ex.interval.endTime).getTime() - new Date(ex.interval.startTime).getTime()) / 60000);
        }
        mins = Math.round(mins);
        if (mins <= 0) return;

        var day = getDay(dk);
        day.workoutMins = (day.workoutMins || 0) + mins;
        var label = mapExerciseType_(ex.exerciseType || ex.displayName);
        if (!typeSets[dk]) typeSets[dk] = [];
        if (typeSets[dk].indexOf(label) === -1) typeSets[dk].push(label);
        day.workoutTypes = typeSets[dk].slice(0, 2).join(' + ');
      });
    } catch (e5) { errors.push('exercise: ' + e5.message); }

    var snapshots = Object.keys(byDate).sort().map(function (k) { return byDate[k]; });
    var commitRes = commitSnapshotsToGitHub_(cfg, snapshots, lock, 'sync(health): Google Health API v4 update');
    if (errors.length) commitRes.warnings = errors;
    return commitRes;
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function ghealthListAll_(accessToken, path, filter, pageSize) {
  var all = [];
  var pageToken = '';
  for (var page = 0; page < 5; page++) {
    var qs = 'pageSize=' + pageSize + '&filter=' + encodeURIComponent(filter);
    if (pageToken) qs += '&pageToken=' + encodeURIComponent(pageToken);
    var res = ghealthFetch_(accessToken, 'GET', path + '?' + qs, null);
    var pts = res.dataPoints || [];
    for (var i = 0; i < pts.length; i++) all.push(pts[i]);
    if (!res.nextPageToken) break;
    pageToken = res.nextPageToken;
  }
  return all;
}

function ghealthFetch_(accessToken, method, pathAndQuery, bodyObj) {
  var url = 'https://health.googleapis.com/v4' + pathAndQuery;
  var opts = {
    method: method.toLowerCase(),
    muteHttpExceptions: true,
    headers: {
      Authorization: 'Bearer ' + accessToken,
      Accept: 'application/json'
    }
  };
  if (bodyObj) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(bodyObj);
  }
  var res = UrlFetchApp.fetch(url, opts);
  var code = res.getResponseCode();
  var text = res.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error('HTTP ' + code + ': ' + text.slice(0, 300));
  }
  return text ? JSON.parse(text) : {};
}

// ---------- Google OAuth 2.0 Helpers ----------

function buildGoogleAuthUrl_(cfg) {
  var query = [
    'client_id=' + encodeURIComponent(cfg.ghClientId),
    'redirect_uri=' + encodeURIComponent(cfg.webAppUrl),
    'response_type=code',
    'scope=' + encodeURIComponent(GHEALTH_SCOPES.join(' ')),
    'access_type=offline',
    'include_granted_scopes=true',
    'state=' + encodeURIComponent(cfg.secret)
  ].join('&');
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + query;
}

function exchangeAuthCode_(cfg, code) {
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    muteHttpExceptions: true,
    payload: {
      code: code,
      client_id: cfg.ghClientId,
      client_secret: cfg.ghClientSecret,
      redirect_uri: cfg.webAppUrl,
      grant_type: 'authorization_code'
    }
  });
  var status = res.getResponseCode();
  var body = JSON.parse(res.getContentText() || '{}');
  if (status < 200 || status >= 300 || !body.access_token) {
    return { ok: false, error: res.getContentText() };
  }
  if (body.refresh_token) {
    PropertiesService.getScriptProperties().setProperty('GHEALTH_REFRESH_TOKEN', body.refresh_token);
  } else if (!cfg.ghRefreshToken) {
    return {
      ok: false,
      error: 'Google did not return a refresh_token. Revoke previous consent at myaccount.google.com/permissions and retry ?action=auth.'
    };
  }
  return { ok: true, accessToken: body.access_token };
}

function refreshAccessToken_(cfg) {
  var res = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    muteHttpExceptions: true,
    payload: {
      client_id: cfg.ghClientId,
      client_secret: cfg.ghClientSecret,
      refresh_token: cfg.ghRefreshToken,
      grant_type: 'refresh_token'
    }
  });
  var status = res.getResponseCode();
  var body = JSON.parse(res.getContentText() || '{}');
  if (status < 200 || status >= 300 || !body.access_token) {
    return { ok: false, error: res.getContentText() };
  }
  if (body.refresh_token) {
    PropertiesService.getScriptProperties().setProperty('GHEALTH_REFRESH_TOKEN', body.refresh_token);
  }
  return { ok: true, accessToken: body.access_token };
}

// ---------- Commit & Non-Destructive QuestOS Merger ----------

function commitSnapshotsToGitHub_(cfg, snapshots, lock, commitPrefix) {
  if (!snapshots.length) {
    return { ok: true, updatedDays: 0, message: 'No new health records in window' };
  }
  lock.waitLock(25000);
  var nowIso = new Date().toISOString();

  for (var attempt = 1; attempt <= 2; attempt++) {
    var remote = githubGetFile_(cfg);
    if (remote.error) return { ok: false, error: remote.error };

    var merged = mergeSnapshotsIntoQuestOS_(remote.data, snapshots, nowIso);
    if (!merged.changed) {
      return { ok: true, updatedDays: 0, message: 'Already up to date', summary: merged.summary };
    }

    var todayStr = formatDateInTz_(new Date(), cfg.timezone, 'yyyy-MM-dd');
    var putRes = githubPutFile_(cfg, merged.data, remote.sha, commitPrefix + ' (' + todayStr + ')');
    if (putRes.ok) {
      return { ok: true, updatedDays: merged.updatedDays, summary: merged.summary };
    }
    if (putRes.statusCode === 409 && attempt === 1) continue;
    return { ok: false, error: putRes.error || ('GitHub PUT failed: ' + putRes.statusCode) };
  }
  return { ok: false, error: 'Sync conflict persisted after retry' };
}

function isBedtimeOnTime_(bedtimeHHmm, cutoffHHmm) {
  var bed = parseHHmm_(bedtimeHHmm);
  if (bed === null) return null;
  var cut = parseHHmm_(cutoffHHmm || '22:45');
  if (cut === null) cut = 22 * 60 + 45;
  if (bed >= 6 * 60 && bed < 18 * 60) return null;
  function shift(m) { return m >= 18 * 60 ? m - 18 * 60 : m + 6 * 60; }
  return shift(bed) <= shift(cut);
}

function parseHHmm_(s) {
  var parts = String(s || '').trim().split(':');
  if (parts.length < 2) return null;
  var h = parseInt(parts[0], 10);
  var m = parseInt(parts[1], 10);
  if (isNaN(h) || isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

function mergeSnapshotsIntoQuestOS_(data, snapshots, nowIso) {
  if (!data.profile) data.profile = {};
  if (!data.dailyLogs) data.dailyLogs = {};
  var cutoff = data.profile.bedtimeCutoff || '22:45';

  var anyChanged = false;
  var updatedDays = 0;

  snapshots.forEach(function (snap) {
    var log = data.dailyLogs[snap.date] || {
      adventure: '',
      bedOnTime: false,
      audioChores: false,
      sunlight: false,
      meditation: false,
      workout: 'None',
      deepThink: false,
      sonTime: false,
      guitar: false,
      weightKg: null,
      ytMins: 0,
      sleepExcuse: ''
    };
    var dayChanged = false;

    if (snap.sleepBedtime) {
      if (log.sleepBedtime !== snap.sleepBedtime) {
        log.sleepBedtime = snap.sleepBedtime;
        dayChanged = true;
        var onTime = isBedtimeOnTime_(snap.sleepBedtime, cutoff);
        if (onTime !== null && log.bedOnTime !== onTime) {
          log.bedOnTime = onTime;
          dayChanged = true;
        }
      }
    }

    if (snap.sleepWakeTime && log.sleepWakeTime !== snap.sleepWakeTime) {
      log.sleepWakeTime = snap.sleepWakeTime;
      dayChanged = true;
    }

    if (typeof snap.sleepHours === 'number') {
      if (typeof log.sleepHours !== 'number' || Math.abs(log.sleepHours - snap.sleepHours) >= 0.05) {
        log.sleepHours = snap.sleepHours;
        dayChanged = true;
      }
    }

    if (typeof snap.weightKg === 'number') {
      if (typeof log.weightKg !== 'number' || Math.abs(log.weightKg - snap.weightKg) >= 0.05) {
        log.weightKg = snap.weightKg;
        dayChanged = true;
      }
    }

    if (typeof snap.steps === 'number' && snap.steps > 0) {
      var targetSteps = Math.max(Number(log.steps || 0), snap.steps);
      if (log.steps !== targetSteps) {
        log.steps = targetSteps;
        dayChanged = true;
      }
    }

    if (typeof snap.restingHr === 'number' && snap.restingHr > 0) {
      if (log.restingHr !== snap.restingHr) {
        log.restingHr = snap.restingHr;
        dayChanged = true;
      }
    }

    if (typeof snap.workoutMins === 'number' && snap.workoutMins > 0) {
      var targetMins = Math.max(Number(log.workoutMins || 0), snap.workoutMins);
      if (log.workoutMins !== targetMins) {
        log.workoutMins = targetMins;
        dayChanged = true;
      }
      var typeLabel = snap.workoutTypes || 'Workout';
      if (log.workoutTypes !== typeLabel) {
        log.workoutTypes = typeLabel;
        dayChanged = true;
      }
      var curW = log.workout || 'None';
      if (targetMins >= 15 && (curW === 'None' || curW === 'Rest')) {
        log.workout = typeLabel;
        dayChanged = true;
      }
    }

    if (dayChanged) {
      log.healthSyncedAt = nowIso;
      log.updatedAt = nowIso;
      data.dailyLogs[snap.date] = log;
      anyChanged = true;
      updatedDays++;
    }
  });

  if (anyChanged) {
    data.updatedAt = nowIso;
    data.lastHealthSyncAt = nowIso;
  }

  var latest = snapshots[snapshots.length - 1];
  var parts = [];
  if (latest.sleepHours) parts.push(latest.sleepHours + 'h sleep' + (latest.sleepBedtime ? ' (bed ' + latest.sleepBedtime + ')' : ''));
  if (latest.weightKg) parts.push(latest.weightKg + ' kg');
  if (latest.steps) parts.push(latest.steps + ' steps');
  if (latest.restingHr) parts.push(latest.restingHr + ' bpm RHR');
  if (latest.workoutMins) parts.push((latest.workoutTypes || 'Workout') + ' ' + latest.workoutMins + 'm');

  return {
    data: data,
    changed: anyChanged,
    updatedDays: updatedDays,
    summary: latest.date + ': ' + parts.join(' · ')
  };
}

// ---------- Optional HC Webhook Parser (kept for backward compatibility) ----------

function extractHcWebhookSnapshots_(payload, tz) {
  var byDate = {};
  function getDay(dateKey) {
    if (!byDate[dateKey]) byDate[dateKey] = { date: dateKey };
    return byDate[dateKey];
  }
  if (Array.isArray(payload.sleep)) {
    var bestSec = {};
    payload.sleep.forEach(function (item) {
      var endIso = item.session_end_time || item.end_time;
      var durSec = Number(item.duration_seconds || 0);
      if (!endIso || durSec < 3600) return;
      var endDate = new Date(endIso);
      if (isNaN(endDate.getTime())) return;
      var startDate = item.start_time ? new Date(item.start_time) : new Date(endDate.getTime() - durSec * 1000);
      var wakeKey = formatDateInTz_(endDate, tz, 'yyyy-MM-dd');
      if (!bestSec[wakeKey] || durSec > bestSec[wakeKey]) {
        bestSec[wakeKey] = durSec;
        var day = getDay(wakeKey);
        day.sleepBedtime = formatDateInTz_(startDate, tz, 'HH:mm');
        day.sleepWakeTime = formatDateInTz_(endDate, tz, 'HH:mm');
        day.sleepHours = round1_(durSec / 3600);
      }
    });
  }
  if (Array.isArray(payload.weight)) {
    payload.weight.forEach(function (item) {
      var kg = Number(item.kg);
      if (!item.time || !(kg >= 25 && kg <= 300)) return;
      var d = new Date(item.time);
      if (!isNaN(d.getTime())) getDay(formatDateInTz_(d, tz, 'yyyy-MM-dd')).weightKg = round1_(kg);
    });
  }
  if (Array.isArray(payload.steps)) {
    payload.steps.forEach(function (item) {
      var count = Math.round(Number(item.count || 0));
      var refIso = item.start_time || item.end_time || item.time;
      if (!refIso || count <= 0) return;
      var d = new Date(refIso);
      if (!isNaN(d.getTime())) {
        var day = getDay(formatDateInTz_(d, tz, 'yyyy-MM-dd'));
        if (!day.steps || count > day.steps) day.steps = count;
      }
    });
  }
  if (Array.isArray(payload.resting_heart_rate)) {
    payload.resting_heart_rate.forEach(function (item) {
      var bpm = Math.round(Number(item.bpm || 0));
      if (!item.time || !(bpm >= 30 && bpm <= 180)) return;
      var d = new Date(item.time);
      if (!isNaN(d.getTime())) getDay(formatDateInTz_(d, tz, 'yyyy-MM-dd')).restingHr = bpm;
    });
  }
  if (Array.isArray(payload.exercise_sessions)) {
    payload.exercise_sessions.forEach(function (item) {
      var startIso = item.start_time || item.time;
      if (!startIso) return;
      var d = new Date(startIso);
      var mins = Math.round(Number(item.duration_seconds || 0) / 60);
      if (isNaN(d.getTime()) || mins <= 0) return;
      var day = getDay(formatDateInTz_(d, tz, 'yyyy-MM-dd'));
      day.workoutMins = (day.workoutMins || 0) + mins;
      day.workoutTypes = mapExerciseType_(item.type);
    });
  }
  return Object.keys(byDate).sort().map(function (k) { return byDate[k]; });
}

// ---------- GitHub Contents API Helpers ----------

function githubGetFile_(cfg) {
  var url = 'https://api.github.com/repos/' + cfg.owner + '/' + cfg.repo + '/contents/' + cfg.path + '?ref=' + encodeURIComponent(cfg.branch);
  var res = UrlFetchApp.fetch(url, {
    method: 'get',
    muteHttpExceptions: true,
    headers: {
      Authorization: 'Bearer ' + cfg.token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'QuestOS-HealthSync-GAS/2.0'
    }
  });
  var code = res.getResponseCode();
  if (code !== 200) return { error: 'GitHub GET failed (HTTP ' + code + ')' };
  var obj = JSON.parse(res.getContentText());
  var rawB64 = String(obj.content || '').replace(/\s+/g, '');
  var decoded = Utilities.newBlob(Utilities.base64Decode(rawB64)).getDataAsString('UTF-8');
  return { sha: obj.sha, data: JSON.parse(decoded) };
}

function githubPutFile_(cfg, dataObj, sha, message) {
  var url = 'https://api.github.com/repos/' + cfg.owner + '/' + cfg.repo + '/contents/' + cfg.path;
  var jsonStr = JSON.stringify(dataObj, null, 2) + '\n';
  var b64 = Utilities.base64Encode(Utilities.newBlob(jsonStr, 'application/json').getBytes());
  var body = { message: message, content: b64, branch: cfg.branch };
  if (sha) body.sha = sha;

  var res = UrlFetchApp.fetch(url, {
    method: 'put',
    muteHttpExceptions: true,
    contentType: 'application/json',
    payload: JSON.stringify(body),
    headers: {
      Authorization: 'Bearer ' + cfg.token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'QuestOS-HealthSync-GAS/2.0'
    }
  });
  var code = res.getResponseCode();
  if (code >= 200 && code < 300) return { ok: true, statusCode: code };
  return { ok: false, statusCode: code, error: res.getContentText() };
}

// ---------- Formatting & Config Utilities ----------

function getConfig_() {
  var p = PropertiesService.getScriptProperties();
  return {
    secret: (p.getProperty('WEBHOOK_SECRET') || '').trim(),
    owner: (p.getProperty('GH_OWNER') || '').trim(),
    repo: (p.getProperty('GH_REPO') || '').trim(),
    branch: (p.getProperty('GH_BRANCH') || 'main').trim(),
    path: (p.getProperty('GH_PATH') || 'data.json').trim().replace(/^\/+/, ''),
    token: (p.getProperty('GH_TOKEN') || '').trim(),
    timezone: (p.getProperty('TIMEZONE') || 'Asia/Kolkata').trim(),
    lookbackDays: parseInt(p.getProperty('LOOKBACK_DAYS') || '3', 10) || 3,
    ghClientId: (p.getProperty('GHEALTH_CLIENT_ID') || '').trim(),
    ghClientSecret: (p.getProperty('GHEALTH_CLIENT_SECRET') || '').trim(),
    ghRefreshToken: (p.getProperty('GHEALTH_REFRESH_TOKEN') || '').trim(),
    webAppUrl: (p.getProperty('WEBAPP_URL') || '').trim()
  };
}

function mapExerciseType_(rawType) {
  var t = String(rawType || '').toUpperCase().replace(/^EXERCISE_TYPE_/, '');
  if (t.indexOf('YOGA') !== -1) return 'Yoga';
  if (t.indexOf('STRENGTH') !== -1 || t.indexOf('WEIGHT') !== -1 || t.indexOf('BODY_WEIGHT') !== -1) return 'Strength';
  if (t.indexOf('CALISTHENICS') !== -1 || t.indexOf('CORE') !== -1) return 'Resistance';
  if (t.indexOf('HIIT') !== -1 || t.indexOf('CIRCUIT') !== -1 || t.indexOf('BOOTCAMP') !== -1) return 'HIIT';
  if (t.indexOf('WALK') !== -1) return 'Walk';
  if (t.indexOf('RUN') !== -1) return 'Run';
  if (t.indexOf('BIK') !== -1 || t.indexOf('CYCL') !== -1) return 'Cycle';
  if (t.indexOf('SWIM') !== -1) return 'Swim';
  if (t.indexOf('STRETCH') !== -1 || t.indexOf('PILATES') !== -1) return 'Mobility';
  if (t.indexOf('BADMINTON') !== -1 || t.indexOf('TENNIS') !== -1) return 'Racket';
  return 'Workout';
}

function parseYmdParts_(ymd) {
  var p = ymd.split('-');
  return { year: parseInt(p[0], 10), month: parseInt(p[1], 10), day: parseInt(p[2], 10) };
}

function ymdObjToStr_(d) {
  return d.year + '-' + pad2_(d.month) + '-' + pad2_(d.day);
}

function civilDateOrFormat_(civilObj, isoFallback, tz) {
  if (civilObj && civilObj.date && civilObj.date.year) return ymdObjToStr_(civilObj.date);
  if (!isoFallback) return '';
  var d = new Date(isoFallback);
  return isNaN(d.getTime()) ? '' : formatDateInTz_(d, tz, 'yyyy-MM-dd');
}

function civilTimeOrFormat_(civilObj, isoFallback, tz) {
  if (civilObj && civilObj.time && typeof civilObj.time.hours === 'number') {
    return pad2_(civilObj.time.hours) + ':' + pad2_(civilObj.time.minutes || 0);
  }
  if (!isoFallback) return '';
  var d = new Date(isoFallback);
  return isNaN(d.getTime()) ? '' : formatDateInTz_(d, tz, 'HH:mm');
}

function parseDurationSeconds_(durStr) {
  if (!durStr) return 0;
  var m = String(durStr).match(/^([0-9]+(?:\.[0-9]+)?)s$/);
  return m ? parseFloat(m[1]) : 0;
}

function pad2_(n) { return (n < 10 ? '0' : '') + n; }
function formatDateInTz_(dateObj, tz, pattern) { return Utilities.formatDate(dateObj, tz || 'Asia/Kolkata', pattern); }
function round1_(n) { return Math.round(n * 10) / 10; }
function escapeHtml_(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function jsonResponse_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }
function htmlResponse_(html) {
  return HtmlService.createHtmlOutput(
    '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui,sans-serif;max-width:600px;margin:32px auto;padding:0 16px;color:#181c1b;">' + html + '</body>'
  );
}
