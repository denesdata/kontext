/* Live OSM transit data. Queries are bounded by the selected city's catalog stations;
   line geometry and station membership come exclusively from OpenStreetMap. */
(function (global) {
  'use strict';
  var regional = {
    'Europe': 'api', 'Asia': 'api-as', 'North America': 'api-na',
    'South America': 'api-sa', 'Africa': 'api-af', 'Australia / Oceania': 'api-oc'
  };
  var urbanRail = 'S-Bahn|S‐Bahn|S‐tog|S-tog|RER|Overground|HÉV|HEV|commuter|suburban';

  function bounds(city) {
    var stations = (city.stations || []).filter(function (s) {
      return Number.isFinite(+s.lat) && Number.isFinite(+s.lon) &&
        Math.abs(+s.lat) <= 85 && Math.abs(+s.lon) <= 180 && (+s.lat !== 0 || +s.lon !== 0);
    });
    if (!stations.length) throw new Error('No location is available for this city.');
    var lats = stations.map(function (s) { return +s.lat; }).sort(function (a, b) { return a - b; });
    var lons = stations.map(function (s) { return +s.lon; }).sort(function (a, b) { return a - b; });
    var latMid = lats[Math.floor(lats.length / 2)], lonMid = lons[Math.floor(lons.length / 2)];
    var south = Math.max(-85, Math.max(lats[0] - 0.06, latMid - 1.0));
    var north = Math.min(85, Math.min(lats[lats.length - 1] + 0.06, latMid + 1.0));
    var west = Math.max(-180, Math.max(lons[0] - 0.08, lonMid - 1.5));
    var east = Math.min(180, Math.min(lons[lons.length - 1] + 0.08, lonMid + 1.5));
    return [south, west, north, east].map(function (v) { return v.toFixed(5); }).join(',');
  }

  function regexEscape(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function query(city) {
    var box = bounds(city);
    var refs = Array.from(new Set((city.lines || []).map(function (line) {
      return String(line.name || '').trim();
    }).filter(function (ref) { return /^[a-z][a-z0-9 -]{1,30}$/i.test(ref); })));
    var railRefs = refs.length ? 'rel["type"="route"]["route"="train"]["ref"~' +
      JSON.stringify('^(' + refs.map(regexEscape).join('|') + ')$') + ',i](' + box + ');' : '';
    return '[out:json][timeout:45];(' +
      'rel["type"="route"]["route"~"^(subway|light_rail|monorail)$"](' + box + ');' +
      railRefs +
      'rel["type"="route"]["route"="train"]["network"~' + JSON.stringify(urbanRail) + ',i](' + box + ');' +
      'rel["type"="route"]["route"="train"]["name"~' + JSON.stringify(urbanRail) + ',i](' + box + ');' +
      ')->.routes;(.routes;node(r.routes);way(r.routes:"platform"););out body geom;';
  }

  function color(value) {
    var text = String(value || '').trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(text)) return text;
    if (/^#[0-9a-f]{3}$/.test(text)) return '#' + text[1] + text[1] + text[2] + text[2] + text[3] + text[3];
    var named = { black: '#000000', white: '#ffffff', red: '#ff0000', blue: '#0000ff', green: '#008000',
      yellow: '#ffff00', orange: '#ffa500', purple: '#800080', brown: '#a52a2a', pink: '#ffc0cb',
      grey: '#808080', gray: '#808080', turquoise: '#40e0d0', gold: '#ffd700' };
    return named[text] || '#888888';
  }

  function pointKey(p) { return p.lat.toFixed(6) + ',' + p.lng.toFixed(6); }
  function stitch(segments) {
    var pending = segments.slice(), result = [];
    while (pending.length) {
      var path = pending.pop(), changed = true;
      while (changed) {
        changed = false;
        for (var i = 0; i < pending.length; i++) {
          var next = pending[i], a = pointKey(path[0]), b = pointKey(path[path.length - 1]);
          var c = pointKey(next[0]), d = pointKey(next[next.length - 1]);
          if (b === c) path = path.concat(next.slice(1));
          else if (b === d) path = path.concat(next.slice(0, -1).reverse());
          else if (a === d) path = next.slice(0, -1).concat(path);
          else if (a === c) path = next.slice(1).reverse().concat(path);
          else continue;
          pending.splice(i, 1); changed = true; break;
        }
      }
      result.push(path);
    }
    return result;
  }

  function convert(city, data) {
    if (!data || !Array.isArray(data.elements) || !data.osm3s || !data.osm3s.timestamp_osm_base)
      throw new Error('Overpass returned an invalid response.');
    var elements = new Map(), routes = [];
    data.elements.forEach(function (el) {
      elements.set(el.type + '/' + el.id, el);
      if (el.type === 'relation' && el.tags && el.tags.type === 'route') routes.push(el);
    });
    var groups = new Map(), stations = [], stationNames = new Map();
    routes.forEach(function (route) {
      var tags = route.tags, name = String(tags.ref || tags.name || '').trim();
      if (!name) return;
      var key = [tags.route, tags.network || tags.operator || '', name].join('|').toLowerCase();
      var group = groups.get(key);
      if (!group) {
        group = { id: 'osm-' + route.id, name: name, color: color(tags.colour || tags.color), ways: new Map(), branches: new Set() };
        groups.set(key, group);
      }
      var branch = [tags.from, tags.to].filter(Boolean).join(' → ');
      if (branch) group.branches.add(branch);
      (route.members || []).forEach(function (member) {
        if (member.type === 'way' && member.geometry && member.geometry.length > 1 && !/^platform/.test(member.role || '')) {
          if (!group.ways.has(member.ref)) group.ways.set(member.ref, member.geometry.map(function (p) { return { lat: p.lat, lng: p.lon }; }));
          return;
        }
        if (!/^(stop|platform)/.test(member.role || '')) return;
        var element = elements.get(member.type + '/' + member.ref);
        if (!element || !element.tags || !element.tags.name) return;
        var stationName = String(element.tags.name).trim();
        // Platform-number and direction-only labels are not station names.
        if (/\bplatforms?\b/i.test(stationName) || /^(north|south|east|west)bound$/i.test(stationName)) return;
        var lat = element.lat, lon = element.lon;
        if ((!Number.isFinite(lat) || !Number.isFinite(lon)) && element.geometry && element.geometry.length) {
          lat = element.geometry.reduce(function (sum, p) { return sum + p.lat; }, 0) / element.geometry.length;
          lon = element.geometry.reduce(function (sum, p) { return sum + p.lon; }, 0) / element.geometry.length;
        }
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        var skey = stationName.toLocaleLowerCase().replace(/\s+/g, ' '), candidates = stationNames.get(skey) || [];
        var station = candidates.find(function (s) {
          var dy = (s.lat - lat) * 111320, dx = (s.lon - lon) * 111320 * Math.cos(lat * Math.PI / 180);
          return dx * dx + dy * dy < 300 * 300;
        });
        if (!station) {
          station = { id: member.type + '-' + member.ref, name: stationName, lat: lat, lon: lon,
            url: 'https://www.openstreetmap.org/' + member.type + '/' + member.ref, lines: [], branches: [] };
          candidates.push(station); stationNames.set(skey, candidates); stations.push(station);
        }
        if (station.lines.indexOf(group.name) < 0) station.lines.push(group.name);
        if (station.branches.indexOf(group.id) < 0) station.branches.push(group.id);
      });
    });
    var lines = [];
    groups.forEach(function (group) {
      var branch = Array.from(group.branches).join(' / ');
      stitch(Array.from(group.ways.values())).forEach(function (path) {
        lines.push({ id: group.id, name: group.name, color: group.color, branch: branch, path: path });
      });
    });
    if (!lines.length) throw new Error('No mapped OSM transit routes were found for this city.');
    return { name: city.name, url: 'https://www.openstreetmap.org/', desc: '', lines: lines, stations: stations,
      timestamp: data.osm3s.timestamp_osm_base, routeCount: groups.size };
  }

  async function request(url, q, signal) {
    var controller = new AbortController(), timedOut = false;
    function abort() { controller.abort(); }
    if (signal) {
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      signal.addEventListener('abort', abort, { once: true });
    }
    var timer = setTimeout(function () { timedOut = true; controller.abort(); }, 55000);
    try {
      var response = await fetch(url + '?data=' + encodeURIComponent(q), { signal: controller.signal });
      if (!response.ok) throw new Error('Overpass HTTP ' + response.status);
      var text = await response.text(), data;
      try { data = JSON.parse(text); } catch (_) { throw new Error('Overpass returned a non-JSON error.'); }
      if (data.error || data.remark) throw new Error(data.error || data.remark);
      return data;
    } catch (error) {
      if (timedOut) throw new Error('Overpass timed out.');
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
    }
  }

  async function load(city, signal) {
    var q = query(city), path = regional[city.geo && city.geo.continent];
    var endpoints = path ? ['https://ovp.dresel.systems/' + path + '/interpreter'] : [];
    endpoints.push('https://maps.vk.com/osm/tools/overpass/api/interpreter');
    var errors = [];
    for (var i = 0; i < endpoints.length; i++) {
      try { return convert(city, await request(endpoints[i], q, signal)); }
      catch (error) {
        if (signal && signal.aborted) throw error;
        errors.push(error.message || String(error));
      }
    }
    throw new Error('Live OSM unavailable: ' + errors.join('; '));
  }
  var cache = new Map();
  function cached(city) {
    var key = city.url, entry = cache.get(key);
    if (entry && Date.now() - entry.started < 120000) return entry.promise;
    if (entry) { entry.controller.abort(); cache.delete(key); }
    var controller = new AbortController();
    entry = { controller: controller, started: Date.now() };
    entry.promise = load(city, controller.signal).catch(function (error) {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
    cache.set(key, entry);
    return entry.promise;
  }
  function retain(ids) {
    cache.forEach(function (entry, id) {
      if (ids.indexOf(id) < 0) { entry.controller.abort(); cache.delete(id); }
    });
  }
  global.LiveOSM = { load: cached, retain: retain };
})(typeof window !== 'undefined' ? window : globalThis);
