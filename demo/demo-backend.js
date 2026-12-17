/*
 * Demo backend for the GitHub Pages version of the study portal.
 *
 * Runs entirely in the browser: it intercepts fetch('/api/...'), EventSource('/api/events/...')
 * and '/studies/...' file links, and answers them from a fake database kept in localStorage.
 * Nothing is sent to any server. All names, ID numbers, grades and files are made up.
 *
 * Loaded as the first <script> in <head> of every page by demo/build.sh.
 */
(function () {
  'use strict';

  var SCRIPT = document.currentScript;
  var ROOT = new URL('..', SCRIPT ? SCRIPT.src : location.href).href; // site root (…/portal/)
  var DB_KEY = 'portal_demo_db_v2';
  var STUDENT_TZ = '000000026'; // fake, valid check digit
  var origFetch = window.fetch.bind(window);
  var origOpen = window.open.bind(window);
  var memFiles = {}; // uploaded files kept in memory for this tab only

  window.__PORTAL_DEMO__ = { STUDENT_TZ: STUDENT_TZ, reset: resetDemo };

  // ---------- helpers ----------
  function now() { return Date.now(); }
  function rid(n) { var s = ''; var a = 'abcdef0123456789'; for (var i = 0; i < (n || 16); i++) s += a[Math.floor(Math.random() * 16)]; return s; }
  function json(data, status) {
    return new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
  }
  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function load() { try { return JSON.parse(localStorage.getItem(DB_KEY)); } catch (e) { return null; } }
  function save(db) { try { localStorage.setItem(DB_KEY, JSON.stringify(db)); } catch (e) {} }
  function resetDemo() {
    localStorage.removeItem(DB_KEY);
    localStorage.removeItem('student_tz');
    localStorage.removeItem('adminToken');
    sessionStorage.clear();
    location.href = ROOT + 'index.html';
  }
  function isSubpath(parent, child) {
    var p = parent === '/' ? '/' : parent.replace(/\/$/, '');
    var c = child === '/' ? '/' : child.replace(/\/$/, '');
    if (p === '/') return true;
    return c === p || c.indexOf(p + '/') === 0;
  }
  function seeded(i) { var x = Math.sin(i * 9301 + 49297) * 233280; return x - Math.floor(x); }

  // ---------- fake database ----------
  var FIRST = ['נועה', 'איתי', 'מיכל', 'יונתן', 'שירה', 'עומר', 'תמר', 'דניאל', 'הילה', 'אורי', 'ליאור', 'רוני'];
  var LAST = ['כהן', 'לוי', 'מזרחי', 'פרץ', 'ביטון', 'אברהם', 'פרידמן', 'שפירא', 'גולן', 'רוזן', 'אזולאי', 'דהן'];
  var YEAR_HEB = { 1: 'שנה א', 2: 'שנה ב', 3: 'שנה ג', 4: 'שנה ד' };
  var SEM_HEB = { A: 'סמסטר א', B: 'סמסטר ב' };

  function fakeTz(i) {
    // 8 digits + Israeli ID check digit, all starting with 9999 so they are obviously fake
    var base = ('9999' + String(1000 + i).padStart(4, '0')).slice(0, 8);
    var sum = 0;
    for (var k = 0; k < 8; k++) { var d = Number(base[k]) * (k % 2 === 0 ? 1 : 2); sum += d > 9 ? d - 9 : d; }
    return base + String((10 - (sum % 10)) % 10);
  }

  var seedPromise = null;
  function ensureDb() {
    var db = load();
    if (db && db.v === 1) return Promise.resolve(db);
    if (!seedPromise) {
      seedPromise = origFetch(ROOT + 'grade_calc/courses.json').then(function (r) { return r.json(); }).catch(function () { return []; })
        .then(function (courses) { var d = seed(courses); save(d); return d; });
    }
    return seedPromise;
  }

  function seed(courses) {
    var t = now(), DAY = 864e5;
    var db = { v: 1, courses: courses, students: {}, chat: [], views: [], downloads: [], gradeChanges: [], perms: {}, shares: [],
      courseFolders: {}, files: [], progress: {}, proposals: {}, editedCourses: null };

    function gradesFor(i, upToYear) {
      var g = {};
      courses.forEach(function (c, k) {
        var taken = c.year < upToYear || (c.year === upToYear && c.semester === 'A');
        var grade = taken ? 60 + Math.round(seeded(i * 100 + k) * 38) : 0;
        g[c.id] = { grade: grade, active: taken };
      });
      return g;
    }

    db.students[STUDENT_TZ] = { name: 'סטודנט לדוגמה', year: 'A', semester: '2', grades: gradesFor(1, 1), blocked: 0, chat_blocked: 0, joined_at: t - 40 * DAY };
    for (var i = 0; i < 12; i++) {
      var yr = i % 3 === 0 ? 'B' : 'A';
      db.students[fakeTz(i)] = { name: FIRST[i] + ' ' + LAST[(i * 5) % 12], year: yr, semester: String(1 + (i % 2)),
        grades: gradesFor(i + 2, yr === 'B' ? 2 : 1), blocked: i === 11 ? 1 : 0, chat_blocked: 0, joined_at: t - Math.round(seeded(i) * 120) * DAY };
    }

    // Drive tree: for the first two years, one folder per course
    var lessonsDone = 0;
    courses.filter(function (c) { return c.year <= 2; }).forEach(function (c, k) {
      var folder = '/' + YEAR_HEB[c.year] + '/' + SEM_HEB[c.semester] + '/' + c.name;
      db.courseFolders[folder] = c.id;
      addFile(db, folder + '/הרצאות/הרצאה 1 - מבוא.pdf');
      addFile(db, folder + '/הרצאות/הרצאה 2.pdf');
      addFile(db, folder + '/תרגולים/תרגול 1.pdf');
      addFile(db, folder + '/תרגולים/תרגיל בית 1 - פתרון.pdf');
      addFile(db, folder + '/מבחנים קודמים/מועד א 2025.pdf');
      addFile(db, folder + '/סיכום הקורס - ' + c.name + '.pdf');
      addFile(db, folder + '/קישורים שימושיים.txt');
      if (k % 2 === 0 && lessonsDone < 8) {
        lessonsDone++;
        for (var n = 1; n <= 6; n++) {
          var dd = String(1 + n * 3).padStart(2, '0');
          addFile(db, folder + '/הקלטות/שיעור ' + n + ' - ' + dd + '.03.2026.url', ROOT + 'demo/video.html?title=' + encodeURIComponent(c.name + ' - שיעור ' + n));
        }
        for (var m = 1; m <= 3; m++) {
          addFile(db, folder + '/הקלטות/סדרה ב שיעור ' + m + '.url', ROOT + 'demo/video.html?title=' + encodeURIComponent(c.name + ' - סדרה ב שיעור ' + m));
        }
      }
    });
    addFile(db, '/כללי/מדריך לפורטל.pdf');
    addFile(db, '/כללי/לוח מבחנים.txt');
    addFile(db, '/כללי/אתר הפקולטה.url', 'https://example.com/');

    // Chat history, views, downloads
    db.chat.push({ id: 1, tz: STUDENT_TZ, message: 'היי, אפשר להעלות סיכום של הרצאה 3?', sender: 'student', timestamp: t - 3 * DAY });
    db.chat.push({ id: 2, tz: STUDENT_TZ, message: 'בטח! תעלה דרך כפתור ההעלאה בדרייב.', sender: 'admin', timestamp: t - 3 * DAY + 36e5 });
    db.chat.push({ id: 3, tz: fakeTz(2), message: 'הקישור להקלטה של שיעור 4 לא עובד', sender: 'student', timestamp: t - DAY });
    var tzs = Object.keys(db.students);
    var pages = ['/index.html', '/drive.html', '/lessons.html', '/grade_calc/grades_calc.html', '/verilog_app/index.html', 'click:bit', 'click:linkedin'];
    for (var v = 0; v < 400; v++) {
      db.views.push({ tz: tzs[Math.floor(seeded(v + 7) * tzs.length)], path: pages[Math.floor(seeded(v + 3) * pages.length)], timestamp: t - Math.round(seeded(v) * 30 * DAY) });
    }
    for (var w = 0; w < 120; w++) {
      var f = db.files[Math.floor(seeded(w + 11) * db.files.length)];
      db.downloads.push({ path: f.path, tz: tzs[Math.floor(seeded(w + 5) * tzs.length)], timestamp: t - Math.round(seeded(w + 1) * 30 * DAY) });
    }
    db.files.forEach(function (f, i) { f.uploader_tz = tzs[i % tzs.length]; f.timestamp = t - Math.round(seeded(i + 21) * 60 * DAY); });
    for (var g = 0; g < 40; g++) {
      db.gradeChanges.push({ tz: tzs[g % tzs.length], course_id: String(courses[g % Math.max(1, courses.length)] ? courses[g % courses.length].id : 1), action: ['added', 'updated', 'removed'][g % 3], timestamp: t - Math.round(seeded(g + 40) * 20 * DAY) });
    }
    return db;
  }

  function addFile(db, path, targetUrl) {
    var isUrl = /\.url$/i.test(path);
    var big = /\.pdf$/i.test(path);
    db.files.push({ path: path, size: isUrl ? 120 : big ? 80000 + Math.round(seeded(db.files.length + 1) * 2400000) : 900 + Math.round(seeded(db.files.length + 3) * 3000), isUrl: isUrl, targetUrl: targetUrl || null });
  }

  // ---------- file contents ----------
  function makePdf(title) {
    var safe = String(title).replace(/[^\x20-\x7E]/g, '').replace(/[()\\]/g, '');
    var lines = ['Study Portal - DEMO FILE', '', /[A-Za-z0-9]{2,}.*\./.test(safe) ? 'File: ' + safe : 'Demo course document', '', 'This is placeholder content generated in your browser.', 'No real course material is included in the public demo.'];
    var stream = 'BT /F1 22 Tf 60 760 Td (' + lines[0] + ') Tj /F1 13 Tf';
    for (var i = 1; i < lines.length; i++) stream += ' 0 -26 Td (' + lines[i] + ') Tj';
    stream += ' ET';
    var objs = [
      '<< /Type /Catalog /Pages 2 0 R >>',
      '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
    ];
    var out = '%PDF-1.4\n', offs = [];
    objs.forEach(function (o, k) { offs.push(out.length); out += (k + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
    var xref = out.length;
    out += 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n';
    offs.forEach(function (o) { out += String(o).padStart(10, '0') + ' 00000 n \n'; });
    out += 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
    return new Blob([out], { type: 'application/pdf' });
  }

  function fileBlob(db, path) {
    if (memFiles[path]) return memFiles[path];
    var f = db.files.filter(function (x) { return x.path === path; })[0];
    if (!f) return null;
    var name = path.split('/').pop();
    if (f.isUrl) return new Blob(['[InternetShortcut]\nURL=' + (f.targetUrl || 'https://example.com/') + '\n'], { type: 'text/plain' });
    if (/\.pdf$/i.test(name)) return makePdf(name);
    return new Blob(['﻿קובץ דמו: ' + name + '\n\nזהו תוכן לדוגמה שנוצר בדפדפן. אין כאן חומר אמיתי.\n'], { type: 'text/plain;charset=utf-8' });
  }

  // ---------- permissions (same rules as server.js) ----------
  function hasAccess(db, itemPath, tz, opts) {
    if (opts.share && isSubpath(opts.share.path, itemPath) && opts.share.bypass_rules) return true;
    var cur = itemPath, perm = null;
    while (cur.length > 0) {
      if (db.perms[cur]) { perm = db.perms[cur]; break; }
      var ls = cur.lastIndexOf('/');
      if (ls <= 0) { if (cur !== '/' && db.perms['/']) perm = db.perms['/']; break; }
      cur = cur.substring(0, ls);
    }
    if (!perm) return true;
    if (perm.visibility === 'none') return false;
    if (perm.visibility === 'only') return perm.users.indexOf(tz) !== -1;
    if (perm.visibility === 'except') return perm.users.indexOf(tz) === -1;
    return true;
  }

  function listDir(db, dir) {
    var norm = dir === '/' ? '/' : dir.replace(/\/$/, '');
    var prefix = norm === '/' ? '/' : norm + '/';
    var seen = {}, items = [];
    db.files.forEach(function (f) {
      if (f.path.indexOf(prefix) !== 0) return;
      var rest = f.path.substring(prefix.length);
      var name = rest.split('/')[0];
      var isDir = rest.indexOf('/') !== -1;
      if (seen[name]) return;
      seen[name] = true;
      items.push({ name: name, isDirectory: isDir, size: isDir ? 0 : f.size, path: prefix + name, isUrl: !isDir && f.isUrl, targetUrl: isDir ? null : f.targetUrl });
    });
    items.sort(function (a, b) { if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1; return a.name.localeCompare(b.name, 'he'); });
    return items;
  }

  // ---------- recordings ----------
  function parseLesson(fileName, idx) {
    var base = fileName.replace(/\.url$/i, '');
    var series = null, m = base.match(/^(סדרה\s+[א-ת0-9]+)\s*(.*)$/);
    if (m) { series = m[1]; base = m[2]; }
    var date = null, dm = base.match(/\s*-\s*(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
    if (dm) { date = dm[1] + '.' + dm[2] + '.' + dm[3]; base = base.replace(dm[0], ''); }
    var num = base.match(/(\d+)/);
    return { id: 'lesson_' + idx + '_' + base.replace(/\s+/g, '_'), displayName: base, extraTitle: null, lessonDate: date,
      lessonNum: num ? Number(num[1]) : null, part: null, series: series };
  }
  function recordingsFolderFor(db, courseId, path) {
    var folder = null;
    if (path) folder = path.replace(/\/הקלטות$/, '');
    else Object.keys(db.courseFolders).forEach(function (k) { if (String(db.courseFolders[k]) === String(courseId)) folder = k; });
    if (!folder) return null;
    var rec = folder + '/הקלטות';
    var files = db.files.filter(function (f) { return f.path.indexOf(rec + '/') === 0 && f.isUrl; });
    if (!files.length) return null;
    var cid = db.courseFolders[folder] || courseId || folder;
    var course = db.courses.filter(function (c) { return String(c.id) === String(cid); })[0];
    return { folder: folder, folderPath: rec, files: files, courseId: cid, courseName: course ? course.name : folder.split('/').pop() };
  }
  function lessonsData(rec) {
    var lessons = rec.files.map(function (f, i) { var l = parseLesson(f.path.split('/').pop(), i); l.url = f.targetUrl; return l; });
    var groups = {};
    lessons.forEach(function (l) { var s = l.series || 'רגיל'; (groups[s] = groups[s] || []).push(l); });
    var names = Object.keys(groups).sort(function (a, b) { return a === 'רגיל' ? -1 : b === 'רגיל' ? 1 : a.localeCompare(b, 'he'); });
    var multi = names.length > 1;
    var sortL = function (arr) { return arr.slice().sort(function (a, b) { return (a.lessonNum || 999) - (b.lessonNum || 999); }); };
    return {
      hasMultipleSeries: multi,
      seriesList: multi ? names.map(function (n) { return { seriesName: n, lessons: sortL(groups[n]) }; }) : [{ seriesName: null, lessons: sortL(lessons) }],
      totalLessons: lessons.length
    };
  }

  // ---------- server-sent events ----------
  var eventSources = [];
  function FakeEventSource(url) {
    this.url = url; this.readyState = 1; this.onmessage = null; this.onerror = null; this.onopen = null; this._l = {};
    var m = String(url).match(/\/api\/events\/([^/?#]*)/);
    this.tz = m ? decodeURIComponent(m[1]) : '';
    eventSources.push(this);
  }
  FakeEventSource.prototype.addEventListener = function (t, fn) { (this._l[t] = this._l[t] || []).push(fn); };
  FakeEventSource.prototype.removeEventListener = function (t, fn) { this._l[t] = (this._l[t] || []).filter(function (x) { return x !== fn; }); };
  FakeEventSource.prototype.close = function () { this.readyState = 2; var me = this; eventSources = eventSources.filter(function (x) { return x !== me; }); };
  function emit(tz, payload) {
    eventSources.forEach(function (es) {
      if (es.tz !== tz) return;
      var ev = new MessageEvent('message', { data: JSON.stringify(payload) });
      if (es.onmessage) es.onmessage(ev);
      (es._l.message || []).forEach(function (fn) { fn(ev); });
    });
  }
  var RealEventSource = window.EventSource;
  window.EventSource = function (url, cfg) {
    if (/\/api\/events\//.test(String(url))) return new FakeEventSource(url);
    return new RealEventSource(url, cfg);
  };

  // ---------- API router ----------
  function bodyOf(init) {
    if (!init || init.body == null) return {};
    if (typeof init.body === 'string') { try { return JSON.parse(init.body); } catch (e) { return {}; } }
    if (typeof FormData !== 'undefined' && init.body instanceof FormData) return { __form: init.body };
    return {};
  }

  function studentPublic(s) { return { name: s.name, year: s.year, semester: s.semester, grades: s.grades || {} }; }

  function api(path, q, method, body, db) {
    var p = path.split('/').filter(Boolean).map(decodeURIComponent); // e.g. ['students','123']
    var t = now(), DAY = 864e5;
    var tz = q.get('tz') || '';

    // --- auth (there is no admin in the public demo) ---
    if (p[0] === 'auth' && p[1] === 'is-admin') return json({ isAdmin: false });

    if (p[0] === 'courses' && !p[1]) return json(db.courses);
    if (p[0] === 'courses' && p[1] === 'link') {
      var fp = null; Object.keys(db.courseFolders).forEach(function (k) { if (String(db.courseFolders[k]) === String(p[2])) fp = k; });
      return json({ folderPath: fp });
    }
    if (p[0] === 'compile') return json({ compileError: true, log: '# Server-side compile is disabled. Use the in-browser engine.' }, 410);
    if (p[0] === 'track') { db.views.push({ tz: body.tz, path: body.path, timestamp: t }); if (db.views.length > 1500) db.views.shift(); save(db); return json({ success: true }); }

    // --- students ---
    if (p[0] === 'students') {
      var stz = p[1], s = db.students[stz];
      if (p[2] === 'verilearn') {
        if (method === 'GET') return json(Object.assign({ completedLessons: [], savedCode: {}, attempts: {}, lastActiveDate: null, streakCount: 0, totalPracticeSeconds: 0, lastLessonId: 1 }, (s && s.verilearn) || {}));
        if (!s) s = db.students[stz] = { name: 'Student', year: '1', semester: 'A', grades: {}, blocked: 0, chat_blocked: 0, joined_at: t };
        var ex = s.verilearn || {}, inc = body || {};
        var merged = {
          completedLessons: Array.from(new Set([].concat(ex.completedLessons || [], inc.completedLessons || []))).sort(function (a, b) { return a - b; }),
          savedCode: Object.assign({}, ex.savedCode, inc.savedCode), attempts: Object.assign({}, ex.attempts, inc.attempts),
          lastActiveDate: inc.lastActiveDate || ex.lastActiveDate || null, streakCount: Math.max(ex.streakCount || 0, inc.streakCount || 0),
          totalPracticeSeconds: Math.max(ex.totalPracticeSeconds || 0, inc.totalPracticeSeconds || 0), lastLessonId: inc.lastLessonId || ex.lastLessonId || 1
        };
        s.verilearn = merged; save(db); return json({ success: true, progress: merged });
      }
      if (p[2] === 'notifications') return json([]);
      if (method === 'GET') {
        if (!s) return json({ error: 'Not found' }, 404);
        if (s.blocked) return json({ error: 'blocked', message: 'החשבון שלך חסום. פנה למנהל המערכת.' }, 403);
        return json(studentPublic(s));
      }
      if (method === 'POST' || method === 'PATCH') {
        if (method === 'PATCH' && !s) return json({ error: 'Not found' }, 404);
        s = db.students[stz] = s || { blocked: 0, chat_blocked: 0, joined_at: t, grades: {} };
        ['name', 'year', 'semester', 'grades'].forEach(function (k) { if (body[k] !== undefined) s[k] = body[k]; });
        if (body.grades) db.gradeChanges.push({ tz: stz, course_id: String(Object.keys(body.grades)[0] || ''), action: 'updated', timestamp: t });
        save(db); return json({ success: true });
      }
    }

    // --- chat ---
    if (p[0] === 'chat') {
      var ctz = p[1];
      if (p[2] === 'unread') {
        var lr = Number(q.get('lastRead')) || 0;
        return json({ unread: db.chat.filter(function (m) { return m.tz === ctz && m.sender === 'admin' && m.timestamp > lr; }).length });
      }
      if (method === 'GET') return json(db.chat.filter(function (m) { return m.tz === ctz; }).sort(function (a, b) { return a.timestamp - b.timestamp; }));
      var st = db.students[ctz];
      if (!st) return json({ error: 'Student not found' }, 404);
      var sender = 'student';
      if (st.chat_blocked && sender === 'student') return json({ error: 'Chat blocked' }, 403);
      db.chat.push({ id: db.chat.length + 1, tz: ctz, message: String(body.message || ''), sender: sender, timestamp: t });
      save(db);
      if (sender === 'student') { // automatic demo reply
        setTimeout(function () {
          ensureDb().then(function (d) {
            d.chat.push({ id: d.chat.length + 1, tz: ctz, message: 'תודה על ההודעה! (תשובה אוטומטית בדמו)', sender: 'admin', timestamp: now() });
            save(d); emit(ctz, { type: 'new_chat_message' });
          });
        }, 2500);
      }
      return json({ success: true });
    }

    // --- recordings (also old "miluim" names) ---
    if (p[0] === 'recordings' || p[0] === 'miluim') {
      if (p[1] === 'check') {
        var rc = recordingsFolderFor(db, q.get('courseId'), q.get('path'));
        if (!rc) return json({ hasRecordings: false, hasMiluim: false });
        return json({ hasRecordings: true, hasMiluim: true, courseId: rc.courseId, courseName: rc.courseName, folderPath: rc.folderPath });
      }
      if (p[1] === 'lessons') {
        var rl = recordingsFolderFor(db, q.get('courseId'), q.get('path'));
        if (!rl) return json({ error: 'לא נמצאה תיקיית הקלטות עבור קורס זה' }, 404);
        var data = lessonsData(rl), watched = (db.progress[tz] || {})[String(rl.courseId)] || {};
        return json(Object.assign({ courseId: rl.courseId, courseName: rl.courseName, folderPath: rl.folderPath, watchedMap: watched }, data));
      }
      if (p[1] === 'progress') {
        var pg = db.progress[body.tz] = db.progress[body.tz] || {};
        var pc = pg[String(body.courseId)] = pg[String(body.courseId)] || {};
        if (body.watched) pc[body.lessonId] = true; else delete pc[body.lessonId];
        save(db); return json({ success: true, watched: body.watched ? 1 : 0 });
      }
      if (p[1] === 'all') {
        var out = [];
        Object.keys(db.courseFolders).forEach(function (folder) {
          var r = recordingsFolderFor(db, null, folder);
          if (!r) return;
          var c = db.courses.filter(function (x) { return String(x.id) === String(r.courseId); })[0] || {};
          var d2 = lessonsData(r);
          out.push({ id: r.courseId, name: r.courseName, year: c.year, semester: c.semester, folderPath: r.folderPath, totalLessons: d2.totalLessons, hasMultipleSeries: d2.hasMultipleSeries, seriesCount: d2.seriesList.length });
        });
        return json({ courses: out });
      }
    }

    // --- drive ---
    if (p[0] === 'drive') {
      var share = null;
      if (q.get('share')) {
        share = db.shares.filter(function (x) { return x.id === q.get('share'); })[0];
        if (!share) return json({ error: 'Invalid share token' }, 403);
      }
      if (p[1] === 'list') {
        var qp = q.get('path') || '/';
        if (share && !share.require_auth && (qp === '/' || qp === '' || !isSubpath(share.path, qp))) qp = share.path;
        if (share && share.require_auth && !db.students[tz]) return json({ error: 'Authentication required' }, 401);
        var opts = { share: share };
        var normp = qp === '/' ? '/' : qp.replace(/\/$/, '');
        var sharedFile = share && db.files.filter(function (f) { return f.path === share.path; })[0];
        if (sharedFile) return json({ files: [{ name: sharedFile.path.split('/').pop(), isDirectory: false, size: sharedFile.size, path: sharedFile.path }], currentPath: share.path, sharedRoot: share.path, isFileShare: true });
        if (!hasAccess(db, normp, tz, opts)) return json({ error: 'Access denied due to permissions' }, 403);
        var files = listDir(db, normp).filter(function (it) { return hasAccess(db, it.path, tz, opts); }).map(function (it) {
          return Object.assign({}, it, { courseId: db.courseFolders[it.path] || null });
        });
        return json({ files: files, currentPath: qp, sharedRoot: share ? share.path : undefined, cached: true });
      }
      if (p[1] === 'propose-folder') return json({ success: true });
      if (p[1] === 'propose-file') {
        var fd = body.__form, ftz = fd ? fd.get('tz') : '', dest = fd ? (fd.get('proposed_path') || '/') : '/';
        var up2 = fd ? fd.getAll('files').filter(function (f) { return f && f.name; }) : [];
        if (!ftz || !up2.length) return json({ error: 'Missing files or data' }, 400);
        var bad = up2.filter(function (f) { return /\.(exe|bat|cmd|vbs|js|sh|bin|com|msi|scr|html?|xhtml|svg|mht|mhtml|php|ps1|jar|hta)$/i.test(f.name); }).length > 0;
        var pid = rid(16);
        db.proposals[pid] = { status: bad ? 'virus' : 'pending', tz: ftz };
        save(db);
        if (!bad) {
          setTimeout(function () {
            ensureDb().then(function (d) {
              var base = ('/' + dest + '/').replace(/\/+/g, '/');
              up2.forEach(function (f) {
                var fpth = base + f.name;
                memFiles[fpth] = f;
                d.files = d.files.filter(function (x) { return x.path !== fpth; });
                d.files.push({ path: fpth, size: f.size, isUrl: false, targetUrl: null, uploader_tz: ftz, timestamp: now() });
              });
              d.proposals[pid].status = 'approved';
              d.chat.push({ id: d.chat.length + 1, tz: ftz, message: 'הצעתך להעלאת קבצים לנתיב ' + dest + ' אושרה! (אישור אוטומטי בדמו)', sender: 'admin', timestamp: now() });
              save(d); emit(ftz, { type: 'file_approved' }); emit(ftz, { type: 'new_chat_message' });
            });
          }, 5000);
        }
        return json({ success: true, proposalId: pid });
      }
    }
    if (p[0] === 'proposals') { var pr = db.proposals[p[1]]; return pr ? json({ status: pr.status === 'approved' ? 'pending' : pr.status }) : json({ error: 'Not found' }, 404); }
    if (p[0] === 'shared-files') return json({ files: [] });

    return json({ error: 'Not available in the demo' }, 404);
  }

  function serveStudies(relPath, q, db) {
    var tz = q.get('tz') || '';
    var share = q.get('share') ? db.shares.filter(function (x) { return x.id === q.get('share'); })[0] : null;
    if (q.get('share') && !share) return new Response('Access Denied', { status: 403 });
    var opts = { share: share };
    if (!hasAccess(db, relPath, tz, opts)) return new Response('<h1>Access Denied / גישה נדחתה</h1>', { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    var b = fileBlob(db, relPath);
    if (!b) return new Response('Not found', { status: 404 });
    db.downloads.push({ path: relPath, tz: tz || 'unknown', timestamp: now() }); save(db);
    return new Response(b, { status: 200, headers: { 'Content-Type': b.type || 'application/octet-stream' } });
  }

  // Map any same-origin URL that contains /api/ or /studies/ to the fake backend
  function route(input) {
    var raw = typeof input === 'string' ? input : (input && input.url) || String(input);
    var u;
    try { u = new URL(raw, location.href); } catch (e) { return null; }
    if (u.origin !== location.origin) return null;
    var pth = u.pathname, i = pth.indexOf('/api/');
    if (i !== -1) return { kind: 'api', path: pth.substring(i + 5), q: u.searchParams };
    i = pth.indexOf('/studies/');
    if (i !== -1) return { kind: 'studies', path: decodeURIComponent(pth.substring(i + 8)), q: u.searchParams };
    return null;
  }

  window.fetch = function (input, init) {
    var r = route(input);
    if (!r) return origFetch(input, init);
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var body = bodyOf(init);
    return ensureDb().then(function (db) {
      return delay(120 + Math.random() * 180).then(function () {
        try { return r.kind === 'api' ? api(r.path, r.q, method, body, db) : serveStudies(r.path, r.q, db); }
        catch (e) { console.error('[demo]', e); return json({ error: 'Demo error' }, 500); }
      });
    });
  };

  // pdf.js loads files by URL: hand it the generated bytes instead.
  // The library's exports are read-only, so expose a copy with getDocument replaced.
  var _pdfjs;
  function wrapPdfjs(lib) {
    if (!lib || !lib.getDocument) return lib;
    var copy = {};
    Object.keys(lib).forEach(function (k) {
      if (k === 'getDocument') return;
      Object.defineProperty(copy, k, { enumerable: true, get: function () { return lib[k]; } });
    });
    Object.defineProperty(copy, 'getDocument', { enumerable: true, value: function (src) {
      if (typeof src !== 'string' || !route(src)) return lib.getDocument(src);
      return {
        promise: window.fetch(src).then(function (res) { return res.arrayBuffer(); })
          .then(function (buf) { return lib.getDocument({ data: new Uint8Array(buf) }).promise; }),
        destroy: function () {}
      };
    } });
    return copy;
  }
  try {
    Object.defineProperty(window, 'pdfjsLib', {
      configurable: true,
      get: function () { return _pdfjs; },
      set: function (lib) { _pdfjs = wrapPdfjs(lib); }
    });
  } catch (e) {}

  // Files opened in a new tab / downloaded through links
  function openViaBlob(url, download, name) {
    var win = download ? null : origOpen('', '_blank');
    window.fetch(url).then(function (res) {
      if (!res.ok) { if (win) win.document.body.innerHTML = '<h2 dir="rtl" style="font-family:sans-serif">אין הרשאה לקובץ זה (דמו)</h2>'; return; }
      return res.blob().then(function (b) {
        var href = URL.createObjectURL(b);
        if (download) { var a = document.createElement('a'); a.href = href; a.download = name || 'file'; document.body.appendChild(a); a.click(); a.remove(); }
        else if (win) win.location.href = href;
      });
    });
    return win;
  }
  window.open = function (url, target, features) {
    var r = url && route(url);
    if (r && r.kind === 'studies') {
      if (/\.url$/i.test(r.path) && r.q.get('download') !== '1') {
        return ensureDb().then(function (db) { var f = db.files.filter(function (x) { return x.path === r.path; })[0]; origOpen((f && f.targetUrl) || 'https://example.com/', '_blank'); }), null;
      }
      return openViaBlob(url, false);
    }
    if (r && r.kind === 'api' && /^drive\/download-zip/.test(r.path)) { toast('הורדת ZIP של תיקייה לא זמינה בגרסת הדמו'); return null; }
    return origOpen(url, target, features);
  };
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var r = route(a.getAttribute('href'));
    if (!r) return;
    e.preventDefault();
    if (r.kind === 'studies') openViaBlob(a.href, a.hasAttribute('download'), a.getAttribute('download') || r.path.split('/').pop());
    else toast('פעולה זו לא זמינה בגרסת הדמו');
  }, true);

  // No service worker in the demo (it would cache the demo for the real site's paths)
  if (navigator.serviceWorker) {
    try { navigator.serviceWorker.register = function () { return Promise.resolve({ unregister: function () { return Promise.resolve(true); } }); }; } catch (e) {}
  }

  // ---------- demo banner ----------
  function toast(msg) {
    var el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;bottom:64px;left:50%;transform:translateX(-50%);background:#1e293b;color:#fff;padding:10px 18px;border-radius:10px;z-index:2147483647;font:14px Rubik,Arial,sans-serif;direction:rtl;box-shadow:0 6px 20px rgba(0,0,0,.25)';
    document.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 3200);
  }
  function loginAsStudent() {
    localStorage.setItem('student_tz', STUDENT_TZ);
    sessionStorage.clear();
    location.href = ROOT + 'index.html';
  }
  function miniButton() {
    var b = document.createElement('button');
    b.id = 'portal-demo-mini';
    b.textContent = '🧪 דמו';
    b.title = 'פתח את סרגל הדמו';
    b.style.cssText = 'position:fixed;left:12px;bottom:84px;z-index:2147483646;background:#f59e0b;color:#1f1300;border:0;border-radius:999px;padding:6px 12px;font:700 12px Rubik,Arial,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25)';
    b.onclick = function () { sessionStorage.setItem('demoBarMin', '0'); b.remove(); banner(); };
    document.body.appendChild(b);
  }
  function banner() {
    if (window.top !== window || document.getElementById('portal-demo-bar')) return;
    // Pages with their own bottom navigation (VeriLearn) start with the small button
    var min = sessionStorage.getItem('demoBarMin');
    if (min === '1' || (min === null && /\/verilog_app\//.test(location.pathname))) { if (!document.getElementById('portal-demo-mini')) miniButton(); return; }
    var bar = document.createElement('div');
    bar.id = 'portal-demo-bar';
    bar.setAttribute('dir', 'rtl');
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483646;background:linear-gradient(90deg,#f59e0b,#d97706);color:#1f1300;font:600 13px Rubik,Arial,sans-serif;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:center;padding:7px 10px;box-shadow:0 -2px 10px rgba(0,0,0,.15)';
    var who = localStorage.getItem('student_tz');
    var label = who === STUDENT_TZ ? 'מחובר כסטודנט דמו' : who ? 'מחובר (דמו)' : 'לא מחובר';
    bar.innerHTML = '<span>🧪 גרסת דמו · כל הנתונים מזויפים ונשמרים רק בדפדפן שלך · ' + label + '</span>';
    [['כניסה כסטודנט', loginAsStudent],
     ['איפוס הדמו', function () { if (confirm('לאפס את כל נתוני הדמו?')) resetDemo(); }]].forEach(function (b) {
      var btn = document.createElement('button');
      btn.textContent = b[0];
      btn.onclick = b[1];
      btn.style.cssText = 'background:rgba(255,255,255,.85);border:0;border-radius:999px;padding:4px 12px;font:600 12px Rubik,Arial,sans-serif;cursor:pointer;color:#7c2d12';
      bar.appendChild(btn);
    });
    var close = document.createElement('button');
    close.textContent = '✕';
    close.title = 'הקטן';
    close.style.cssText = 'background:transparent;border:0;font:700 14px Arial,sans-serif;cursor:pointer;color:#7c2d12;padding:2px 6px';
    close.onclick = function () { sessionStorage.setItem('demoBarMin', '1'); bar.remove(); document.body.style.paddingBottom = ''; miniButton(); };
    bar.appendChild(close);
    document.body.appendChild(bar);
    document.body.style.paddingBottom = (bar.offsetHeight + 4) + 'px';
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', banner); else banner();
})();
