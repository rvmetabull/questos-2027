/**
 * QuestOS 2027 — HC Webhook -> Private GitHub data.json Bridge (Google Apps Script)
 *
 * Receives JSON POST payloads from the official "HC Webhook" Android app (Google Play),
 * converts UTC timestamps to your local timezone (default: Asia/Kolkata), and merges
 * Sleep, Weight, Steps, Resting HR, and Workouts non-destructively into your private
 * QuestOS data.json repository on GitHub.
 *
 * Required Script Properties (Project Settings -> Script Properties):
 *   WEBHOOK_SECRET  - Any long random secret string (passed as ?secret=... in webhook URL)
 *   GH_OWNER        - Your GitHub username
 *   GH_REPO         - Your private QuestOS data repo name
 *   GH_TOKEN        - Fine-grained GitHub PAT (Contents: Read and write on data repo only)
 *
 * Optional Script Properties:
 *   GH_BRANCH       - Defaults to "main"
 *   GH_PATH         - Defaults to "data.json"
 *   TIMEZONE        - Defaults to "Asia/Kolkata"
 */

function doGet(e) {
  var cfg = getConfig_();
  var secret = (e && e.parameter && e.parameter.secret) || '';
  if (!cfg.secret || secret !== cfg.secret) {
    return jsonResponse_({ ok: false, error: 'Unauthorized' });
  }
  return jsonResponse_({
    ok: true,
    service: 'QuestOS HC Webhook Bridge',
    timezone: cfg.timezone,
    target: cfg.owner && cfg.repo ? cfg.owner + '/' + cfg.repo + '/' + cfg.path : 'unconfigured'
  });
}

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
    if (!raw) {
      return jsonResponse_({ ok: false, error: 'Empty POST body' });
    }

    var payload = JSON.parse(raw);
    // Support both direct HC Webhook JSON and wrapped { body: { ... } }
    if (payload && payload.body && typeof payload.body === 'object' && !Array.isArray(payload.body)) {
      payload = payload.body;
    }

    var snapshots = extractDailySnapshots_(payload, cfg.timezone);
    if (!snapshots.length) {
      return jsonResponse_({ ok: true, updatedDays: 0, message: 'No supported QuestOS metrics in payload' });
    }

    lock.waitLock(25000);
    var nowIso = new Date().toISOString();

    for (var attempt = 1; attempt <= 2; attempt++) {
      var remote = githubGetFile_(cfg);
      if (remote.error) {
        return jsonResponse_({ ok: false, error: remote.error });
      }

      var merged = mergeSnapshotsIntoQuestOS_(remote.data, snapshots, nowIso);
      if (!merged.changed) {
        return jsonResponse_({
          ok: true,
          updatedDays: 0,
          message: 'Already up to date',
          summary: merged.summary
        });
      }

      var todayStr = formatDateInTz_(new Date(), cfg.timezone, 'yyyy-MM-dd');
      var putRes = githubPutFile_(cfg, merged.data, remote.sha, 'sync(health): HC Webhook update (' + todayStr + ')');
      if (putRes.ok) {
        return jsonResponse_({
          ok: true,
          updatedDays: merged.updatedDays,
          summary: merged.summary
        });
      }
      if (putRes.statusCode === 409 && attempt === 1) {
        continue; // Auto-retry once on concurrent PWA edit
      }
      return jsonResponse_({ ok: false, error: putRes.error || ('GitHub PUT failed: ' + putRes.statusCode) });
    }

    return jsonResponse_({ ok: false, error: 'Sync conflict persisted after retry' });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

// ---------- HC Webhook Payload Parsing ----------

