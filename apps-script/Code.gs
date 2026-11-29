/**
 * FAMILY DASHBOARD: Google Apps Script server
 * =========================================================================
 * Runs in your own Google account. Gathers everything the board shows and
 * hands it to the board page as JSON:
 *   calendars, birthdays, bins, weather + frost, a commuter's drive with
 *   route-change alerts, F1 countdown, local gas prices with tomorrow's
 *   prediction, notes and dinners.
 *
 * Your settings live in Config.gs. Secrets live in Project Settings >
 * Script properties, never in code. See docs/setup.md.
 */

// ---------------------------------------------------------------- web app
function doGet(e) {
  var key = prop_('BOARD_KEY');
  // Data-only mode, for the board page when it's hosted outside Google (board.html).
  if (e && e.parameter && e.parameter.api) {
    var out;
    try {
      // Chore ticks come in as GET too (act=check|tick|untick), the same request the board already uses.
      out = e.parameter.act ? choreAction(e.parameter.k, e.parameter) : getBoardData(e.parameter.k);
    } catch (err) { out = { error: String(err && err.message || err) }; }
    return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
  }
  if (!key || !e || !e.parameter || e.parameter.k !== key) {
    return HtmlService.createHtmlOutput('Not found');
  }
  // The countdowns settings page: <board link>&page=countdowns
  if (e.parameter.page === 'countdowns') {
    var c = HtmlService.createTemplateFromFile('Countdowns');
    c.boardKey = key;
    return c.evaluate()
      .setTitle('Countdowns · Family board')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }
  // The parents' chores page: <board link>&page=chores
  if (e.parameter.page === 'chores') {
    var ch = HtmlService.createTemplateFromFile('Chores');
    ch.boardKey = key;
    return ch.evaluate()
      .setTitle('Chores · Family board')
      .addMetaTag('viewport', 'width=device-width, initial-scale=1');
  }
  var t = HtmlService.createTemplateFromFile('Index');
  t.boardKey = key;
  return t.evaluate()
    .setTitle('Family board')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/** Called by the page every couple of minutes. One failing feed never breaks the rest. */
function getBoardData(key) {
  if (key !== prop_('BOARD_KEY')) throw new Error('Not allowed');
  var now = new Date();
  var out = { now: now.getTime(), people: PEOPLE, tz: CONFIG.TIMEZONE, errors: {} };
  var on = function (m) { return !CONFIG.MODULES || CONFIG.MODULES[m] !== false; };
  out.show = CONFIG.MODULES || {};
  section_(out, 'calendar', function () { return cached_('cal', 300, getCalendar_); });
  section_(out, 'bins', function () { return on('bins') ? getBins_(now) : null; });
  section_(out, 'weather', function () { return cached_('wx', 900, getWeather_); });
  section_(out, 'drive', function () { return on('commute') && CONFIG.WORK ? getDriveForBoard_(now) : null; });
  section_(out, 'f1', function () { return on('f1') ? cached_('f1', 21600, getF1_) : null; });
  section_(out, 'gas', function () { return on('gas') ? cached_('gas', 3 * 3600, getGas_) : null; });
  section_(out, 'notices', function () { return on('notices') ? cached_('notices', 300, getNotices_) : []; });
  section_(out, 'dinners', function () { return on('dinners') ? cached_('dinners', 600, getDinners_) : {}; });
  section_(out, 'birthdays', function () { return on('birthdays') ? cached_('bdays', 3600, getBirthdays_) : []; });
  section_(out, 'chores', function () { return on('chores') && CHORES ? choresPayload_(now) : null; });
  section_(out, 'countdowns', function () { return on('countdowns') ? upcomingCountdowns_(fmt_(now, 'yyyy-MM-dd')) : []; });
  section_(out, 'dinnerIdea', function () { return on('dinners') && CONFIG.MEAL_SUGGEST ? cached_('dinnerIdea', 21600, getDinnerIdea_) : null; });
  // Who appears in the legend: only people whose calendar is actually on the board.
  out.legend = [];
  if (CONFIG.INCLUDE_OWNER_CALENDAR !== false) out.legend.push('owner');
  if (CONFIG.COMMUTER_CALENDAR) out.legend.push('commuter');
  if (CONFIG.FAMILY_CALENDAR) out.legend.push('family');
  if (out.birthdays && out.birthdays.length) out.legend.push('birthday');
  return out;
}

function section_(out, name, fn) {
  try { out[name] = fn(); } catch (err) { out[name] = null; out.errors[name] = String(err && err.message || err); }
}

// ---------------------------------------------------------------- calendar
function getCalendar_() {
  var start = startOfDay_(new Date());
  var end = new Date(start.getTime() + 7 * 864e5);
  var events = [];
  function add(cal, who) {
    if (!cal) return;
    cal.getEvents(start, end).forEach(function (ev) {
      events.push({
        who: who,
        title: ev.getTitle(),
        start: ev.getStartTime().getTime(),
        end: ev.getEndTime().getTime(),
        allDay: ev.isAllDayEvent()
      });
    });
  }
  if (CONFIG.INCLUDE_OWNER_CALENDAR !== false) add(CalendarApp.getDefaultCalendar(), 'owner');
  add(findCalendar_(CONFIG.COMMUTER_CALENDAR), 'commuter');
  add(findCalendar_(CONFIG.FAMILY_CALENDAR), 'family');
  events.sort(function (a, b) { return a.start - b.start; });
  return { events: events, from: start.getTime() };
}

function findCalendar_(idOrName) {
  if (!idOrName) return null;
  var cal = null;
  try { cal = CalendarApp.getCalendarById(idOrName); } catch (e) {}
  if (!cal) {
    var byName = CalendarApp.getCalendarsByName(idOrName);
    cal = byName && byName.length ? byName[0] : null;
  }
  return cal;
}

function commuterIsOff_(day) {
  var cal = findCalendar_(CONFIG.COMMUTER_CALENDAR);
  if (!cal) return false;
  var evs = cal.getEventsForDay(day);
  for (var i = 0; i < evs.length; i++) {
    if (!evs[i].isAllDayEvent()) continue;
    var t = evs[i].getTitle().toLowerCase();
    for (var j = 0; j < CONFIG.DAY_OFF_WORDS.length; j++) {
      if (t.indexOf(CONFIG.DAY_OFF_WORDS[j]) !== -1) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- bins
/** Pure: which bins go out on a given date (yyyy-mm-dd), or null. */
function binsFor_(dateStr) {
  if (!CONFIG.BIN_DAY) return null;
  var moves = CONFIG.BIN_MOVES || {};
  // A collection moved away from this date?
  if (moves[dateStr]) return null;
  // A collection moved onto this date?
  var original = null;
  Object.keys(moves).forEach(function (k) { if (moves[k] === dateStr) original = k; });
  var d = parseDate_(original || dateStr);
  if (!original && isoDay_(d) !== CONFIG.BIN_DAY) return null;
  var cycle = CONFIG.BIN_CYCLE || [];
  var main = null;
  if (cycle.length) {
    var anchor = parseDate_(CONFIG.BIN_CYCLE_START);
    var weeks = Math.round((d.getTime() - anchor.getTime()) / (7 * 864e5));
    main = cycle[((weeks % cycle.length) + cycle.length) % cycle.length];
  }
  var weekly = CONFIG.BIN_EVERY_WEEK || '';
  var items = [];
  if (main) items.push(main);
  if (weekly) items.push(weekly);
  // Seasonal pickups (e.g. yard waste) between two dates, on the normal collection day.
  var day = original || dateStr;
  (CONFIG.BIN_SEASONAL || []).forEach(function (s) {
    if (day >= s.from && day <= s.until) items.push(s.label);
  });
  if (!items.length) return null;
  var label = items.length > 1 ? items.slice(0, -1).join(', ') + ' & ' + items[items.length - 1] : items[0];
  return { main: main, food: !!weekly, label: label.charAt(0).toUpperCase() + label.slice(1) };
}

function getBins_(now) {
  var today = fmt_(now, 'yyyy-MM-dd');
  var tomorrow = fmt_(new Date(now.getTime() + 864e5), 'yyyy-MM-dd');
  var hour = Number(fmt_(now, 'H'));
  var next = null;
  for (var i = 0; i < 15 && !next; i++) {
    var ds = fmt_(new Date(now.getTime() + i * 864e5), 'yyyy-MM-dd');
    var b = binsFor_(ds);
    if (b) next = { date: ds, label: b.label };
  }
  return {
    today: binsFor_(today),
    tonight: hour >= 17 ? binsFor_(tomorrow) : null,
    tomorrow: binsFor_(tomorrow),
    next: next
  };
}

// ---------------------------------------------------------------- weather
function getWeather_() {
  return CONFIG.PLACES.map(function (p) {
    var url = 'https://api.open-meteo.com/v1/forecast?latitude=' + p.lat + '&longitude=' + p.lon +
      '&current=temperature_2m,weather_code,is_day' +
      '&hourly=temperature_2m' +
      '&daily=temperature_2m_max,temperature_2m_min,sunrise,sunset' +
      '&timezone=' + encodeURIComponent(CONFIG.TIMEZONE) + '&forecast_days=2';
    var j = JSON.parse(UrlFetchApp.fetch(url).getContentText());
    return {
      place: p.name,
      temp: Math.round(j.current.temperature_2m),
      code: j.current.weather_code,
      isDay: j.current.is_day === 1,
      max: Math.round(j.daily.temperature_2m_max[0]),
      min: Math.round(j.daily.temperature_2m_min[0]),
      sunrise: j.daily.sunrise[0], sunset: j.daily.sunset[0],
      hourly: { time: j.hourly.time, temp: j.hourly.temperature_2m }
    };
  });
}

/** Lowest temperature at the first PLACES entry between 6 and 8am on the given date (yyyy-MM-dd). */
function morningLow_(weather, dateStr) {
  if (!weather || !weather[0]) return null;
  var h = weather[0].hourly, low = null;
  for (var i = 0; i < h.time.length; i++) {
    var t = h.time[i];
    if (t.indexOf(dateStr) === 0) {
      var hr = Number(t.substr(11, 2));
      if (hr >= 6 && hr <= 8 && (low === null || h.temp[i] < low)) low = h.temp[i];
    }
  }
  return low;
}

// ---------------------------------------------------------------- drive
/**
 * Looks up live routes. Returns the usual route (via USUAL_ROADS) and the
 * quickest other route, with traffic.
 */
function routes_(from, to, usualRoads) {
  var res = Maps.newDirectionFinder()
    .setOrigin(from).setDestination(to)
    .setMode(Maps.DirectionFinder.Mode.DRIVING)
    .setDepart(new Date(Date.now() + 60000))
    .setAlternatives(true)
    .setRegion(CONFIG.MAPS_REGION || 'ca')
    .getDirections();
  return pickRoutes_(res.routes || [], usualRoads);
}

/** Pure: choose usual + best alternative from a Directions API routes array. */
function pickRoutes_(routes, usualRoads) {
  var info = routes.map(function (r) {
    var leg = r.legs[0];
    var text = (r.summary || '') + ' ' + leg.steps.map(function (s) { return s.html_instructions || ''; }).join(' ');
    var usual = usualRoads.every(function (road) {
      return new RegExp('\\b' + road + '\\b').test(text);
    });
    var mid = leg.steps[Math.floor(leg.steps.length / 2)].end_location;
    return {
      summary: r.summary || '',
      usual: usual,
      normalMin: Math.round(leg.duration.value / 60),
      liveMin: Math.round(((leg.duration_in_traffic || leg.duration).value) / 60),
      via: mid.lat.toFixed(5) + ',' + mid.lng.toFixed(5)
    };
  });
  var usual = null, alt = null;
  info.forEach(function (r) {
    if (r.usual && (!usual || r.liveMin < usual.liveMin)) usual = r;
  });
  info.forEach(function (r) {
    if (r !== usual && (!alt || r.liveMin < alt.liveMin)) alt = r;
  });
  return { usual: usual, alt: alt };
}

/**
 * Pure: decide whether the commuter needs a different route.
 * usualNormal = the usual route's no-traffic time, remembered from earlier
 * checks, used when Google doesn't offer the usual route at all.
 */
function needsNewRoute_(pick, usualNormal) {
  if (pick.usual) {
    var delay = pick.usual.liveMin - pick.usual.normalMin;
    if (pick.alt && delay >= CONFIG.ALERT_DELAY_MIN &&
        pick.usual.liveMin - pick.alt.liveMin >= CONFIG.ALERT_SAVING_MIN) {
      return { reason: 'Big delay on usual route (+' + delay + ' min)', route: pick.alt };
    }
    return null;
  }
  // Usual route not offered. Only treat it as a problem if every option is
  // now much slower than the usual route normally takes.
  if (pick.alt && usualNormal && pick.alt.liveMin >= usualNormal + CONFIG.ALERT_DELAY_MIN) {
    return { reason: 'Usual route not available (possible closure or crash)', route: pick.alt };
  }
  return null;
}

function mapsLink_(destination, via) {
  var u = 'https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=' + encodeURIComponent(destination);
  if (via) u += '&waypoints=' + encodeURIComponent(via);
  return u;
}

function hm_(str) { var p = str.split(':'); return Number(p[0]) * 60 + Number(p[1]); }
function minutesNow_(d) { return Number(fmt_(d, 'H')) * 60 + Number(fmt_(d, 'm')); }
function hhmm_(mins) { mins = ((mins % 1440) + 1440) % 1440; var h = Math.floor(mins / 60), m = mins % 60; return h + ':' + (m < 10 ? '0' : '') + m; }

/** Which commute (if any) is relevant right now. */
function commuteNow_(now) {
  if (CONFIG.WORK_DAYS.indexOf(isoDay_(now)) === -1) return null;
  var m = minutesNow_(now);
  if (m >= hm_('05:30') && m < hm_(CONFIG.START_TIME)) return 'morning';
  if (m >= hm_('15:00') && m < hm_(CONFIG.FINISH_TIME) + 45) return 'afternoon';
  return null;
}

function getDriveForBoard_(now) {
  var which = commuteNow_(now);
  if (!which) return null;
  return cached_('drive_' + which, 300, function () { return computeDrive_(which, now); });
}

function computeDrive_(which, now) {
  var today = fmt_(now, 'yyyy-MM-dd');
  if (commuterIsOff_(now)) return { off: true };
  var morning = which === 'morning';
  var usualRoads = morning ? CONFIG.USUAL_ROADS : CONFIG.USUAL_ROADS.slice().reverse();
  var pick = morning ? routes_(CONFIG.HOME, CONFIG.WORK, usualRoads) : routes_(CONFIG.WORK, CONFIG.HOME, usualRoads);
  var normalKey = 'USUAL_NORMAL_' + which;
  if (pick.usual) setProp_(normalKey, String(pick.usual.normalMin));
  var change = needsNewRoute_(pick, Number(prop_(normalKey)) || null);
  var use = change ? change.route : pick.usual || pick.alt;
  var frost = null, extra = 0;
  if (morning) {
    var wx = cached_('wx', 900, getWeather_);
    var low = morningLow_(wx, today);
    if (low !== null && low <= CONFIG.FROST_TEMP) { frost = Math.round(low); extra = CONFIG.FROST_EXTRA_MIN; }
  }
  var target = morning ? hm_(CONFIG.START_TIME) - CONFIG.BUFFER_MIN : null;
  var leaveBy = morning && use ? target - use.liveMin - extra : null;
  return {
    which: which,
    title: PEOPLE.commuter.name + (morning ? ' to work' : ' home'),
    usual: pick.usual, alt: pick.alt,
    change: change ? { reason: change.reason, via: change.route.summary, mins: change.route.liveMin } : null,
    liveMin: use ? use.liveMin : null,
    delayMin: pick.usual ? pick.usual.liveMin - pick.usual.normalMin : null,
    leaveBy: leaveBy !== null ? hhmm_(leaveBy) : null,
    frost: frost,
    sentAt: prop_('ALERT_SENT_' + today + '_' + which) || null,
    link: change ? mapsLink_(morning ? CONFIG.WORK : CONFIG.HOME, change.route.via) : null
  };
}

/**
 * Time trigger (every 5 minutes, installed by setup()).
 * Sends the commuter ONE push per commute, only when she needs a different route,
 * and never after the cut-off (dashcam takes over her phone's internet).
 */
function commuteWatch() {
  if (!CONFIG.WORK || (CONFIG.MODULES && CONFIG.MODULES.commute === false)) return;
  var now = new Date();
  var which = commuteNow_(now);
  if (!which) return;
  var today = fmt_(now, 'yyyy-MM-dd');
  var flag = 'ALERT_SENT_' + today + '_' + which;
  if (prop_(flag)) return;

  var m = minutesNow_(now);
  var d = computeDrive_(which, now);
  CacheService.getScriptCache().put('drive_' + which, JSON.stringify(d), 300);
  if (!d || d.off) return;

  var from, last;
  if (which === 'morning') {
    from = hm_(CONFIG.MORNING_WATCH_FROM);
    last = d.leaveBy ? hm_(d.leaveBy) - 10 : hm_(CONFIG.START_TIME) - 60;
  } else {
    from = hm_(CONFIG.AFTERNOON_WATCH_FROM);
    last = hm_(CONFIG.AFTERNOON_LAST_ALERT);
  }
  if (m < from || m > last) return;
  if (!d.change) return;

  var title = which === 'morning' ? 'New route to work' : 'New route home';
  var msg = d.change.reason + '. Go via ' + (d.change.via || 'the suggested route') + ' (' + d.change.mins + ' min).';
  if (d.leaveBy) msg += ' Leave by ' + d.leaveBy + '.';
  if (d.frost !== null) msg += ' Frost ' + d.frost + '°: scrape the car.';
  msg += ' Tap for directions.';
  if (sendNtfy_(prop_('NTFY_TOPIC'), title, msg, d.link)) {
    setProp_(flag, hhmm_(m));
  }
}

function sendNtfy_(topic, title, message, clickUrl) {
  if (!topic) return false;
  var headers = { Title: title, Tags: 'warning,car', Priority: '4' };
  if (clickUrl) headers.Click = clickUrl;
  // Google's servers are shared by many scripts, so ntfy needs an account token
  // to give the board its own allowance instead of sharing one with everyone.
  var token = prop_('NTFY_TOKEN');
  if (token) headers.Authorization = 'Bearer ' + token;
  var res = UrlFetchApp.fetch('https://ntfy.sh/' + encodeURIComponent(topic), {
    method: 'post', payload: message, headers: headers, muteHttpExceptions: true
  });
  if (res.getResponseCode() < 300) return true;
  Logger.log('ntfy replied: ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 300));
  // Backup so a diversion is never missed: email the commuter instead.
  var email = CONFIG.COMMUTER_CALENDAR;
  if (email && email.indexOf('@') > 0) {
    MailApp.sendEmail(email, title, message + (clickUrl ? '\n\nDirections: ' + clickUrl : ''));
    Logger.log('Sent by email instead');
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- F1
function getF1_() {
  var j = JSON.parse(UrlFetchApp.fetch('https://api.jolpi.ca/ergast/f1/current.json?limit=100').getContentText());
  return nextRace_(j.MRData.RaceTable.Races, Date.now());
}

/** Pure: next race (or the one running in the last 3 hours) from a Jolpica races list. */
function nextRace_(races, nowMs) {
  function when(o) { return o && o.date ? Date.parse(o.date + 'T' + (o.time || '12:00:00Z')) : null; }
  for (var i = 0; i < races.length; i++) {
    var r = races[i], race = when(r);
    if (race && race > nowMs - 3 * 3600e3) {
      return {
        name: r.raceName,
        race: race,
        qualifying: when(r.Qualifying),
        sprint: when(r.Sprint)
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------- gas prices
/**
 * Area average and tomorrow's predicted price from Gas Wizard (gaswizard.ca,
 * Dan McTeague's daily predictions). Tomorrow's price is usually posted in the
 * afternoon, so in the morning only today's price is known.
 */
function getGas_() {
  var type = CONFIG.GAS_TYPE || 'Regular';
  // The city page's "latest prediction" panel has Regular, Premium and Diesel.
  var url = 'https://gaswizard.ca/gas-prices/' + encodeURIComponent(CONFIG.GAS_CITY || 'mississauga') + '/';
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0 (family dashboard)' } });
  if (res.getResponseCode() >= 300) throw new Error('Gas Wizard HTTP ' + res.getResponseCode());
  var days = parseGasWizard_(res.getContentText(), type, fmt_(new Date(), 'yyyy-MM-dd'));
  if (!days.length) throw new Error('Gas Wizard: no ' + type + ' prices found on the page');
  var today = fmt_(new Date(), 'yyyy-MM-dd'), tomorrow = fmt_(new Date(Date.now() + 864e5), 'yyyy-MM-dd');
  var byDate = {};
  days.forEach(function (d) { byDate[d.date] = d; });
  var now = byDate[today] || days.filter(function (d) { return d.date < today; })[0] || null;
  return { city: CONFIG.GAS_LABEL || 'Mississauga', type: type, today: now, tomorrow: byDate[tomorrow] || null };
}

/**
 * Pure: [{date: 'yyyy-mm-dd', price: 147.9, change: -4}] newest first, for one fuel type, from a Gas Wizard city page.
 * Reads the "latest prediction" panel (layout since Nov 2026), falling back to the older day-by-day list.
 */
function parseGasWizard_(html, type, todayStr) {
  var hero = parseGasHero_(html, type, todayStr);
  if (hero.length) return hero;
  return parseGasList_(html, type);
}

/** Pure: "November 30" -> the yyyy-mm-dd closest to todayStr (the page leaves the year out). */
function gasDate_(monthDay, todayStr) {
  var y = Number(todayStr.slice(0, 4)), best = null;
  [y - 1, y, y + 1].forEach(function (yy) {
    var d = new Date(monthDay + ' ' + yy + ' 12:00');
    if (isNaN(d.getTime())) return;
    var iso = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
    if (!best || Math.abs(daysBetween_(todayStr, iso)) < Math.abs(daysBetween_(todayStr, best))) best = iso;
  });
  return best;
}
function gasNumber_(text, dir) {
  var m = String(text || '').replace('\u2212', '-').match(/([+-]?\d+(?:\.\d+)?)/);
  var n = m ? Math.abs(Number(m[1])) : 0;
  return dir === 'down' ? -n : dir === 'up' ? n : 0;
}
function parseGasHero_(html, type, todayStr) {
  var i = html.indexOf('class="gw-hero"');
  if (i === -1) return [];
  var chunk = html.slice(i, i + 4000);
  var dm = chunk.match(/class="gw-cityline">[^<]*?([A-Z][a-z]+ \d{1,2})\s*</);
  if (!dm) return [];
  var date = gasDate_(dm[1], todayStr), price, change;
  if (type === 'Regular') {
    var pm = chunk.match(/class="gw-main">\s*([\d.]+)/);
    if (!pm) return [];
    var bm = chunk.match(/class="gw-badge gw-(up|down|flat)">([^<]*)</);
    price = Number(pm[1]); change = bm ? gasNumber_(bm[2], bm[1]) : 0;
  } else {
    var re = new RegExp('gw-stat-label">' + type + '</span>\\s*<span class="gw-stat-value">([\\d.]+)[^<]*</span>\\s*<span class="gw-stat-diff d-(up|down|nc)">([^<]*)<');
    var sm = chunk.match(re);
    if (!sm) return [];
    price = Number(sm[1]); change = gasNumber_(sm[3], sm[2]);
  }
  var prev = Utilities.formatDate(new Date(parseDate_(date).getTime() - 864e5), 'UTC', 'yyyy-MM-dd');
  return [{ date: date, price: price, change: change },
          { date: prev, price: Math.round((price - change) * 10) / 10, change: 0 }];
}

/** Pure: the older layout, a <ul class="single-city-prices"> list of days. */
function parseGasList_(html, type) {
  var i = html.indexOf('<ul class="single-city-prices');
  if (i === -1) return [];
  var block = html.slice(i, html.indexOf('</ul>', i));
  var out = [];
  block.split('<li>').slice(1).forEach(function (li) {
    var dm = li.match(/class="datetext">([^<]+)</);
    if (!dm) return;
    var d = new Date(dm[1].trim() + ' 12:00');
    if (isNaN(d.getTime())) return;
    var parts = li.split('class="fueltitle">');
    for (var k = 1; k < parts.length; k++) {
      if (parts[k].slice(0, parts[k].indexOf('<')).trim() !== type) continue;
      var pm = parts[k].match(/class="fuelprice">\s*(?:<span class="fuel-price-value">)?\s*([\d.]+)/);
      if (!pm) continue;
      var cm = parts[k].match(/class="price-text">\s*([+-]?[\d.]+)/);
      var change = cm ? Number(cm[1]) : 0;
      if (cm && /pd-down/.test(parts[k]) && change > 0) change = -change;
      out.push({ date: d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2),
                 price: Number(pm[1]), change: change });
    }
  });
  return out;
}

// ---------------------------------------------------------------- notices
/** Open items in a Google Tasks list called "Notices" (needs the Tasks service turned on). */
function getNotices_() {
  if (prop_('TODOIST_TOKEN')) {
    return todoistTasks_('Notices', 'TODOIST_PROJECT_ID')
      .map(function (t) { return String(t.content || '').trim(); }).filter(String).slice(0, 6);
  }
  // Without a Todoist token, fall back to the Google Tasks list called "Notices".
  if (typeof Tasks === 'undefined') return [];
  var lists = Tasks.Tasklists.list().items || [];
  var list = lists.filter(function (l) { return l.title.toLowerCase() === 'notices'; })[0];
  if (!list) return [];
  var items = Tasks.Tasks.list(list.id, { showCompleted: false, maxResults: 6 }).items || [];
  return items.map(function (t) { return t.title; }).filter(String);
}

// ---------------------------------------------------------------- birthdays
/**
 * Birthdays and anniversaries for the next BIRTHDAY_DAYS days.
 * Titles look like "Jane Doe's birthday (1985) · Tag": the year in brackets
 * becomes an age ("turns 41") or a count of years ("9 years") and the tag after " · " is dropped.
 */
function getBirthdays_() {
  var cal = findCalendar_(CONFIG.BIRTHDAY_CALENDAR);
  if (!cal) return [];
  var start = startOfDay_(new Date());
  var end = new Date(start.getTime() + (CONFIG.BIRTHDAY_DAYS || 14) * 864e5);
  return cal.getEvents(start, end).map(function (ev) {
    var day = fmt_(ev.getStartTime(), 'yyyy-MM-dd');
    var b = tidyBirthday_(ev.getTitle(), Number(day.slice(0, 4)));
    b.date = day;
    return b;
  });
}

/** Pure: "Jane Doe's birthday (1985) · Rogers" in 2026 -> {title: "Jane Doe's birthday", years: 41, kind: 'birthday'}. */
function tidyBirthday_(title, thisYear) {
  var t = String(title || '').split(' · ')[0].trim();
  var years = null, m = t.match(/\s*\((\d{4})\)\s*$/);
  if (m) { years = thisYear - Number(m[1]); t = t.slice(0, m.index).trim(); }
  var lower = t.toLowerCase();
  var kind = lower.indexOf('birthday') !== -1 ? 'birthday' : lower.indexOf('anniversary') !== -1 ? 'anniversary' :
             lower.indexOf('remembrance') !== -1 ? 'remembrance' : 'milestone';   // e.g. "Started at a new job (2017)"
  return { title: t, years: years > 0 ? years : null, kind: kind };
}

// ---------------------------------------------------------------- meal tracker
/** GET rows from the meal tracker's Supabase table (service key stays in Script properties). */
function mealRows_(query) {
  var url = prop_('SUPABASE_URL'), key = prop_('SUPABASE_SERVICE_KEY');
  if (!url || !key) return null;
  var q = 'select=date,name&type=eq.dinner' + (CONFIG.MEAL_USER_ID ? '&user_id=eq.' + encodeURIComponent(CONFIG.MEAL_USER_ID) : '') + '&' + query;
  var res = UrlFetchApp.fetch(url.replace(/\/$/, '') + '/rest/v1/meal_entries?' + q, {
    headers: { apikey: key, Authorization: 'Bearer ' + key }, muteHttpExceptions: true
  });
  if (res.getResponseCode() >= 300) throw new Error('Meal tracker HTTP ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 200));
  return JSON.parse(res.getContentText());
}

/** Dinners for today and the next 7 days from the meal tracker: {'2026-11-19': 'Pav bhaji'}. */
function mealTrackerDinners_() {
  var now = new Date();
  var rows = mealRows_('date=gte.' + fmt_(now, 'yyyy-MM-dd') + '&date=lte.' + fmt_(new Date(now.getTime() + 7 * 864e5), 'yyyy-MM-dd'));
  if (!rows) return null;
  var out = {};
  rows.forEach(function (r) { if (r.date && r.name) out[r.date] = r.name; });
  return out;
}

/**
 * A favourite dinner you haven't had in a while, from the last 180 days of the meal tracker:
 * eaten at least 3 times, and the longest gap since you last had it.
 */
function getDinnerIdea_() {
  var now = new Date();
  var rows = mealRows_('date=gte.' + fmt_(new Date(now.getTime() - 180 * 864e5), 'yyyy-MM-dd') + '&date=lte.' + fmt_(now, 'yyyy-MM-dd'));
  return rows ? dinnerIdea_(rows, fmt_(now, 'yyyy-MM-dd')) : null;
}

/** Pure: pick the favourite (3+ times) with the most days since it was last eaten (at least 14). */
function dinnerIdea_(rows, todayStr) {
  var seen = {};
  rows.forEach(function (r) {
    var k = String(r.name || '').trim().toLowerCase();
    if (!k) return;
    var s = seen[k] || (seen[k] = { name: String(r.name).trim(), count: 0, last: '' });
    s.count++;
    if (r.date > s.last) s.last = r.date;
  });
  var best = null, today = parseDate_(todayStr).getTime();
  Object.keys(seen).forEach(function (k) {
    var s = seen[k];
    if (s.count < 3) return;
    s.daysAgo = Math.round((today - parseDate_(s.last).getTime()) / 864e5);
    if (s.daysAgo >= 14 && (!best || s.daysAgo > best.daysAgo)) best = s;
  });
  return best ? { name: best.name, daysAgo: best.daysAgo, count: best.count } : null;
}

/**
 * Dinners: from the meal tracker when SUPABASE_URL is set, otherwise tasks in the
 * Todoist project "Dinners", each due on the day it's for. Returns {'2026-11-19': 'Fajitas'}.
 */
function getDinners_() {
  var fromTracker = mealTrackerDinners_();
  if (fromTracker) return fromTracker;
  if (!prop_('TODOIST_TOKEN')) return {};
  var out = {};
  todoistTasks_('Dinners', 'TODOIST_DINNERS_ID').forEach(function (t) {
    var day = t.due && t.due.date ? String(t.due.date).slice(0, 10) : null;
    var meal = String(t.content || '').trim();
    if (day && meal) out[day] = out[day] ? out[day] + ' · ' + meal : meal;
  });
  return out;
}

/** Open tasks in a Todoist project, looked up by name once and then remembered. */
function todoistTasks_(projectName, propKey) {
  var token = prop_('TODOIST_TOKEN');
  function get(path) {
    var res = UrlFetchApp.fetch('https://api.todoist.com/api/v1' + path,
      { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    if (res.getResponseCode() >= 300) throw new Error('Todoist HTTP ' + res.getResponseCode());
    var j = JSON.parse(res.getContentText());
    return Array.isArray(j) ? j : (j.results || []);
  }
  var pid = prop_(propKey);
  if (!pid) {
    var want = projectName.toLowerCase();
    var project = get('/projects?limit=200').filter(function (p) { return String(p.name).trim().toLowerCase() === want; })[0];
    if (!project) throw new Error('No Todoist project called "' + projectName + '"');
    pid = String(project.id);
    setProp_(propKey, pid);
  }
  return get('/tasks?project_id=' + encodeURIComponent(pid) + '&limit=50')
    .sort(function (x, y) { return (x.child_order || x.order || 0) - (y.child_order || y.order || 0); });
}

// ---------------------------------------------------------------- chores
// A weekly chore chart (CHORES, set in Private.gs). Each chore on each day belongs to one
// person; they tick it on the board after entering their 3-emoji password.
// Ticks:   script property CHORE_TICKS = {'2026-11-30': {dishrack: {by: 'kida', at: ms}}}, last 9 days
// History: script property CHORE_LOG   = [{at, who, chore, date, act}], last 80 entries

// The emoji on the password keypad. Passwords are 3 of these, in order. iOS 10-safe emoji only.
var CHORE_KEYPAD = ['🐶', '🐱', '🦁', '🐸', '🍕', '🍩', '⚽', '🚀', '🌈'];
var DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function chorePerson_(id) {
  return (CHORES.people || []).filter(function (p) { return p.id === id; })[0] || null;
}

/** Pure: days between two yyyy-mm-dd dates. */
function daysBetween_(a, b) { return Math.round((parseDate_(b).getTime() - parseDate_(a).getTime()) / 864e5); }

/** Pure: who has a chore on a date. A day's value is a person id, or {alternate: [a, b], from: 'yyyy-mm-dd'}. */
function whoOn_(value, dateStr) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value.alternate) {
    var weeks = Math.floor(daysBetween_(value.from, dateStr) / 7);
    return value.alternate[((weeks % value.alternate.length) + value.alternate.length) % value.alternate.length];
  }
  return null;
}

/** Pure: [{id, title, who}] for one date. binNight = the bins go out tonight (collection tomorrow). */
function choresFor_(chart, dateStr, binNight) {
  var out = [];
  var day = DAY_KEYS[isoDayOf_(dateStr) - 1];
  (chart.weekly || []).forEach(function (c) {
    var who = whoOn_(c.days && c.days[day], dateStr);
    if (who) out.push({ id: c.id, title: c.title, who: who });
  });
  var month = dateStr.slice(0, 7);
  (chart.monthly || []).forEach(function (c) {
    if (month < c.start) return;
    var p = c.start.split('-'), q = month.split('-');
    var n = (Number(q[0]) - Number(p[0])) * 12 + (Number(q[1]) - Number(p[1]));
    out.push({ id: c.id, title: c.title, who: c.rotate[n % c.rotate.length] });
  });
  if (chart.binNight && binNight) out.push({ id: chart.binNight.id, title: chart.binNight.title, who: chart.binNight.who });
  return out;
}
function isoDayOf_(dateStr) { var d = parseDate_(dateStr).getUTCDay(); return d === 0 ? 7 : d; }

function choresOn_(dateStr) {
  var next = Utilities.formatDate(new Date(parseDate_(dateStr).getTime() + 864e5), 'UTC', 'yyyy-MM-dd');
  return choresFor_(CHORES, dateStr, !!binsFor_(next));
}

function readTicks_() { try { return JSON.parse(prop_('CHORE_TICKS') || '{}'); } catch (e) { return {}; } }

/** Pure: Monday of the week that dateStr is in. */
function mondayOf_(dateStr) {
  return Utilities.formatDate(new Date(parseDate_(dateStr).getTime() - (isoDayOf_(dateStr) - 1) * 864e5), 'UTC', 'yyyy-MM-dd');
}

/** Pure: per person {done, assigned} from Monday up to and including today. */
function weekScores_(assignmentsByDate, ticks) {
  var score = {};
  Object.keys(assignmentsByDate).forEach(function (d) {
    assignmentsByDate[d].forEach(function (c) {
      var s = score[c.who] || (score[c.who] = { done: 0, assigned: 0 });
      s.assigned++;
      if (ticks[d] && ticks[d][c.id] && ticks[d][c.id].by === c.who) s.done++;
    });
  });
  return score;
}

/** What the board needs: today's chores with ticks, people (no passwords), this week's scores. */
function choresPayload_(now) {
  var today = fmt_(now, 'yyyy-MM-dd'), ticks = readTicks_(), dayTicks = ticks[today] || {};
  var items = choresOn_(today).map(function (c) {
    var t = dayTicks[c.id];
    return { id: c.id, title: c.title, who: c.who, done: !!(t && t.by === c.who) };
  });
  var monday = mondayOf_(today), byDate = {};
  for (var d = monday; d <= today; d = Utilities.formatDate(new Date(parseDate_(d).getTime() + 864e5), 'UTC', 'yyyy-MM-dd')) {
    byDate[d] = choresOn_(d);
  }
  return {
    today: today,
    people: (CHORES.people || []).map(function (p) { return { id: p.id, name: p.name, color: p.color, tint: p.tint, kid: !!p.kid }; }),
    items: items,
    week: weekScores_(byDate, ticks),
    keypad: CHORE_KEYPAD
  };
}

/** Pure: does a typed keypad sequence ("026") match a person's emoji password ("🐶🦁⚽")? */
function passwordMatches_(person, typed) {
  if (!person || !person.password || !/^[0-8]{3}$/.test(String(typed || ''))) return false;
  var want = '';
  String(typed).split('').forEach(function (i) { want += CHORE_KEYPAD[Number(i)]; });
  return want === person.password;
}

/**
 * act=check: is the password right?  act=tick / untick: tick a chore.
 * Only the person a chore is assigned to, with their password, can tick it, and only for today.
 * Five wrong passwords lock that person out for a minute.
 */
function choreAction(key, p) {
  if (key !== prop_('BOARD_KEY')) throw new Error('Not allowed');
  if (!CHORES) throw new Error('Chores are not set up');
  var person = chorePerson_(p.who);
  if (!person) throw new Error('Unknown person');
  var cache = CacheService.getScriptCache(), failKey = 'chorefail_' + person.id;
  var fails = Number(cache.get(failKey) || 0);
  if (fails >= 5) return { ok: false, locked: true, message: 'Too many tries. Wait a minute.' };
  if (!passwordMatches_(person, p.pw)) {
    cache.put(failKey, String(fails + 1), 60);
    logChore_(person.id, p.chore || '', 'wrong password');
    return { ok: false, wrong: true, message: 'Not quite. Try again.' };
  }
  cache.remove(failKey);
  if (p.act === 'check') return { ok: true };

  var now = new Date(), today = fmt_(now, 'yyyy-MM-dd');
  var chore = choresOn_(today).filter(function (c) { return c.id === p.chore; })[0];
  if (!chore) return { ok: false, message: 'That chore isn\'t on today.' };
  if (chore.who !== person.id) return { ok: false, message: 'That one is ' + (chorePerson_(chore.who) || {}).name + '\'s chore.' };
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    var ticks = readTicks_();
    ticks[today] = ticks[today] || {};
    if (p.act === 'tick') ticks[today][chore.id] = { by: person.id, at: now.getTime() };
    else delete ticks[today][chore.id];
    // keep the last 9 days: enough for this week's points
    var cutoff = Utilities.formatDate(new Date(now.getTime() - 9 * 864e5), CONFIG.TIMEZONE, 'yyyy-MM-dd');
    Object.keys(ticks).forEach(function (d) { if (d < cutoff) delete ticks[d]; });
    setProp_('CHORE_TICKS', JSON.stringify(ticks));
  } finally { lock.releaseLock(); }
  logChore_(person.id, chore.id, p.act === 'tick' ? 'ticked' : 'unticked');
  return { ok: true, chores: choresPayload_(now) };
}

function logChore_(who, chore, act) {
  try {
    var log = JSON.parse(prop_('CHORE_LOG') || '[]');
    log.push({ at: Date.now(), who: who, chore: chore, act: act });
    setProp_('CHORE_LOG', JSON.stringify(log.slice(-80)));
  } catch (e) { /* the log is a nice-to-have */ }
}

/** For the parents' page: passwords, this week's grid with ticks, and the recent log. */
function getChoresAdmin(key) {
  if (key !== prop_('BOARD_KEY')) throw new Error('Not allowed');
  if (!CHORES) return { setUp: false };
  var today = fmt_(new Date(), 'yyyy-MM-dd'), monday = mondayOf_(today), ticks = readTicks_(), days = [];
  for (var i = 0; i < 7; i++) {
    var d = Utilities.formatDate(new Date(parseDate_(monday).getTime() + i * 864e5), 'UTC', 'yyyy-MM-dd');
    days.push({ date: d, chores: choresOn_(d).map(function (c) {
      var t = ticks[d] && ticks[d][c.id];
      return { id: c.id, title: c.title, who: c.who, done: !!(t && t.by === c.who) };
    }) });
  }
  var byDate = {};
  days.forEach(function (x) { if (x.date <= today) byDate[x.date] = x.chores; });
  return {
    setUp: true, today: today, days: days, week: weekScores_(byDate, ticks),
    people: CHORES.people.map(function (p) { return { id: p.id, name: p.name, color: p.color, kid: !!p.kid, password: p.password }; }),
    log: JSON.parse(prop_('CHORE_LOG') || '[]').slice(-40).reverse()
  };
}

// ---------------------------------------------------------------- countdowns
// Things the kids are looking forward to (next vacation, sleepover...). Kept as JSON
// in the script property COUNTDOWNS and edited on the countdowns page.

function readCountdowns_() {
  try { return JSON.parse(prop_('COUNTDOWNS') || '[]'); } catch (e) { return []; }
}

/** Pure: countdowns from today on, soonest first. */
function upcomingFrom_(list, todayStr) {
  return list.filter(function (c) { return c.date >= todayStr; })
    .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
}
function upcomingCountdowns_(todayStr) { return upcomingFrom_(readCountdowns_(), todayStr); }

/** Pure: check and tidy one countdown from the settings page. */
function cleanCountdown_(c) {
  c = c || {};
  var title = String(c.title || '').trim().slice(0, 60);
  var date = String(c.date || '').trim();
  if (!title) throw new Error('Give it a name, e.g. "Sleepover at Maya\'s"');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Pick a date');
  return {
    id: String(c.id || Utilities.getUuid().slice(0, 8)),
    title: title,
    date: date,
    emoji: String(c.emoji || '🎉').slice(0, 8),
    who: String(c.who || '').trim().slice(0, 40)
  };
}

/** Called by the countdowns page. Each one checks the board key. */
function listCountdowns(key) {
  if (key !== prop_('BOARD_KEY')) throw new Error('Not allowed');
  return readCountdowns_().sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
}
function saveCountdown(key, item) {
  if (key !== prop_('BOARD_KEY')) throw new Error('Not allowed');
  var c = cleanCountdown_(item);
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    var list = readCountdowns_().filter(function (x) { return x.id !== c.id; });
    list.push(c);
    setProp_('COUNTDOWNS', JSON.stringify(list));
  } finally { lock.releaseLock(); }
  return listCountdowns(key);
}
function deleteCountdown(key, id) {
  if (key !== prop_('BOARD_KEY')) throw new Error('Not allowed');
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    setProp_('COUNTDOWNS', JSON.stringify(readCountdowns_().filter(function (x) { return x.id !== id; })));
  } finally { lock.releaseLock(); }
  return listCountdowns(key);
}

// ---------------------------------------------------------------- setup
/** Run once from the editor after filling in Script properties. */
function setup() {
  if (!prop_('BOARD_KEY')) setProp_('BOARD_KEY', Utilities.getUuid().replace(/-/g, '').slice(0, 20));
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'commuteWatch') ScriptApp.deleteTrigger(t);
  });
  if (CONFIG.WORK && !(CONFIG.MODULES && CONFIG.MODULES.commute === false)) {
    ScriptApp.newTrigger('commuteWatch').timeBased().everyMinutes(5).create();
  }
  Logger.log('Board key: ' + prop_('BOARD_KEY'));
  Logger.log('After deploying, your board link is: <your web app URL>?k=' + prop_('BOARD_KEY'));
}

/** Run from the editor to check every feed and see any problems in the log. */
function testEverything() {
  var d = getBoardData(prop_('BOARD_KEY'));
  Logger.log(JSON.stringify(d, null, 2).slice(0, 8000));
}

/** Sends a sample alert so the commuter can check notifications reach their phone. */
function testCommuteAlert() {
  var ok = sendNtfy_(prop_('NTFY_TOPIC'), 'Test: new route to work',
    'This is a test from the family board. Tap to open directions.', mapsLink_(CONFIG.WORK, null));
  Logger.log(ok ? 'Sent' : 'Not sent: check NTFY_TOPIC and NTFY_TOKEN');
}

// ---------------------------------------------------------------- helpers
function cached_(key, seconds, fn) {
  var c = CacheService.getScriptCache(), hit = c.get(key);
  if (hit) return JSON.parse(hit);
  var v = fn();
  var s = JSON.stringify(v);
  if (s.length < 95000) c.put(key, s, seconds);
  return v;
}
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function setProp_(k, v) { PropertiesService.getScriptProperties().setProperty(k, v); }
function fmt_(d, pattern) { return Utilities.formatDate(d, CONFIG.TIMEZONE, pattern); }
function parseDate_(s) { var p = s.split('-'); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2], 12)); }
function isoDay_(d) { var n = Number(Utilities.formatDate(d, CONFIG.TIMEZONE, 'u')); return n; }
function startOfDay_(d) {
  // The project time zone (appsscript.json) matches CONFIG.TIMEZONE, so this is local midnight.
  var p = fmt_(d, 'yyyy-M-d').split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

// ---------------------------------------------------------------- debugging helpers
// Run these from the editor when something isn't showing. They only write to the log.

/** Which calendars can the board see, and what's in the commuter's calendar today and this week? */
function testCalendars() {
  Logger.log('Calendars this account can see: ' + CalendarApp.getAllCalendars().map(function (c) { return c.getName(); }).join(' | '));
  var start = new Date(); start.setHours(0, 0, 0, 0);
  var end = new Date(start.getTime() + 7 * 864e5);
  [['owner', CalendarApp.getDefaultCalendar()], ['commuter', findCalendar_(CONFIG.COMMUTER_CALENDAR)],
   ['family', findCalendar_(CONFIG.FAMILY_CALENDAR)]].forEach(function (pair) {
    var who = pair[0], cal = pair[1];
    if (!cal) { Logger.log(who + ': not set or NOT FOUND'); return; }
    var evs = cal.getEvents(start, end);
    Logger.log(who + ': "' + cal.getName() + '", ' + evs.length + ' events from midnight today to 7 days ahead');
    evs.slice(0, 5).forEach(function (e) { Logger.log('   ' + e.getStartTime() + '  ' + (e.getTitle() || '(no title)')); });
  });
}


/** What notes and dinners the board can see right now (skips the board's saved copy). */
function testNotes() {
  Logger.log('Todoist token set: ' + !!prop_('TODOIST_TOKEN'));
  Logger.log('Notes: ' + JSON.stringify(getNotices_()));
  Logger.log('Dinners: ' + JSON.stringify(getDinners_()));
  Logger.log('Dinner idea: ' + JSON.stringify(getDinnerIdea_()));
}

/** Birthdays and anniversaries the board will show. */
function testBirthdays() {
  Logger.log('Birthday calendar found: ' + !!findCalendar_(CONFIG.BIRTHDAY_CALENDAR));
  Logger.log(JSON.stringify(getBirthdays_(), null, 2));
}
