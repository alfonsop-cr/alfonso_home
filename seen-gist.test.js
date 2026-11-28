import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.dirname(fileURLToPath(import.meta.url));
const SeenGist = require('./seen-gist.js');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

const GIST = SeenGist.SEEN_GIST_ID;
const API = SeenGist.SEEN_GIST_API;
const RAW = 'https://gist.githubusercontent.com/alfonsop-cr/' + GIST + '/raw/abc/seen.json';
const TOKEN = 'test-token-not-a-secret';

function tabs(partial) {
    const base = {
        cr: { showVistas: false, titulos: [], urls: [] },
        ai: { showVistas: false, titulos: [], urls: [] },
        us: { showVistas: false, titulos: [], urls: [] },
        world: { showVistas: false, titulos: [], urls: [] }
    };
    Object.keys(partial || {}).forEach(function (id) {
        base[id] = Object.assign({}, base[id], partial[id]);
    });
    return base;
}

function remoteJson(partial) {
    const body = { cr: { titulos: [], urls: [] }, ai: { titulos: [], urls: [] }, us: { titulos: [], urls: [] }, world: { titulos: [], urls: [] } };
    Object.keys(partial || {}).forEach(function (id) {
        body[id] = partial[id];
    });
    return JSON.stringify(body);
}

function jsonResponse(status, obj) {
    return {
        status: status,
        ok: status >= 200 && status < 300,
        json: async function () { return obj; },
        text: async function () { return JSON.stringify(obj); }
    };
}

function textResponse(status, text) {
    return {
        status: status,
        ok: status >= 200 && status < 300,
        json: async function () { throw new Error('not json'); },
        text: async function () { return text; }
    };
}

function mockFetch(routes) {
    const calls = [];
    async function fetchImpl(url, init) {
        calls.push({ url: url, init: init || {} });
        const route = routes.find(function (r) { return r.match(url, init || {}); });
        if (!route) throw new Error('unexpected fetch ' + url);
        return route.respond(url, init || {});
    }
    return { fetchImpl: fetchImpl, calls: calls };
}

function patches(calls) {
    return calls.filter(function (c) { return c.init.method === 'PATCH'; });
}

function patchContent(call) {
    const body = JSON.parse(call.init.body);
    return JSON.parse(body.files['seen.json'].content);
}

function assertNoAuthLeak(calls) {
    calls.forEach(function (c) {
        const host = new URL(c.url).hostname;
        const auth = c.init.headers && c.init.headers.Authorization;
        if (host !== 'api.github.com') assert.equal(auth, undefined, 'auth leaked to ' + host);
        assert.equal(c.init.redirect, 'error');
        assert.equal(c.init.credentials, 'omit');
        assert.equal(String(c.url).includes(TOKEN), false);
    });
}

const fullRemote = remoteJson({
    cr: {
        titulos: ['Patricia Solano fixture', 'otro'],
        urls: ['https://example.test/solano']
    }
});