function extractDailySnapshots_(payload, tz) {
  var byDate = {};

  function getDay(dateKey) {
    if (!byDate[dateKey]) byDate[dateKey] = { date: dateKey };
    return byDate[dateKey];
  }

  // 1. Sleep: [{ session_end_time, duration_seconds, stages }]
  // HC Webhook omits start_time, so bedtime = session_end_time - duration_seconds.
  if (Array.isArray(payload.sleep)) {
    var bestSleepSec = {};
    payload.sleep.forEach(function (item) {
      var endIso = item.session_end_time || item.end_time;
      var durSec = Number(item.duration_seconds || 0);
      if (!endIso || durSec < 3600) return; // Ignore sub-hour micro-naps

      var endDate = new Date(endIso);
      if (isNaN(endDate.getTime())) return;
      var startDate = item.start_time ? new Date(item.start_time) : new Date(endDate.getTime() - durSec * 1000);

      var wakeDateKey = formatDateInTz_(endDate, tz, 'yyyy-MM-dd');
      if (!bestSleepSec[wakeDateKey] || durSec > bestSleepSec[wakeDateKey]) {
        bestSleepSec[wakeDateKey] = durSec;
        var day = getDay(wakeDateKey);
        day.sleepBedtime = formatDateInTz_(startDate, tz, 'HH:mm');
        day.sleepWakeTime = formatDateInTz_(endDate, tz, 'HH:mm');
        day.sleepHours = round1_(durSec / 3600);
      }
    });
  }

  // 2. Weight: [{ kg, time }]
  if (Array.isArray(payload.weight)) {
    var latestWeightMs = {};
    payload.weight.forEach(function (item) {
      var kg = Number(item.kg);
      if (!item.time || !(kg >= 25 && kg <= 300)) return;
      var d = new Date(item.time);
      if (isNaN(d.getTime())) return;
      var dateKey = formatDateInTz_(d, tz, 'yyyy-MM-dd');
      if (!latestWeightMs[dateKey] || d.getTime() >= latestWeightMs[dateKey]) {
        latestWeightMs[dateKey] = d.getTime();
        getDay(dateKey).weightKg = round1_(kg);
      }
    });
  }

  // 3. Steps: [{ count, start_time, end_time }]
  if (Array.isArray(payload.steps)) {
    payload.steps.forEach(function (item) {
      var count = Math.round(Number(item.count || 0));
      var refIso = item.start_time || item.end_time || item.time;
      if (!refIso || count <= 0) return;
      var d = new Date(refIso);
      if (isNaN(d.getTime())) return;
      var dateKey = formatDateInTz_(d, tz, 'yyyy-MM-dd');
      var day = getDay(dateKey);
      // HC Webhook sends daily total intervals; keep the highest total reported for that date
      if (!day.steps || count > day.steps) {
        day.steps = count;
      }
    });
  }

  // 4. Resting Heart Rate: [{ bpm, time }]
  if (Array.isArray(payload.resting_heart_rate)) {
    var latestRhrMs = {};
    payload.resting_heart_rate.forEach(function (item) {
      var bpm = Math.round(Number(item.bpm || 0));
      if (!item.time || !(bpm >= 30 && bpm <= 180)) return;
      var d = new Date(item.time);
      if (isNaN(d.getTime())) return;
      var dateKey = formatDateInTz_(d, tz, 'yyyy-MM-dd');
      if (!latestRhrMs[dateKey] || d.getTime() >= latestRhrMs[dateKey]) {
        latestRhrMs[dateKey] = d.getTime();
        getDay(dateKey).restingHr = bpm;
      }
    });
  }

  // 5. Exercise Sessions: [{ type, start_time, end_time, duration_seconds }]
  if (Array.isArray(payload.exercise_sessions)) {
    var seenSessions = {};
    var typeSets = {};
    payload.exercise_sessions.forEach(function (item) {
      var startIso = item.start_time || item.time;
      if (!startIso) return;
      var startDate = new Date(startIso);
      if (isNaN(startDate.getTime())) return;

      var durSec = Number(item.duration_seconds || 0);
      if (!durSec && item.end_time) {
        var endDate = new Date(item.end_time);
        if (!isNaN(endDate.getTime())) durSec = Math.max(0, (endDate.getTime() - startDate.getTime()) / 1000);
      }
      var mins = Math.round(durSec / 60);
      if (mins <= 0) return;

      // Deduplicate identical start_time + type within the same batch
      var dedupKey = startIso + '|' + (item.type || '');
      if (seenSessions[dedupKey]) return;
      seenSessions[dedupKey] = true;

      var dateKey = formatDateInTz_(startDate, tz, 'yyyy-MM-dd');
      var day = getDay(dateKey);
      day.workoutMins = (day.workoutMins || 0) + mins;

      var label = mapExerciseType_(item.type);
      if (!typeSets[dateKey]) typeSets[dateKey] = [];
      if (typeSets[dateKey].indexOf(label) === -1) typeSets[dateKey].push(label);
      day.workoutTypes = typeSets[dateKey].slice(0, 2).join(' + ');
    });
  }

  return Object.keys(byDate).sort().map(function (k) { return byDate[k]; });
}