async function run() {
    assert.equal(SeenGist.isAllowedSeenGistUrl(API), true);
    assert.equal(SeenGist.isAllowedSeenGistUrl(RAW), true);
    assert.equal(SeenGist.isAllowedSeenGistUrl('http://api.github.com/gists/' + GIST), false);
    assert.equal(SeenGist.isAllowedSeenGistUrl('https://user:pw@api.github.com/gists/' + GIST), false);
    assert.equal(SeenGist.isAllowedSeenGistUrl('https://api.github.com.evil.test/gists/' + GIST), false);
    assert.equal(SeenGist.isAllowedSeenGistUrl('https://evil.test/gists/' + GIST), false);
    assert.equal(SeenGist.isAllowedSeenGistUrl('https://gist.githubusercontent.com/alfonsop-cr/deadbeef/raw/abc/seen.json'), false);
    assert.equal(SeenGist.isAllowedSeenGistUrl('https://gist.githubusercontent.com/alfonsop-cr/' + GIST + '/raw/../../../../@evil.test/x'), false);
    assert.throws(() => SeenGist.headersForSeenUrl(TOKEN, 'https://evil.test/steal'), /bad-url/);
    const rawHeaders = SeenGist.headersForSeenUrl(TOKEN, RAW);
    assert.equal(rawHeaders.Authorization, undefined);
    assert.equal(SeenGist.headersForSeenUrl(TOKEN, API).Authorization, 'Bearer ' + TOKEN);

    assert.throws(() => SeenGist.parseGistSeen('{"cr":'), /bad-json/);
    assert.throws(() => SeenGist.parseGistSeen(''), /bad-json/);
    assert.throws(() => SeenGist.parseGistSeen('[]'), /bad-json/);
    assert.throws(() => SeenGist.parseGistSeen('null'), /bad-json/);
    const parsed = SeenGist.parseGistSeen(fullRemote);
    assert.deepEqual(parsed.cr.titulos, ['Patricia Solano fixture', 'otro']);

    const local = tabs({
        cr: { showVistas: true, titulos: ['marca local'], urls: ['https://example.test/local'] }
    });
    const localTitulos = local.cr.titulos;

    /* truncated:true, content is not the file, raw has the real JSON */
    {
        const truncatedPrefix = fullRemote.slice(0, 40);
        assert.throws(() => JSON.parse(truncatedPrefix));
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return jsonResponse(200, {
                        files: {
                            'seen.json': {
                                filename: 'seen.json',
                                truncated: true,
                                size: 974730,
                                content: truncatedPrefix,
                                raw_url: RAW
                            }
                        }
                    });
                }
            },
            {
                match: function (url) { return url === RAW; },
                respond: function () { return textResponse(200, fullRemote); }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: function () { return jsonResponse(200, {}); }
            }
        ]);
        const result = await SeenGist.exchangeSeenLists(local, TOKEN, 'sync', fetchImpl);
        assert.equal(result.synced, true);
        assert.equal(result.didPatch, true);
        assert.equal(local.cr.titulos, localTitulos);
        assert.deepEqual(local.cr.titulos, ['marca local']);
        assert.equal(result.local.cr.showVistas, true);
        assert.deepEqual(result.local.cr.titulos, ['marca local', 'Patricia Solano fixture', 'otro']);
        assert.deepEqual(result.local.cr.urls, ['https://example.test/local', 'https://example.test/solano']);
        const wrote = patches(calls);
        assert.equal(wrote.length, 1);
        const saved = patchContent(wrote[0]);
        assert.deepEqual(saved.cr.titulos, ['marca local', 'Patricia Solano fixture', 'otro']);
        assert.equal(JSON.stringify(saved).includes(truncatedPrefix), false);
        assert.equal(calls.some(function (c) { return c.url === RAW; }), true);
        assert.equal(calls.find(function (c) { return c.url === RAW; }).init.headers.Authorization, undefined);
        assertNoAuthLeak(calls);
    }

    /* truncated content happens to be valid JSON; raw still wins */
    {
        const decoy = remoteJson({ cr: { titulos: ['solo-truncado'], urls: [] } });
        const real = remoteJson({ cr: { titulos: ['completo'], urls: ['https://example.test/completo'] } });
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return jsonResponse(200, {
                        files: { 'seen.json': { truncated: true, size: 974730, content: decoy, raw_url: RAW } }
                    });
                }
            },
            {
                match: function (url) { return url === RAW; },
                respond: function () { return textResponse(200, real); }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: function () { return jsonResponse(200, {}); }
            }
        ]);
        const result = await SeenGist.exchangeSeenLists(tabs(), TOKEN, 'force', fetchImpl);
        assert.equal(result.synced, true);
        assert.deepEqual(patchContent(patches(calls)[0]).cr.titulos, ['completo']);
        assert.equal(patchContent(patches(calls)[0]).cr.titulos.includes('solo-truncado'), false);
    }

    async function assertPreserved(label, routes, mode) {
        const input = tabs({
            cr: { showVistas: true, titulos: ['queda'], urls: ['https://example.test/queda'] }
        });
        const before = JSON.stringify(input);
        const { fetchImpl, calls } = mockFetch(routes);
        const result = await SeenGist.exchangeSeenLists(input, TOKEN, mode || 'force', fetchImpl);
        assert.equal(result.ok, false, label);
        assert.equal(result.synced, false, label);
        assert.equal(result.didPatch, false, label);
        assert.equal(patches(calls).length, 0, label);
        assert.equal(JSON.stringify(input), before, label);
        calls.forEach(function (c) {
            const host = new URL(c.url).hostname;
            assert.ok(host === 'api.github.com' || host === 'gist.githubusercontent.com', label + ' ' + c.url);
        });
        assert.deepEqual(result.local.cr.titulos, ['queda'], label);
        assert.equal(result.local.cr.showVistas, true, label);
        assertNoAuthLeak(calls);
        return result;
    }

    const gistGet = {
        match: function (url, init) { return url === API && init.method === 'GET'; },
        respond: function () {
            return jsonResponse(200, {
                files: {
                    'seen.json': {
                        truncated: true,
                        size: 974730,
                        content: '{"cr":',
                        raw_url: RAW
                    }
                }
            });
        }
    };

    await assertPreserved('raw invalid', [
        gistGet,
        { match: function (url) { return url === RAW; }, respond: function () { return textResponse(200, '{"cr":'); } }
    ]);
    await assertPreserved('raw http 500', [
        gistGet,
        { match: function (url) { return url === RAW; }, respond: function () { return textResponse(500, fullRemote); } }
    ]);
    await assertPreserved('raw missing', [
        {
            match: function (url, init) { return url === API && init.method === 'GET'; },
            respond: function () {
                return jsonResponse(200, {
                    files: { 'seen.json': { truncated: true, size: 974730, content: '{"cr":' } }
                });
            }
        }
    ]);
    await assertPreserved('evil raw url', [
        {
            match: function (url, init) { return url === API && init.method === 'GET'; },
            respond: function () {
                return jsonResponse(200, {
                    files: {
                        'seen.json': {
                            truncated: true,
                            content: '{"cr":',
                            raw_url: 'https://evil.test/steal?gist=' + GIST
                        }
                    }
                });
            }
        }
    ]);
    await assertPreserved('content invalid, not truncated', [
        {
            match: function (url, init) { return url === API && init.method === 'GET'; },
            respond: function () {
                return jsonResponse(200, {
                    files: { 'seen.json': { truncated: false, size: 12, content: '{"cr":' } }
                });
            }
        }
    ]);
    await assertPreserved('non-string titulo', [
        {
            match: function (url, init) { return url === API && init.method === 'GET'; },
            respond: function () {
                return jsonResponse(200, {
                    files: {
                        'seen.json': {
                            truncated: false,
                            content: remoteJson({ cr: { titulos: ['ok', 1], urls: [] } })
                        }
                    }
                });
            }
        }
    ]);
    const authFail = await assertPreserved('api 401', [
        { match: function (url) { return url === API; }, respond: function () { return jsonResponse(401, {}); } }
    ]);
    assert.equal(authFail.auth, true);

    /* not truncated, valid, union both ways, no second fetch */
    {
        const input = tabs({ cr: { titulos: ['local-only'], urls: [] } });
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return jsonResponse(200, {
                        files: {
                            'seen.json': {
                                truncated: false,
                                size: fullRemote.length,
                                content: remoteJson({ cr: { titulos: ['remote-only'], urls: ['https://example.test/r'] } })
                            }
                        }
                    });
                }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: function () { return jsonResponse(200, {}); }
            }
        ]);
        const result = await SeenGist.exchangeSeenLists(input, TOKEN, 'sync', fetchImpl);
        assert.equal(result.synced, true);
        assert.equal(calls.some(function (c) { return c.url === RAW; }), false);
        assert.equal(patches(calls).length, 1);
        assert.deepEqual(patchContent(patches(calls)[0]).cr.titulos, ['local-only', 'remote-only']);
        assertNoAuthLeak(calls);
    }

    /* already in sync: success without PATCH */
    {
        const body = remoteJson({ cr: { titulos: ['mismo'], urls: [] } });
        const input = tabs({ cr: { titulos: ['mismo'], urls: [] } });
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return jsonResponse(200, { files: { 'seen.json': { truncated: false, content: body } } });
                }
            }
        ]);
        const result = await SeenGist.exchangeSeenLists(input, TOKEN, 'sync', fetchImpl);
        assert.equal(result.synced, true);
        assert.equal(result.didPatch, false);
        assert.equal(patches(calls).length, 0);
    }

    /* patch failure after a good read does not replace local with a partial merge */
    {
        const input = tabs({ cr: { titulos: ['local'], urls: [] } });
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return jsonResponse(200, {
                        files: { 'seen.json': { truncated: false, content: remoteJson({ cr: { titulos: ['remote'], urls: [] } }) } }
                    });
                }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: function () { return jsonResponse(500, {}); }
            }
        ]);
        const result = await SeenGist.exchangeSeenLists(input, TOKEN, 'force', fetchImpl);
        assert.equal(result.synced, false);
        assert.equal(patches(calls).length, 1);
        assert.deepEqual(result.local.cr.titulos, ['local']);
        assert.deepEqual(input.cr.titulos, ['local']);
    }

    function defer() {
        var release;
        var gate = new Promise(function (resolve) { release = resolve; });
        return { gate: gate, release: release };
    }

    /* Mark lands while the load GET is in flight. Mode sync, lists already
       matched, so a snapshot taken before the GET would skip the PATCH and
       return the pre-click lists. The page then assigns that result and the
       item shows again. */
    {
        const input = tabs({ ai: { showVistas: false, titulos: ['ya'], urls: [] } });
        const held = defer();
        let releaseReady = false;
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: async function () {
                    releaseReady = true;
                    await held.gate;
                    return jsonResponse(200, {
                        files: {
                            'seen.json': {
                                truncated: false,
                                content: remoteJson({ ai: { titulos: ['ya'], urls: [] } })
                            }
                        }
                    });
                }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: function () { return jsonResponse(200, {}); }
            }
        ]);
        const pending = SeenGist.exchangeSeenLists(input, TOKEN, 'sync', fetchImpl);
        while (!releaseReady) await new Promise(function (r) { setTimeout(r, 0); });
        input.ai.titulos.push('marcado en vuelo');
        input.ai.urls.push('https://example.test/vuelo');
        held.release();
        const result = await pending;
        assert.equal(result.synced, true);
        assert.equal(patches(calls).length, 1);
        const saved = patchContent(patches(calls)[0]);
        assert.deepEqual(saved.ai.titulos, ['ya', 'marcado en vuelo']);
        assert.deepEqual(saved.ai.urls, ['https://example.test/vuelo']);
        assert.deepEqual(result.local.ai.titulos, ['ya', 'marcado en vuelo']);
        assert.equal(result.local.ai.showVistas, false);
        let seen = input;
        if (result.synced) seen = result.local;
        assert.deepEqual(seen.ai.titulos, ['ya', 'marcado en vuelo']);
        assertNoAuthLeak(calls);
    }

    /* Second mark while the previous force PATCH is in flight. The label stays
       "Vistos en sync" (the push does not set busy). The first PATCH body is
       already the pre-click snapshot; the result must still keep the new mark
       and a follow-up PATCH must write it. */
    {
        const input = tabs({ ai: { showVistas: false, titulos: ['ya'], urls: [] } });
        const held = defer();
        let heldOnce = false;
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return jsonResponse(200, {
                        files: {
                            'seen.json': {
                                truncated: false,
                                content: remoteJson({ ai: { titulos: ['ya', 'remoto'], urls: [] } })
                            }
                        }
                    });
                }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: async function () {
                    if (!heldOnce) {
                        heldOnce = true;
                        await held.gate;
                    }
                    return jsonResponse(200, {});
                }
            }
        ]);
        const pending = SeenGist.exchangeSeenLists(input, TOKEN, 'force', fetchImpl);
        while (!heldOnce) await new Promise(function (r) { setTimeout(r, 0); });
        input.ai.titulos.push('durante el patch');
        input.ai.urls.push('https://example.test/patch');
        input.ai.showVistas = true;
        held.release();
        const result = await pending;
        assert.equal(result.synced, true);
        const wrote = patches(calls);
        assert.equal(wrote.length, 2);
        assert.equal(patchContent(wrote[0]).ai.titulos.includes('durante el patch'), false);
        assert.deepEqual(patchContent(wrote[1]).ai.titulos, ['ya', 'durante el patch', 'remoto']);
        assert.deepEqual(patchContent(wrote[1]).ai.urls, ['https://example.test/patch']);
        assert.deepEqual(result.local.ai.titulos, ['ya', 'durante el patch', 'remoto']);
        assert.equal(result.local.ai.showVistas, true);
        let seen = input;
        if (result.synced) seen = result.local;
        assert.ok(seen.ai.titulos.includes('durante el patch'));
        assertNoAuthLeak(calls);
    }

    /* The corrective PATCH failed. Do not report success with a snapshot that
       dropped the in-flight mark; the live object keeps it for the caller. */
    {
        const input = tabs({ ai: { titulos: ['ya'], urls: [] } });
        const held = defer();
        let heldOnce = false;
        let patchN = 0;
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return jsonResponse(200, {
                        files: {
                            'seen.json': {
                                truncated: false,
                                content: remoteJson({ ai: { titulos: ['ya'], urls: [] } })
                            }
                        }
                    });
                }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: async function () {
                    patchN += 1;
                    if (!heldOnce) {
                        heldOnce = true;
                        await held.gate;
                        return jsonResponse(200, {});
                    }
                    return jsonResponse(500, {});
                }
            }
        ]);
        const pending = SeenGist.exchangeSeenLists(input, TOKEN, 'force', fetchImpl);
        while (!heldOnce) await new Promise(function (r) { setTimeout(r, 0); });
        input.ai.titulos.push('durante el patch');
        held.release();
        const result = await pending;
        assert.equal(result.synced, false);
        assert.equal(result.ok, false);
        assert.equal(patchN, 2);
        assert.deepEqual(result.local.ai.titulos, ['ya']);
        assert.deepEqual(input.ai.titulos, ['ya', 'durante el patch']);
        assert.equal(patches(calls).length, 2);
        assertNoAuthLeak(calls);
    }

    function fakeClock() {
        var now = 0;
        var seq = 0;
        var queue = [];
        function later(fn, ms) {
            seq += 1;
            queue.push({ id: seq, at: now + ms, fn: fn });
            return seq;
        }
        function advance(ms) {
            var target = now + ms;
            for (;;) {
                queue.sort(function (a, b) { return a.at - b.at; });
                if (!queue.length || queue[0].at > target) break;
                var job = queue.shift();
                now = job.at;
                job.fn();
            }
            now = target;
        }
        return { later: later, advance: advance };
    }

    function visibleTitles(state, tabId, items) {
        var tab = state[tabId];
        var shown = tab && tab.showVistas ? items : items.filter(function (item) {
            var seen = tab.titulos.indexOf(item.titulo) !== -1 ||
                (item.url && tab.urls.indexOf(item.url) !== -1);
            return !seen;
        });
        return shown.map(function (item) { return item.titulo; });
    }

    /* Video: World News, «Vistos en sync», «Mostrar vistas» off. A gist sync is
       already in flight (the push does not change the label). The click hides
       the item. ~9s later the GET that started before the click returns the
       old lists. That result must not bring the item back. Same key on every tab. */
    {
        const clock = fakeClock();
        const input = tabs();
        const stale = remoteJson({
            world: { titulos: ['ya estaba'], urls: [] }
        });
        const marks = {
            cr: ['Costa Rica titular', 'https://example.test/cr'],
            ai: ['AI titular', 'https://example.test/ai'],
            us: ['US titular', 'https://example.test/us'],
            world: ['World titular', 'https://example.test/world']
        };
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return new Promise(function (resolve) {
                        clock.later(function () {
                            resolve(jsonResponse(200, {
                                files: { 'seen.json': { truncated: false, content: stale } }
                            }));
                        }, 9000);
                    });
                }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: function () { return jsonResponse(200, {}); }
            }
        ]);
        const pending = SeenGist.exchangeSeenLists(input, TOKEN, 'force', fetchImpl);
        Object.keys(marks).forEach(function (id) {
            input[id].titulos.push(marks[id][0]);
            input[id].urls.push(marks[id][1]);
            input[id].showVistas = false;
        });
        assert.equal(patches(calls).length, 0);
        clock.advance(8999);
        assert.equal(patches(calls).length, 0);
        clock.advance(1);
        const result = await pending;
        assert.equal(result.synced, true);
        const applied = SeenGist.applySyncedSeen(input, result);
        assert.equal(applied.applied, true);
        assert.equal(applied.state.world.showVistas, false);
        Object.keys(marks).forEach(function (id) {
            assert.deepEqual(visibleTitles(applied.state, id, [
                { titulo: marks[id][0], url: marks[id][1] }
            ]), [], id);
            assert.ok(applied.state[id].titulos.includes(marks[id][0]), id);
        });
        assert.ok(applied.state.world.titulos.includes('ya estaba'));
        const wrote = patches(calls);
        assert.ok(wrote.length >= 1);
        const last = patchContent(wrote[wrote.length - 1]);
        Object.keys(marks).forEach(function (id) {
            assert.ok(last[id].titulos.includes(marks[id][0]), id);
            assert.ok(last[id].urls.includes(marks[id][1]), id);
        });
        assertNoAuthLeak(calls);
    }

    /* Stale successful snapshot must not replace a pending World mark. */
    {
        const current = tabs({
            world: { showVistas: false, titulos: ['World titular'], urls: ['https://example.test/world'] }
        });
        const stale = {
            ok: true,
            synced: true,
            local: tabs({ world: { showVistas: false, titulos: ['ya estaba'], urls: [] } })
        };
        const applied = SeenGist.applySyncedSeen(current, stale);
        assert.equal(applied.applied, true);
        assert.deepEqual(visibleTitles(applied.state, 'world', [
            { titulo: 'World titular', url: 'https://example.test/world' }
        ]), []);
        assert.ok(applied.state.world.titulos.includes('ya estaba'));
        assert.notEqual(applied.state, stale.local);
    }

    /* Write fails ~9s later. The pre-click snapshot in result.local must not
       be applied; the item stays hidden and the lead is not a successful sync. */
    {
        const clock = fakeClock();
        const input = tabs({ world: { showVistas: false, titulos: [], urls: [] } });
        let patchScheduled = false;
        const { fetchImpl, calls } = mockFetch([
            {
                match: function (url, init) { return url === API && init.method === 'GET'; },
                respond: function () {
                    return jsonResponse(200, {
                        files: { 'seen.json': { truncated: false, content: remoteJson({}) } }
                    });
                }
            },
            {
                match: function (url, init) { return url === API && init.method === 'PATCH'; },
                respond: function () {
                    return new Promise(function (resolve) {
                        patchScheduled = true;
                        clock.later(function () { resolve(jsonResponse(422, {})); }, 9000);
                    });
                }
            }
        ]);
        const pending = SeenGist.exchangeSeenLists(input, TOKEN, 'force', fetchImpl);
        for (var i = 0; i < 20 && !patchScheduled; i++) await Promise.resolve();
        assert.equal(patchScheduled, true);
        input.world.titulos.push('World titular');
        input.world.urls.push('https://example.test/world');
        clock.advance(8999);
        clock.advance(1);
        const result = await pending;
        assert.equal(result.synced, false);
        assert.equal(result.ok, false);
        assert.equal(result.local.world.titulos.includes('World titular'), false);
        const applied = SeenGist.applySyncedSeen(input, result);
        assert.equal(applied.applied, false);
        assert.equal(applied.state, input);
        assert.deepEqual(visibleTitles(input, 'world', [
            { titulo: 'World titular', url: 'https://example.test/world' }
        ]), []);
        assert.equal(patches(calls).length, 1);
        assertNoAuthLeak(calls);
    }

    assert.equal(SeenGist.seenSyncLeadText({ busy: true, synced: false, error: false }), 'Sincronizando vistos…');
    assert.equal(SeenGist.seenSyncLeadText({ busy: false, synced: true, error: false, message: '' }), 'Vistos en sync');
    assert.equal(SeenGist.seenSyncLeadText({ busy: false, synced: false, error: false, message: '' }), 'Sin sync de vistos');
    assert.equal(SeenGist.seenSyncLeadText({ busy: false, synced: false, error: true, message: 'No se pudieron sync los vistos. Siguen en este aparato.' }), 'No se pudieron sync los vistos. Siguen en este aparato.');
    assert.notEqual(SeenGist.seenSyncLeadText({ busy: false, synced: false, error: false }), 'Vistos en sync');

    assert.match(html, /src="seen-gist\.js"/);
    assert.match(html, /SeenGist\.seenSyncLeadText\(syncVistosUi\)/);
    assert.match(html, /SeenGist\.exchangeSeenLists\(getSeenState\(\), token, mode\)/);
    assert.match(html, /SeenGist\.applySyncedSeen\(getSeenState\(\), result\)/);
    assert.doesNotMatch(html, /seenState = result\.local/);
    assert.match(html, /if \(result && result\.synced\)/);
    assert.equal((html.match(/setInterval\(/g) || []).length, 1);
    assert.match(html, /setInterval\(updateClock, 15000\)/);
    assert.doesNotMatch(html, /visibilitychange|pageshow|pagehide/);
    assert.match(html, /var SEEN_TAB_IDS = \['cr', 'ai', 'us', 'world'\]/);
    assert.doesNotMatch(html, /busy \? 'Sincronizando vistos…' : 'Vistos en sync'/);
    assert.doesNotMatch(html, /function parseGistSeen/);
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(function (m) { return m[1]; });
    assert.equal(inline.length, 1);
    new Function(inline[0]);

    console.log('seen-gist tests ok');
}

run().catch(function (err) {
    console.error(err);
    process.exit(1);
});