function mapExerciseType_(rawType) {
  var t = String(rawType || '').toUpperCase().replace(/^EXERCISE_TYPE_/, '');
  if (t.indexOf('YOGA') !== -1) return 'Yoga';
  if (t.indexOf('STRENGTH') !== -1 || t.indexOf('WEIGHT') !== -1) return 'Strength';
  if (t.indexOf('CALISTHENICS') !== -1) return 'Resistance';
  if (t.indexOf('HIIT') !== -1 || t.indexOf('HIGH_INTENSITY') !== -1) return 'HIIT';
  if (t.indexOf('WALK') !== -1) return 'Walk';
  if (t.indexOf('RUN') !== -1) return 'Run';
  if (t.indexOf('BIK') !== -1 || t.indexOf('CYCL') !== -1) return 'Cycle';
  if (t.indexOf('SWIM') !== -1) return 'Swim';
  if (t.indexOf('STRETCH') !== -1 || t.indexOf('PILATES') !== -1) return 'Mobility';
  if (t.indexOf('BADMINTON') !== -1 || t.indexOf('TENNIS') !== -1) return 'Racket';
  return 'Workout';
}

// ---------- Non-Destructive QuestOS Merger ----------

function isBedtimeOnTime_(bedtimeHHmm, cutoffHHmm) {
  var bed = parseHHmm_(bedtimeHHmm);
  if (bed === null) return null;
  var cut = parseHHmm_(cutoffHHmm || '22:45');
  if (cut === null) cut = 22 * 60 + 45;

  // Ignore daytime naps (06:00..17:59)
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
      // Avoid overwriting a higher daily total if a partial sync arrives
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
      'User-Agent': 'QuestOS-HC-Webhook-GAS/1.0'
    }
  });
  var code = res.getResponseCode();
  if (code !== 200) {
    return { error: 'GitHub GET failed (HTTP ' + code + ')' };
  }
  var obj = JSON.parse(res.getContentText());
  var rawB64 = String(obj.content || '').replace(/\s+/g, '');
  var decoded = Utilities.newBlob(Utilities.base64Decode(rawB64)).getDataAsString('UTF-8');
  return { sha: obj.sha, data: JSON.parse(decoded) };
}

function githubPutFile_(cfg, dataObj, sha, message) {
  var url = 'https://api.github.com/repos/' + cfg.owner + '/' + cfg.repo + '/contents/' + cfg.path;
  var jsonStr = JSON.stringify(dataObj, null, 2) + '\n';
  var b64 = Utilities.base64Encode(Utilities.newBlob(jsonStr, 'application/json').getBytes());
  var body = {
    message: message,
    content: b64,
    branch: cfg.branch
  };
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
      'User-Agent': 'QuestOS-HC-Webhook-GAS/1.0'
    }
  });
  var code = res.getResponseCode();
  if (code >= 200 && code < 300) return { ok: true, statusCode: code };
  return { ok: false, statusCode: code, error: res.getContentText() };
}

// ---------- Utilities ----------

function getConfig_() {
  var p = PropertiesService.getScriptProperties();
  return {
    secret: (p.getProperty('WEBHOOK_SECRET') || '').trim(),
    owner: (p.getProperty('GH_OWNER') || '').trim(),
    repo: (p.getProperty('GH_REPO') || '').trim(),
    branch: (p.getProperty('GH_BRANCH') || 'main').trim(),
    path: (p.getProperty('GH_PATH') || 'data.json').trim().replace(/^\/+/, ''),
    token: (p.getProperty('GH_TOKEN') || '').trim(),
    timezone: (p.getProperty('TIMEZONE') || 'Asia/Kolkata').trim()
  };
}

function formatDateInTz_(dateObj, tz, pattern) {
  return Utilities.formatDate(dateObj, tz || 'Asia/Kolkata', pattern);
}

function round1_(n) {
  return Math.round(n * 10) / 10;
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
